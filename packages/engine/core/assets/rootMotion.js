// Deterministic skeletal Root Motion: analytical sampling of VectorKeyframeTrack position keyframes (independent of mixer.update / render frames)
// and per-frame pinning of the root / hips bone back to its initial bind position so the visual mesh never drifts out of the collision capsule.
import * as THREE from 'three/webgpu';
import { computeBlend2D, findBone, trackBoneName } from './maskLayer.js';

const ROOT_BONE = /(?:^|[:._|/])(root|hips|pelvis)$/i;
const _p0 = { x: 0, y: 0, z: 0 }, _p1 = { x: 0, y: 0, z: 0 }, _acc = { x: 0, y: 0, z: 0 };
const _cfg = { bone: null, y: false }, _clips = [];
const _mRootInv = new THREE.Matrix4(), _mRel = new THREE.Matrix4(), _v = new THREE.Vector3(), _mBasisInv = new THREE.Matrix3();

function normalize(raw, out = _cfg) {
  if (!raw) return null;
  if (raw === true) { out.bone = null; out.y = false; return out; }
  if (typeof raw === 'string') { out.bone = raw; out.y = false; return out; }
  if (typeof raw === 'object') {
    out.bone = typeof raw.bone === 'string' ? raw.bone : null;
    out.y = !!raw.y;
    return out;
  }
  return null;
}

function resolveBone(root, boneName) {
  if (boneName) return findBone(root, boneName);
  let named = null, firstRoot = null;
  root.traverse(o => { if (o.isBone) { if (!named && ROOT_BONE.test(o.name)) named = o; if (!firstRoot && !o.parent?.isBone) firstRoot = o; } });
  return named ?? firstRoot ?? null;
}

const ensureStore = anim => anim._rm ?? (anim._rm = { bones: new Map(), tracks: new WeakMap(), pin: [] });

function computeParentBasis(root, bone, out) {
  root.updateWorldMatrix(true, true);
  const s = root.scale;
  if (bone.parent && bone.parent !== root) {
    const det = root.matrixWorld.determinant();
    const vol = Math.abs(s.x * s.y * s.z);
    if (Math.abs(det) >= 1e-12 && vol >= 1e-8) {
      _mRootInv.copy(root.matrixWorld).invert();
      _mRel.multiplyMatrices(_mRootInv, bone.parent.matrixWorld);
      out.setFromMatrix4(_mRel);
    } else {
      // Singular world matrix (near-zero root/ancestor scale): compose local transforms up to root without inverting
      _mRel.identity();
      for (let p = bone.parent; p && p !== root; p = p.parent) {
        p.updateMatrix();
        _mRel.premultiply(p.matrix);
      }
      out.setFromMatrix4(_mRel);
    }
  } else {
    out.identity();
  }
  if (s.x !== 1 || s.y !== 1 || s.z !== 1) {
    const e = out.elements;
    e[0] *= s.x; e[3] *= s.x; e[6] *= s.x;
    e[1] *= s.y; e[4] *= s.y; e[7] *= s.y;
    e[2] *= s.z; e[5] *= s.z; e[8] *= s.z;
  }
  return out;
}

function boneEntry(anim, boneName) {
  const store = ensureStore(anim), key = boneName ?? '';
  if (store.bones.has(key)) return store.bones.get(key);
  const bone = resolveBone(anim.root, boneName);
  const entry = bone
    ? { bone, bind: bone.position.clone(), basis: computeParentBasis(anim.root, bone, new THREE.Matrix3()), _w: 0, _wy: 0, _seen: false }
    : null;
  store.bones.set(key, entry);
  return entry;
}

function findTrack(anim, clip, boneName) {
  const store = ensureStore(anim), key = boneName ?? '';
  let byKey = store.tracks.get(clip);
  if (!byKey) store.tracks.set(clip, byKey = new Map());
  if (byKey.has(key)) return byKey.get(key);
  const posTracks = clip.tracks.filter(tr => {
    if (!tr.name.endsWith('.position')) return false;
    // GLTFLoader stores incoming tangent, position and outgoing tangent per cubic key.
    const stride = tr.getValueSize();
    return stride === 3 || (stride === 9 && tr.createInterpolant?.isInterpolantFactoryMethodGLTFCubicSpline);
  });
  const want = boneName ?? boneEntry(anim, null)?.bone.name ?? null, wantSan = want ? THREE.PropertyBinding.sanitizeNodeName(want) : null;
  const target = tr => trackBoneName(THREE.PropertyBinding.parseTrackName(tr.name));
  let hit = want ? (posTracks.find(tr => { const n = target(tr); return n === want || THREE.PropertyBinding.sanitizeNodeName(n) === wantSan; }) ?? null) : null;
  if (!hit && !boneName) hit = posTracks.find(tr => ROOT_BONE.test(target(tr))) ?? posTracks[0] ?? null;
  byKey.set(key, hit);
  return hit;
}

