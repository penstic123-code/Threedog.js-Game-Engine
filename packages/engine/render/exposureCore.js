// The one auto-exposure implementation, shared by 3.x (autoExposure in tsl.js, an engine.gfx.post effect) and 3dog.native (src/quality.js, its managed pipeline).
// Why no imports: native runs its own copy of three (packages/native/node_modules), and two copies of three's node classes cannot mix in one graph,
// so each caller hands in its own TSL functions and classes.
// How it meters, as game engines do (Unreal's histogram auto exposure, HDRP's histogram mode, Frostbite's "Moving to Frostbite" exposure):
//   1. the picture's log2 luminance, from a 64x64 sample, goes into a 128-bin histogram over a fixed -12..+16 EV window (28 stops, 0.22 stop per bin);
//   2. each sample counts with a centre weight: the middle of the screen decides more than the corners, so a window or a dark corner at the edge moves it less;
//      a sample where no geometry was drawn (the depth is still the clear value: the background colour or a sky) weighs 2^-10 of that, so a backdrop is not metered as if it were a lit surface
//      and a small subject in front of a bright backdrop is exposed as itself; a frame with no geometry at all keeps every weight in the same ratio, so it meters every pixel alike;
//   3. the darkest 10% and brightest 10% of the weight are dropped, the rest is averaged (weight and weighted EV per bin, prorating partially retained bins): a sky patch, a lamp or a black corner cannot set exposure;
//   4. a compensation curve turns that average into the picture's target: a dark scene is lifted only part of the way (night stays night) and a bright one is
//      not pulled all the way down (a sunny beach stays bright), instead of every scene landing on the same grey;
//   5. exposure eases toward the target in log steps, a time constant per direction.
//   A range with min = max (an area or the game pinned it) leaves no choice: steps 1-4 are skipped and the value is written as is, the same frame.
// Why the histogram is two draws and not a compute pass: the same TSL has to run on WebGPU, on the WebGL2 fallback (no compute, no atomics) and on native. Each of the
// 128 bin pixels loops over the 4096 samples and adds the weight of those that fall in its bin: 0.5 M reads, nothing a frame notices, and no GPU feature beyond a float target.

const ENGINE_STATES = new WeakMap();
// A replacement and its predecessor coexist until the post graph commits or rolls back.
// Share the adapted value only within this engine and effect. Each graph owns one reference.
export function acquireExposureState(engine, id, three) {
  let states = ENGINE_STATES.get(engine);
  if (!states) ENGINE_STATES.set(engine, states = new Map());
  let entry = states.get(id);
  if (!entry) states.set(id, entry = { state: exposureState(three), refs: 0 });
  entry.refs++;
  const free = () => {
    if (entry.refs || states.get(id) !== entry) return;
    states.delete(id);
    entry.state.dispose();
  };
  return { state: entry.state, release(final) {
    if (--entry.refs) return;
    if (final || engine.phase === 'disposed') free();
    else queueMicrotask(free);   // a same-task rebuild can still claim the adapted value
  } };
}
export function resetExposure(engine) {
  engine?.quality?.resetExposure?.();
  for (const entry of ENGINE_STATES.get(engine)?.values() ?? []) entry.state.reset();
}

/** The one set of auto-exposure defaults, read by 3.x's autoExposure and by native's Quality. key: the average the picture lands on at pivot (0.18 = middle grey, the 18% reflectance
 *  a light meter is calibrated to); speeds in 1/s (recover shadow detail in a half second and roll off highlights in three quarters, to 95%); min / max: the range the exposure multiplier stays in (16 stops: wide on purpose, because
 *  the scene's unit is the game's: a physically lit villa needs an exposure far below 1, a night street far above it; an area narrows it where a look needs that).
 *  pivot: the average luminance a scene has when it needs no lift, 0.18 as in a scene authored for the display; keepDark / keepBright: how much of a scene's distance from pivot the
 *  picture keeps, in stops per stop: 0 = every scene lands on key (the old flat meter), 1 = no exposure at all. A dark scene keeps 0.55 (two stops of darkness stay 1.1 stops dark, so a night
 *  is a night but never black), a bright one 0.2 (a sunny scene stays a little brighter than grey and highlights are not crushed). */
