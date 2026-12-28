// Advanced skeletal IK layers on top of Animator's _ik pipeline (core/assets/ik.js):
//   - addChain(anim, opts): multi-bone FABRIK IK for tails, tentacles, spines, mechanical arms, dragon necks (bones.length >= 2).
//   - addSpring(anim, opts): Verlet damped spring-bone secondary dynamics for hair, capes, tails, ribbons (bones.length >= 1).
// Shares Animator._ik / _ikPose via addIkLayer so weight=0, hold() ragdoll handoff, and remove() restore poses cleanly with zero duplication.
import * as THREE from 'three/webgpu';
import { readParams, keysSchema } from '../base/params.js';
import { codedError } from '../base/errorHints.js';
import { addIkLayer, boneOf, targetAt, checkTarget, fadeWeight, turnToward, wq, setWq, nonNeg, UP, DEG, EPS } from './ik.js';

const CHAIN_KEYS = ['bones', 'target', 'pole', 'iterations', 'tolerance', 'weight', 'fade', 'speed'];
const SPRING_KEYS = ['bones', 'stiffness', 'damping', 'gravity', 'drag', 'maxAngle', 'weight', 'fade'];
const _v0 = new THREE.Vector3(), _v1 = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3(), _v4 = new THREE.Vector3();
const _pole = new THREE.Vector3(), _axis = new THREE.Vector3(), _clampTmp = new THREE.Vector3();
const _q1 = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _q3 = new THREE.Quaternion();

function resolveChainBones(root, raw, minLen, where) {
  if (!Array.isArray(raw) || raw.length < minLen) {
    throw codedError('engine-misuse', `${where}: bones must be an array of at least ${minLen} bone names or Object3Ds, got ${JSON.stringify(raw)}`);
  }
  return raw.map(b => (b?.isObject3D ? b : boneOf(root, b, where)));
}

function parseGravity(where, g, out) {
  if (Array.isArray(g) && g.length === 3 && g.every(Number.isFinite)) return out.set(g[0], g[1], g[2]);
  if (g && typeof g === 'object' && Number.isFinite(g.x) && Number.isFinite(g.y) && Number.isFinite(g.z)) return out.set(g.x, g.y, g.z);
  throw codedError('engine-misuse', `${where}: gravity must be [x, y, z] or { x, y, z } with finite numbers, got ${JSON.stringify(g)}`);
}

