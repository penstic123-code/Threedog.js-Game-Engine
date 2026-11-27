// Bone-mask animation layers (anim.addLayer) and 2D directional blend spaces (blend2d on AnimatorState).
// Why a separate mixer per masked layer: three's AnimationMixer blends competing tracks on one mixer by weight sum, which dilutes lower-body
// locomotion when a full-body attack clip plays. Filtering a layer's clips down to tracks targeting the masked bones and slerping those bones
// over the base mixer's pose keeps the unmasked skeleton 100% on base locomotion and crossfades the masked subtree cleanly in and out.
import * as THREE from 'three';
import { readParams, keysSchema } from '../base/params.js';
import { codedError } from '../base/errorHints.js';
import { warnMissing } from '../base/validate.js';

const LAYER_KEYS = ['name', 'mask', 'states', 'transitions', 'weight', 'fade'];
const SET_KEYS = ['weight', 'fade'];
const GO_KEYS = ['fade'];

const UPPER_ROOT = /spine|chest|torso|upper.?body|abdomen|bust/i;
const ARM_NECK = /clavicle|collar|shoulder|arm|hand|finger|thumb|wrist|neck|head|jaw|eye/i;
const LOWER_ROOT = /thigh|up.?leg|upper.?leg|leg|hip.?[lr]|^[lr].?hip/i;
const PELVIS_SKIP = /hips|pelvis|root|armature/i;

/** Parse the target node name out of a three.js track name ('Armature|Spine1.quaternion' -> 'Spine1') */
function trackBoneName(trackName) {
  const dot = trackName.lastIndexOf('.');
  const path = dot >= 0 ? trackName.slice(0, dot) : trackName;
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('|'));
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function addSubtree(node, set, excluded) {
  if (!node || excluded.has(node)) return;
  if (node.isBone) set.add(node);
  for (const c of node.children) addSubtree(c, set, excluded);
}

function findBone(root, name) {
  return root.getObjectByName(name) ?? root.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(name)) ?? null;
}

/** Resolve mask ('upper' | 'lower' | bone name(s) | { include, exclude, subtree }) into an ordered array of Bone objects */
function resolveBoneMask(root, mask, where = 'anim.addLayer()') {
  const allBones = [];
  root.traverse(o => { if (o.isBone) allBones.push(o); });
  if (!allBones.length) throw codedError('engine-misuse', `${where}: model has no Bone nodes to mask`);

  const set = new Set(), excluded = new Set();
  if (mask === 'upper') {
    // Exclude leg subtrees first so a spine parented strangely never pulls legs in
    for (const b of allBones) if (LOWER_ROOT.test(b.name) && !UPPER_ROOT.test(b.name)) addSubtree(b, excluded, new Set());
    for (const b of allBones) {
      if (excluded.has(b) || PELVIS_SKIP.test(b.name)) continue;
      if (UPPER_ROOT.test(b.name) || ARM_NECK.test(b.name)) addSubtree(b, set, excluded);
    }
  } else if (mask === 'lower') {
    for (const b of allBones) if (LOWER_ROOT.test(b.name) && !PELVIS_SKIP.test(b.name)) addSubtree(b, set, excluded);
  } else {
    const spec = typeof mask === 'string' || Array.isArray(mask) ? { include: mask, subtree: true } : mask;
    if (!spec || typeof spec !== 'object' || !spec.include) {
      throw codedError('engine-misuse', `${where}: mask must be 'upper', 'lower', a bone name / array of names, or { include, exclude?, subtree? }`);
    }
    const inc = [spec.include].flat().filter(Boolean);
    const exc = [spec.exclude ?? []].flat().filter(Boolean);
    const sub = spec.subtree !== false;
    for (const n of exc) {
      const b = findBone(root, n);
      if (b) { if (sub) addSubtree(b, excluded, new Set()); else excluded.add(b); }
    }
    for (const n of inc) {
      const b = findBone(root, n);
      if (!b) throw codedError('engine-misuse', `${where}: bone '${n}' not found in skeleton (${allBones.map(x => x.name).join(', ')})`);
      if (sub) addSubtree(b, set, excluded);
      else if (!excluded.has(b)) set.add(b);
    }
  }
  const list = allBones.filter(b => set.has(b));
  if (!list.length) {
    throw codedError('engine-misuse', `${where}: mask ${JSON.stringify(mask)} matched 0 bones (skeleton bones: ${allBones.map(x => x.name).join(', ')})`);
  }
  return list;
}

