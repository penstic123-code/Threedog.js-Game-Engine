// Exercise the Native bridge and the real input/focus owners with an in-memory transport.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import { Input } from '../../engine/core/input/Input.js';
import { initContexts, settledStack } from '../../engine/core/input/inputContext.js';
import { createWindow } from '../../engine/ui/browserUI.js';
import { uiFocus } from '../../engine/ui/Focus.js';

const hooks = registerHooks({ resolve(spec, ctx, next) {
  if (spec === './addon.js' && ctx.parentURL?.endsWith('/ui.js'))
    return { shortCircuit: true, url: 'data:text/javascript,export const native={}' };
  return next(spec, ctx);
} });
const { createNativeUIHost } = await import('../src/uiBridge.js').finally(() => hooks.deregister());

function fixture(t) {
  const events = new EventEmitter(), messages = [], scope = new Set();
  const ui = createNativeUIHost({ headless: true, getSize: () => ({ width: 100, height: 100 }) });
  const engine = {
    host: { ui }, i18n: {}, onFrame: () => ({ remove() {} }), page: { releaseLock() {} },
    _runtime: { adopt(h) { scope.add(h); return true; }, release(h) { scope.delete(h); } },
    events: { emit: events.emit.bind(events), on(k, fn) { events.on(k, fn); return { remove: () => events.off(k, fn) }; } },
  };
  engine.input = Object.assign(Object.create(Input.prototype), { engine });
  initContexts(engine.input);
  engine.ui = ui.create(engine);
  const overlay = engine.ui._overlay;
  overlay.load = () => { overlay._booted = true; };
  overlay.send = msg => messages.push(msg);
  overlay._transport = { destroyWebView() {} };
  t.after(() => engine.ui._dispose());
  const make = opts => createWindow(engine, { id: 'shop', data: () => ({ buy() {} }), ...opts });
  return { engine, events, make, scope, messages };
}

test('a Native window can close and reopen with exactly one session owner', t => {
  const { engine, make, scope } = fixture(t);
  const win = make();
  for (let i = 0; i < 2; i++) {
    win.toggle(true);
    win.refresh();
    assert.equal(scope.size, 1);
    assert.deepEqual(settledStack(engine.input).map(x => x.name), ['walk', 'win-shop']);
    assert.equal(engine.ui._fnCount(), 1);
    win.toggle(false);
    assert.equal(scope.size, 0);
    assert.deepEqual(settledStack(engine.input).map(x => x.name), ['walk']);
    assert.equal(engine.ui._fnCount(), 0);
  }
  win.remove();
  assert.deepEqual(uiFocus(engine).list(), []);
});

test('a Native window removed while releasing pointer lock leaves no focus', t => {
  const { engine, make, scope } = fixture(t);
  const win = make();
  engine.page.releaseLock = () => win.remove();
  win.toggle(true);
  assert.equal(win.open, false);
  assert.deepEqual(uiFocus(engine).list(), []);
  assert.deepEqual(settledStack(engine.input).map(x => x.name), ['walk']);
  assert.equal(scope.size, 0);
});

test('a failed Native mouse unlock releases focus and a retry opens exactly once', t => {
  const { engine, make, scope } = fixture(t);
  const win = make();
  engine.page.releaseLock = () => { throw new Error('unlock failed'); };
  assert.throws(() => win.toggle(true), /unlock failed/);
  assert.equal(win.open, false);
  assert.deepEqual(uiFocus(engine).list(), []);
  assert.deepEqual(settledStack(engine.input).map(x => x.name), ['walk']);
  assert.equal(scope.size, 0);
  engine.page.releaseLock = () => {};
  win.toggle(true);
  assert.deepEqual(uiFocus(engine).list(), ['win-shop']);
  win.remove();
  assert.deepEqual(uiFocus(engine).list(), []);
});

test('Native window removal cannot reclaim focus, input or callbacks from ui:close', t => {
  const { engine, events, make, scope, messages } = fixture(t);
  const win = make();
  win.toggle(true);
  assert.equal(uiFocus(engine).top, 'win-shop');
  assert.equal(engine.ui._fnCount(), 1);
  events.on('ui:close', () => win.toggle(true));
  win.remove();
  assert.equal(win.open, false);
  win.toggle(true);
  win.remove();
  assert.deepEqual(settledStack(engine.input).map(x => x.name), ['walk']);
  assert.deepEqual(uiFocus(engine).list(), []);
  assert.equal(scope.size, 0);
  assert.equal(engine.ui._fnCount(), 0);
  assert.equal(events.listenerCount('input:rebind'), 0);
  assert.deepEqual(messages.filter(m => m.type.startsWith('win:')).map(m => m.type), ['win:show', 'win:hide', 'win:dispose']);
});

test('a Native close listener may replace the window with the same id', t => {
  const { engine, events, make, messages } = fixture(t);
  const old = make();
  old.toggle();
  let next;
  events.once('ui:close', () => { next = make(); next.toggle(true); });
  old.remove();
  assert.equal(next.open, true);
  assert.equal(messages.at(-1).type, 'win:show');
  assert.equal(engine.ui._fnCount(), 1);
  assert.deepEqual(uiFocus(engine).list(), ['win-shop']);
  next.remove();
  assert.equal(engine.ui._fnCount(), 0);
});

for (const phase of ['data', 'render', 'title']) test('removal from ' + phase + ' cancels the in-flight Native window refresh', t => {
  const { engine, make, messages, scope } = fixture(t);
  const win = make({ [phase]: () => { win.remove(); return phase === 'data' ? { fn() {} } : ''; } });
  win.toggle(true);
  assert.equal(win.open, false);
  assert.equal(engine.ui._fnCount(), 0);
  assert.equal(messages.at(-1).type, 'win:dispose');
  assert.equal(scope.size, 0);
  assert.deepEqual(uiFocus(engine).list(), []);
});
