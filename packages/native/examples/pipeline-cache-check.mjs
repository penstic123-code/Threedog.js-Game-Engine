// Run against an isolated library and shader directory. The addon's CRT reads
// its environment at process startup, before any in-process JS configuration.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempProject } from './fixtures/tempProject.mjs';

if (!process.argv.includes('--child')) {
  const root = tempProject('native-cache-');
  const env = { ...process.env, THREEDOG_NATIVE_SHADER_DIR: join(root, 'dxil'), THREEDOG_NATIVE_PSO_DIR: join(root, 'pso') };
  delete env.THREEDOG_NATIVE_NO_PSO_CACHE;
  for (const mode of ['cold', 'warm']) {
    execFileSync(process.execPath, [import.meta.filename, '--child', mode], { stdio: 'inherit', env, timeout: 60000 });
  }
} else {
  const dir = process.env.THREEDOG_NATIVE_SHADER_DIR;
  assert.ok(dir && process.env.THREEDOG_NATIVE_PSO_DIR);
  mkdirSync(dir, { recursive: true });
  const { native } = await import('../src/addon.js');
  const shader = () => native.createShader('cbuffer P:register(b0){uint4 a;uint4 b;};[numthreads(1,1,1)]void main(){} // cache probe', 'main', 'compute');
  const cold = process.argv.includes('cold');
  native.init(false, false);
  try {
    const existing = new Set(readdirSync(dir));
    const before = native.cacheStats();
    const cs = shader();
    try {
      for (let i = 0; i < 8; i++) native.release(native.createComputePipeline(cs));
    } finally { native.release(cs); }
    const after = native.cacheStats();
    assert.equal(after.psoHits - before.psoHits, cold ? 7 : 8);
    assert.equal(after.psoWrites, before.psoWrites, 'no disk serialization on a miss');
    assert.equal(after.dxilHits - before.dxilHits, cold ? 0 : 1);
    if (cold) {
      const files = readdirSync(dir).filter(name => !existing.has(name) && name.endsWith('.dxil'));
      assert.equal(files.length, 1);
      const path = join(dir, files[0]), good = readFileSync(path);
      const invalid = Buffer.from(good);
      invalid.writeUInt32LE(good.length + 1, 32);
      for (const data of [good.subarray(0, good.length >> 1), invalid]) {
        writeFileSync(path, data);
        const start = native.cacheStats();
        native.release(shader());
        assert.equal(native.cacheStats().dxilMisses, start.dxilMisses + 1);
        assert.deepEqual(readFileSync(path), good);
        native.release(shader());
        assert.equal(native.cacheStats().dxilHits, start.dxilHits + 1);
      }
      native.flushPsoCache();
      assert.equal(native.cacheStats().psoWrites, before.psoWrites + 1);
    }
  } finally { native.shutdown(); }
  const receipt = native.gpuValidationReceipt(false);
  assert.equal(receipt.counts.error + receipt.counts.corruption + receipt.unreleasedAtShutdown.total, 0);
  console.log('ok   native shader and pipeline cache', cold ? 'cold + recovery' : 'warm restart');
}