/** Multi-bone FABRIK IK layer (bones.length >= 2) */
function chainLayer(anim, opts) {
  const where = 'anim.addChain()', o = readParams(where, keysSchema(CHAIN_KEYS), opts);
  const bones = resolveChainBones(anim.root, o.bones, 2, where);
  const n = bones.length, writes = bones.slice(0, n - 1);
  const l = {
    kind: 'chain', names: bones.map(b => b.name), bones, writes, w: 0,
    target: null, pole: null, iterations: 8, tolerance: 0.005, weight: 1, fade: 0.2, speed: 0,
  };
  const pos = Array.from({ length: n }, () => new THREE.Vector3());
  const rootP = new THREE.Vector3(), curT = new THREE.Vector3();
  const segLen = new Float64Array(n - 1);
  let hasCur = false;

  l.set = p => {
    const s = readParams('chain.set()', keysSchema(CHAIN_KEYS.filter(k => k !== 'bones')), p);
    if (p && 'target' in p) { checkTarget('chain.set()', s.target); l.target = s.target; }
    if (p && 'pole' in p) { checkTarget('chain.set()', s.pole); l.pole = s.pole; }
    if (s.iterations !== undefined) {
      if (!Number.isInteger(s.iterations) || s.iterations < 1) {
        throw codedError('engine-misuse', `chain.set(): iterations must be an integer >= 1, got ${JSON.stringify(s.iterations)}`);
      }
      l.iterations = s.iterations;
    }
    for (const k of ['tolerance', 'weight', 'fade', 'speed']) {
      if (s[k] !== undefined) { nonNeg('chain.set()', k, s[k]); l[k] = k === 'weight' ? Math.min(1, s[k]) : s[k]; }
    }
  };
  l.set({ target: o.target, pole: o.pole, iterations: o.iterations, tolerance: o.tolerance, weight: o.weight, fade: o.fade, speed: o.speed });
  l.reset = () => { l.w = 0; hasCur = false; };

  l.run = dt => {
    const T = targetAt(l.target, _v2);
    fadeWeight(l, T ? l.weight : 0, dt);
    if (l.w <= 0) { hasCur = false; return; }
    if (T) {
      if (!hasCur || l.speed <= 0) { curT.copy(T); hasCur = true; }
      else curT.lerp(T, dt > 0 ? 1 - Math.exp(-l.speed * dt) : 1);
    }
    if (!hasCur) return;

    let totalLen = 0;
    for (let i = 0; i < n; i++) bones[i].getWorldPosition(pos[i]);
    for (let i = 0; i < n - 1; i++) {
      const len = pos[i].distanceTo(pos[i + 1]);
      segLen[i] = len;
      totalLen += len;
    }
    if (totalLen < EPS) return;

    rootP.copy(pos[0]);
    const distToTarget = rootP.distanceTo(curT);
    if (distToTarget >= totalLen - EPS) {
      // Unreachable target: stretch straight along root -> target
      _v3.subVectors(curT, rootP);
      if (_v3.lengthSq() < 1e-10) return;
      _v3.normalize();
      for (let i = 0; i < n - 1; i++) pos[i + 1].copy(pos[i]).addScaledVector(_v3, segLen[i]);
    } else {
      // Optional pole bias nudges interior joints toward the pole half-plane before iterating
      const P = targetAt(l.pole, _pole);
      if (P && n > 2) {
        _axis.subVectors(curT, rootP);
        if (_axis.lengthSq() > 1e-10) {
          _axis.normalize();
          _v3.subVectors(P, rootP);
          _v3.addScaledVector(_axis, -_v3.dot(_axis));
        } else {
          _v3.subVectors(P, rootP);
        }
        if (_v3.lengthSq() > 1e-10) {
          _v3.normalize();
          const bias = totalLen * 0.3;
          for (let i = 1; i < n - 1; i++) pos[i].addScaledVector(_v3, bias);
        }
      }
      const tolSq = l.tolerance * l.tolerance;
      for (let iter = 0; iter < l.iterations; iter++) {
        // Backward pass: pull end effector to curT
        pos[n - 1].copy(curT);
        for (let i = n - 2; i >= 0; i--) {
          if (segLen[i] < EPS) { pos[i].copy(pos[i + 1]); continue; }
          _v3.subVectors(pos[i], pos[i + 1]);
          const dLen = _v3.length();
          if (dLen > EPS) pos[i].copy(pos[i + 1]).addScaledVector(_v3, segLen[i] / dLen);
          else pos[i].copy(pos[i + 1]).addScaledVector(UP, segLen[i]);
        }
        // Forward pass: anchor root back to rootP
        pos[0].copy(rootP);
        for (let i = 0; i < n - 1; i++) {
          if (segLen[i] < EPS) { pos[i + 1].copy(pos[i]); continue; }
          _v3.subVectors(pos[i + 1], pos[i]);
          const dLen = _v3.length();
          if (dLen > EPS) pos[i + 1].copy(pos[i]).addScaledVector(_v3, segLen[i] / dLen);
          else pos[i + 1].copy(pos[i]).addScaledVector(UP, segLen[i]);
        }
        if (pos[n - 1].distanceToSquared(curT) <= tolSq) break;
      }
    }

    // Apply incremental world rotations along the chain from root to tip, blended by l.w
    for (let i = 0; i < n - 1; i++) {
      if (segLen[i] < EPS) continue;
      bones[i].getWorldPosition(_v0);
      bones[i + 1].getWorldPosition(_v1);
      _v3.subVectors(_v1, _v0);
      _v4.subVectors(pos[i + 1], pos[i]);
      if (_v3.lengthSq() < 1e-10 || _v4.lengthSq() < 1e-10) continue;
      _v3.normalize();
      _v4.normalize();
      _q1.setFromUnitVectors(_v3, _v4);
      _q2.identity().slerp(_q1, l.w);
      setWq(bones[i], _q2.multiply(wq(bones[i], _q3)));
      bones[i].updateWorldMatrix(false, true);
    }
  };
  return l;
}

/** Infer local-space rest tip offset for each bone in a spring chain */
function inferLocalTip(bones, i) {
  const bone = bones[i];
  if (i < bones.length - 1) {
    const next = bones[i + 1];
    next.getWorldPosition(_v0);
    const local = bone.worldToLocal(_v0.clone());
    if (local.lengthSq() > 1e-8) return local;
  }
  const child = bone.children.find(c => c.isBone && c.position.lengthSq() > 1e-8)
    ?? bone.children.find(c => c.position.lengthSq() > 1e-8);
  if (child) return child.position.clone();
  if (i > 0) {
    bones[i - 1].getWorldPosition(_v0);
    bone.getWorldPosition(_v1);
    _v3.subVectors(_v1, _v0);
    if (_v3.lengthSq() > 1e-8) {
      // Extend the last segment along the parent->bone world direction expressed in bone local space
      const tipWorld = _v1.clone().add(_v3);
      return bone.worldToLocal(tipWorld);
    }
  }
  if (bone.parent?.isBone && bone.position.lengthSq() > 1e-8) {
    bone.parent.getWorldPosition(_v0);
    bone.getWorldPosition(_v1);
    _v3.subVectors(_v1, _v0);
    if (_v3.lengthSq() > 1e-8) return bone.worldToLocal(_v1.clone().add(_v3));
  }
  return new THREE.Vector3(0, -0.25, 0);
}

