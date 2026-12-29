// Bone-mask animation layers (anim.addLayer) and 2D directional blend spaces (blend2d on AnimatorState).
// Why a separate mixer per masked layer: three's AnimationMixer blends competing tracks on one mixer by weight sum, which dilutes lower-body
// locomotion when a full-body attack clip plays. Filtering a layer's clips down to tracks targeting the masked bones and slerping those bones
// over the base mixer's pose keeps the unmasked skeleton 100% on base locomotion and crossfades the masked subtree cleanly in and out.
import * as THREE from 'three/webgpu';
import { readParams, keysSchema } from '../base/params.js';
import { codedError } from '../base/errorHints.js';
import { warnOnce, warnMissing } from '../base/validate.js';
import { ikRestore, ikResync } from './ik.js';
import {
  GO_KEYS, shortClipName, validateStateDefs, resolveFade, enterLayerState, releaseDriven, stepLayers,
} from './clipLayer.js';

const LAYER_KEYS = ['name', 'mask', 'states', 'transitions', 'weight', 'fade', 'blendMode'];
const SET_KEYS = ['weight', 'fade'];
const ONE = Object.freeze([1]);
const PROP_BIT = { quaternion: 1, position: 2, scale: 4 };
const BLEND2D_CACHE = new WeakMap();
const _dq = new THREE.Quaternion(), _qTmp = new THREE.Quaternion(), _dp = new THREE.Vector3();

const UPPER_ROOT = /spine|chest|torso|upper.?body|abdomen|bust/i;
const ARM_NECK = /clavicle|collar|shoulder|arm|hand|finger|thumb|wrist|neck|head|jaw|eye/i;
const LOWER_ROOT = /thigh|up.?leg|upper.?leg|leg|hip.?[lr]|^[lr].?hip/i;
const PELVIS_SKIP = /hips|pelvis|root|armature/i;

/** @internal 'Rig.bones[Spine].position' targets Spine, not the containing Rig. */
export function trackBoneName(parsed) {
  return (parsed.objectName === 'bones' ? parsed.objectIndex : parsed.nodeName) ?? '';
}

function addSubtree(node, set, excluded) {
  if (!node || excluded.has(node)) return;
  if (node.isBone) set.add(node);
  for (const c of node.children) addSubtree(c, set, excluded);
}

