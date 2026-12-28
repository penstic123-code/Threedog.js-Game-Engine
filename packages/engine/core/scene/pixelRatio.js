// The renderer's pixel ratio has one owner, this file: every engine write goes through it, so no two entries fight by "who wrote last". Two modes:
//   ratio      (the default) the shared value render.pixelRatio is the ceiling: base the device's ratio times the running preset's renderScale share, the game's engine.view.setPixelRatio, the player's settings
//              choice capping it (so their order never matters). Adaptive resolution writes under it, a photo borrows a ratio; writeRatio is the one write.
//   pixelSize  (createEngine({ pixelSize }), engine.view.setPixelSize) one art pixel is k real screen pixels: the ratio is devicePixelRatio / k and fitPixelSize
//              alone sets the drawing buffer. Everything else asking for a ratio is held off, refused or kept for later: adaptive stops (engine.view.adaptive.on
//              reads false), the ceiling only updates what comes back when pixelSize ends, a photo keeps the art pixels, engine.view.setPixelRatio throws.
// A direct renderer.setPixelRatio by the game is not refused (hard rule 4): the engine yields in both modes (view.pixelRatio in core/ops/owned.js).
// A ratio p lands in two halves: the drawing buffer's ratio B (renderer.setPixelRatio) and the scene scale s (the scene pass draws B x s, the post chain upscales it,
// render/PostFX.js setSceneScale). Why split: the browser's bilinear stretch of a small buffer is the worst upsample and runs grain / grading at the low size too;
// a full buffer with a scaled scene pass lets the engine upscale edge-aware (EASU) or temporally (TAAU) and keeps the canvas size when adaptive steps.
// Whether it may split is the post chain's one predicate (post._upscaleHow()); the three bypasses (pixelSize, a ratio the game took, post.take()) call unscale.
// tests/specs/pixel-size.mjs guards that no other file calls renderer.setPixelRatio or post.setSceneScale.
import { DEV, warnOnce } from '../base/validate.js';
import { coded, codedError } from '../base/errorHints.js';
import { ownMsaa } from '../../render/backend.js';

/** Device pixels per CSS pixel, from the host @param {any} e */
const dpr = e => e.host.surface.ratio();

/** Does pixelSize decide the ratio now: for modules whose rows or tools would otherwise ask for one @param {any} e */
export const pixelSizeOn = e => e._pixelSize != null;

/** The whole of the device's ratio: its display scale up to 1.5. A preset's renderScale is a share of this (adaptive.base mirrors it) @param {any} e */
const wholeRatio = e => Math.min(dpr(e), 1.5);
/** The device's default ratio: the whole, times the share the running preset (render/graphics.js) gives renderScale. A weak device runs 'low', so it starts below the whole @param {any} e */
const presetRatio = e => +(wholeRatio(e) * e.gfx.quality.shareOf('renderScale')).toFixed(2);

/** The ratio a renderer starts with, before the engine's owned rows exist @param {any} e @param {any} r @param {number} [pixelRatio] */
export function firstRatio(e, r, pixelRatio) { r.setPixelRatio(pixelRatio ?? presetRatio(e)); }

/**
 * The one write in ratio mode; re-reading it after keeps this from counting as an outside write. Skips an equal value because three's setPixelRatio resizes
 * the canvas, which clears the drawing buffer. Does nothing under pixelSize, so a caller that missed the mode still cannot move the art pixels.
 * @param {any} e @param {number} p
 */
export function writeRatio(e, p) {
  if (e._pixelSize != null) return;
  const how = e.gfx.post._upscaleHow(), ad = e.view.adaptive;
  // B = max(p, top), s = p / B, top = the whole ratio or the ceiling when that is higher (a game's setPixelRatio(2) on a 1.5 device): the buffer stays at the top
  // and only the scene pass shrinks, so an adaptive step never resizes the canvas. Without a chain to upscale (or at the top) B = p, s = 1
  const top = ad?.base != null ? Math.max(ad.base, ad.max ?? 0) : null;
  const split = (how === 'easu' || how === 'taau') && top != null && p < top - 0.001;
  const B = split ? top : p;
  const previous = e.renderer.getPixelRatio(), resize = Math.abs(previous - B) > 0.001;
  if (resize) e.renderer.setPixelRatio(B);
  e._oPixelRatio.mark();
  try { e.gfx.post.setSceneScale(split ? p / B : 1); }
  catch (error) {
    if (resize) { e.renderer.setPixelRatio(previous); e._oPixelRatio.mark(); }
    throw error;
  }
}

