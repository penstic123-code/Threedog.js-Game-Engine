// Three hard-coded assumptions made relative (docs/plans/2026-12-08-hardcoded-assumptions-review.md #11, #12, #13), each checked by what it does:
//   - the wheel: the same scroll distance zooms the same on a mouse (pixels), Firefox (lines), a trackpad (many small events), however the events fall across frames
//   - the gamepad: radial dead zone with rescale, one setting (pad.deadzone) read live
//   - the job queue's per-frame budget is a share of the target frame time: 144 fps spends less than 55 fps, which spends less than 30 fps
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

const imp = f => import(pathToFileURL(join(ENGINE, f)).href);
const { wheelNotches } = await imp('core/input/inputPointer.js');
const { radialStick, pollPad } = await imp('core/input/inputPad.js');
const { Jobs } = await imp('core/threads/Jobs.js');
const { Stacks } = await imp('core/ops/stacks.js');
const { Input } = await imp('core/input/Input.js');

export const name = 'hardcoded: wheel notches by deltaMode, radial gamepad dead zone (pad.deadzone), job budget as a share of the frame';

const sum = evs => evs.reduce((a, e) => a + wheelNotches(e), 0);
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

export async function run({ check }) {
  // wheel: 3 clicks of a Chromium mouse (3 x 100 px) = Firefox (3 x 3 lines) = a trackpad's 60 events of 5 px
  const mouse = [100, 100, 100].map(deltaY => ({ deltaY, deltaMode: 0 }));
  const ff = [3, 3, 3].map(deltaY => ({ deltaY, deltaMode: 1 }));
  const pad = Array.from({ length: 60 }, () => ({ deltaY: 5, deltaMode: 0 }));
  check('mouse px, Firefox lines and a trackpad give the same 3 notches', near(sum(mouse), 3) && near(sum(ff), 3) && near(sum(pad), 3), [sum(mouse), sum(ff), sum(pad)].join(' '));
  check('scrolling up is negative, half a click is half', near(wheelNotches({ deltaY: -50, deltaMode: 0 }), -0.5));
  // frames: zoom accumulates into look.zoom and endFrame clears it, so a scroll cut into 1 or 60 frames adds the same total
  const e = { mod: new Stacks({}), events: { on: () => ({ remove() {} }), emit() {} }, signal: new AbortController().signal, saves: { define() {} }, session: { adopt: () => false } };
  let axes = [0.3, 0, 0, 0];
  const inp = new Input(e, null, { devices: () => {}, pads: () => [{ connected: true, buttons: [], axes }] });
  // a seat owns pad 0 (the path that does not need the page-wide keyboard owner, which this device-less Input never registers for)
  inp.seats = [{ pad: 0, padStick: { x: 0, y: 0 } }];
  const perFrame = n => { let total = 0; for (let f = 0; f < n; f++) { for (let i = 0; i < 60 / n; i++) inp.look.zoom += wheelNotches(pad[0]); total += inp.look.zoom; inp.endFrame(); } return total; };
  check('the same 60 trackpad events landing in 30 or 144 frames zoom the same total', near(perFrame(30), perFrame(60)) && near(perFrame(30), 3, 1e-9), `${perFrame(30)} ${perFrame(60)}`);

  // dead zone: inside the circle 0; just outside ~0 (rescaled, no jump); full travel 1; the direction is kept; the square gate's corner clamps to 1
  const o = { x: 0, y: 0 }, z = 0.2;
  radialStick(0.15, 0.15, z, o);   // length 0.212 > 0.2 but a per-axis cut would zero both: radial keeps it, tiny
  check('a diagonal just past the circle is a small push, not zero and not a jump', o.x > 0 && o.x < 0.02 && near(o.x, o.y), JSON.stringify(o));
  radialStick(0.19, 0.0, z, o);
  check('inside the circle reads 0', o.x === 0 && o.y === 0);
  radialStick(1, 0, z, o); const full = o.x;
  radialStick(-0.6, 0.8, z, o);
  check('full travel reads 1 and a push keeps its direction', near(full, 1) && near(Math.hypot(o.x, o.y), 1) && near(o.x / o.y, -0.75), JSON.stringify(o));
  radialStick(1, 1, z, o);
  check('the corner of the square gate is clamped to length 1', near(Math.hypot(o.x, o.y), 1), JSON.stringify(o));
  radialStick(0.6, 0, z, o);
  check('rescale: 0.6 with a 0.2 zone reads (0.6 - 0.2) / 0.8 = 0.5', near(o.x, 0.5), JSON.stringify(o));

  // the setting is live: pollPad reads pad.deadzone each frame
  pollPad(inp, 1 / 60);
  const a = inp.seats[0].padStick.x;
  e.mod('pad.deadzone', { owner: 'test', set: 0.4 });
  pollPad(inp, 1 / 60);
  check('pad.deadzone is a shared value: default 0.2 gives (0.3-0.2)/0.8, raised to 0.4 the same push reads 0', near(a, 0.125) && inp.seats[0].padStick.x === 0, `${a} ${inp.padStick.x}`);

  // job budget: a share of 1000 / targetFps, and the loading screen's larger share
  const jobsAt = (fps, ready) => new Jobs({ ready, view: { adaptive: { target: fps } } }).frameMs;
  const b30 = jobsAt(30, true), b55 = jobsAt(55, true), b144 = jobsAt(144, true);
  check('the per-frame budget shrinks as the target frame rate rises (30 > 55 > 144 fps)', b30 > b55 && b55 > b144, [b30, b55, b144].join(' '));
  check('the share of the frame is the same at every rate', near(b30 * 30, b144 * 144, 1e-9) && near(b55, 3, 0.05), `${b55}`);
  check('the loading screen gets a bigger share than play', jobsAt(144, false) > b144 && near(jobsAt(55, false), 12, 0.2), String(jobsAt(55, false)));
}
