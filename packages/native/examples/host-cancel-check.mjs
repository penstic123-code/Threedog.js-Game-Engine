// Real file and worker_threads checks without the GPU addon.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import '../src/register.js';
import { Threads } from '../../engine/core/threads/Threads.js';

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

for (const code of [0, 7]) test('unexpected worker exit ' + code + ' frees its slot and retries without a watchdog', async t => {
  const dir = temp(t), dead = join(dir, 'dead.mjs'), echo = join(dir, 'echo.mjs');
  writeFileSync(dead, 'process.exit(' + code + ');');
  writeFileSync(echo, 'onmessage = ({data}) => postMessage(data);');
  const pool = new Threads(1);
  t.after(() => pool.dispose());
  const workers = [];
  const lane = pool.lane({ name: 'exit', timeout: 0, local: () => () => assert.fail('unexpected local fallback'),
    create() {
      const w = new WebWorkerShim(pathToFileURL(workers.length ? echo : dead));
      workers.push(w);
      return w;
    } });
  const result = lane.run(12);
  await new Promise(resolve => workers[0]._w.once('exit', resolve));
  assert.equal(lane.restarts, 1);
  assert.equal(await result, 12);
  assert.equal(await lane.run(13), 13);
  assert.equal(workers.length, 2);
  assert.equal(pool.used, 1);
  assert.equal(lane.open, 0);
});

test('a transferred task is rejected on exit and active termination emits no second failure', async t => {
  const dir = temp(t), dead = join(dir, 'dead.mjs');
  writeFileSync(dead, 'process.exit(1);');
  const pool = new Threads(1);
  t.after(() => pool.dispose());
  let worker;
  const lane = pool.lane({ name: 'transfer', timeout: 0, local: () => () => assert.fail(),
    create: () => worker = new WebWorkerShim(pathToFileURL(dead)) });
  const buffer = new ArrayBuffer(8);
  const result = lane.run(buffer, [buffer]).catch(err => err.code);
  await new Promise(resolve => worker._w.once('exit', resolve));
  assert.equal(pool.used, 0);
  assert.equal(await result, 'threads-transfer');
  assert.equal(lane.restarts, 1);
  assert.equal(lane.open, 0);
});

test('a worker error followed by exit reports only once, and terminate is silent', async t => {
  const dir = temp(t), broken = join(dir, 'broken.mjs');
  writeFileSync(broken, 'throw Error("original worker error");');
  const messages = [];
  const w = new WebWorkerShim(pathToFileURL(broken));
  w.onerror = ev => messages.push(ev.message);
  await new Promise(resolve => w._w.once('exit', resolve));
  assert.deepEqual(messages, ['original worker error']);
  const stopped = new WebWorkerShim(pathToFileURL(broken));
  stopped.onerror = ev => messages.push(ev.message);
  await stopped.terminate();
  assert.equal(messages.length, 1);
});

test('repeated exits only retire the failing lane, preserving its callers and the other pool slot', async t => {
  const dir = temp(t), dead = join(dir, 'dead.mjs'), echo = join(dir, 'echo.mjs');
  writeFileSync(dead, 'process.exit(2);');
  writeFileSync(echo, `
    let held;
    onmessage = ({data}) => {
      if (data.data === 8) { held = data; return; }
      if (held) { postMessage(held); held = null; }
      postMessage(data);
    };
  `);
  const pool = new Threads('auto', 3);
  t.after(() => pool.dispose());
  const make = name => pool.lane({ name, timeout: 0, max: name === 'healthy' ? 1 : undefined,
    local: () => data => 'local-' + data,
    create: () => new WebWorkerShim(pathToFileURL(name === 'failed' ? dead : echo)) });
  const first = make('healthy'), failed = make('failed');
  assert.equal(await first.run(7), 7);
  const held = first.workers[0];
  const pending = first.run(8);
  const replies = await Promise.all([failed.run(1), failed.run(2)]);
  assert.deepEqual(replies, ['local-1', 'local-2']);
  assert.equal(failed.restarts, 3);
  assert.equal(failed.open, 0);
  assert.equal(failed.size, 0);
  assert.equal(pool.used, 1);
  assert.equal(first.workers[0], held);
  const other = make('new');
  assert.equal(await other.run(9), 9);
  assert.equal(pool.used, 2);
  assert.deepEqual(await Promise.all([pending, first.run(10)]), [8, 10]);
});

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