/** The ratio the scene is really drawn at, B x s: what every reader of "how many pixels does the picture have" reads, not renderer.getPixelRatio() @param {any} e */
export const renderRatio = e => e.renderer.getPixelRatio() * e.gfx.post.sceneScale;

/** The scene pass's size in real pixels (the drawing buffer times s, floored as three's PassNode floors it) @param {any} e @param {any} target a THREE.Vector2 */
export function renderSize(e, target) {
  const s = e.gfx.post.sceneScale;
  e.renderer.getDrawingBufferSize(target);
  return target.set(Math.max(1, Math.floor(target.x * s)), Math.max(1, Math.floor(target.y * s)));
}

/**
 * The scene scale back to 1, for the three bypasses that cannot upscale: pixelSize (fitPixelSize sets the buffer), a ratio the game wrote straight to the renderer
 * (the buffer is the game's), post.take() (no engine chain to upscale in; the buffer becomes p). Each of them also makes post._upscaleHow() null, so a later
 * writeRatio keeps s at 1 until the bypass ends.
 * @param {any} e
 */
export function unscale(e) {
  const post = e.gfx.post, s = post.sceneScale;
  if (s === 1) return;
  if (e._pixelSize != null || !e._oPixelRatio.on) { post.setSceneScale(1); return; }
  writeRatio(e, e.renderer.getPixelRatio() * s);
}

/** The ceiling at its top again: adaptive resolution starts over from it (the ceiling moved, or the player turned adaptive off) @param {any} e */
function topRatio(e) {
  if (e._pixelSize != null) return;
  e._oPixelRatio.check();
  if (!e._oPixelRatio.on) return;
  writeRatio(e, e.view.adaptive.max);
  Object.assign(e.view.adaptive, { lowered: false, from: null, good: 0 });
}

/** render.pixelRatio, made with engine.view.adaptive: its max follows the value (under pixelSize only that, for when pixelSize ends) @param {any} e */
export function defineRatio(e) {
  const { point } = e.mod.define('render.pixelRatio', { base: e.renderer.getPixelRatio(), save: false,
    manual: "the settings entry is the player's ceiling: the game's ratio stays under it while the player keeps that choice" });
  point.watch(() => { e.view.adaptive.max = point.value(); topRatio(e); });
  rebaseRatio(e);
  e.mod.get('render.adaptive').watch(() => { if (!e.view.adaptive.on) topRatio(e); });   // switched off by anyone: the ratio goes back to the top
}

/** engine.view.setPixelRatio, a game-layer set: written even when the game took the ratio (the named entry stays where the raw three.js call is) @param {any} e @param {number} p */
export function askRatio(e, p) {
  if (e._pixelSize != null) throw codedError('pixel-conflict', `engine.view.setPixelRatio(${p}): pixelSize ${e._pixelSize} decides the ratio now. Keep pixelSize and drop this call, or call engine.view.setPixelSize(null) first`);
  e.mod.get('render.pixelRatio').take({ owner: 'game', set: p });
}

/**
 * The player's settings choice; null hands the ratio back to the game (settings.reset). It stands in for the device default (engine layer: the player may
 * pick above it). Under the default it is also a ceiling on the game (settings layer, which only restricts); at or above it (a 'high' preset is a share of 1)
 * it limits nothing, so a full-quality choice never pulls the game's higher ratio down. Two entries, so their order does not change the result.
 * @param {any} e @param {number | null} p
 */
export function chooseRatio(e, p) {
  const point = e.mod.get('render.pixelRatio');
  if (p == null || p >= e.view.adaptive.base) point.release('settings');
  else point.take({ owner: 'settings', layer: 'settings', clamp: { max: p } });
  if (p == null) point.release('settings.default');
  else point.take({ owner: 'settings.default', layer: 'engine', set: p });
}

