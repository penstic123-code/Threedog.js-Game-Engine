// Keep the JS submission path in sync with nativeEnvEnabled() in addon/device.cpp.
import '../src/register.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';

// A source-only checkout can exercise the JS gate table without a D3D12 build.
// An installed addon must load normally, including any errors from its dependencies.
const addon = new URL('../src/addon.js', import.meta.url).href;
const hooks = existsSync(new URL('../build/threedog_native.node', import.meta.url)) ? null : registerHooks({
  load(url, context, next) {
    if (url !== addon) return next(url, context);
    const source = `
      export * from './addonErrors.js';
      function unexpected() { throw Error('unexpected device call in JS gate test'); }
      export const native = { rgGates: unexpected, sceneCull: unexpected };
    `;
    return { shortCircuit: true, format: 'module', source };
  },
});
const [{ default: NativeBackend }, { default: NativeRenderer }, { native }] = await Promise.all([
  import('../src/NativeBackend.js'), import('../src/NativeRenderer.js'), import('../src/addon.js'),
]).finally(() => hooks?.deregister());

// Exercise the real ownership transitions without creating a D3D12 device.
test('an empty renderer clears the previous gate table and hands it back on the next draw', async t => {
  const a = new NativeRenderer(), b = new NativeRenderer();
  t.after(async () => { await b.dispose(); await a.dispose(); });
  const tables = [];
  t.mock.method(native, 'rgGates', (gates, subs) => tables.push([gates.length, ...subs]));
  const texture = {};
  a.backend.get(texture).id = 12;
  a.frame.standIn(texture, 'white');
  a.frame.update();
  b.frame.update();
  b.frame.update();
  a.frame.update();
  await b.dispose();
  assert.deepEqual(tables, [[0, 12, 'white'], [0], [0, 12, 'white']]);
  await a.dispose();
  assert.deepEqual(tables.at(-1), [0]);
});

test('disposing a renderer restores both inherited and own updateBefore hooks', async t => {
  const r = new NativeRenderer();
  t.after(() => r.dispose());
  t.mock.method(native, 'rgGates', () => {});
  const proto = { updateBeforeType: 'frame', updateBefore() {} };
  const own = { ...proto }, inherited = Object.create(proto);
  for (const node of [own, inherited]) r.frame.gate(node, false, { standIn: null, outputs: [{}] });
  r.frame.update();
  for (const node of [own, inherited]) assert.notEqual(node.updateBefore, proto.updateBefore);
  await r.dispose();
  for (const node of [own, inherited]) assert.equal(node.updateBefore, proto.updateBefore);
  assert.equal(Object.hasOwn(own, 'updateBefore'), true);
  assert.equal(Object.hasOwn(inherited, 'updateBefore'), false);
});

test('debug and DRED flags respect explicit zero without disabling clobber mode', t => {
  const set = (key, value) => { if (value == null) delete process.env[key]; else process.env[key] = value; };
  for (const key of ['THREEDOG_NATIVE_DEBUG', 'THREEDOG_NATIVE_DRED']) {
    const value = process.env[key];
    t.after(() => set(key, value));
  }
  for (const [debug, dred, step, markers] of [
    [undefined, undefined, false, false], ['0', '0', false, false], ['0', '1', false, true],
    ['1', '0', true, true], ['clobber', '', true, true],
  ]) {
    set('THREEDOG_NATIVE_DEBUG', debug);
    set('THREEDOG_NATIVE_DRED', dred);
    const backend = new NativeBackend();
    assert.deepEqual([backend._stream.step, backend._markers], [step, markers], JSON.stringify({ debug, dred }));
  }
});