/** A node by name; the name as written in Blender ('Foot.L') also finds the glTF one ('FootL', three drops the dots) */
export function findBone(root, name) {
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
 * Writes normalized weights into a WeakMap-cached Float64Array keyed by `def` (works on frozen presets, zero per-frame allocation).
 */
export function computeBlend2D(def, params) {
  const pts = def.blend2d, n = pts.length;
  const pNames = def.params ?? ['moveX', 'moveZ'];
  const qx = params[pNames[0]] ?? 0, qz = params[pNames[1]] ?? 0;
  let out = BLEND2D_CACHE.get(def);
  if (!out || out.length !== n) { out = new Float64Array(n); BLEND2D_CACHE.set(def, out); }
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

/** @internal Shared blend-weight + stride-sync calculation for both Animator and maskLayer */
export function syncLayerWeights(layers, params, blend1D) {
  let total = 0;
  for (const l of layers) { total += l.w; for (const x of l.actions) x.a.setEffectiveWeight(0); }
  if (total <= 0) return;
  for (const l of layers) {
    const lw = l.w / total;
    const bw = l.def.blend2d ? computeBlend2D(l.def, params) : l.def.blend ? blend1D(l.def) : ONE;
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

/** Create a masked animation layer attached to `anim` */
export function createMaskLayer(anim, findClip, opts = {}) {
  const o = readParams('anim.addLayer()', keysSchema(LAYER_KEYS), opts);
  const ownStates = o.states ? { ...o.states } : {};
  anim._layerSeq = (anim._layerSeq ?? 0) + 1;
  const name = o.name ?? (typeof o.mask === 'string' ? o.mask : `layer#${anim._layerSeq}`);
  const blendMode = o.blendMode ?? 'override';
  if (blendMode !== 'override' && blendMode !== 'additive') {
    throw codedError('engine-misuse', `anim.addLayer('${name}'): blendMode must be 'override' or 'additive', got ${JSON.stringify(o.blendMode)}`);
  }
  const knownStates = { ...anim.states, ...ownStates };
  for (const p of validateStateDefs(ownStates, anim.clips, knownStates, st => `states.${st}`, `anim.addLayer('${name}')`, anim.hasClips)) {
    warnOnce(p);
  }
  const bones = resolveBoneMask(anim.root, o.mask ?? 'upper', `anim.addLayer('${name}')`);
  const boneByName = new Map();
  for (const b of bones) { boneByName.set(b.name, b); boneByName.set(THREE.PropertyBinding.sanitizeNodeName(b.name), b); }
  // Why the mixer animates stand-in nodes, never the real bones: three's PropertyMixer writes a binding only when its value changed since the
  // last frame, and puts each binding's bind-time value back when its last action stops. The bones are reset to the base pose every frame
  // (restore), so on the real bones the masked pose vanished whenever clip time stood still (pause, hit-stop, sync at the fixed rate) and an old
  // pose flashed on fade-out / remove(). The stand-ins keep the mask pose; step() blends it onto the bones the active clips key.
  const proxyRoot = new THREE.Object3D();
  const slots = [];            // one per animated bone: { bone, proxy, bits, q, p, s }; q/p/s hold the base pose saved before blending
  const slotOf = new Map();    // track node name -> slot index
  const keysOf = new Map();    // filtered clip -> flat [slot index, property bit, ...]
  const mixer = new THREE.AnimationMixer(proxyRoot);
  const filteredClips = new Map();
  const actions = new Map();

  function slotFor(nodeName) {
    let i = slotOf.get(nodeName);
    if (i === undefined) {
      const bone = boneByName.get(nodeName), proxy = new THREE.Object3D();
      proxy.name = nodeName;
      const bp = anim._bindPose?.get(bone);
      const refQ = bp ? new THREE.Quaternion(bp[0], bp[1], bp[2], bp[3]) : bone.quaternion.clone();
      const refP = bp ? new THREE.Vector3(bp[4], bp[5], bp[6]) : bone.position.clone();
      const refS = bp ? new THREE.Vector3(bp[7], bp[8], bp[9]) : bone.scale.clone();
      proxy.quaternion.copy(refQ); proxy.position.copy(refP); proxy.scale.copy(refS);
      proxyRoot.add(proxy);
      i = slots.push({
        bone, proxy, bits: 0,
        q: new THREE.Quaternion(), p: new THREE.Vector3(), s: new THREE.Vector3(),
        refQInv: refQ.clone().invert(), refP, refS,
      }) - 1;
      slotOf.set(nodeName, i);
    }
    return i;
  }

  const statesOf = st => ownStates[st] ?? anim.states[st];
  const fadeFor = (from, to, f) => resolveFade(o.transitions ?? anim.transitions, from, to, st.fade, f);

  function maskedAction(clipName) {
    if (actions.has(clipName)) return actions.get(clipName);
    const src = findClip(anim.clips, clipName);
    if (!src) return null;
    let sub = filteredClips.get(src);
    if (!sub) {
      // only TRS tracks: the stand-ins are plain Object3Ds, and a bone has nothing else to animate
      const tracks = [], keys = [];
      for (const track of src.tracks) {
        const path = THREE.PropertyBinding.parseTrackName(track.name);
        const target = trackBoneName(path);
        // A literal pipe name elsewhere in the rig still belongs to that node.
        const name = target.includes('|') && !boneByName.has(target) && !anim.root.getObjectByName(target)
          ? target.slice(target.lastIndexOf('|') + 1) : target;
        if (!name || !boneByName.has(name) || !Object.hasOwn(PROP_BIT, path.propertyName)) continue;
        // The proxy has no skeleton. Bind aliases directly to its named child,
        // leaving the source track for the base mixer and other instances.
        if (path.objectName === 'bones' || target !== name) {
          const copy = track.clone();
          copy.name = name + track.name.slice(track.name.lastIndexOf('.'));
          tracks.push(copy);
        } else tracks.push(track);
        keys.push(slotFor(name), PROP_BIT[path.propertyName]);
      }
      sub = new THREE.AnimationClip(`${src.name}__mask_${name}`, src.duration, tracks);
      keysOf.set(sub, keys);
      filteredClips.set(src, sub);
    }
    const act = mixer.clipAction(sub);
    actions.set(clipName, act);
    return act;
  }

  const st = {
    name, bones, mixer, blendMode,
    weight: o.weight !== undefined ? Math.max(0, Math.min(1, o.weight)) : 1,
    fade: o.fade ?? anim.fade,
    state: null,
    layers: [],
    returnTo: null,
    driven: null,
    t: 0,
    dead: false,
  };

  const syncWeights = () => syncLayerWeights(st.layers, anim.params, d => anim._blend(d));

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
      const known = [...new Set([...Object.keys(anim.states), ...Object.keys(ownStates)])];
      warnMissing('animState', stateName, known);
      return null;
    }
    const a = enterLayerState({
      layers: st.layers,
      def,
      stateName,
      fadeSec: fadeFor(st.state, stateName, fadeOverride),
      getAction: clip => maskedAction(clip),
      initialWeight: f => (f === 0 ? 1 : 0),
      syncWeights,
    });
    if (a) st.state = stateName;
    return a;
  }

  mixer.addEventListener('finished', ev => {
    if (st.dead) return;
    const layer = st.layers.find(l => l.name === st.state);
    if (!layer || layer.driven || !layer.actions.some(x => x.a === ev.action)) return;
    layer.done = true;
    const finishedState = layer.name;
    const next = layer.def.then ?? st.returnTo ?? null;
    st.returnTo = null;
    anim.engine.events.emit('anim:end', { root: anim.root, state: finishedState, layer: st.name });
    if (!st.dead && st.state === finishedState) enter(next);
  });

  st.saved = false;
  st.restore = () => {
    if (!st.saved) return;
    for (const sl of slots) { sl.bone.quaternion.copy(sl.q); sl.bone.position.copy(sl.p); sl.bone.scale.copy(sl.s); }
    st.saved = false;
  };
  st.step = dt => {
    if (!st.layers.length) return;
    const activeSum = stepLayers(st.layers, dt);
    if (!st.layers.length) return;
    const blendAlpha = Math.min(1, activeSum) * st.weight;
    for (const sl of slots) { sl.q.copy(sl.bone.quaternion); sl.p.copy(sl.bone.position); sl.s.copy(sl.bone.scale); sl.bits = 0; }
    st.saved = true;
    syncWeights();
    mixer.update(dt);
    if (blendAlpha <= 0) return;
    // a bone (or one of its channels) no playing clip keys stays on the base pose
    for (const l of st.layers) {
      for (const { a } of l.actions) {
        if (a.getEffectiveWeight() <= 0) continue;
        const k = keysOf.get(a.getClip());
        for (let i = 0; i < k.length; i += 2) slots[k[i]].bits |= k[i + 1];
      }
    }
    if (blendMode === 'additive') {
      for (const sl of slots) {
        if (sl.bits & 1) {
          _dq.copy(sl.refQInv).multiply(sl.proxy.quaternion);
          if (_dq.w < 0) _dq.set(-_dq.x, -_dq.y, -_dq.z, -_dq.w);
          _qTmp.identity().slerp(_dq, blendAlpha);
          sl.bone.quaternion.multiply(_qTmp).normalize();
        }
        if (sl.bits & 2) {
          _dp.subVectors(sl.proxy.position, sl.refP);
          sl.bone.position.addScaledVector(_dp, blendAlpha);
        }
        if (sl.bits & 4) {
          sl.bone.scale.x += (sl.proxy.scale.x - sl.refS.x) * blendAlpha;
          sl.bone.scale.y += (sl.proxy.scale.y - sl.refS.y) * blendAlpha;
          sl.bone.scale.z += (sl.proxy.scale.z - sl.refS.z) * blendAlpha;
        }
      }
    } else {
      for (const sl of slots) {
        if (sl.bits & 1) sl.bone.quaternion.slerp(sl.proxy.quaternion, blendAlpha);
        if (sl.bits & 2) sl.bone.position.lerp(sl.proxy.position, blendAlpha);
        if (sl.bits & 4) sl.bone.scale.lerp(sl.proxy.scale, blendAlpha);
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
        if (!findClip(anim.clips, actName)) {
          if (anim.hasClips) warnMissing('clip', actName, anim.clips.map(c => shortClipName(c.name)));
          return null;
        }
        ownStates[actName] = def = { clip: actName, loop: false, lock: true };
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
        releaseDriven(st.layers, st.driven);
        st.driven = null;
        enter(null, 0);
        return null;
      }
      if (st.driven !== stateName || !st.layers.some(l => l.name === stateName && l.target === 1)) {
        if (!enter(stateName, 0)) return null;
        if (st.driven !== stateName) releaseDriven(st.layers, st.driven);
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
        blendMode: st.blendMode,
      };
    },
    remove() {
      if (st.dead) return;
      st.dead = true;
      const idx = anim._maskLayers.indexOf(st);
      if (idx >= 0) {
        if (anim.held) {
          anim._maskLayers.splice(idx, 1);
        } else {
          const hasIk = anim._ik.length > 0;
          if (hasIk) ikRestore(anim);
          for (let i = anim._maskLayers.length - 1; i >= idx; i--) anim._maskLayers[i].restore();
          anim._maskLayers.splice(idx, 1);
          for (let i = idx; i < anim._maskLayers.length; i++) anim._maskLayers[i].step(0);
          if (hasIk) ikResync(anim);
        }
      }
      mixer.stopAllAction();   // writes the stand-ins only: the bones keep the base pose restore() put back
      mixer.uncacheRoot(proxyRoot);
      actions.clear();
      filteredClips.clear();
      st.layers.length = 0;
      if (!anim._maskLayers.length && !anim._ik.length && !anim._morphs?.size && !anim.hasClips) anim._leave();
    },
  };
  st.handle = handle;
  anim._maskLayers.push(st);
  anim._join();
  return handle;
}
