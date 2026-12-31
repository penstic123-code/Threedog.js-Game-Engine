// Exercise DLL selection, queueing and publication without invoking MSVC.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { nativeTarget as target } from '../src/data/nativeTarget.js';
import { createWorld, dataCompileStats } from '../src/data/index.js';

function mockCompiler(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '3dog-compile-'));
  const env = process.env;
  process.env = { ...env, THREEDOG_SYSCACHE: dir, THREEDOG_PACKED: '0', CL: '/arch:AVX2', _CL_: '/fp:fast' };
  const children = [];
  const spawn = t.mock.method(cp, 'spawn', (_, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), args, env: options.env,
      kill() { this.killed = true; },
      close(code = 0) {
        if (!code) fs.writeFileSync(this.env.TD_DLL, 'stub');
        this.emit('close', code);
      },
    });
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
    process.env = env;
    for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
    fs.rmdirSync(dir);
  });
  return { dir, children };
}

test('packed lookup rejects the old AVX2 cache and never starts a compiler', t => {
  const { dir, children } = mockCompiler(t);
  const old = crypto.createHash('sha256').update('p').digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(dir, old + '.dll'), 'old');
  process.env.THREEDOG_PACKED = '1';
  assert.throws(() => target.compileAsync('p'), { code: 'native-artifact-missing' });
  assert.throws(() => target.compileSync('p'), { code: 'native-artifact-missing' });
  assert.equal(children.length, 0);
});

test('portable x64 compile uses no game randomness or ambient compiler overrides', t => {
  const { children } = mockCompiler(t);
  const random = t.mock.method(Math, 'random', () => .5);
  const job = target.compileAsync('p');
  children[0].close();
  assert.equal(random.mock.callCount(), 0);
  const { env, args } = children[0];
  assert.ok(!env.CL && !env._CL_);
  assert.doesNotMatch(args.at(-1), /AVX/);
  assert.match(args.at(-1), /\/fp:precise/);
  process.env.THREEDOG_PACKED = '1';
  assert.equal(target.compileSync('p'), job.dllPath);
  let hit;
  target.compileAsync('p', (_, dll) => { hit = dll; });
  assert.equal(hit, job.dllPath);
  assert.equal(children.length, 1);
});

test('one cold process, independent subscriptions, cancellation and retry', t => {
  const { children } = mockCompiler(t);
  const done = [];
  const jobs = Array.from({ length: 16 }, (_, i) => target.compileAsync('p', err => done.push(err ?? i)));
  jobs[0].cancel();
  jobs[0].cancel();
  target.compileAsync('q', err => done.push(err.code));
  target.compileAsync('r', () => assert.fail()).cancel();
  assert.equal(children.length, 1);
  assert.deepEqual(target.compileStats(), { active: 1, pending: 1 });
  assert.ok(!children[0].killed);
  children[0].close();
  assert.deepEqual(done, Array.from({ length: 15 }, (_, i) => i + 1));
  children[1].close(1);
  assert.equal(done.at(-1), 'native-msvc-compile-failed');
  target.compileAsync('q', () => assert.fail()).cancel();
  assert.equal(children[2].killed, true);
  target.compileAsync('q', err => done.push(err ?? 'retry'));
  assert.equal(children.length, 3);
  children[2].close();
  assert.equal(children.length, 4);
  assert.notEqual(children[2].env.TD_DLL, children[3].env.TD_DLL);
  children[3].close();
  assert.equal(done.at(-1), 'retry');
  assert.deepEqual(target.compileStats(), { active: 0, pending: 0 });
});

test('sixteen identical implicit systems advance on JS while one compiler runs', t => {
  const { children } = mockCompiler(t);
  process.env.THREEDOG_NATIVE_COLLECT = '0';
  const w = createWorld({ capacity: 2048, autoGpu: false });
  w.define.component('P', { x: 'f32' });
  for (let i = 0; i < w.capacity; i++) w.spawn({ P: {} });
  for (let i = 0; i < 16; ++i) w.system('move' + i, { writes: ['P'] }, p => { p.x += 1; });
  assert.equal(w.step(), undefined);
  assert.equal(w.columns.P.x[0], 16);
  assert.equal(children.length, 1);
  assert.deepEqual(target.compileStats(), { active: 1, pending: 0 });
  assert.deepEqual(dataCompileStats(), { active: 1, pending: 0 });
  w.dispose();
  assert.equal(children[0].killed, true);
  assert.deepEqual(dataCompileStats(), { active: 1, pending: 0 });
  children[0].close(1);
  assert.deepEqual(dataCompileStats(), { active: 0, pending: 0 });
  assert.deepEqual(target.compileStats(), { active: 0, pending: 0 });
});