/**
 * 2D Gradient Band Interpolation (Johansen 2009, polar-aware for directional strafe rings).
 * Writes normalized weights into a cached Float64Array on `def` (zero per-frame allocation).
 */
export function computeBlend2D(def, params) {
  const pts = def.blend2d, n = pts.length;
  const pNames = def.params ?? ['moveX', 'moveZ'];
  const qx = params[pNames[0]] ?? 0, qz = params[pNames[1]] ?? 0;
  const out = (def._b2w && def._b2w.length === n) ? def._b2w : (def._b2w = new Float64Array(n));
  if (n === 0) return out;
  if (n === 1) { out[0] = 1; return out; }

  let sum = 0;
  for (let i = 0; i < n; i++) {
    const [ix, iz] = pts[i].at;
    const dxQ = qx - ix, dzQ = qz - iz;
    if (dxQ * dxQ + dzQ * dzQ < 1e-10) {
      out.fill(0); out[i] = 1;
      return out;
    }
    let hi = 1;
    const iLen = Math.hypot(ix, iz);
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const [jx, jz] = pts[j].at;
      const jLen = Math.hypot(jx, jz);
      let v;
      // Polar directional band when both samples sit off the origin: prevents opposite strafe leakage and keeps circular speed rings smooth
      if (iLen > 1e-4 && jLen > 1e-4) {
        const avgR = (iLen + jLen) * 0.5, qLen = Math.hypot(qx, qz);
        const drIJ = (jLen - iLen) / avgR, drIQ = (qLen - iLen) / avgR;
        const angIJ = Math.atan2(ix * jz - iz * jx, ix * jx + iz * jz);
        const angIQ = qLen > 1e-5 ? Math.atan2(ix * qz - iz * qx, ix * qx + iz * qz) : 0;
        const denom = drIJ * drIJ + angIJ * angIJ;
        v = denom > 1e-8 ? 1 - (drIQ * drIJ + angIQ * angIJ) / denom : 1;
      } else {
        const gx = jx - ix, gz = jz - iz;
        const denom = gx * gx + gz * gz;
        v = denom > 1e-8 ? 1 - (dxQ * gx + dzQ * gz) / denom : 1;
      }
      if (v <= 0) { hi = 0; break; }
      if (v < hi) hi = v;
    }
    out[i] = hi;
    sum += hi;
  }
  if (sum > 1e-8) { for (let i = 0; i < n; i++) out[i] /= sum; }
  else out[0] = 1;
  return out;
}