export const AUTO_EXPOSURE = { key: 0.18, compensation: 0, speedUp: 6, speedDown: 4, min: 2 ** -8, max: 2 ** 8, pivot: 0.18, keepDark: 0.55, keepBright: 0.2, maxLift: 0.35 };

/** The metering constants: not parameters, because moving them changes what "metered" means rather than the look. */
const METER = { size: 64, bins: 128, minEV: -12, maxEV: 16, discardDark: 0.1, discardBright: 0.1, edgeWeight: 0.2, spread: 2.5, backgroundWeight: 2 ** -10 };

/**
 * Persistent state: last frame's value and this one's in two 1x1 float targets (a target cannot be read while drawn into). Kept by the caller across
 * pipeline rebuilds so exposure does not snap back to its goal. Float, not half: half's steps near 1 are coarser than one frame's easing at a slow speed.
 * @param {{ RenderTarget: any, FloatType: any }} three
 */
export function exposureState({ RenderTarget, FloatType }) {
  return { ex: [0, 1].map(() => new RenderTarget(1, 1, { type: FloatType, depthBuffer: false })), i: 0, last: 0, started: false,
    /** the target holding the exposure of the last drawn frame */
    get current() { return this.ex[this.i]; },
    /** Snap to the metered goal on the next drawn frame (after loading or initial GI bake). */
    reset() { this.started = false; },
    dispose() { for (const t of this.ex) t.dispose(); } };
}

/**
 * The exposure node: a float the hdr colour is multiplied by. Measured on the GPU each frame and never read back to the CPU (that would stall).
 * @param {any} input the hdr colour node (vec4)
 * @param {{ depth?: any, tsl: any, three: { RenderTarget: any, QuadMesh: any, NodeMaterial: any, HalfFloatType: any, FloatType: any, NearestFilter: any },
 *   p: { key: any, speedUp: any, speedDown: any, min: any, max: any, pivot: any, keepDark: any, keepBright: any, maxLift?: any }, S: ReturnType<typeof exposureState>, now: () => number,
 *   borrow: (renderer: any, draw: () => void) => void, areas?: { exposure(base: { min: number, max: number }): { compensation: number, min: number, max: number } } | null }} o
 *   depth: the scene pass's depth texture node (scenePass.getTextureNode('depth')), or null to weigh every sample alike: where it still holds the clear value no geometry was drawn and the sample is
 *   nearly left out of the average (see the list at the top). Reads the renderer's depth direction (reversedDepthBuffer) when the graph is built.
 *   p: uniform nodes (key: average the picture is brought to at pivot; speedUp / speedDown: 1/s time constants of the easing up (picture got darker) and down;
 *   min / max: the range exposure stays in; pivot, keepDark, keepBright: the compensation curve, see AUTO_EXPOSURE). Read each frame: change .value in place.
 *   now(): seconds of the caller's presentation clock. borrow(renderer, draw): run draw with the renderer's target and MRT put back afterwards.
 *   areas: engine.gfx.areas (render/areas.js), or null: the exposure area the camera is in sets compensation (stops added to key), min and max, blended; no area means p as given.
 * @returns {{ exposure: any, texture: any, dispose(): void }} exposure: the multiplier (a float node); texture: the 1x1 texture node it is read from (first channel),
 *   for a consumer that wants the value on the GPU as a texture (native's upscalers); building it draws the measuring passes, so they run before that consumer.
 */