/**
 * The device's preset decides the base of render.pixelRatio (GfxQuality.rebase calls this when start() learns the GPU or settings hands in the game's table).
 * The entries stay on top, so a game's setPixelRatio and the player's renderScale still win over the base. Not touched when the game chose a ratio at creation or
 * owns the renderer. engine.view.adaptive.base is the whole ratio, not the preset's: the player's renderScale shares are of the whole.
 * @param {any} e
 */
export function rebaseRatio(e) {
  // a host that sizes the picture itself (native) reads the ratio as the preset's render share whoever made the renderer
  if ((!e._ownsRenderer && e.host.canAdaptResolution()) || e._createParams.pixelRatio != null) return;
  e.view.adaptive.base = wholeRatio(e);
  e.mod.get('render.pixelRatio').setBase(presetRatio(e));
}

/**
 * A ratio for one synchronous draw (a photo at a higher resolution). Returns the call that puts the ratio back. check() first: an outside write not noticed
 * yet would otherwise be marked as the engine's on the way back. Under pixelSize the ratio stays, because a finer buffer draws a picture without the art
 * pixels the game chose.
 * @param {any} e @param {number} p @returns {() => void}
 */
export function borrowRatio(e, p) {
  if (e._pixelSize != null) return () => {};
  e._oPixelRatio.check();
  // s stays and only B moves: the photo is the game's picture at more pixels, and s never crosses 1 here, so the chain is not rebuilt for a shot
  const back = renderRatio(e), B = p / e.gfx.post.sceneScale;
  if (Math.abs(e.renderer.getPixelRatio() - B) > 0.001) e.renderer.setPixelRatio(B);
  e._oPixelRatio.mark();
  return () => writeRatio(e, back);
}

/** Note the canvas's size in real screen pixels from a ResizeObserver entry; browsers without devicePixelContentBoxSize leave it unknown @param {any} e @param {ResizeObserverEntry} entry */
export function noteDeviceBox(e, entry) {
  const s = entry.devicePixelContentBoxSize?.[0];
  if (s) e._deviceBox = { w: s.inlineSize, h: s.blockSize };
}

/**
 * The canvas's box in real screen pixels, measured by the browser. CSS size times the ratio is only the fallback: at 150% the CSS size is already rounded, and
 * that error is what makes art pixels uneven. The measured box excludes the padding fitPixelSize added, so it is put back here. Device emulation (DevTools, Playwright's
 * deviceScaleFactor) reports the box unscaled, so a measure far from the CSS size is not used.
 * @param {any} e @param {number} w CSS width @param {number} h CSS height @param {number} s device pixel ratio
 */
function deviceBox(e, w, h, s) {
  const b = e._deviceBox, st = e.renderer.domElement.style;
  const dw = b && b.w + Math.round((parseFloat(st.paddingRight) || 0) * s), dh = b && b.h + Math.round((parseFloat(st.paddingBottom) || 0) * s);
  if (b && Math.abs(dw - w * s) <= s + 1 && Math.abs(dh - h * s) <= s + 1) return { w: dw, h: dh };
  return { w: Math.round(w * s), h: Math.round(h * s) };
}

// The canvas follows the ratio owner. A manual interval may introduce new inline styles.
export function ratioOwnerChanged(e, on) {
  if (!on) { e._releasePixelCss?.(); unscale(e); }
  else if (e._pixelSize != null) { ownPixelCss(e, e.renderer.domElement.style); e._resize(); }
  else if (e.view?.adaptive) topRatio(e);
}

const padCanvas = (st, right, bottom) => { st.paddingRight = right ? right + 'px' : ''; st.paddingBottom = bottom ? bottom + 'px' : ''; };
/** Take off what pixelSize put on the canvas: setPixelSize(null), and dispose, because the page may hand the same canvas to the next engine @param {any} e @param {any} st */
function ownPixelCss(e, st) {
  if (e._releasePixelCss) return;
  const { imageRendering, boxSizing, paddingRight, paddingBottom } = st;
  const release = () => {
    e.signal.removeEventListener('abort', release);
    e._releasePixelCss = null;
    Object.assign(st, { imageRendering, boxSizing, paddingRight, paddingBottom });
  };
  e.signal.addEventListener('abort', release, { once: true });
  e._releasePixelCss = release;
  Object.assign(st, { imageRendering: 'pixelated', boxSizing: 'border-box' });
}