function sampleTrack(track, t, out) {
  const times = track.times, vals = track.values, n = times.length;
  if (!n) { out.x = out.y = out.z = 0; return out; }
  const stride = vals.length / n, off = stride === 9 ? 3 : 0;
  if (n === 1 || t <= times[0]) { out.x = vals[off]; out.y = vals[off + 1]; out.z = vals[off + 2]; return out; }
  if (t >= times[n - 1]) { const b = (n - 1) * stride + off; out.x = vals[b]; out.y = vals[b + 1]; out.z = vals[b + 2]; return out; }
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (times[mid] <= t) lo = mid; else hi = mid; }
  const span = times[hi] - times[lo], a = span > 0 ? (t - times[lo]) / span : 0, b0 = lo * stride + off, b1 = hi * stride + off;
  if (track.getInterpolation?.() === THREE.InterpolateDiscrete) {
    out.x = vals[b0]; out.y = vals[b0 + 1]; out.z = vals[b0 + 2];
  } else if (stride === 9) {
    const a2 = a * a, a3 = a2 * a, h00 = 2 * a3 - 3 * a2 + 1, h10 = a3 - 2 * a2 + a, h01 = -2 * a3 + 3 * a2, h11 = a3 - a2;
    const m0 = lo * 9 + 6, m1 = hi * 9;
    out.x = h00 * vals[b0] + h10 * span * vals[m0] + h01 * vals[b1] + h11 * span * vals[m1];
    out.y = h00 * vals[b0 + 1] + h10 * span * vals[m0 + 1] + h01 * vals[b1 + 1] + h11 * span * vals[m1 + 1];
    out.z = h00 * vals[b0 + 2] + h10 * span * vals[m0 + 2] + h01 * vals[b1 + 2] + h11 * span * vals[m1 + 2];
  } else {
    out.x = vals[b0] + (vals[b1] - vals[b0]) * a; out.y = vals[b0 + 1] + (vals[b1 + 1] - vals[b0 + 1]) * a; out.z = vals[b0 + 2] + (vals[b1 + 2] - vals[b0 + 2]) * a;
  }
  return out;
}

function rawClipTime(def, dur, t) {
  const k = def.timing;
  if (typeof k === 'number') return k > 0 ? (t / k) * dur : 0;
  if (Array.isArray(k) && k.length) {
    if (t <= k[0][0]) return k[0][1];
    for (let i = 1; i < k.length; i++) if (t < k[i][0]) { const [t0, c0] = k[i - 1], [t1, c1] = k[i]; return c0 + (c1 - c0) * (t - t0) / (t1 - t0); }
    return k[k.length - 1][1];
  }
  return t;
}

function clipDelta(clip, def, track, fromT, toT, out) {
  out.x = out.y = out.z = 0;
  const dur = clip?.duration ?? 0;
  if (!(dur > 0) || !track) return out;
  const c0 = rawClipTime(def, dur, fromT), c1 = rawClipTime(def, dur, toT);
  if (def.loop === false) {
    sampleTrack(track, Math.min(Math.max(c0, 0), dur), _p0);
    sampleTrack(track, Math.min(Math.max(c1, 0), dur), _p1);
    out.x = _p1.x - _p0.x; out.y = _p1.y - _p0.y; out.z = _p1.z - _p0.z;
    return out;
  }
  const k0 = Math.floor(c0 / dur), k1 = Math.floor(c1 / dur), loops = k1 - k0;
  sampleTrack(track, c0 - k0 * dur, _p0); sampleTrack(track, c1 - k1 * dur, _p1);
  out.x = _p1.x - _p0.x; out.y = _p1.y - _p0.y; out.z = _p1.z - _p0.z;
  if (loops !== 0) {
    sampleTrack(track, 0, _p0); sampleTrack(track, dur, _p1);
    out.x += loops * (_p1.x - _p0.x); out.y += loops * (_p1.y - _p0.y); out.z += loops * (_p1.z - _p0.z);
  }
  return out;
}

/** @internal Capture initial bind positions of root-motion bones before any mixer.update runs */
export function initRootMotion(anim) {
  let any = false;
  const g = normalize(anim.rootMotion);
  if (g) { any = true; boneEntry(anim, g.bone); }
  for (const def of Object.values(anim.states)) { const s = normalize(def?.rootMotion); if (s) { any = true; boneEntry(anim, s.bone); } }
  if (!any) anim._rm = null;
}

/** @internal Capture bind positions for any newly enabled rootMotion on anim or active layers before mixer.update */
export function prepareRootMotion(anim) {
  let active = false;
  const g = normalize(anim.rootMotion);
  if (g) { active = true; boneEntry(anim, g.bone); }
  for (let i = 0; i < anim._layers.length; i++) {
    const l = anim._layers[i];
    if (!(l.w > 0)) continue;
    const raw = l.def.rootMotion !== undefined ? l.def.rootMotion : anim.rootMotion;
    const cfg = normalize(raw);
    if (cfg) { active = true; boneEntry(anim, cfg.bone); }
  }
  return active;
}