export function exposureNode(input, { depth = null, tsl, three, p, S, now, borrow, areas = null }) {
  const { vec2, vec4, float, int, uniform, texture, exp2, log2, clamp, select, mix, floor, exp, log, uv, Fn, Loop } = tsl;
  const { RenderTarget, QuadMesh, NodeMaterial, HalfFloatType, FloatType, NearestFilter } = three;
  const { size, bins: N, minEV, maxEV, discardDark, discardBright, edgeWeight, spread, backgroundWeight } = METER, span = maxEV - minEV;
  const target = (/** @type {number} */ w, /** @type {number} */ h, /** @type {any} */ type) => new RenderTarget(w, h, { type, depthBuffer: false, minFilter: NearestFilter, magFilter: NearestFilter });
  const lum = target(size, size, HalfFloatType), hist = target(N, 1, FloatType);   // lum: (log2 luminance, weight) per sample; hist: (weight, weighted EV) per bin
  const measure = new QuadMesh(new NodeMaterial()), count = new QuadMesh(new NodeMaterial()), adapt = new QuadMesh(new NodeMaterial());
  // one sample: its EV (clamped to the window, so a black pixel counts in the lowest bin and a lamp in the highest) and its centre weight
  const c = uv().sub(0.5).mul(2), r2 = c.dot(c);
  // drawn: geometry covers the pixel (the depth is not the clear value, 1, or 0 with a reversed depth buffer: the direction is the renderer's, known when the graph builds)
  const drawn = depth ? Fn(([d], builder) => (builder.renderer.reversedDepthBuffer === true ? d.greaterThan(0) : d.lessThan(1)))(depth.sample(uv()).x) : true;
  const centre = mix(edgeWeight, 1, exp(r2.mul(-spread)));
  measure.material.fragmentNode = vec4(clamp(log2(clamp(tsl.luminance(input.rgb), 1e-6, 1e6)), minEV, maxEV), depth ? select(drawn, centre, centre.mul(backgroundWeight)) : centre, 0, 1);
  // bin pixel b: use bins for trimming only. Rounding luminance to bin centres causes exposure steps on flat surfaces.
  count.material.fragmentNode = Fn(() => {
    const b = floor(uv().x.mul(N)), sum = vec2(0).toVar();
    Loop({ start: int(0), end: int(size * size), type: 'int', condition: '<' }, ({ i }) => {
      const fi = float(i), row = floor(fi.div(size)), s = texture(lum.texture, vec2(fi.sub(row.mul(size)).add(0.5).div(size), row.add(0.5).div(size))).level(0);
      sum.addAssign(select(clamp(floor(s.r.sub(minEV).div(span).mul(N)), 0, N - 1).equal(b), vec2(s.g, s.g.mul(s.r)), vec2(0)));
    });
    return vec4(sum, 0, 1);
  })();
  const was = texture(S.ex[S.i].texture, vec2(0.5)), cur = texture(S.ex[1 - S.i].texture, vec2(0.5)), dt = uniform(0), fresh = uniform(S.started ? 0 : 1);
  const eKey = uniform(0), eMin = uniform(0), eMax = uniform(0);   // what p says, with the area the camera is in applied: written each frame before the draws
  const pinned = uniform(0);   // 1 while min = max: the range leaves one value, so nothing is metered and the adapt pass writes it as it is
  const ok = (/** @type {any} */ x) => x.equal(x).and(x.lessThan(1e30));   // not NaN, not infinite: one bad pixel must not poison every later frame
  const binAt = (/** @type {any} */ j) => texture(hist.texture, vec2(float(j).add(0.5).div(N), 0.5)).level(0).rg;
  // the average EV of the weight between the two percentiles: portion = how much of bin j lies inside [lo, hi] of the running total
  const meterEV = Fn(() => {
    const total = float(0).toVar(), cum = float(0).toVar(), sum = float(0).toVar(), kept = float(0).toVar(), upper = float(0).toVar();
    Loop({ start: int(0), end: int(N), type: 'int', condition: '<' }, ({ i }) => { total.addAssign(binAt(i).x); });
    const lo = total.mul(discardDark), hi = total.mul(1 - discardBright);
    // Reserve headroom for the brightest quarter of the trimmed distribution.
    const top = hi.sub(hi.sub(lo).mul(0.25));
    Loop({ start: int(0), end: int(N), type: 'int', condition: '<' }, ({ i }) => {
      const bin = binAt(i), w = bin.x, portion = clamp(cum.add(w), lo, hi).sub(clamp(cum, lo, hi));
      const ev = bin.y.div(tsl.max(w, 1e-8));
      sum.addAssign(portion.mul(ev));
      upper.addAssign(clamp(cum.add(w), top, hi).sub(clamp(cum, top, hi)).mul(ev));
      kept.addAssign(portion); cum.addAssign(w);
    });
    return select(kept.greaterThan(1e-6), vec2(sum, upper.mul(4)).div(tsl.max(kept, 1e-6)), vec2(log2(p.pivot)));
  });
  // the compensation curve: the picture's target EV is key's, moved by keepDark / keepBright of the average's distance from pivot; exposure = target - metered.
  // Bound lift in stops by the active meter so explicit keepDark/keepBright choices have wide artistic headroom while extreme physical-unit skies (~+7/-8 EV) stay within readable bounds.
  const meter = meterEV(), avg = meter.x, away = avg.sub(log2(p.pivot));
  const limit = p.maxLift ?? AUTO_EXPOSURE.maxLift;
  const headroom = tsl.min(limit, tsl.max(AUTO_EXPOSURE.maxLift, float(limit).sub(meter.y.sub(avg))));
  const lift = clamp(select(away.lessThan(0), away.mul(p.keepDark), away.mul(p.keepBright)), -2.4, headroom);
  const raw = exp2(log2(eKey).add(lift).sub(avg)), goal = clamp(select(ok(raw), raw, float(1)), eMin, eMax);
  const before = select(ok(was.r).and(was.r.greaterThan(1e-6)), was.r, goal);
  const k = select(fresh.greaterThan(0), float(1), float(1).sub(exp(dt.mul(select(goal.greaterThan(before), p.speedUp, p.speedDown)).negate())));
  const next = exp(mix(log(before), log(goal), k));   // eased in log steps: a stop up and a stop down take the same time
  // An area can narrow the legal range while the eye is adapting. Bound the displayed gain too,
  // so history cannot overexpose a doorway or escape an authored minimum on a frozen clock.
  const bounded = clamp(select(ok(next), next, goal), eMin, eMax);
  adapt.material.fragmentNode = vec4(select(pinned.greaterThan(0), goal, bounded), 0, 0, 1);
  // the read of the value draws first, once per frame: the two metering passes and the adapt pass (pinned: the adapt pass alone)
  cur.updateBeforeType = 'frame';
  cur.updateBefore = ({ renderer }) => {
    const t = now();
    dt.value = Math.min(Math.max(t - S.last, 0), 0.25); S.last = t;   // a jump of the clock (a skip, a new game) does not jump the exposure
    fresh.value = S.started ? 0 : 1;
    const a = areas?.exposure({ min: p.min.value, max: p.max.value });
    eKey.value = p.key.value * 2 ** ((p.compensation?.value ?? 0) + (a?.compensation ?? 0)); eMin.value = a?.min ?? p.min.value; eMax.value = a?.max ?? p.max.value;
    const pin = eMin.value === eMax.value;
    pinned.value = pin ? 1 : 0;
    borrow(renderer, () => {
      if (!pin) {   // a pinned exposure is the same whatever the picture holds: the two metering draws are skipped
        renderer.setRenderTarget(lum); measure.render(renderer);
        renderer.setRenderTarget(hist); count.render(renderer);
      }
      was.value = S.ex[S.i].texture; renderer.setRenderTarget(S.ex[1 - S.i]); adapt.render(renderer);
    });
    cur.value = S.ex[1 - S.i].texture; S.i = 1 - S.i; fresh.value = 0; S.started = true;
  };
  // Last submitted metering controls, including area overrides. No pixel readback.
  const metering = () => !S.started ? null : ({
    key: eKey.value, min: eMin.value, max: eMax.value, pinned: eMin.value === eMax.value,
  });
  return { exposure: cur.r, texture: cur, metering, dispose() { lum.dispose(); hist.dispose(); for (const q of [measure, count, adapt]) q.material.dispose(); } };
}
