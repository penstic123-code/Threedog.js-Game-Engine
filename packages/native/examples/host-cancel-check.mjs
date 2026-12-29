// Real file and worker_threads checks without the GPU addon.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import '../src/register.js';

const addon = new URL('../src/addon.js', import.meta.url).href;
const hooks = registerHooks({ resolve(spec, ctx, next) {
  if (spec.endsWith('/addon.js') && new URL(spec, ctx.parentURL).href === addon)
    return { shortCircuit: true, url: 'data:text/javascript,export const native={},isDeviceLost=()=>false' };
  return next(spec, ctx);
} });
const { createNativeHost, WebWorkerShim } = await import('../src/nativeHost.js').finally(() => hooks.deregister());

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), '3dog-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('local asset reads reject cancellation before or during the read, preserving its reason', async t => {
  const dir = temp(t);
  const host = createNativeHost({ headless: true, devRoot: dir, gameName: 'test', saveDir: dir });
  writeFileSync(join(dir, 'scene.json'), '{}');
  const ac = new AbortController();
  const pending = host.fetch('scene.json', { signal: ac.signal });
  ac.abort(new Error('scene retired'));
  await assert.rejects(pending, e => e === ac.signal.reason);
  await assert.rejects(host.fetch('missing', { signal: ac.signal }), e => e === ac.signal.reason);
  assert.equal(await (await host.fetch('scene.json')).text(), '{}');
  assert.equal((await host.fetch('missing')).status, 404);
});

test('worker and parent dispatch skip removed listeners and defer new listeners', async t => {
  const module = join(temp(t), 'lane.mjs');
  writeFileSync(module, `
    const ac = new AbortController();
    const calls = [];
    addEventListener('message', () => {
      ac.abort();
      addEventListener('message', () => calls.push('new'));
    }, { once: true });
    addEventListener('message', () => calls.push('aborted'), { signal: ac.signal });
    addEventListener('message', () => queueMicrotask(() => postMessage(calls)));
    postMessage('ready');
  `);
  const worker = new WebWorkerShim(pathToFileURL(module));
  t.after(() => worker.terminate());
  const calls = [], replies = [], done = Promise.withResolvers();
  worker.onerror = e => done.reject(e.error);
  const ready = Promise.withResolvers();
  worker.addEventListener('message', () => ready.resolve(), { once: true });
  await Promise.race([ready.promise, done.promise]);
  const removed = () => calls.push('removed');
  worker.addEventListener('message', () => {
    worker.removeEventListener('message', removed);
    worker.addEventListener('message', () => calls.push('new'));
  }, { once: true });
  worker.addEventListener('message', removed);
  worker.addEventListener('message', e => {
    replies.push(e.data);
    if (replies.length === 2) done.resolve();
  });
  worker.postMessage(1);
  worker.postMessage(2);
  await done.promise;
  assert.deepEqual({ calls, replies }, { calls: ['new'], replies: [[], ['new']] });
});

test('a queued message reaches every listener installed together at worker startup', async t => {
  const module = join(temp(t), 'early.mjs');
  writeFileSync(module, `
    import { parentPort } from 'node:worker_threads';
    // Install the web listeners only after the shim has queued a message.
    postMessage('ready');
    await new Promise(resolve => parentPort.once('message', resolve));
    const calls = [];
    addEventListener('message', () => calls.push('first'));
    addEventListener('message', () => calls.push('second'));
    setImmediate(() => postMessage(calls));
  `);
  const worker = new WebWorkerShim(pathToFileURL(module));
  t.after(() => worker.terminate());
  const done = Promise.withResolvers();
  worker.onerror = e => done.reject(e.error);
  worker.onmessage = e => e.data === 'ready' ? worker.postMessage(1) : done.resolve(e.data);
  assert.deepEqual(await done.promise, ['first', 'second']);
});
