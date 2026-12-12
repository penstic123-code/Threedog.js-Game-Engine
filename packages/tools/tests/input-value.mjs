// input.value(action): 0..1 for analog sources. A gamepad trigger reads its pull past the shared dead zone pad.triggerDeadzone (a held key reads 1), the most over the action's keys;
// fixed steps read a snapshot, contexts and seats work as for down(). Browser pads (Gamepad API: buttons[i].value) and native's (SDL axis) go through the same pollPad.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

const imp = f => import(pathToFileURL(join(ENGINE, f)).href);
const { Input } = await imp('core/input/Input.js');
const { Stacks } = await imp('core/ops/stacks.js');
const { register } = await imp('core/input/inputKeyboard.js');
const { sdlDevices } = await import(pathToFileURL(join(ENGINE, '..', 'native', 'src', 'input.js')).href);

export const name = 'input.value: trigger pull 0..1 past pad.triggerDeadzone, key = 1, max over sources; fixed snapshot, contexts, seats, native SDL triggers';

const near = (a, b) => Math.abs(a - b) < 1e-9;
const btn = n => Array.from({ length: n }, () => ({ pressed: false, value: 0 }));
const RT = 7;

function mk(pads, devices) {
  const ac = new AbortController();
  const engine = { mod: new Stacks({}), events: { on: () => ({ remove() {} }), emit() {} }, signal: ac.signal, saves: { define() {} }, session: { adopt: () => false }, i18n: { has: () => false, t: k => k }, width: 100, height: 100 };
  const input = new Input(engine, null, { devices: devices ?? ((inp, _c, signal) => register(inp, signal)), pads });
  input.bind({ accelerate: ['PadRT', 'KeyW'], brake: ['PadLT'] });
  return { input, engine, ac };
}
const fixedStep = (input, f) => { input.beginFixed(); try { f(); } finally { input.endFixed(); } };

