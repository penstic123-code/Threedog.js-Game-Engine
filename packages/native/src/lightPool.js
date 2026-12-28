// lightPool (native): thousands of light sources (torches, street lamps, neon, muzzle flashes) on a handful of real three lights.
//   const pool = createLightPool(scene, { point: 8, spot: 4 });   // scene.userData.lightPool; the Quality that renders the scene drives pool.update()
//   const lamp = pool.add({ x, y, z }, { type: 'spot', color: 0xffc58a, intensity: 80, distance: 18, glow: headMaterial });
//   lamp.set({ position }); lamp.set({ intensity: 0 }); lamp.remove();
// Same interface as the 3.x lightPool (add / set / remove / light / weight / focus / describe); the slot logic (choice score, assign, fade, groups) is the 3.x one (engine/modules/lights/slots.js), imported, not copied;
// this file only says where a source's position and brightness are read from: its record.
// Where the lights live: every source is one 64-byte record in the scene's LightStore (lightStore.js), in the GPU's light layout. A source's three Light
// object does not exist, nor does a scene-graph node. Changing a source rewrites its record and marks it dirty; only dirty records are uploaded.
// Two roads, decided by the Quality that mounts ReSTIR (setRestir):
//   ReSTIR tier: the store IS the light list ReSTIR samples. No slot limit, every source has weight 1, the real lights stay dark (three filters point/spot lights out).
//   other tiers: the best `point` + `spot` sources by slots.score() hold real three lights (the 3.x slots: fade in/out, no popping), chosen every `every` seconds;
//     a source that has no real light shows its `glow` stand-in, scaled by 1 - weight.
import { Vector3 } from 'three/src/math/Vector3.js';
import { Color } from 'three/src/math/Color.js';
import { lightStoreOf, powerOf, packRecord, lightRecord } from './lightStore.js';
import { makeGroup, release, assign as assignSlots, update as fadeSlots } from '../../engine/modules/lights/slots.js';
import { litOf, setGlow, restoreGlow, glowOf } from '../../engine/modules/lights/sources.js';
import { DUSK } from '../../engine/render/daylight.js';
import { codedError } from '../../engine/core/base/errorHints.js';

const _p = new Vector3(), _q = new Vector3();
const ORIGIN = Object.freeze({ x: 0, y: 0, z: 0 });
const REC = lightRecord();
const posOf = p => (p?.isObject3D ? null : Array.isArray(p) ? new Vector3(p[0], p[1], p[2]) : new Vector3(p.x, p.y, p.z));

/** @param {import('three/src/scenes/Scene.js').Scene} scene
 *  @param {{point?: number, spot?: number, shadows?: number, every?: number, fade?: number, focus?: object | null}} [o]
 *  point / spot: real lights (non-ReSTIR tiers); shadows: extra point lights that cast (on top of `point`); every: seconds between choices; fade: seconds a light takes to move to another source */