/** @internal Pin enabled root-motion bones back to their initial local X/Z (and Y when y: true) after mixer.update, blended by weight share */
export function pinRootBone(anim) {
  let total = 0;
  for (let i = 0; i < anim._layers.length; i++) total += anim._layers[i].w;
  if (!(total > 0) || !anim._rm) return;
  const pin = anim._rm.pin;
  pin.length = 0;
  for (let i = 0; i < anim._layers.length; i++) {
    const l = anim._layers[i];
    if (!(l.w > 0)) continue;
    const cfg = normalize(l.def.rootMotion !== undefined ? l.def.rootMotion : anim.rootMotion);
    const ent = cfg && boneEntry(anim, cfg.bone);
    if (!ent) continue;
    const share = l.w / total;
    if (!ent._seen) {
      ent._seen = true;
      ent._w = 0;
      ent._wy = 0;
      pin.push(ent);
    }
    ent._w += share;
    if (cfg.y) ent._wy += share;
  }
  for (let i = 0; i < pin.length; i++) {
    const ent = pin[i];
    const a = Math.min(1, ent._w), ay = Math.min(1, ent._wy);
    const det = ent.basis.determinant();
    if (Math.abs(det) >= 1e-10) {
      _v.subVectors(ent.bone.position, ent.bind).applyMatrix3(ent.basis);
      _v.x *= (1 - a);
      _v.z *= (1 - a);
      if (ay > 0) _v.y *= (1 - ay);
      _mBasisInv.copy(ent.basis).invert();
      _v.applyMatrix3(_mBasisInv);
      ent.bone.position.copy(ent.bind).add(_v);
    } else {
      ent.bone.position.x += (ent.bind.x - ent.bone.position.x) * a;
      ent.bone.position.z += (ent.bind.z - ent.bone.position.z) * a;
      if (ay > 0) ent.bone.position.y += (ent.bind.y - ent.bone.position.y) * ay;
    }
    ent._seen = false;
    ent._w = 0;
    ent._wy = 0;
  }
  pin.length = 0;
}

/** @internal Deterministic analytical root displacement over gameplay interval [fromT, toT] */
export function rootDelta(anim, findClip, state, fromT, toT, opts) {
  const out = opts?.out ?? { x: 0, y: 0, z: 0 };
  out.x = 0; out.y = 0; out.z = 0;
  const def = anim.states[state];
  if (!def) return out;
  const raw = def.rootMotion !== undefined ? def.rootMotion : anim.rootMotion;
  if (raw === false) return out;
  const cfg = normalize(raw === undefined ? true : raw);
  const boneName = cfg.bone, includeY = opts?.y !== undefined ? !!opts.y : cfg.y;
  let dx = 0, dy = 0, dz = 0;
  const list = def.blend2d ?? def.blend;
  if (list) {
    const bw = def.blend2d ? computeBlend2D(def, anim.params) : anim._blend(def);
    let durSum = 0, moveShare = 0;
    _clips.length = list.length;
    for (let i = 0; i < list.length; i++) {
      const w = bw[i], clip = w > 0 ? findClip(anim.clips, list[i].clip) : null;
      _clips[i] = clip;
      if (!clip) continue;
      const isIdle = def.blend2d && list[i].at[0] === 0 && list[i].at[1] === 0;
      if (!isIdle) { durSum += w * clip.duration; moveShare += w; }
    }
    const meanDur = def.sync !== false && moveShare > 1e-4 ? durSum / moveShare : 0;
    for (let i = 0; i < list.length; i++) {
      const w = bw[i], clip = _clips[i];
      if (!clip || !(w > 0)) continue;
      const isIdle = def.blend2d && list[i].at[0] === 0 && list[i].at[1] === 0;
      const scale = meanDur > 0 && !isIdle ? clip.duration / meanDur : 1;
      clipDelta(clip, def, findTrack(anim, clip, boneName), fromT * scale, toT * scale, _acc);
      dx += _acc.x * w; dy += _acc.y * w; dz += _acc.z * w;
    }
    _clips.length = 0;
  } else if (def.clip) {
    const clip = findClip(anim.clips, def.clip);
    if (clip) { clipDelta(clip, def, findTrack(anim, clip, boneName), fromT, toT, _acc); dx = _acc.x; dy = _acc.y; dz = _acc.z; }
  }
  const ent = boneEntry(anim, boneName);
  if (ent) {
    computeParentBasis(anim.root, ent.bone, ent.basis);
    _v.set(dx, dy, dz).applyMatrix3(ent.basis);
    dx = _v.x; dy = _v.y; dz = _v.z;
  }
  if (!includeY) dy = 0;
  if (opts?.local) { out.x = dx; out.y = dy; out.z = dz; return out; }
  const yaw = opts?.yaw ?? anim.root.rotation.y, c = Math.cos(yaw), s = Math.sin(yaw);
  out.x = dx * c + dz * s; out.y = dy; out.z = -dx * s + dz * c;
  return out;
}