export async function run({ check }) {
  // browser-shaped pad: the trigger has a value and the browser's own `pressed` (here: 0.5 pulled does not count as pressed for this pad)
  const gp = { connected: true, buttons: btn(16), axes: [0, 0, 0, 0] };
  const { input, engine, ac: ac0 } = mk(() => [gp]);
  const poll = () => input.poll(1 / 60);
  const pull = v => { gp.buttons[RT].value = v; gp.buttons[RT].pressed = v > 0.9; poll(); };

  pull(0.55);
  check('a half pulled trigger reads about 0.5 (past the 0.1 dead zone: (0.55 - 0.1) / 0.9)', near(input.value('accelerate'), 0.5), String(input.value('accelerate')));
  check('and it is a held key from half way whatever the browser\'s pressed says', input.down('accelerate'));
  pull(0.3);
  check('a light pull reads its value although it is not a held key', near(input.value('accelerate'), (0.3 - 0.1) / 0.9) && !input.down('accelerate'), String(input.value('accelerate')));
  pull(0.08);
  check('inside the dead zone it reads 0', input.value('accelerate') === 0);
  pull(1);
  check('full pull reads 1', input.value('accelerate') === 1);
  pull(0.4);
  engine.mod('pad.triggerDeadzone', { owner: 'test', set: 0 }); poll();
  check('pad.triggerDeadzone is a shared value read live: zone 0, pull 0.4 reads 0.4', near(input.value('accelerate'), 0.4), String(input.value('accelerate')));
  engine.mod.get('pad.triggerDeadzone').release('test');

  // a key and a trigger on one action: the most
  pull(0.3); input._keyDown('KeyW', 'keyboard');
  check('keyboard key (1) and trigger (0.22) on one action: 1', input.value('accelerate') === 1);
  input._keyUp('KeyW');

  // fixed step: the snapshot taken at its start, not the live pull
  pull(1);
  input.beginFixed(); input._inFixed = true;
  pull(0);
  check('inside a fixed step value() reads the step\'s snapshot (1), not the pull since (0)', input.value('accelerate') === 1);
  input.endFixed();
  check('in a frame it reads the latest pull (0)', input.value('accelerate') === 0);

  // contexts: a menu on top blocks it like down()
  pull(1);
  const menu = input.push('menu'); input.beginFixed(); fixedStep(input, () => {});
  check('an opaque context reads 0', input.value('accelerate') === 0, String(input.value('accelerate')));

  // a muted trigger stays muted until fully released: easing off from 1 to 0.3 (below the held threshold, past the dead zone) must not bring the reading back
  menu.remove(); input.beginFixed(); fixedStep(input, () => {});
  pull(0.3);
  check('muted trigger eased to 0.3 (below the held threshold, still pulled) still reads 0', input.value('accelerate') === 0, String(input.value('accelerate')));
  pull(0.7);
  check('and pulling again before a full release stays muted', input.value('accelerate') === 0, String(input.value('accelerate')));
  pull(0);
  pull(0.7);
  check('a full release unmutes: the next pull reads', input.value('accelerate') > 0.6, String(input.value('accelerate')));
  // the fixed-step snapshot walks the analog map without an iterator per step (a 144 Hz step loop would make one per step forever)
  {
    pull(0.6);
    const orig = Map.prototype[Symbol.iterator]; let iters = 0;
    Map.prototype[Symbol.iterator] = function () { iters++; return orig.call(this); };
    try { for (let i = 0; i < 10; i++) { input.beginFixed(); input.endFixed(); } } finally { Map.prototype[Symbol.iterator] = orig; }
    check('beginFixed copies analog without iterating the Map', iters === 0 && input._fx.analog.size === 1, `iterations ${iters}`);
  }
  // losing focus releases everything, a held trigger's pull included (the page:blur handler is the one that clears it)
  {
    ac0.abort();   // one input owns the pads at a time
    const ac2 = new AbortController(), on = {};
    const e2 = { mod: new Stacks({}), events: { on: (n, f) => { on[n] = f; return { remove() {} }; }, emit() {} }, signal: ac2.signal, saves: { define() {} }, session: { adopt: () => false }, i18n: { has: () => false, t: k => k }, width: 100, height: 100 };
    const g = { connected: true, buttons: btn(16), axes: [0, 0, 0, 0] };
    const i2 = new Input(e2, null, { devices: (inp, _c, sig) => register(inp, sig), pads: () => [g] });
    i2.bind({ accelerate: ['PadRT'] });
    g.buttons[RT].value = 1; i2.poll(1 / 60);
    const before = i2.value('accelerate');
    on['page:blur']();
    check('page:blur drops a held trigger pull', before === 1 && i2.value('accelerate') === 0 && i2.analog.size === 0, `${before} ${i2.value('accelerate')}`);
    ac2.abort();
  }
  ac0.abort();   // one input owns the pads at a time

  // seats: pad 1 belongs to a seat, its trigger reads in the seat only
  const gp1 = { connected: true, buttons: btn(16), axes: [0, 0, 0, 0] };
  const s = mk(() => [gp, gp1]);
  gp.buttons[RT].value = 0; gp.buttons[RT].pressed = false;   // pad 0 stays pulled-free: it is the engine's
  const seat = s.input.addSeat({ pad: 1 });
  gp1.buttons[RT].value = 0.55; s.input.poll(1 / 60);
  check('a seat reads its own pad\'s trigger, engine.input does not', near(seat.value('accelerate'), 0.5) && s.input.value('accelerate') === 0, `${seat.value('accelerate')} ${s.input.value('accelerate')}`);
  gp1.connected = false; s.input.poll(1 / 60);
  check('an unplugged seat pad reads 0', seat.value('accelerate') === 0);

  s.ac.abort();
  // native: SDL's trigger axis through the same pollPad
  const ac = new AbortController();
  const eng = { mod: new Stacks({}), events: { on: () => ({ remove() {} }), emit() {} }, signal: ac.signal, saves: { define() {} }, session: { adopt: () => false }, i18n: { has: () => false, t: k => k }, width: 100, height: 100 };
  const sdl = sdlDevices(eng);
  const ni = new Input(eng, null, { devices: (i, _c, sig) => sdl.attach(i, sig), pads: () => sdl.pads() });
  ni.bind({ accelerate: ['PadRT'], brake: ['PadLT'] });
  sdl.handle({ type: 'padadded' }); sdl.handle({ type: 'padaxis', axis: 5, value: 0.55 }); ni.poll(1 / 60);
  check('native: SDL axis 5 at 0.55 reads 0.5 on accelerate, brake (axis 4) reads 0', near(ni.value('accelerate'), 0.5) && ni.value('brake') === 0, String(ni.value('accelerate')));
  sdl.handle({ type: 'padaxis', axis: 4, value: 1 }); sdl.handle({ type: 'padaxis', axis: 5, value: 0 }); ni.poll(1 / 60);
  check('native: left trigger full, right released', ni.value('brake') === 1 && ni.value('accelerate') === 0);
  // the held-key threshold lives in inputPad.js alone: native hands over the pull, the pad path decides (0.4 not held, 0.6 held)
  sdl.handle({ type: 'padaxis', axis: 5, value: 0.4 }); ni.poll(1 / 60);
  const heldAt4 = ni.down('accelerate');
  sdl.handle({ type: 'padaxis', axis: 5, value: 0.6 }); ni.poll(1 / 60);
  check('native trigger: held from 0.5 by the shared threshold', !heldAt4 && ni.down('accelerate'), `${heldAt4} ${ni.down('accelerate')}`);
  ac.abort();
}