export function createLightPool(scene, { point = 8, spot = 0, shadows = 0, every = 0.1, fade = 0.3, focus = null } = {}) {
  const store = lightStoreOf(scene);
  // what slots.js reads: e.scene / api / point / fade / tmp / at as in the 3.x pool; position, lit and place read the record instead of the source's fields
  const pool = { e: { scene }, api: null, fade, tmp: new Vector3(), at: new Vector3(), sources: [], groups: [], daylight: null, timer: Infinity, gen: 0, time: 0, restir: false, frames: 0, anyDusk: false,
    position(src, out) { const o = store.posOf[src.id] * 16, raw = store.raw; return out.set(raw[o], raw[o + 1], raw[o + 2]); },
    lit: src => src.lit,   // refresh() already folded dusk and flicker in
    place(src, L) {
      const o = store.posOf[src.id] * 16, raw = store.raw;
      L.position.set(raw[o], raw[o + 1], raw[o + 2]);
      if (L.isSpotLight) L.target.position.set(raw[o] + raw[o + 8], raw[o + 1] + raw[o + 9], raw[o + 2] + raw[o + 10]);
    } };
  const duskSources = new Set(), followers = new Set(), flickerers = new Set();
  const targetPosition = new Vector3();
  let lastDaylight = null, lastCamera = null;

  // ---- records ----
  const worldPos = (src, out) => src.follow ? (src.follow.updateWorldMatrix?.(true, false), src.follow.getWorldPosition(out)) : out.copy(src.pos);
  /** Rewrite the source's record from its fields (lit = intensity after dusk and flicker) and mark it for upload. */
  function refresh(src, targetPosition = null) {
    const fl = src.flicker ? src.flicker(pool.time, src.index) : 1;
    if (src.removed) return;   // user flicker can release and replace this record
    const lit = litOf(pool, src) * fl;
    const c = src.color, spotType = src.type === 'spot';
    worldPos(src, _p);
    REC.type = spotType ? 2 : 1; REC.x = _p.x; REC.y = _p.y; REC.z = _p.z;
    REC.r = c.r * lit; REC.g = c.g * lit; REC.b = c.b * lit; REC.range = src.distance; REC.decay = src.decay;
    if (spotType) {
      if (src.targetAt) {
        if (targetPosition) src.targetAt.copy(targetPosition);
        else src.target.getWorldPosition(src.targetAt);
        _q.copy(src.targetAt);
      } else if (src.target) _q.copy(src.target); else _q.copy(_p).y -= 1;   // no target: straight down (a ceiling lamp)
      _q.sub(_p).normalize();
      REC.dx = _q.x; REC.dy = _q.y; REC.dz = _q.z; REC.cosOuter = Math.cos(src.angle); REC.cosInner = Math.cos(src.angle * (1 - src.penumbra));
    } else { REC.dx = REC.dy = REC.dz = REC.cosOuter = REC.cosInner = 0; }
    REC.shadowRadius = 1; REC.castShadow = src.castShadow;   // 1 = three's default shadow radius
    packRecord(store.record(src.id), 0, REC);
    store.touch(src.id, powerOf(c.r, c.g, c.b, lit, src.distance, false));
    src.lit = lit;
  }

  function untrack(src) {
    duskSources.delete(src); followers.delete(src); flickerers.delete(src);
    restoreGlow(src);
  }

  // ---- the handle ----
  const KEYS = new Set(['name', 'color', 'intensity', 'distance', 'decay', 'priority', 'angle', 'penumbra', 'target', 'flicker', 'glow', 'dusk', 'position']);
  function apply(src, patch, adding) {
    for (const k in patch) {
      if (k === 'type' || k === 'castShadow') { if (adding) continue; }
      if (!KEYS.has(k)) throw codedError('native-lightpool-option', `lightPool.${adding ? 'add' : 'set'}(): unknown option '${k}' (known: ${[...KEYS].join(', ')}${adding ? ', type, castShadow' : ''})`, TypeError);
      const v = patch[k];
      switch (k) {
        case 'color': src.color.set(v); break;
        case 'position':
          if (v == null) throw codedError('native-lightpool-option', 'lightPool: position must be an Object3D or {x,y,z}', TypeError); src.follow = v?.isObject3D ? v : null; src.pos = v?.isObject3D ? null : src.pos && !Array.isArray(v) ? src.pos.set(v.x, v.y, v.z) : posOf(v);
          // an {x,y,z} update reuses the vector: a thousand moving lights make no garbage
          break;
        case 'target':
          src.target = v;
          src.targetAt = src.type === 'spot' && v?.isObject3D ? src.targetAt ?? new Vector3() : null;
          break;
        case 'flicker': src.flicker = v; if (v) flickerers.add(src); else flickerers.delete(src); break;
        case 'dusk': {
          const d = v === true ? DUSK : v === false || v == null ? null : v;
          if (d !== null && !(typeof d === 'number' && d >= 0 && d <= 1)) throw codedError('native-lightpool-option', `lightPool: dusk is true, false, or a daylight 0..1, got ${JSON.stringify(v)}`, TypeError);
          src.dusk = d; if (d !== null) duskSources.add(src); else duskSources.delete(src); break;
        }
        case 'glow': restoreGlow(src); src.glow = glowOf(v); setGlow(pool, src, pool.restir ? 0 : src.slot ? 1 - src.slot.w : 1); break;
        default: src[k] = v;
      }
    }
    if (src.follow || src.targetAt) followers.add(src); else followers.delete(src);
  }

  const api = {
    /** The real lights (non-ReSTIR tiers): plain three lights in the scene, created once; read them, the pool sets their position, colour, intensity */
    lights: [],
    /** Distance is measured from this Object3D / position; null = the camera */
    focus,
    /** Daylight 0..1 for sources with `dusk` (null: day value kept; no calendar in native, the game sets this) */
    get daylight() { return pool.daylight; },
    set daylight(d) { pool.daylight = d; },
    /** Number of sources */
    get count() { return pool.sources.length; },
    store,
    /** Register a light source at a position (Object3D: it follows that object); returns { set(patch), remove(), light, intensity, weight } */
    add(position, o = {}) {
      const type = o.type ?? 'point';
      if (type !== 'point' && type !== 'spot') throw codedError('native-lightpool-option', `lightPool.add(): type must be 'point' or 'spot', got ${JSON.stringify(type)}`, TypeError);
      const src = { id: -1, index: pool.sources.length, seq: pool.gen++, type, castShadow: !!o.castShadow, follow: null, pos: null, color: new Color(0xffffff), intensity: 1, distance: 10, decay: 2,
        priority: 1, angle: Math.PI / 4, penumbra: 0.3, target: null, targetAt: null, flicker: null, name: null, glow: null, dusk: null, slot: null, score: 0, lit: 0, removed: false, handle: null };
      try {
        apply(src, { ...o, position }, true);
        src.id = store.add();
        refresh(src);
      } catch (error) {
        if (src.id !== -1) store.remove(src.id);
        untrack(src);
        throw error;
      }
      src.index = pool.sources.length;
      pool.sources.push(src);
      pool.timer = Infinity;
      return src.handle = {
        /** The real light lighting this source now (null while it has none, always null on the ReSTIR tier) */
        get light() { return pool.restir ? null : src.slot?.light ?? null; },
        /** The source's intensity now after dusk and flicker, on every tier (the real lights are dark on the ReSTIR tier, so read this, not `light.intensity`) */
        get intensity() { return pool.lit(src); },
        /** How much of its light it has, 0-1 (1 on the ReSTIR tier: no slot limit) */
        get weight() { return pool.restir ? 1 : src.slot?.w ?? 0; },
        set(patch) { if (src.removed) return this; apply(src, patch, false); refresh(src); pool.timer = Infinity; return this; },
        remove() {
          if (src.removed) return;
          src.removed = true;
          const last = pool.sources.pop();
          if (last !== src) { pool.sources[src.index] = last; last.index = src.index; }
          if (src.slot) src.slot.want = 0;
          untrack(src);
          store.remove(src.id);
          pool.timer = Infinity;
        },
      };
    },
    /** Which road the lights take: true = the store is sampled by ReSTIR (set by Quality before the first frame) */
    setRestir(on) {
      if (pool.restir === on) return;
      pool.restir = on;
      for (const g of pool.groups) for (const s of g.slots) release(pool, s);
      for (const src of pool.sources) { src.slot = null; if (src.glow) setGlow(pool, src, on ? 0 : 1); }
      pool.timer = Infinity;
    },

    /** Once per frame, before drawing: follow moving objects, flicker, dusk, and (non-ReSTIR) choose + fade the real lights. `camera` = where distance is measured from. */
    update(dt, camera) {
      const t0 = performance.now();
      pool.time += dt;
      if (camera) lastCamera = camera;
      if (pool.daylight !== lastDaylight) { lastDaylight = pool.daylight; for (const s of duskSources) refresh(s); }
      let lastTarget = null;
      for (const s of followers) {
        if (s.flicker) continue;   // refreshed below
        if (s.targetAt) {
          if (lastTarget !== s.target) {
            lastTarget = s.target;
            lastTarget.getWorldPosition(targetPosition);
          }
          if (!targetPosition.equals(s.targetAt)) { refresh(s, targetPosition); continue; }
        }
        if (!s.follow) continue;
        worldPos(s, _p);
        const r = store.record(s.id);
        if (r[0] !== _p.x || r[1] !== _p.y || r[2] !== _p.z) refresh(s, targetPosition);
      }
      for (const s of flickerers) refresh(s);
      if (!pool.restir && pool.groups.length) {
        if ((pool.timer += dt) >= every) { pool.timer = 0; assignSlots(pool, api.focus ?? lastCamera ?? ORIGIN); }
        fadeSlots(pool, dt);
      }
      store.cpuMs += performance.now() - t0;
      pool.frames++;
    },
    /** CPU time spent on lights per frame since the last call (pool update + hand sync + upload), ms; resets the counter */
    takeCpuMs() { const v = pool.frames ? store.cpuMs / pool.frames : 0; store.cpuMs = 0; pool.frames = 0; return v; },
    describe() {
      let lit = 0, shadowLights = 0;
      for (const g of pool.groups) for (const s of g.slots) { if (s.src && s.w > 0) lit++; if (g.shadow) shadowLights++; }
      return { mode: pool.restir ? 'restir' : 'slots', sources: pool.sources.length, lights: api.lights.length, lit: pool.restir ? pool.sources.length : lit, shadows: shadowLights,
        gpu: { records: store.n, lastUploadRecords: store.uploads.records, lastUploadWrites: store.uploads.writes, aliasRebuilt: !!store.uploads.alias } };
    },
    dispose() {
      for (const L of api.lights) { L.removeFromParent(); L.target?.removeFromParent(); L.dispose(); }
      for (const src of pool.sources.slice()) src.handle.remove();
      api.lights.length = 0; pool.groups.length = 0;
      delete scene.userData.lightPool;
    },
  };

  // ---- the real lights (slots), non-ReSTIR tiers ----
  pool.api = api;
  makeGroup(pool, 'point', true, shadows);
  makeGroup(pool, 'point', false, point);
  makeGroup(pool, 'spot', false, spot);

  scene.userData.lightPool = api;
  return api;
}
