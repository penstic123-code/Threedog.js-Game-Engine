// Open a game page the way `threedog shot` does and wait until it is ready to be photographed: the one copy shared by shot.mjs and the hub's wall.
// Why one copy: a second "open and wait" would drift (a missed loading wait gave half-built pictures once), and the hub's pictures must equal `shot`'s.
import { headlessUrl } from './page-url.mjs';
import { waitEngine, waitLoaded, refuseState } from '../wait-engine.mjs';
import { decodeImage } from './image.mjs';

/** The URL keys that set the scene: if the page refuses one the picture would show something else, so refuseState fails on them */
const SCENE_KEYS = ['time', 'weather', 'pos', 'at', 'cam'];

/**
 * goto → engine up (state applied) → refuse a scene key the page did not take → wait for loading and the game's code after start() → UI settled → picture settled (settlePicture)
 * @param {import('playwright').Page} page @param {string} base server origin ('' for a full URL in `url`) @param {string} url page path
 * @param {URLSearchParams} q  engine URL parameters  @param {{ errors: string[], loadTimeout?: number }} o  loadTimeout in seconds
 * @returns {Promise<{ tail: object, settle: { seconds: number, settled: boolean, why?: string } }>} tail: how long the game's code after start() kept changing the scene (waitLoaded); settle: settlePicture
 */
export async function openShotPage(page, base, url, q, { errors, loadTimeout = 120 }) {
  // One deadline for the whole opening: each step gets what is left, so --load-timeout means "this long to be ready", not "this long per step"
  // (it used to cover only the last step, after goto's 30 s and waitEngine's fixed 60 s, and a slow --play --pos start timed out in the middle one)
  const end = Date.now() + loadTimeout * 1000, left = () => Math.max(1, end - Date.now());
  const step = async (name, run) => {
    try { return await run(); }
    catch (e) { e.message += `
  stuck at: ${name} (the whole opening gets ${loadTimeout} s; a slow page: raise --load-timeout)`; throw e; }
  };
  // domcontentloaded: the game's module scripts have run by then, and waitEngine waits for the engine itself
  await step('loading the page', () => page.goto(base + headlessUrl(url, q), { waitUntil: 'domcontentloaded', timeout: left() }));
  await step('waiting for the engine', () => waitEngine(page, { timeout: left(), grace: left(), errors }));
  await refuseState(page, SCENE_KEYS.filter(k => q.has(k)));
  // A picture taken while terrain / models are still arriving shows a half-built world that looks like an art bug, so finish loading first.
  // Headless only advances on step, so step (no render) until engine.loading says nothing is pending; past the limit fail with what it is still waiting for
  // then the game's own code after `await engine.start()` (lamps added after a later await): a shot never shows the scene before it ran
  const { tail } = await step('waiting for loading to finish', () => waitLoaded(page, { timeout: left() }));
  if (q.has('cam')) await step('checking the requested camera pose held', () => refuseMovedCamera(page));
  await settleUi(page);
  const settle = await settlePicture(page, end);
  return { tail, settle };
}

/**
 * Draw frames until the picture stops changing. Why: loading waits only for what the first frame needs (GI's first pass of the bricks in view, loading task gi:auto),
 * and the stepped wait above draws no frame, while two things change the picture after it and adapt only on drawn frames:
 *   - the auto exposure (render/exposureCore.js) eases per drawn frame (at most 0.25 s of its clock per frame) from the goal of the first frame, a room still lit by the unoccluded sky.
 *     The showcase inn was shot at exposure 0.43 where play settles at 4.2: ten times too dark;
 *   - GI keeps baking: bricks beyond the first view and the bounce passes after the first (the first pass is one bounce).
 * One read = 1 s stepped in frames of 1/30 s with a task turn after each (GI's bake waits on GPU readbacks, which resolve only there: one turn per four frames
 * left the inn's bounce passes changing the picture 7 % per second after 18 s), four of them drawn 0.25 s apart (the exposure's longest step per drawn frame), then the canvas mean.
 * Settled: no brick waits for its first pass and two reads in a row differ by under 1 %. Bounded by what the auto exposure needs to cross its whole min..max range
 * to within 1/64 stop at its slower speed, counted from when no first pass is left (so a clock that keeps moving the picture, a fast sunset, cannot hold the shot), and by the opening's deadline.
 * @param {import('playwright').Page} page @param {number} end wall-clock deadline (ms)
 * @returns {Promise<{ seconds: number, settled: boolean, why?: string }>} stepped seconds drawn; why: what was still changing when it stopped
 */
async function settlePicture(page, end) {
  let last = null, seconds = 0, quiet = 0;   // quiet: seconds since no brick waits for its first pass
  for (;;) {
    const s = await page.evaluate(async () => {
      for (let i = 1; i <= 30; i++) { await engine.dev.step(1 / 30, { render: i % 8 === 0 || i === 30, describe: false }); await new Promise(r => setTimeout(r, 0)); }
      const r = engine.describe().render, p = r?.exposure?.auto?.params;
      return { pending: r?.gi?.pool?.pending ?? 0, range: p ? Math.log2(p.max / p.min) : 0, speed: p ? Math.min(p.speedUp, p.speedDown) : 0 };
    });
    seconds++; quiet = s.pending ? 0 : quiet + 1;
    const img = await decodeImage(await page.screenshot({ type: 'png' }));
    let sum = 0; for (let i = 0; i < img.data.length; i += 4) sum += img.data[i] + img.data[i + 1] + img.data[i + 2];
    const mean = sum / (img.data.length / 4) / 765, cap = s.speed > 0 ? Math.log(Math.max(1, s.range) * 64) / s.speed : 0;
    if (!s.pending && last !== null && Math.abs(mean - last) <= 0.01 * Math.max(last, 1e-3)) return { seconds, settled: true };
    if (!s.pending && last !== null && quiet >= cap) return { seconds, settled: false, why: `the picture still changes ${(100 * Math.abs(mean - last) / Math.max(last, 1e-3)).toFixed(1)} % per second (a moving clock or light)` };
    if (Date.now() > end) return { seconds, settled: false, why: s.pending ? `${s.pending} GI bricks still wait for their first pass` : 'the opening ran out of --load-timeout' };
    last = mean;
  }
}

/** The loading screen fades out on a wall-clock timer after ready: wait for it, so nothing is read or captured mid-fade (shot, the hub and tests of a point) */
export const settleUi = page => page.evaluate(() => engine.ui.wait());

/**
 * --cam puts the camera on a pose (a shot camera in engine.cameras, core/scene/pose.js); game code that writes engine.camera on its own
 * becomes a manual camera that outranks the pose, so the pose is not live. The picture would then show the game's camera, not the one asked for.
 * The engine notices a write on the frame after it, and waitLoaded may not have stepped at all (loading already done), so two frames are stepped here first.
 */
async function refuseMovedCamera(page) {
  const live = await page.evaluate(() => {
    for (let i = 0; i < 2; i++) engine.dev.step(1 / 30, { render: false, describe: false });
    return engine.describe().cameras?.stack.find(c => c.name === 'pose')?.live;
  });
  if (live === false) throw new Error("the game's camera code moved the camera away from the requested pose; add the game's camera with engine.cameras.add so the pose camera outranks it (recipe 07)");
}
