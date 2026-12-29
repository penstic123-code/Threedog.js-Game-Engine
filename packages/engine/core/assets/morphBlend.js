// Morph target weight blending on Animator (setMorph / getMorph / morphNames).
// Indexes every mesh under anim.root that carries morphTargetDictionary + morphTargetInfluences,
// supports smooth fade transitions, restores baseline weights on null release or dispose(), and pauses while held.
import { readParams, keysSchema } from '../base/params.js';
import { codedError } from '../base/errorHints.js';
import { warnMissing } from '../base/validate.js';

const MORPH_KEYS = ['fade'];

function ensureIndex(anim) {
  if (anim._morphIndex) return anim._morphIndex;
  const idx = new Map();
  anim.root.traverse(o => {
    const dict = o.morphTargetDictionary, inf = o.morphTargetInfluences;
    if (!dict || !inf) return;
    for (const [name, i] of Object.entries(dict)) {
      if (!Number.isInteger(i) || i < 0 || i >= inf.length) continue;
      let list = idx.get(name);
      if (!list) idx.set(name, list = []);
      list.push({ mesh: o, index: i, base: 0 });
    }
  });
  anim._morphIndex = idx;
  return idx;
}

function capture(bindings) {
  for (const b of bindings) b.base = b.mesh.morphTargetInfluences?.[b.index] ?? 0;
}

function writeBindings(bindings, v = null) {
  for (let i = 0; i < bindings.length; i++) {
    const b = bindings[i];
    if (b.mesh.morphTargetInfluences) b.mesh.morphTargetInfluences[b.index] = v ?? b.base;
  }
}

/** @internal Return sorted unique morph target names across all meshes under anim.root */
export function morphNames(anim) {
  return [...ensureIndex(anim).keys()].sort();
}

/** @internal Read current weight for morph target name (active override or live mesh influence, 0 if missing) */
export function getMorph(anim, name) {
  const ov = anim._morphs?.get(name);
  if (ov) return ov.cur;
  const bindings = ensureIndex(anim).get(name);
  if (!bindings?.length) return 0;
  return bindings[0].mesh.morphTargetInfluences?.[bindings[0].index] ?? 0;
}

/** @internal Set or release (weight: null) a morph target weight override with optional fade seconds */
export function setMorph(anim, name, weight, opts = {}) {
  const o = readParams('anim.setMorph()', keysSchema(MORPH_KEYS), opts);
  const fade = o.fade ?? 0;
  if (!(Number.isFinite(fade) && fade >= 0)) {
    throw codedError('engine-misuse', `anim.setMorph(): fade must be a number >= 0, got ${JSON.stringify(o.fade)}`);
  }
  const idx = ensureIndex(anim);
  const bindings = idx.get(name);
  if (!bindings) {
    warnMissing('morph', name, morphNames(anim));
    return false;
  }
  if (weight == null) {
    if (!anim._morphs?.delete(name)) return true;
    writeBindings(bindings);
    if (!anim._morphs?.size && !anim._ik.length && !anim._maskLayers.length && !anim.hasClips) anim._leave();
    return true;
  }
  if (!Number.isFinite(weight)) {
    throw codedError('engine-misuse', `anim.setMorph(): weight must be a finite number (0..1) or null, got ${JSON.stringify(weight)}`);
  }
  const target = Math.max(0, Math.min(1, weight));
  const map = anim._morphs ?? (anim._morphs = new Map());
  const prev = map.get(name);
  if (!prev) capture(bindings);
  const start = prev ? prev.cur : (bindings[0].mesh.morphTargetInfluences?.[bindings[0].index] ?? bindings[0].base);
  const cur = fade === 0 ? target : start;
  const rate = fade > 0 ? Math.abs(target - start) / fade : Infinity;
  map.set(name, { cur, target, rate, bindings });
  if (fade === 0 && !anim.held) writeBindings(bindings, target);
  anim._join();
  return true;
}

/** @internal Three skips writes for unchanged samples. Start each mix from the last unmodified sample. */
export function morphRestore(anim) {
  for (const st of anim._morphs.values()) writeBindings(st.bindings);
}

/** @internal Advance active morph fades and apply overrides after mixer.update (skipped while held) */
export function morphStep(anim, dt) {
  const map = anim._morphs;
  if (!map?.size) return;
  for (const st of map.values()) {
    if (st.cur !== st.target) {
      if (st.rate === Infinity) {
        st.cur = st.target;
      } else if (dt > 0) {
        const step = st.rate * dt;
        st.cur = st.cur < st.target ? Math.min(st.target, st.cur + step) : Math.max(st.target, st.cur - step);
      }
    }
    if (anim.hasClips) capture(st.bindings);
    writeBindings(st.bindings, st.cur);
  }
}

/** @internal Restore all overridden morph target weights back to their captured baselines on dispose() */
export function morphClear(anim) {
  const map = anim._morphs;
  if (!map?.size) return;
  morphRestore(anim);
  map.clear();
}

/** @internal Plain-data summary of active morph target overrides for anim.describe() */
export function morphDescribe(anim) {
  const map = anim._morphs;
  if (!map?.size) return null;
  const out = {};
  for (const [name, st] of map) out[name] = Math.round(st.cur * 1000) / 1000;
  return out;
}
