import assert from 'node:assert/strict';
import test from 'node:test';
import { Events } from '../core/base/Events.js';
import { Input } from '../core/input/Input.js';
import { bindKeyboard, register } from '../core/input/inputKeyboard.js';
import { bindPointer } from '../core/input/inputPointer.js';

function fixture(t, devices = (i, _, signal) => register(i, signal), canvas = {}) {
  const bindings = new Map(), abort = new AbortController(), pads = [];
  const base = { value: (id, fallback) => bindings.get(id) ?? fallback, size: () => 0 };
  const mod = { define: () => ({ point: base }), get: () => ({ value: () => 0.1, size: () => 0 }) };
  const engine = { signal: abort.signal, events: new Events(), mod, time: { frozen: false }, _runtime: { release() {} } };
  t.after(() => abort.abort());
  const input = new Input(engine, canvas, { devices, pads: () => pads });
  return { input, bindings, pads, engine };
}

test('simulate releases its original binding and never takes a physical hold', t => {
  const { input, bindings } = fixture(t);
  input.simulate('moveForward');
  input._keyDown('KeyI', 'keyboard');
  bindings.set('moveForward', ['KeyI']);
  input.simulate('moveForward', false);
  assert.deepEqual([...input.keys], ['KeyI']);
  input.simulate('moveForward');
  input.simulate('moveForward', false);
  assert.equal(input.down('moveForward'), true);
});

test('a physical key takes over a simulated press without a second edge', t => {
  const { input } = fixture(t);
  input.simulate('moveForward');
  input.beginFixed();
  assert.equal(input.pressed('moveForward'), true);
  input.endFixed();
  input._keyDown('KeyW', 'keyboard');
  input.simulate('moveForward', false);
  input.beginFixed();
  assert.ok(input.down('moveForward'));
  assert.equal(input.pressed('moveForward') || input.released('moveForward'), false);
  input.endFixed();
  input._keyUp('KeyW');
  input.beginFixed();
  assert.ok(input.released('moveForward'));
});

test('an invalid action cannot release an unrelated scripted key', t => {
  const { input } = fixture(t);
  const release = input._scriptPress('KeyW');
  assert.throws(() => input.simulate(null, false), { code: 'unknown-name' });
  assert.ok(input.down('moveForward'));
  release();
});

test('blur drops ownership even when a context muted the scripted key', t => {
  const { input, engine } = fixture(t);
  const release = input._scriptPress('KeyW');
  const layer = input.pushOwn('dialog');
  input.beginFixed(); input.endFixed();
  engine.events.emit('page:blur');
  layer.remove();
  input.beginFixed(); input.endFixed();
  const newer = input._scriptPress('KeyW');
  assert.ok(newer);
  release();
  assert.ok(input.down('moveForward'));
  newer();
  assert.equal(input.down('moveForward'), false);
});

test('a connected idle pad cannot end a scripted hold and physical takeover controls release', t => {
  const { input, pads } = fixture(t);
  const button = { pressed: false };
  pads.push({ connected: true, axes: [], buttons: [button] });
  const release = input._scriptPress('PadA');
  input.poll(0);
  assert.ok(input.down('confirm'));
  button.pressed = true;
  input.poll(0);
  release();
  assert.ok(input.down('confirm'));
  assert.equal(input.lastDevice, 'pad');
  button.pressed = false;
  input.poll(0);
  assert.equal(input.down('confirm'), false);
});

test('a smaller replacement pad releases missing buttons and analog axes', t => {
  const { input, pads, bindings } = fixture(t);
  bindings.set('confirm', ['PadRT']);
  pads.push({ connected: true, axes: [], buttons: Array.from({ length: 8 }, () => ({ pressed: true })) });
  input.poll(0);
  assert.equal(input.value('confirm'), 1);
  pads[0] = { connected: true, axes: [], buttons: [{ pressed: false }] };
  input.poll(0);
  assert.equal(input.down('confirm'), false);
  assert.equal(input.value('confirm'), 0);
});

test('a half-pulled trigger cannot cross a context before returning to the dead zone', t => {
  const { input, pads, bindings } = fixture(t);
  bindings.set('confirm', ['PadRT']);
  const buttons = Array.from({ length: 8 }, () => ({ pressed: false, value: 0.3 }));
  pads.push({ connected: true, axes: [], buttons });
  input.poll(0);
  assert.ok(input.value('confirm') > 0);
  const h = input.pushOwn('menu');
  input.beginFixed(); input.endFixed();
  h.remove();
  input.beginFixed(); input.endFixed();
  assert.equal(input.value('confirm'), 0);
  buttons[7].value = 0; input.poll(0);
  buttons[7].value = 1; input.poll(0);
  assert.equal(input.value('confirm'), 1);
});

function browser(t) {
  const page = new EventTarget(), doc = new EventTarget(), locks = [];
  const temp = (key, value) => {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else delete globalThis[key]; });
  };
  temp('addEventListener', page.addEventListener.bind(page));
  temp('document', doc);
  temp('navigator', { keyboard: { lock: () => locks.push('lock'), unlock: () => locks.push('unlock') } });
  return { doc, locks };
}

test('an inactive browser engine cannot unlock the active keyboard', t => {
  const { doc, locks } = browser(t);
  fixture(t, bindKeyboard);
  const other = fixture(t, bindKeyboard);
  doc.fullscreenElement = {};
  doc.dispatchEvent(new Event('fullscreenchange'));
  other.engine.events.emit('input:rebind');
  assert.deepEqual(locks, ['lock']);
});

test('unrelated browser mouse chords leave the simulated button alone', t => {
  browser(t);
  const canvas = Object.assign(new EventTarget(), { style: {}, clientLeft: 0, clientTop: 0, focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) });
  const { input } = fixture(t, bindPointer, canvas);
  const release = input._scriptPress('Mouse0');
  const fire = type => canvas.dispatchEvent(Object.assign(new Event(type), { pointerType: 'mouse', pointerId: 1, button: 2, clientX: 0, clientY: 0, buttons: type === 'pointerup' ? 0 : 2 }));
  fire('pointerdown'); fire('pointerup');
  assert.ok(input.keys.has('Mouse0'));
  release();
  assert.equal(input.keys.size, 0);
});
