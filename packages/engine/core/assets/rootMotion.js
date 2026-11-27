// Deterministic skeletal Root Motion: analytical sampling of VectorKeyframeTrack position keyframes (independent of mixer.update / render frames)
// and per-frame pinning of the root / hips bone back to its initial bind position so the visual mesh never drifts out of the collision capsule.
import * as THREE from 'three';

const ROOT_BONE = /(?:^|[:._|/])(root|hips|pelvis)$/i;
const _p0 = { x: 0, y: 0, z: 0 }, _p1 = { x: 0, y: 0, z: 0 }, _acc = { x: 0, y: 0, z: 0 };

function normalize(raw) {
  if (!raw) return null;
  if (raw === true) return { bone: null, y: false };
  if (typeof raw === 'string') return { bone: raw, y: false };
  return typeof raw === 'object' ? { bone: typeof raw.bone === 'string' ? raw.bone : null, y: !!raw.y } : null;
}

function resolveBone(root, boneName) {
  if (boneName) return root.getObjectByName(boneName) ?? root.getObjectByName(THREE.PropertyBinding.sanitizeNodeName(boneName)) ?? null;
  let named = null, firstRoot = null;
  root.traverse(o => { if (o.isBone) { if (!named && ROOT_BONE.test(o.name)) named = o; if (!firstRoot && !o.parent?.isBone) firstRoot = o; } });
  return named ?? firstRoot ?? null;
}

const ensureStore = anim => anim._rm ?? (anim._rm = { bones: new Map(), tracks: new WeakMap() });

function boneEntry(anim, boneName) {
  const store = ensureStore(anim), key = boneName ?? '';
  if (store.bones.has(key)) return store.bones.get(key);
  const bone = resolveBone(anim.root, boneName), entry = bone ? { bone, bind: bone.position.clone() } : null;
  store.bones.set(key, entry);
  return entry;
}

function findTrack(anim, clip, boneName) {
  const store = ensureStore(anim), key = boneName ?? '';
  let byKey = store.tracks.get(clip);
  if (!byKey) store.tracks.set(clip, byKey = new Map());
  if (byKey.has(key)) return byKey.get(key);
  const posTracks = clip.tracks.filter(tr => tr.name.endsWith('.position') && tr.getValueSize() === 3);
  const want = boneName ?? boneEntry(anim, null)?.bone.name ?? null, wantSan = want ? THREE.PropertyBinding.sanitizeNodeName(want) : null;
  let hit = want ? (posTracks.find(tr => { const n = THREE.PropertyBinding.parseTrackName(tr.name).nodeName; return n === want || THREE.PropertyBinding.sanitizeNodeName(n) === wantSan; }) ?? null) : null;
  if (!hit && !boneName) hit = posTracks.find(tr => ROOT_BONE.test(THREE.PropertyBinding.parseTrackName(tr.name).nodeName)) ?? posTracks[0] ?? null;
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

/** @internal Pin enabled root-motion bones back to their initial local X/Z (and Y when y: true) after mixer.update */
export function pinRootBone(anim) {
  for (let i = 0; i < anim._layers.length; i++) {
    const l = anim._layers[i];
    if (!(l.w > 0)) continue;
    const cfg = normalize(l.def.rootMotion !== undefined ? l.def.rootMotion : anim.rootMotion), ent = cfg && boneEntry(anim, cfg.bone);
    if (!ent) continue;
    ent.bone.position.x = ent.bind.x; ent.bone.position.z = ent.bind.z;
    if (cfg.y) ent.bone.position.y = ent.bind.y;
  }
}

/** @internal Deterministic analytical root displacement over gameplay interval [fromT, toT] */
export function rootDelta(anim, findClip, state, fromT, toT, opts) {
  const out = opts?.out ?? { x: 0, y: 0, z: 0 };
  out.x = 0; out.y = 0; out.z = 0;
  const def = anim.states[state];
  if (!def) return out;
  const raw = def.rootMotion !== undefined ? def.rootMotion : anim.rootMotion;
  if (raw === false) return out;
  const cfg = normalize(raw === undefined ? true : raw), includeY = opts?.y !== undefined ? !!opts.y : cfg.y;
  let dx = 0, dy = 0, dz = 0;
  if (def.blend) {
    const bw = anim._blend(def);
    for (let i = 0; i < def.blend.length; i++) {
      const w = bw[i], clip = w > 0 ? findClip(anim.clips, def.blend[i].clip) : null;
      if (!clip) continue;
      clipDelta(clip, def, findTrack(anim, clip, cfg.bone), fromT, toT, _acc);
      dx += _acc.x * w; dy += _acc.y * w; dz += _acc.z * w;
    }
  } else if (def.clip) {
    const clip = findClip(anim.clips, def.clip);
    if (clip) { clipDelta(clip, def, findTrack(anim, clip, cfg.bone), fromT, toT, _acc); dx = _acc.x; dy = _acc.y; dz = _acc.z; }
  }
  if (!includeY) dy = 0;
  if (opts?.local) { out.x = dx; out.y = dy; out.z = dz; return out; }
  const yaw = opts?.yaw ?? anim.root.rotation.y, c = Math.cos(yaw), s = Math.sin(yaw);
  out.x = dx * c + dz * s; out.y = dy; out.z = -dx * s + dz * c;
  return out;
}