/** Create a masked animation layer attached to `anim` */
export function createMaskLayer(anim, findClip, opts = {}) {
  const o = readParams('anim.addLayer()', keysSchema(LAYER_KEYS), opts);
  anim._layerSeq = (anim._layerSeq ?? 0) + 1;
  const name = o.name ?? (typeof o.mask === 'string' ? o.mask : `layer#${anim._layerSeq}`);
  const bones = resolveBoneMask(anim.root, o.mask ?? 'upper', `anim.addLayer('${name}')`);
  const boneNames = new Set(bones.map(b => b.name));
  for (const b of bones) boneNames.add(THREE.PropertyBinding.sanitizeNodeName(b.name));

  const baseQ = bones.map(() => new THREE.Quaternion());
  const baseP = bones.map(() => new THREE.Vector3());
  const mixer = new THREE.AnimationMixer(anim.root);
  const filteredClips = new Map();
  const actions = new Map();

  const statesOf = st => o.states?.[st] ?? anim.states[st];
  const fadeFor = (from, to, f) => {
    const tr = o.transitions ?? anim.transitions;
    return f ?? tr[`${from}>${to}`] ?? tr[`*>${to}`] ?? tr[`${from}>*`] ?? o.fade ?? anim.fade;
  };

  function maskedAction(clipName) {
    if (actions.has(clipName)) return actions.get(clipName);
    const src = findClip(anim.clips, clipName);
    if (!src) return null;
    let sub = filteredClips.get(src);
    if (!sub) {
      const tracks = src.tracks.filter(t => boneNames.has(trackBoneName(t.name)));
      sub = new THREE.AnimationClip(`${src.name}__mask_${name}`, src.duration, tracks);
      filteredClips.set(src, sub);
    }
    const act = mixer.clipAction(sub);
    actions.set(clipName, act);
    return act;
  }

  const st = {
    name, bones, mixer,
    weight: o.weight !== undefined ? Math.max(0, Math.min(1, o.weight)) : 1,
    fade: o.fade ?? anim.fade,
    state: null,
    layers: [],
    returnTo: null,
    driven: null,
    t: 0,
    dead: false,
  };

  const heldElsewhere = (a, cur) => st.layers.some(l => l !== cur && !(l.w === 0 && l.target === 0) && l.actions.some(x => x.a === a));

  function syncWeights() {
    let sum = 0;
    for (const l of st.layers) { sum += l.w; for (const x of l.actions) x.a.setEffectiveWeight(0); }
    if (sum <= 0) return;
    for (const l of st.layers) {
      const lw = l.w / sum;
      const bw = l.def.blend2d ? computeBlend2D(l.def, anim.params) : l.def.blend ? anim._blend(l.def) : [1];
      let dur = 0, moveShare = 0;
      for (let i = 0; i < l.actions.length; i++) {
        const pt = l.def.blend2d?.[i];
        if (pt && pt.at[0] === 0 && pt.at[1] === 0) continue;
        dur += bw[i] * l.actions[i].a.getClip().duration;
        moveShare += bw[i];
      }
      const meanDur = moveShare > 1e-4 ? dur / moveShare : 0;
      for (let i = 0; i < l.actions.length; i++) {
        const { a } = l.actions[i];
        a.setEffectiveWeight(a.weight + lw * bw[i]);
        const pt = l.def.blend2d?.[i];
        const isIdleCenter = pt && pt.at[0] === 0 && pt.at[1] === 0;
        if ((l.def.blend || l.def.blend2d) && l.def.sync !== false && meanDur > 0 && !isIdleCenter) {
          a.setEffectiveTimeScale(a.getClip().duration / meanDur);
        }
      }
    }
  }

  function enter(stateName, fadeOverride) {
    if (!anim.hasClips) return null;
    if (stateName == null) {
      const f = fadeOverride ?? st.fade, rate = f > 0 ? 1 / f : 1e9;
      for (const l of st.layers) { l.target = 0; l.rate = rate; }
      st.state = null; st.returnTo = null;
      return null;
    }
    const def = statesOf(stateName);
    if (!def) {
      const known = [...new Set([...Object.keys(anim.states), ...Object.keys(o.states ?? {})])];
      warnMissing('animState', stateName, known);
      return null;
    }
    const clipList = def.blend2d ? def.blend2d.map(b => b.clip) : def.blend ? def.blend.map(b => b.clip) : [def.clip];
    const acts = clipList.map(clip => ({ a: maskedAction(clip), clip }));
    if (acts.some(x => !x.a)) return null;
    const f = fadeFor(st.state, stateName, fadeOverride), rate = f > 0 ? 1 / f : 1e9;
    for (const l of st.layers) { l.target = 0; l.rate = rate; }
    let layer = st.layers.find(l => l.name === stateName);
    if (!layer) {
      layer = { name: stateName, def, w: f === 0 ? 1 : 0, actions: acts };
      st.layers.push(layer);
      for (const { a } of acts) {
        if (!heldElsewhere(a, layer)) a.reset().setEffectiveTimeScale(1).setEffectiveWeight(0);
        if (def.loop === false) { a.setLoop(THREE.LoopOnce, 1); a.clampWhenFinished = true; } else a.setLoop(THREE.LoopRepeat, Infinity);
        a.play();
      }
    } else if (def.loop === false) {
      for (const { a } of acts) a.reset().play();
    }
    Object.assign(layer, { target: 1, rate, done: false, once: false, driven: false });
    for (const { a } of acts) a.paused = false;
    st.state = stateName;
    syncWeights();
    return acts[0].a;
  }

  mixer.addEventListener('finished', ev => {
    const layer = st.layers.find(l => l.name === st.state);
    if (!layer || layer.driven || !layer.actions.some(x => x.a === ev.action)) return;
    layer.done = true;
    anim.engine.events.emit('anim:end', { root: anim.root, state: layer.name, layer: st.name });
    const next = layer.def.then ?? st.returnTo ?? null;
    st.returnTo = null;
    enter(next);
  });

  st.saved = false;
  st.restore = () => {
    if (!st.saved) return;
    for (let i = 0; i < bones.length; i++) {
      bones[i].quaternion.copy(baseQ[i]);
      bones[i].position.copy(baseP[i]);
    }
    st.saved = false;
  };
  st.step = dt => {
    if (!st.layers.length) return;
    let j = 0, activeSum = 0;
    for (const l of st.layers) {
      if (l.w < l.target) l.w = Math.min(l.target, l.w + dt * l.rate);
      else if (l.w > l.target) l.w = Math.max(l.target, l.w - dt * l.rate);
      if (l.w === 0 && l.target === 0) {
        for (const { a } of l.actions) if (!heldElsewhere(a, l)) a.setEffectiveWeight(0).stop();
        continue;
      }
      activeSum += l.w;
      st.layers[j++] = l;
    }
    st.layers.length = j;
    const blendAlpha = Math.min(1, activeSum) * st.weight;
    if (blendAlpha <= 0) return;
    for (let i = 0; i < bones.length; i++) {
      baseQ[i].copy(bones[i].quaternion);
      baseP[i].copy(bones[i].position);
    }
    st.saved = true;
    syncWeights();
    mixer.update(dt);
    if (blendAlpha < 1) {
      for (let i = 0; i < bones.length; i++) {
        bones[i].quaternion.slerpQuaternions(baseQ[i], bones[i].quaternion, blendAlpha);
        bones[i].position.lerpVectors(baseP[i], bones[i].position, blendAlpha);
      }
    }
  };

  const handle = {
    get name() { return st.name; },
    get state() { return st.state; },
    go(stateName, goOpts) {
      if (st.dead) return null;
      const fade = goOpts === undefined ? undefined : readParams('layer.go()', keysSchema(GO_KEYS), goOpts).fade;
      if (st.driven) return st.layers.find(l => l.name === st.driven)?.actions[0].a ?? null;
      if (stateName == null) return enter(null, fade);
      const cur = st.layers.find(l => l.name === st.state && l.target === 1);
      if (cur && stateName === st.state && !cur.done) return cur.actions[0].a;
      if ((cur?.def.lock || cur?.once) && !cur.done) return cur.actions[0].a;
      return enter(stateName, fade);
    },
    action(actName, actOpts) {
      if (st.dead) return null;
      const prev = st.state;
      let def = statesOf(actName);
      if (!def) {
        if (!findClip(anim.clips, actName)) return null;
        (o.states ??= {})[actName] = def = { clip: actName, loop: false, lock: true };
      }
      const a = handle.go(actName, actOpts);
      if (a && st.state === actName) {
        if (def.loop === false) st.layers.find(l => l.name === actName).once = true;
        if (!def.then && prev !== actName) st.returnTo = prev;
      }
      return a;
    },
    sync(stateName, t = 0) {
      if (st.dead) return null;
      if (stateName == null) {
        const l = st.driven && st.layers.find(x => x.name === st.driven);
        if (l) { l.driven = false; l.done = true; for (const { a } of l.actions) a.paused = false; }
        st.driven = null;
        enter(null, 0);
        return null;
      }
      if (st.driven !== stateName || !st.layers.some(l => l.name === stateName && l.target === 1)) {
        st.driven = null;
        if (!enter(stateName, 0)) return null;
        const l = st.layers.find(x => x.name === stateName);
        l.driven = true; st.driven = stateName;
        for (const { a } of l.actions) { a.paused = true; a.enabled = true; }
      }
      st.t = t;
      const def = statesOf(stateName), l = st.layers.find(x => x.name === stateName);
      for (const { a } of l.actions) a.time = anim._clipTime(def, a.getClip().duration, t);
      return l.actions[0].a;
    },
    set(patch = {}) {
      if (st.dead) return handle;
      const s = readParams('layer.set()', keysSchema(SET_KEYS), patch);
      if (s.weight !== undefined) st.weight = Math.max(0, Math.min(1, s.weight));
      if (s.fade !== undefined && s.fade >= 0) st.fade = s.fade;
      return handle;
    },
    describe() {
      const activeSum = st.layers.reduce((s, l) => s + l.w, 0);
      return {
        name: st.name, state: st.state,
        weight: Math.round(Math.min(1, activeSum) * st.weight * 1000) / 1000,
        bones: bones.length,
      };
    },
    remove() {
      if (st.dead) return;
      st.dead = true;
      const idx = anim._maskLayers.indexOf(st);
      if (idx >= 0) anim._maskLayers.splice(idx, 1);
      if (!anim._held) st.restore();
      mixer.stopAllAction();
      mixer.uncacheRoot(anim.root);
      actions.clear();
      filteredClips.clear();
      st.layers.length = 0;
      if (!anim._maskLayers.length && !anim._ik.length && !anim.hasClips) anim._dropHook();
    },
  };
  st.handle = handle;
  anim._maskLayers.push(st);
  anim._needHook();
  return handle;
}
