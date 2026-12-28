// The real lights: groups of slots, each slot one three.js light, and how sources are chosen for them. pool is the state lightPool() shares with sources.js.
import { engineOwned } from '../../core/scene/things.js';
import { setLightShadowAutoUpdate } from '../../render/threeCompat.js';
import * as THREE from 'three/webgpu';
import { vec3 } from '../../core/base/math.js';
import { litOf, setGlow } from './sources.js';

const BONUS = 1.25;   // score bonus for a source that already holds a light (hysteresis)

/** How the pool reads a source: where it is, how bright it is now, and how a real light is put on it. Three functions on the pool, because the two owners of this
 *  file keep their sources differently: lightPool (here) in the three objects / vectors the game gave, the native lightPool (packages/native/src/lightPool.js) in
 *  its GPU light records. `position(src, out)` -> out; `lit(src)` = intensity after dusk and flicker; `place(src, L)` sets the real light's position (and a spot's target). */
export function sourceReader(pool) {
  return {
    position: (src, out) => src.follow ? src.follow.getWorldPosition(out) : out.copy(src.pos),
    lit: src => litOf(pool, src) * (src.flicker ? src.flicker(pool.time, src.index) : 1),
    place(src, L) {
      this.position(src, L.position);   // fresh for the few lit ones: a muzzle flash must not lag a frame
      if (!L.isSpotLight) return;
      if (src.target?.isObject3D) src.target.getWorldPosition(L.target.position);
      else if (src.target) vec3(src.target, L.target.position);
      else L.target.position.copy(L.position).y -= 1;   // no target: straight down (a ceiling lamp)
    },
  };
}

/** How much a source deserves a real light now: priority x lit / (1 + (d / range)^2). Pure: `lit` = its intensity after dusk, `distSq` = squared distance to the focus,
 *  `held` = it already holds a light (hysteresis bonus). Also what the native lightPool picks by (packages/native/src/lightPool.js). */
export function score(lit, priority, distance, distSq, held) {
  if (!(lit > 0) || !(priority > 0)) return 0;
  const r = distance > 0 ? distance : 10;
  const s = priority * lit / (1 + distSq / (r * r));
  return held ? s * BONUS : s;
}

// a slot that has faded its source out lets it go: the source is free for any group again and its stand-in shows fully
export function release(pool, slot) {
  const src = slot.src;
  slot.src = null; slot.want = slot.w = 0;
  slot.light.intensity = slot.light.userData.steadyIntensity = 0;
  if (slot.group.shadow) setLightShadowAutoUpdate(slot.light, false);   // dark: its shadow map is not rendered again until a source takes it
  if (src) { src.slot = null; if (!src.removed) setGlow(pool, src, 1); }
}

/** Pick the best sources for each group (shadow points first, then plain points, then spots) and hand free slots to the winners.
 *  `focus` = what distance is measured from (Object3D or {x,y,z}) */