/**
 * Resize under pixelSize. A whole number of art pixels rarely fills the canvas: stretching the buffer over the rest would make some art pixels wider, so the
 * last few real pixels (fewer than k) stay padding instead; the box the page laid out does not change. The renderer's size is the buffer in CSS units and the
 * small addition keeps three's floor(size * ratio) on the buffer size when the division comes out just under it.
 * @param {any} e @param {number} w CSS width @param {number} h CSS height @returns {boolean} false: not this mode, the plain resize applies
 */
export function fitPixelSize(e, w, h) {
  const k = e._pixelSize, r = e.renderer, c = r.domElement, o = e._oPixelRatio;
  if (k == null) return false;
  o.check();
  if (!o.on) return false;   // the game took the ratio (core/ops/owned.js): the canvas is a plain one again
  unscale(e);   // art pixels are hard edges: the scene is drawn at the buffer, never upscaled
  const s = dpr(e), dev = deviceBox(e, w, h, s), bw = Math.max(1, Math.floor(dev.w / k)), bh = Math.max(1, Math.floor(dev.h / k)), pr = s / k;
  padCanvas(c.style, (dev.w - bw * k) / s, (dev.h - bh * k) / s);
  if (e._autoSize) { c.style.width = w + 'px'; c.style.height = h + 'px'; }
  if (c.width !== bw || c.height !== bh || r.getPixelRatio() !== pr) {
    r.setDrawingBufferSize((bw + 1e-7) / pr, (bh + 1e-7) / pr, pr);
    e._oAspect.drive(bw / bh);
  }
  o.mark();
  return true;
}

/**
 * A window moved to another display or a page zoom changes devicePixelRatio. A resolution query matches one value only, so each change registers the next
 * one. Armed once: a watch left from before setPixelSize(null) keeps its query, which is still the current value.
 * @param {any} e
 */
function watchDisplay(e) {
  const q = e._displayWatch ? null : e.host.surface.media(`(resolution: ${dpr(e)}dppx)`);
  if (!q) return;
  e._displayWatch = true;
  q.onChange(() => {
    e._displayWatch = false;
    if (e._pixelSize == null) return;
    watchDisplay(e);
    e._resize();
  }, { once: true, signal: e.signal });
}

/**
 * engine.view.setPixelSize. A direct renderer.setPixelRatio before this call is over: the call is the newer, named request. view.manual('pixelRatio') is a claim
 * on purpose, so it conflicts.
 * @param {any} e @param {number | null} k
 */
export function askPixelSize(e, k) {
  if (k !== null && !(Number.isInteger(k) && k > 0)) throw codedError('engine-misuse', `engine.view.setPixelSize(k): k is how many real screen pixels make one art pixel, a whole number from 1 up (null turns it off); got ${JSON.stringify(k)}`);
  const o = e._oPixelRatio, was = e._pixelSize, st = e.renderer.domElement.style;
  o.check();
  if (k === null) {
    if (was == null) return;
    e._pixelSize = null;
    e._releasePixelCss?.();
    if (o.on) writeRatio(e, e.view.adaptive.max);   // a ratio the game took stays the game's, as in fitPixelSize
    e._resize();
    return;
  }
  if (o.mode === 'manual') throw codedError('pixel-conflict', `engine.view.setPixelSize(${k}): the game took the pixel ratio with engine.view.manual('pixelRatio'). Keep one: hand it back with engine.view.manual('pixelRatio', false), or drop this call`);
  if (o.mode === 'yielded') o.manual(false);
  if (was == null) {
    ownPixelCss(e, st);
    Object.assign(e.view.adaptive, { lowered: false, from: null, good: 0 });
  }
  e._pixelSize = k;
  unscale(e);
  // the canvas's MSAA is fixed when its context is made, so nothing here can switch it off
  if (DEV && (e.gfx.post.antialias !== 'off' || ownMsaa(e.renderer))) warnOnce(coded('pixel-conflict', `pixelSize ${k} with antialias on: the edges of art pixels come out blended. It can only be set at creation: createEngine({ antialias: false })`));
  watchDisplay(e);
  e._resize();
}