/** Verlet damped spring-bone secondary dynamics layer (bones.length >= 1) */
function springLayer(anim, opts) {
  const where = 'anim.addSpring()', o = readParams(where, keysSchema(SPRING_KEYS), opts);
  const bones = resolveChainBones(anim.root, o.bones, 1, where);
  anim.root.updateWorldMatrix(true, true);
  const segs = bones.map((bone, i) => ({
    bone,
    localTip: inferLocalTip(bones, i),
    prevTip: new THREE.Vector3(),
    currTip: new THREE.Vector3(),
    init: false,
  }));
  const gravityVec = new THREE.Vector3(0, -9.8, 0);
  const l = {
    kind: 'spring', names: bones.map(b => b.name), bones, writes: bones, w: 0,
    stiffness: 18, damping: 0.35, gravity: [0, -9.8, 0], drag: 0.1, maxAngle: 60, weight: 1, fade: 0.2,
  };

  l.set = p => {
    const s = readParams('spring.set()', keysSchema(SPRING_KEYS.filter(k => k !== 'bones')), p);
    for (const k of ['stiffness', 'drag', 'weight', 'fade']) {
      if (s[k] !== undefined) { nonNeg('spring.set()', k, s[k]); l[k] = k === 'weight' ? Math.min(1, s[k]) : s[k]; }
    }
    if (s.damping !== undefined) {
      if (!Number.isFinite(s.damping) || s.damping < 0 || s.damping > 1) {
        throw codedError('engine-misuse', `spring.set(): damping must be a number in [0, 1], got ${JSON.stringify(s.damping)}`);
      }
      l.damping = s.damping;
    }
    if (s.maxAngle !== undefined) {
      if (!Number.isFinite(s.maxAngle) || s.maxAngle < 0 || s.maxAngle > 180) {
        throw codedError('engine-misuse', `spring.set(): maxAngle must be a number in [0, 180] degrees, got ${JSON.stringify(s.maxAngle)}`);
      }
      l.maxAngle = s.maxAngle;
    }
    if (s.gravity !== undefined) {
      parseGravity('spring.set()', s.gravity, gravityVec);
      l.gravity = [gravityVec.x, gravityVec.y, gravityVec.z];
    }
  };
  l.set({ stiffness: o.stiffness, damping: o.damping, gravity: o.gravity, drag: o.drag, maxAngle: o.maxAngle, weight: o.weight, fade: o.fade });
  l.reset = () => { for (const seg of segs) seg.init = false; };

  l.run = dt => {
    fadeWeight(l, l.weight, dt);
    if (l.w <= 0) { l.reset(); return; }
    const h = Math.min(Math.max(dt, 0), 0.05);
    const damp = h > 0 ? Math.exp(-(l.damping * 18 + l.drag * 6) * h) : 1;
    const kStiff = Math.min(0.95, l.stiffness * h * h);
    const maxRad = l.maxAngle * DEG;

    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i], b = seg.bone;
      b.getWorldPosition(_v0);
      _v1.copy(seg.localTip).applyMatrix4(b.matrixWorld);
      const len = _v0.distanceTo(_v1);
      if (len < EPS) continue;
      _v2.subVectors(_v1, _v0).normalize();   // animated rest direction in world space

      if (!seg.init) {
        seg.prevTip.copy(_v1);
        seg.currTip.copy(_v1);
        seg.init = true;
        continue;
      }

      if (h > 0) {
        // Verlet inertia + spring restoring force toward animated restTip + gravity
        _v3.subVectors(seg.currTip, seg.prevTip).multiplyScalar(damp);
        seg.prevTip.copy(seg.currTip);
        seg.currTip.add(_v3);
        seg.currTip.addScaledVector(_v4.subVectors(_v1, seg.currTip), kStiff);
        seg.currTip.addScaledVector(gravityVec, h * h);
      }

      // Preserve bone segment length and clamp deflection angle within maxAngle around restDir
      _v3.subVectors(seg.currTip, _v0);
      if (_v3.lengthSq() < 1e-10) _v3.copy(_v2); else _v3.normalize();
      _v3.copy(turnToward(_clampTmp.copy(_v2), _v3, maxRad)).normalize();
      seg.currTip.copy(_v0).addScaledVector(_v3, len);

      _q1.setFromUnitVectors(_v2, _v3);
      _q2.identity().slerp(_q1, l.w);
      setWq(b, _q2.multiply(wq(b, _q3)));
      b.updateWorldMatrix(false, true);
    }
  };
  return l;
}

/** @internal anim.addChain(opts) */
export const addChain = (anim, opts) => addIkLayer(anim, chainLayer(anim, opts));

/** @internal anim.addSpring(opts) */
export function addSpring(anim, opts) {
  const l = springLayer(anim, opts);
  const h = addIkLayer(anim, l);
  h.reset = () => { if (anim._ik.includes(l)) l.reset(); return h; };
  return h;
}
