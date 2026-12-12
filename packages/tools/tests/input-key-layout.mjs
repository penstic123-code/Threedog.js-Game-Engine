// Key hints show the letter printed on the player's keys: a binding stores the code (KeyW = the key under the left ring finger), the label asks the layout.
// AZERTY: KeyW is "Z". The browser's table is navigator.keyboard.getLayoutMap (fallback: the e.key of presses), native's is SDL's keymap; both fill input.layout, which keyLabel reads.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

const imp = f => import(pathToFileURL(join(ENGINE, f)).href);
const { Input } = await imp('core/input/Input.js');
const { Stacks } = await imp('core/ops/stacks.js');
const { bindLayout } = await imp('core/input/inputKeyboard.js');
const { sdlDevices, addonKeyLayout } = await import(pathToFileURL(join(ENGINE, '..', 'native', 'src', 'input.js')).href);

export const name = 'input key labels: the letter on the player\'s layout (AZERTY KeyW is Z), browser getLayoutMap / e.key fallback and native SDL keymap';

function mk(devices) {
  const ac = new AbortController();
  const engine = { mod: new Stacks({}), events: { on: () => ({ remove() {} }), emit() {} }, signal: ac.signal, saves: { define() {} }, session: { adopt: () => false },
    i18n: { has: () => false, t: k => k }, width: 100, height: 100 };
  const input = new Input(engine, null, { devices: devices ?? (() => {}) });
  input.bind({ jump: ['KeyW'], left: ['KeyA'], fire: ['Space'] });
  return { input, ac };
}

export async function run({ check }) {
  // the printable-key list is the JS one: native hands over every key with a character, set() keeps the printable ones (IntlBackslash, the ISO key beside Left Shift, included)
  {
    const input = mk().input;
    input.layout.set([['KeyW', 'z'], ['IntlBackslash', '<'], ['Enter', 'x'], ['F5', 'y']]);
    check('layout.set keeps printable keys incl. IntlBackslash, drops Enter / F5', input.layout.name('IntlBackslash') === '<' && input.layout.name('KeyW') === 'Z' && !input.layout.name('Enter') && !input.layout.name('F5'));
  }
  // an addon built before keyLayout existed: an empty table (QWERTY hints), no TypeError
  {
    const old = addonKeyLayout({});
    let t; try { t = old(); } catch (e) { t = e; }
    check('old addon without keyLayout: empty table, no throw', t && !(t instanceof Error) && Object.keys(t).length === 0, String(t));
    check('addon with keyLayout: its table', addonKeyLayout({ keyLayout: () => ({ KeyW: 'Z' }) })().KeyW === 'Z');
  }
  // a layout table that arrives after the first render must reach the hints: one input:rebind per change, and a prompt that re-reads on it shows Z
  {
    const fired = [], subs = [];
    const engine = { mod: new Stacks({}), events: { on: (n, f) => { subs.push([n, f]); return { remove() {} }; }, emit: n => { fired.push(n); for (const [m, f] of subs) if (m === n) f(); } },
      signal: new AbortController().signal, saves: { define() {} }, session: { adopt: () => false }, i18n: { has: () => false, t: k => k }, width: 100, height: 100 };
    const input = new Input(engine, null, { devices: () => {} });
    input.bind({ jump: ['KeyW'] });
    let prompt = input.label('jump');   // what a hint shows now
    engine.events.on('input:rebind', () => { prompt = input.label('jump'); });
    check('prompt starts QWERTY', prompt === 'W', prompt);
    input.layout.set([['KeyW', 'z']]);
    check('layout table arrives: prompt turns Z, one input:rebind', prompt === 'Z' && fired.filter(n => n === 'input:rebind').length === 1, prompt + fired);
    input.layout.set([['KeyW', 'z']]);
    check('same table again: no event', fired.length === 1, fired.length);
    input.layout.note('KeyA', 'q');
    check('a noted key whose character is new: one event', fired.length === 2, fired.length);
    input.layout.note('KeyA', 'q');
    check('the same note again: no event', fired.length === 2, fired.length);
  }

  // no layout told: the code's own letter (QWERTY), fixed names stay
  const plain = mk();
  check('no layout known: KeyW reads W, Space reads Space', plain.input.label('jump') === 'W' && plain.input.label('fire') === 'Space', plain.input.label('jump'));

  // native: SDL's keymap, read when the device layer attaches and again on a keymap-changed event
  let table = { KeyW: 'Z', KeyA: 'Q', KeyZ: 'W' };
  const ac = new AbortController();
  const engine = { mod: new Stacks({}), events: { on: () => ({ remove() {} }), emit() {} }, signal: ac.signal, saves: { define() {} }, session: { adopt: () => false }, i18n: { has: () => false, t: k => k },
    width: 100, height: 100, keyLayout: () => table };
  const dev = sdlDevices(engine);   // the Input calls devices() in its constructor: the device layer exists first
  const input = new Input(engine, null, { devices: (inp, _c, signal) => dev.attach(inp, signal) });
  input.bind({ jump: ['KeyW'], left: ['KeyA'] });
  check('native AZERTY: KeyW shows Z, KeyA shows Q', input.label('jump') === 'Z' && input.label('left') === 'Q', input.label('jump') + input.label('left'));
  table = { KeyW: 'W', KeyA: 'A' }; dev.handle({ type: 'keymap' });
  check('native: a layout change (keymap event) refreshes the hints', input.label('jump') === 'W', input.label('jump'));
  ac.abort();

  // browser: getLayoutMap
  const handlers = {};
  globalThis.addEventListener = (t, f) => { handlers[t] = f; };
  const kbd = { getLayoutMap: async () => new Map([['KeyW', 'z'], ['KeyA', 'q'], ['Digit1', '&']]), addEventListener() {} };
  Object.defineProperty(globalThis, 'navigator', { value: { keyboard: kbd }, configurable: true });
  const b = mk(); bindLayout(b.input, b.ac.signal);
  await new Promise(r => setTimeout(r, 0));
  check('browser getLayoutMap AZERTY: KeyW shows Z', b.input.label('jump') === 'Z' && b.input.label('left') === 'Q', b.input.label('jump'));

  // browser without a layout map: the e.key of bare presses; a Shift press says nothing about the key
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
  const f = mk(); bindLayout(f.input, f.ac.signal);
  handlers.keydown({ code: 'KeyW', key: 'Z', shiftKey: true });
  check('fallback: a shifted press is ignored', f.input.label('jump') === 'W', f.input.label('jump'));
  handlers.keydown({ code: 'KeyW', key: 'z' });
  check('fallback: a bare press names the key', f.input.label('jump') === 'Z', f.input.label('jump'));
  handlers.keydown({ code: 'Space', key: ' ' });
  check('fallback: Space keeps its fixed name', f.input.label('fire') === 'Space', f.input.label('fire'));
}