export function assign(pool, focus) {
  const { sources, groups, at } = pool, f = focus;
  if (f.isObject3D) f.getWorldPosition(at); else vec3(f, at);   // fresh (not last frame's matrix): the camera may have just moved
  let anyDusk = false;
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    s.score = score(litOf(pool, s), s.priority, s.distance, pool.position(s, pool.tmp).distanceToSquared(at), !!(s.slot && s.slot.w > 0));
    if (s.dusk !== null) { anyDusk = true; if (!s.slot) setGlow(pool, s, 1); }   // an unlit lamp's stand-in follows daylight
  }
  pool.anyDusk = anyDusk;
  const takenGen = pool.gen = (pool.gen ?? 0) + 1;
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi], slots = g.slots, cap = slots.length, pick = g.pick;
    const chosenGen = ++pool.gen;
    let k = 0;
    // a source fading out of another group's slot waits until it is released, so it never holds two lights
    for (let i = 0; i < sources.length; i++) {
      const s = sources[i];
      if (!(s.score > 0) || s._taken === takenGen || !g.fits(s) || (s.slot && s.slot.group !== g)) continue;
      if (k < cap || s.score > pick[k - 1].score) {
        let j = k < cap ? k++ : k - 1;
        while (j > 0 && s.score > pick[j - 1].score) { pick[j] = pick[j - 1]; j--; }
        pick[j] = s;
      }
    }
    for (let i = 0; i < k; i++) { const s = pick[i]; s._taken = takenGen; s._chosen = chosenGen; }
    for (let i = 0; i < cap; i++) { const slot = slots[i]; slot.want = slot.src && slot.src._chosen === chosenGen ? 1 : 0; }
    let wi = 0;
    for (let i = 0; i < cap; i++) {
      while (wi < k && pick[wi].slot) wi++;
      if (wi >= k) break;
      const slot = slots[i];
      if (slot.src && (slot.want || slot.w > 0)) continue;   // kept by its source, or still fading the old one out: next time
      if (slot.src) release(pool, slot);
      const s = pick[wi++];
      slot.src = s; slot.want = 1; s.slot = slot;
      if (g.shadow) setLightShadowAutoUpdate(slot.light, true);   // lit again: render its shadow map every frame
    }
    for (let i = 0; i < k; i++) pick[i] = null;
  }
}

/** Per frame, only for the N slots: fade, follow, flicker, drive the stand-in */
export function update(pool, dt) {
  const step = pool.fade > 0 ? dt / pool.fade : 1;
  for (const g of pool.groups) for (const slot of g.slots) {
    const src = slot.src;
    if (!src) continue;
    const previous = slot.w;
    slot.w = slot.want ? Math.min(1, slot.w + step) : Math.max(0, slot.w - step);
    if (slot.w === 0 && !slot.want) { release(pool, slot); continue; }
    const L = slot.light;
    // Removal returned the source record to its owner. Fade the light as
    // last drawn, without sampling a recycled record, target or flicker.
    if (src.removed) {
      L.intensity *= slot.w / previous;
      L.userData.steadyIntensity *= slot.w / previous;
      continue;
    }
    pool.place(src, L);
    L.color.copy(src.color); L.distance = src.distance; L.decay = src.decay;
    L.intensity = pool.lit(src) * slot.w;
    // The level without flicker: GI's light signature reads this, so a flickering lamp does not wake the bake every frame (dusk and fades still do)
    L.userData.steadyIntensity = litOf(pool, src) * slot.w;
    if (L.isSpotLight) { L.angle = src.angle; L.penumbra = src.penumbra; L.target.updateMatrixWorld(); }
    setGlow(pool, src, slot.w === 1 ? 0 : 1 - slot.w);
  }
}

/** Create one group's real lights (install): they exist from here on, so the startup compile covers them */
export function makeGroup(pool, type, shadow, n) {
  if (n <= 0) return;
  const g = { type, shadow, slots: [], pick: new Array(n).fill(null), fits: type === 'spot' ? s => s.type === 'spot' : shadow ? s => s.type === 'point' && s.castShadow : s => s.type === 'point' };
  for (let i = 0; i < n; i++) {
    const L = type === 'spot' ? new THREE.SpotLight(0xffffff, 0) : new THREE.PointLight(0xffffff, 0);
    L.name = `lightPool_${type}${shadow ? '_shadow' : ''}_${i}`;
    L.userData.fixedCount = true;   // the light-count warning (core/inspect/lightWatch.js) leaves pooled lights out: their number never grows
    L.userData.lightPoolReal = true;   // the native ray code skips it: its source is already a record in the light store
    L.castShadow = shadow;   // fixed at creation: a shadow count that changes recompiles too
    if (shadow) setLightShadowAutoUpdate(L, false);   // no source yet: no shadow passes
    pool.e.scene.add(engineOwned('lightPool', L));
    if (L.isSpotLight) pool.e.scene.add(engineOwned('lightPool', L.target));
    pool.api.lights.push(L);
    g.slots.push({ light: L, group: g, src: null, w: 0, want: 0 });
  }
  pool.groups.push(g);
}
