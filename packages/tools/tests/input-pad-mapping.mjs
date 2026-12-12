// A gamepad whose mapping is not 'standard' is named once (event, describe().input.nonStandardPads) instead of silently reading its buttons as the standard layout;
// a standard pad (and native's SDL pad) is not flagged.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

const imp = f => import(pathToFileURL(join(ENGINE, f)).href);
const { Input } = await imp('core/input/Input.js');
const { Stacks } = await imp('core/ops/stacks.js');
const { register } = await imp('core/input/inputKeyboard.js');
const { sdlDevices } = await import(pathToFileURL(join(ENGINE, '..', 'native', 'src', 'input.js')).href);

export const name = 'input gamepad mapping: a non-standard pad is reported once (event + describe().input), standard and SDL pads are not';

export async function run({ check }) {
  const ac = new AbortController(), events = [];
  const engine = { mod: new Stacks({}), events: { on: () => ({ remove() {} }), emit: (n, d) => events.push([n, d]) }, signal: ac.signal, saves: { define() {} }, session: { adopt: () => false }, i18n: { has: () => false, t: k => k }, width: 100, height: 100 };
  const gp = { connected: true, id: 'Generic USB Joystick', mapping: '', buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })), axes: [0, 0, 0, 0] };
  const input = new Input(engine, null, { devices: (i, _c, s) => register(i, s), pads: () => [gp] });
  check('no pad polled yet: nothing flagged', input.describe().nonStandardPads.length === 0);
  input.poll(1 / 60); input.poll(1 / 60);
  const d = input.describe().nonStandardPads;
  check('mapping "" is listed in describe().input with its id', d.length === 1 && d[0].id === 'Generic USB Joystick' && d[0].mapping === '', JSON.stringify(d));
  check('the event input:padMapping came once, not per poll', events.filter(e => e[0] === 'input:padMapping').length === 1, JSON.stringify(events));
  ac.abort();

  const ac2 = new AbortController(), ev2 = [];
  const e2 = { ...engine, mod: new Stacks({}), signal: ac2.signal, events: { on: () => ({ remove() {} }), emit: (n, x) => ev2.push([n, x]) } };
  const std = { ...gp, mapping: 'standard' };
  const i2 = new Input(e2, null, { devices: (i, _c, s) => register(i, s), pads: () => [std] });
  i2.poll(1 / 60);
  check('mapping "standard" is not flagged', i2.describe().nonStandardPads.length === 0 && ev2.length === 0);
  ac2.abort();

  const ac3 = new AbortController(), ev3 = [];
  const e3 = { ...engine, mod: new Stacks({}), signal: ac3.signal, events: { on: () => ({ remove() {} }), emit: (n, x) => ev3.push([n, x]) } };
  const sdl = sdlDevices(e3);
  const i3 = new Input(e3, null, { devices: (i, _c, s) => sdl.attach(i, s), pads: () => sdl.pads() });
  sdl.handle({ type: 'padadded' }); i3.poll(1 / 60);
  check('native SDL pad is standard by construction: not flagged', i3.describe().nonStandardPads.length === 0 && ev3.length === 0);
  ac3.abort();
}
