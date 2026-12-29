import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { Events } from '../core/base/events.js';
import { blockers, initContexts, pushContext, settledStack } from '../core/input/inputContext.js';
import { uiFocus } from '../ui/Focus.js';
import { createWindow, makeBrowserWindow } from '../ui/browserUI.js';

// No browser or GPU. Exercise the actual browser window, focus stack, input queue, event bus and session wrapper.
function fixture(t) {
  const before = globalThis.document;
  class Element extends EventTarget {
    dataset = {};
    remove() { this.detached = true; }
    set innerHTML(value) { this.html = value; this.close = value.includes('threedog-close') ? {} : null; }
    querySelector(selector) { if (selector === '.threedog-close') return this.close; }
  }
  globalThis.document = {
    head: { querySelector() {}, insertBefore() {} },
    createElement: () => new Element(),
  };
  t.after(() => { if (before) globalThis.document = before; else delete globalThis.document; });
  const scopes = new Set();
  const engine = {
    events: new Events(), onFrame() {}, page: { releaseLock() {} }, i18n: { t: key => key },
    host: { ui: { createWindow: makeBrowserWindow } },
    ui: { templates: {}, root: { appendChild() {} }, cursor: { forget() {} } },
    input: { actions: new Map([['move', {}]]), keysOf: () => ['KeyW'], pushOwn(id) { return pushContext(this, id); } },
    _runtime: { adopt(h) { scopes.add(h); return true; }, release: h => scopes.delete(h) },
  };
  const input = engine.input;
  input.engine = engine;
  initContexts(input);
  const held = () => blockers(input, 'move', settledStack(input));
  const window = (id, opts = {}) => createWindow(engine, { id, title: () => id, closable: false, render: () => '', onAction() {}, ...opts });
  return { held, scopes, events: engine.events, focus: uiFocus(engine), page: engine.page, window };
}

for (const action of ['remove', 'reopen', 'throw']) {
  test(`browser window owns its focus before pointer unlock can ${action}`, t => {
    const { page, held, scopes, events, focus, window } = fixture(t);
    let opens = 0, renders = 0;
    const panel = window('panel', { render() { renders++; return ''; } });
    events.on('ui:open', () => opens++);
    page.releaseLock = () => {
      page.releaseLock = () => {};
      if (action === 'throw') throw new Error('unlock failed');
      if (action === 'remove') return panel.remove();
      panel.toggle(false);
      panel.toggle(true);
    };
    if (action === 'throw') assert.throws(() => panel.toggle(true), /unlock failed/);
    else panel.toggle(true);
    const reopened = action === 'reopen';
    assert.equal(panel.open, reopened);
    assert.equal(opens, Number(reopened));
    assert.equal(renders, Number(reopened));
    assert.equal(scopes.size, Number(reopened));
    assert.deepEqual(focus.list(), reopened ? ['win-panel'] : []);
    assert.deepEqual(held(), reopened ? ['win-panel'] : []);
    panel.remove();
    assert.deepEqual(focus.list(), []);
    assert.deepEqual(held(), []);
    assert.equal(scopes.size, 0);
  });
}

test('browser window removal cannot reopen a detached window during ui:close', t => {
  const { held, scopes, events, focus, window } = fixture(t);
  const base = window('base'), panel = window('panel');
  base.toggle(true);
  panel.toggle(true);
  events.on('ui:close', id => { if (id === 'panel') panel.toggle(true); });
  panel.remove();
  assert.equal(panel.el.detached, true);
  assert.equal(panel.open, false);
  assert.deepEqual(focus.list(), ['win-base']);
  assert.deepEqual(held(), ['win-base']);
  assert.equal(scopes.size, 1);
  base.remove();
  assert.deepEqual(held(), []);
  assert.equal(scopes.size, 0);
});

test('browser window allows reopening after close, but removal releases actions and makes stale handles inert', t => {
  const { held, scopes, focus, window } = fixture(t);
  const panel = window('panel');
  panel.toggle(true);
  panel.toggle(false);
  panel.toggle();
  assert.equal(panel.open, true);
  assert.equal(getEventListeners(panel.el, 'click').length, 1);
  panel.remove();
  panel.remove();
  assert.equal(getEventListeners(panel.el, 'click').length, 0);
  panel.toggle(true);
  assert.equal(panel.open, false);
  panel.toggle();
  assert.equal(panel.open, false);
  assert.deepEqual(held(), []);
  assert.equal(scopes.size, 0);
  assert.deepEqual(focus.list(), []);
});

test('browser refresh and removal detach old close buttons without silencing the active one', t => {
  const { window } = fixture(t);
  const panel = window('panel', { closable: true });
  panel.toggle(true);
  const stale = panel.el.close;
  panel.refresh();
  stale.onclick?.();
  assert.equal(panel.open, true);
  panel.el.close.onclick();
  assert.equal(panel.open, false);
  panel.toggle(true);
  const last = panel.el.close;
  panel.remove();
  assert.equal(last.onclick, null);
});

test('a render callback that replaces the open view keeps the replacement and one focus owner', t => {
  const { held, scopes, focus, window } = fixture(t);
  let replace = true;
  const panel = window('panel', { render() {
    if (!replace) return 'replacement';
    replace = false;
    panel.toggle(false);
    panel.toggle(true);
    return 'previous';
  } });
  panel.toggle(true);
  assert.match(panel.el.html, /replacement$/);
  assert.deepEqual(held(), ['win-panel']);
  assert.equal(scopes.size, 1);
  assert.deepEqual(focus.list(), ['win-panel']);
  panel.remove();
});
