// Zero-GC Verlet rope and cloth simulation with preallocated TypedArrays, sphere obstacles, ground clamp,
// deterministic fixed-step integration, and optional engine.onFixed binding (WebGPU + WebGL2 compatible).
import * as THREE from 'three/webgpu';
import { disposeMaterial, makeStandardMaterial, normalizeOpts, toVec3Tuple, validateAndClampInt } from './common.js';

const MAX_DT = 1 / 20;
const MIN_LEN_SQ = 1e-12;
const MAX_OBSTACLES = 32;

/**
 * Pack sphere obstacles into a flat Float32Array [cx, cy, cz, r, ...] to avoid per-step object lookup overhead.
 * @param {Array<{ center?: any, position?: any, radius?: number }> | undefined} list
 * @param {Float32Array} outBuf
 * @returns {number} obstacle count
 */
function packObstacles(list, outBuf) {
  if (!Array.isArray(list)) return 0;
  let count = 0;
  for (let i = 0; i < list.length && count < MAX_OBSTACLES; i++) {
    const ob = list[i];
    if (!ob) continue;
    const r = Number(ob.radius);
    if (!Number.isFinite(r) || r <= 0) continue;
    const c = toVec3Tuple(ob.center ?? ob.position);
    const o4 = count * 4;
    outBuf[o4] = c[0];
    outBuf[o4 + 1] = c[1];
    outBuf[o4 + 2] = c[2];
    outBuf[o4 + 3] = r;
    count++;
  }
  return count;
}

/**
 * Resolve wind input ([x, y, z], Vector3, or scalar along +X) into [wx, wy, wz] scratch tuple.
 * @param {any} wind
 * @param {Float32Array} out
 */
function readWind(wind, out) {
  if (wind == null) {
    out[0] = 0; out[1] = 0; out[2] = 0;
    return;
  }
  if (typeof wind === 'number') {
    out[0] = Number.isFinite(wind) ? wind : 0;
    out[1] = 0;
    out[2] = 0;
    return;
  }
  if (Array.isArray(wind) && wind.length >= 3) {
    out[0] = Number.isFinite(wind[0]) ? wind[0] : 0;
    out[1] = Number.isFinite(wind[1]) ? wind[1] : 0;
    out[2] = Number.isFinite(wind[2]) ? wind[2] : 0;
    return;
  }
  if (typeof wind === 'object') {
    out[0] = Number.isFinite(wind.x) ? wind.x : 0;
    out[1] = Number.isFinite(wind.y) ? wind.y : 0;
    out[2] = Number.isFinite(wind.z) ? wind.z : 0;
    return;
  }
  out[0] = 0; out[1] = 0; out[2] = 0;
}

/**
 * Apply ground plane and packed sphere obstacle constraints in-place to all unpinned particles.
 */
function resolveCollisions(pos, prev, pinned, count, groundY, pad, obsBuf, obsCount) {
  const hasGround = groundY !== null && Number.isFinite(groundY);
  const floorY = hasGround ? groundY + pad : 0;

  for (let i = 0; i < count; i++) {
    if (pinned[i]) continue;
    const i3 = i * 3;
    let x = pos[i3];
    let y = pos[i3 + 1];
    let z = pos[i3 + 2];

    if (hasGround && y < floorY) {
      y = floorY;
      pos[i3 + 1] = y;
      // Damp tangential sliding slightly on ground contact
      prev[i3] = prev[i3] + (x - prev[i3]) * 0.25;
      prev[i3 + 2] = prev[i3 + 2] + (z - prev[i3 + 2]) * 0.25;
      if (prev[i3 + 1] < floorY) prev[i3 + 1] = floorY;
    }

    for (let j = 0; j < obsCount; j++) {
      const o4 = j * 4;
      const cx = obsBuf[o4];
      const cy = obsBuf[o4 + 1];
      const cz = obsBuf[o4 + 2];
      const minR = obsBuf[o4 + 3] + pad;
      const dx = x - cx;
      const dy = y - cy;
      const dz = z - cz;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq < minR * minR) {
        if (dSq > MIN_LEN_SQ) {
          const invD = minR / Math.sqrt(dSq);
          x = cx + dx * invD;
          y = cy + dy * invD;
          z = cz + dz * invD;
        } else {
          y = cy + minR;
        }
        pos[i3] = x;
        pos[i3 + 1] = y;
        pos[i3 + 2] = z;
      }
    }
  }
}

/**
 * Create a preallocated zero-GC Verlet rope with tubular mesh geometry and optional engine.onFixed hook.
 *
 * @param {{
 *   segments?: number,
 *   length?: number,
 *   start?: [number, number, number] | THREE.Vector3,
 *   end?: [number, number, number] | THREE.Vector3,
 *   radius?: number,
 *   radialSegments?: number,
 *   gravity?: [number, number, number] | THREE.Vector3,
 *   damping?: number,
 *   iterations?: number,
 *   groundY?: number | null,
 *   obstacles?: Array<{ center: [number, number, number] | THREE.Vector3, radius: number }>,
 *   pinStart?: boolean,
 *   pinEnd?: boolean,
 *   color?: number,
 *   material?: THREE.Material,
 * }} [opts]
 */
export function createVerletRope(opts = {}) {
  const o = normalizeOpts(opts);
  const segments = validateAndClampInt(o.segments ?? 16, 2, 128, 'createVerletRope() segments');
  const count = segments + 1;
  const radialSegs = validateAndClampInt(o.radialSegments ?? 6, 3, 16, 'createVerletRope() radialSegments');
  const radius = Number.isFinite(o.radius) && o.radius > 0 ? o.radius : 0.04;
  const iterations = validateAndClampInt(o.iterations ?? 6, 1, 32, 'createVerletRope() iterations');
  const damping = Number.isFinite(o.damping) ? Math.max(0.5, Math.min(1, o.damping)) : 0.985;
  const gravity = toVec3Tuple(o.gravity, [0, -9.81, 0]);
  const groundY = o.groundY === null ? null : (Number.isFinite(o.groundY) ? o.groundY : 0);

  const start = toVec3Tuple(o.start, [0, 3, 0]);
  const defaultLength = Number.isFinite(o.length) && o.length > 0 ? o.length : 3.0;
  const end = o.end
    ? toVec3Tuple(o.end)
    : [start[0] + defaultLength, start[1], start[2]];

  const totalDist = Math.hypot(end[0] - start[0], end[1] - start[1], end[2] - start[2]);
  const ropeLength = Number.isFinite(o.length) && o.length > 0 ? o.length : Math.max(0.05, totalDist);
  const restLen = ropeLength / segments;

  const pos = new Float32Array(count * 3);
  const prev = new Float32Array(count * 3);
  const pinned = new Uint8Array(count);
  const windScratch = new Float32Array(3);
  const obsBuf = new Float32Array(MAX_OBSTACLES * 4);
  let obsCount = packObstacles(o.obstacles, obsBuf);

  for (let i = 0; i < count; i++) {
    const t = i / segments;
    const i3 = i * 3;
    const x = start[0] + (end[0] - start[0]) * t;
    const y = start[1] + (end[1] - start[1]) * t;
    const z = start[2] + (end[2] - start[2]) * t;
    pos[i3] = x; pos[i3 + 1] = y; pos[i3 + 2] = z;
    prev[i3] = x; prev[i3 + 1] = y; prev[i3 + 2] = z;
  }
  if (o.pinStart !== false) pinned[0] = 1;
  if (o.pinEnd === true) pinned[count - 1] = 1;

  // Preallocate tubular ring geometry
  const ringVerts = radialSegs + 1;
  const totalVerts = count * ringVerts;
  const vPosArr = new Float32Array(totalVerts * 3);
  const vNrmArr = new Float32Array(totalVerts * 3);
  const vUvArr = new Float32Array(totalVerts * 2);
  const cosTable = new Float32Array(ringVerts);
  const sinTable = new Float32Array(ringVerts);

  for (let r = 0; r < ringVerts; r++) {
    const a = (r / radialSegs) * Math.PI * 2;
    cosTable[r] = Math.cos(a);
    sinTable[r] = Math.sin(a);
  }
  for (let i = 0; i < count; i++) {
    const v = i / segments;
    for (let r = 0; r < ringVerts; r++) {
      const idx = (i * ringVerts + r) * 2;
      vUvArr[idx] = r / radialSegs;
      vUvArr[idx + 1] = v;
    }
  }

  const indices = new Uint16Array(segments * radialSegs * 6);
  let ptr = 0;
  for (let i = 0; i < segments; i++) {
    const rowA = i * ringVerts;
    const rowB = (i + 1) * ringVerts;
    for (let r = 0; r < radialSegs; r++) {
      const a = rowA + r;
      const b = rowB + r;
      const c = rowB + r + 1;
      const d = rowA + r + 1;
      indices[ptr++] = a; indices[ptr++] = d; indices[ptr++] = b;
      indices[ptr++] = b; indices[ptr++] = d; indices[ptr++] = c;
    }
  }

  const geometry = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(vPosArr, 3);
  const nrmAttr = new THREE.BufferAttribute(vNrmArr, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  nrmAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', posAttr);
  geometry.setAttribute('normal', nrmAttr);
  geometry.setAttribute('uv', new THREE.BufferAttribute(vUvArr, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));

  let ownedMat = null;
  let mat = o.material ?? null;
  if (!mat) {
    ownedMat = makeStandardMaterial({ color: o.color ?? 0xc8a97e, roughness: 0.82, metalness: 0.04 });
    mat = ownedMat;
  }

  const mesh = new THREE.Mesh(geometry, mat);
  mesh.name = 'vfx:verlet:rope';
  mesh.frustumCulled = false;

  const syncMesh = () => {
    let bx = 1; let by = 0; let bz = 0;
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const px = pos[i3];
      const py = pos[i3 + 1];
      const pz = pos[i3 + 2];

      let tx; let ty; let tz;
      if (i === 0) {
        tx = pos[3] - px; ty = pos[4] - py; tz = pos[5] - pz;
      } else if (i === count - 1) {
        tx = px - pos[i3 - 3]; ty = py - pos[i3 - 2]; tz = pz - pos[i3 - 1];
      } else {
        tx = pos[i3 + 3] - pos[i3 - 3];
        ty = pos[i3 + 4] - pos[i3 - 2];
        tz = pos[i3 + 5] - pos[i3 - 1];
      }
      const tLen = Math.hypot(tx, ty, tz);
      if (tLen > 1e-6) {
        tx /= tLen; ty /= tLen; tz /= tLen;
      } else {
        tx = 0; ty = -1; tz = 0;
      }

      if (i === 0) {
        const refX = Math.abs(ty) < 0.9 ? 0 : 1;
        const refY = Math.abs(ty) < 0.9 ? 1 : 0;
        const refZ = 0;
        bx = ty * refZ - tz * refY;
        by = tz * refX - tx * refZ;
        bz = tx * refY - ty * refX;
      } else {
        // Gram-Schmidt orthogonalization for smooth parallel transport
        const dotBT = bx * tx + by * ty + bz * tz;
        bx -= tx * dotBT;
        by -= ty * dotBT;
        bz -= tz * dotBT;
      }
      const bLen = Math.hypot(bx, by, bz);
      if (bLen > 1e-6) {
        bx /= bLen; by /= bLen; bz /= bLen;
      } else {
        bx = 1; by = 0; bz = 0;
      }
      const nx = ty * bz - tz * by;
      const ny = tz * bx - tx * bz;
      const nz = tx * by - ty * bx;

      const baseVert = i * ringVerts;
      for (let r = 0; r < ringVerts; r++) {
        const c = cosTable[r];
        const s = sinTable[r];
        const rnx = bx * c + nx * s;
        const rny = by * c + ny * s;
        const rnz = bz * c + nz * s;
        const v3 = (baseVert + r) * 3;
        vNrmArr[v3] = rnx;
        vNrmArr[v3 + 1] = rny;
        vNrmArr[v3 + 2] = rnz;
        vPosArr[v3] = px + rnx * radius;
        vPosArr[v3 + 1] = py + rny * radius;
        vPosArr[v3 + 2] = pz + rnz * radius;
      }
    }
    posAttr.needsUpdate = true;
    nrmAttr.needsUpdate = true;
  };

  syncMesh();

  let engineHook = null;
  let attachToken = 0;
  let disposed = false;

  const step = (dt, wind) => {
    if (disposed || !Number.isFinite(dt) || dt <= 0) return;
    const h = Math.min(dt, MAX_DT);
    const h2 = h * h;
    readWind(wind, windScratch);
    const ax = gravity[0] + windScratch[0];
    const ay = gravity[1] + windScratch[1];
    const az = gravity[2] + windScratch[2];

    for (let i = 0; i < count; i++) {
      if (pinned[i]) continue;
      const i3 = i * 3;
      const x = pos[i3];
      const y = pos[i3 + 1];
      const z = pos[i3 + 2];
      const vx = (x - prev[i3]) * damping;
      const vy = (y - prev[i3 + 1]) * damping;
      const vz = (z - prev[i3 + 2]) * damping;
      prev[i3] = x;
      prev[i3 + 1] = y;
      prev[i3 + 2] = z;
      pos[i3] = x + vx + ax * h2;
      pos[i3 + 1] = y + vy + ay * h2;
      pos[i3 + 2] = z + vz + az * h2;
    }

    for (let iter = 0; iter < iterations; iter++) {
      for (let i = 0; i < segments; i++) {
        const a = i;
        const b = i + 1;
        const pA = pinned[a];
        const pB = pinned[b];
        if (pA && pB) continue;
        const a3 = a * 3;
        const b3 = b * 3;
        const dx = pos[b3] - pos[a3];
        const dy = pos[b3 + 1] - pos[a3 + 1];
        const dz = pos[b3 + 2] - pos[a3 + 2];
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq < MIN_LEN_SQ) continue;
        const d = Math.sqrt(dSq);
        const diff = (d - restLen) / d;
        if (pA) {
          pos[b3] -= dx * diff;
          pos[b3 + 1] -= dy * diff;
          pos[b3 + 2] -= dz * diff;
        } else if (pB) {
          pos[a3] += dx * diff;
          pos[a3 + 1] += dy * diff;
          pos[a3 + 2] += dz * diff;
        } else {
          const half = diff * 0.5;
          pos[a3] += dx * half;
          pos[a3 + 1] += dy * half;
          pos[a3 + 2] += dz * half;
          pos[b3] -= dx * half;
          pos[b3 + 1] -= dy * half;
          pos[b3 + 2] -= dz * half;
        }
      }
      resolveCollisions(pos, prev, pinned, count, groundY, radius, obsBuf, obsCount);
    }

    syncMesh();
  };

  const setAnchor = (index, targetPos) => {
    if (!Number.isInteger(index) || index < 0 || index >= count) return;
    const p = toVec3Tuple(targetPos);
    const i3 = index * 3;
    pos[i3] = p[0]; pos[i3 + 1] = p[1]; pos[i3 + 2] = p[2];
    prev[i3] = p[0]; prev[i3 + 1] = p[1]; prev[i3 + 2] = p[2];
  };

  const pin = (index, targetPos) => {
    if (!Number.isInteger(index) || index < 0 || index >= count) return;
    pinned[index] = 1;
    if (targetPos !== undefined) setAnchor(index, targetPos);
  };

  const unpin = index => {
    if (!Number.isInteger(index) || index < 0 || index >= count) return;
    pinned[index] = 0;
  };

  const setObstacles = list => {
    obsCount = packObstacles(list, obsBuf);
  };

  const detachEngine = () => {
    if (engineHook) {
      engineHook.remove();
      engineHook = null;
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    attachToken += 1;
    detachEngine();
    mesh.removeFromParent();
    geometry.dispose();
    if (ownedMat) disposeMaterial(ownedMat);
  };

  const attachToEngine = (engine, attachOpts = {}) => {
    if (disposed) {
      throw new Error('attachToEngine(): cannot attach a disposed Verlet rope');
    }
    const ao = normalizeOpts(attachOpts);
    if (!engine?.scene || typeof engine.onFixed !== 'function') {
      throw new TypeError('attachToEngine(): expected an engine instance with scene and onFixed()');
    }
    attachToken += 1;
    const myToken = attachToken;
    detachEngine();
    if (mesh.parent !== engine.scene) engine.scene.add(mesh);
    const windScale = Number.isFinite(ao.windScale) ? ao.windScale : 1.0;
    const windDir = toVec3Tuple(ao.windDir, [1, 0, 0.25]);
    const windOut = [0, 0, 0];

    const fixedHandle = engine.onFixed(dt => {
      if (typeof ao.wind === 'function') {
        step(dt, ao.wind(dt));
      } else if (ao.wind !== undefined) {
        step(dt, ao.wind);
      } else {
        const w = engine.gfx?.uniforms?.uWind?.value ?? 0;
        windOut[0] = windDir[0] * w * windScale;
        windOut[1] = windDir[1] * w * windScale;
        windOut[2] = windDir[2] * w * windScale;
        step(dt, windOut);
      }
    });
    engineHook = fixedHandle;

    let detached = false;
    const removeAttachment = () => {
      if (detached) return;
      detached = true;
      fixedHandle.remove();
      if (attachToken === myToken && engineHook === fixedHandle) {
        engineHook = null;
        mesh.removeFromParent();
      }
    };
    return { remove: removeAttachment, dispose };
  };

  return {
    mesh,
    geometry,
    particleCount: count,
    step,
    pin,
    unpin,
    setAnchor,
    setObstacles,
    getPositions: () => pos,
    attachToEngine,
    remove: dispose,
    dispose,
  };
}

/**
 * Create a preallocated zero-GC Verlet cloth grid with structural and shear constraints,
 * aerodynamic wind force, sphere obstacles, ground clamp, and optional engine.onFixed binding.
 *
 * @param {{
 *   cols?: number,
 *   rows?: number,
 *   width?: number,
 *   height?: number,
 *   origin?: [number, number, number] | THREE.Vector3,
 *   gravity?: [number, number, number] | THREE.Vector3,
 *   damping?: number,
 *   iterations?: number,
 *   groundY?: number | null,
 *   obstacles?: Array<{ center: [number, number, number] | THREE.Vector3, radius: number }>,
 *   pinMode?: 'corners' | 'top' | 'none',
 *   color?: number,
 *   material?: THREE.Material,
 * }} [opts]
 */
export function createVerletCloth(opts = {}) {
  const o = normalizeOpts(opts);
  const cols = validateAndClampInt(o.cols ?? 12, 2, 48, 'createVerletCloth() cols');
  const rows = validateAndClampInt(o.rows ?? 10, 2, 48, 'createVerletCloth() rows');
  const width = Number.isFinite(o.width) && o.width > 0 ? o.width : 2.4;
  const height = Number.isFinite(o.height) && o.height > 0 ? o.height : 2.0;
  const iterations = validateAndClampInt(o.iterations ?? 6, 1, 32, 'createVerletCloth() iterations');
  const damping = Number.isFinite(o.damping) ? Math.max(0.5, Math.min(1, o.damping)) : 0.985;
  const gravity = toVec3Tuple(o.gravity, [0, -9.81, 0]);
  const groundY = o.groundY === null ? null : (Number.isFinite(o.groundY) ? o.groundY : 0);
  const origin = toVec3Tuple(o.origin, [0, 3, 0]);
  const pinMode = o.pinMode ?? 'top';

  const count = cols * rows;
  const pos = new Float32Array(count * 3);
  const prev = new Float32Array(count * 3);
  const pinned = new Uint8Array(count);
  const uvArr = new Float32Array(count * 2);
  const nrmArr = new Float32Array(count * 3);
  const windScratch = new Float32Array(3);
  const obsBuf = new Float32Array(MAX_OBSTACLES * 4);
  let obsCount = packObstacles(o.obstacles, obsBuf);

  const dxStep = width / (cols - 1);
  const dyStep = height / (rows - 1);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const i3 = idx * 3;
      const x = origin[0] + (c / (cols - 1) - 0.5) * width;
      const y = origin[1] - r * dyStep;
      const z = origin[2];
      pos[i3] = x; pos[i3 + 1] = y; pos[i3 + 2] = z;
      prev[i3] = x; prev[i3 + 1] = y; prev[i3 + 2] = z;
      nrmArr[i3] = 0; nrmArr[i3 + 1] = 0; nrmArr[i3 + 2] = 1;
      uvArr[idx * 2] = c / (cols - 1);
      uvArr[idx * 2 + 1] = 1 - r / (rows - 1);
    }
  }

  if (pinMode === 'top') {
    for (let c = 0; c < cols; c++) pinned[c] = 1;
  } else if (pinMode === 'corners') {
    pinned[0] = 1;
    pinned[cols - 1] = 1;
  }

  // Build preallocated structural + shear constraint arrays
  const maxConstraints =
    rows * (cols - 1) +
    (rows - 1) * cols +
    (rows - 1) * (cols - 1) * 2;
  const cA = new Uint16Array(maxConstraints);
  const cB = new Uint16Array(maxConstraints);
  const cRest = new Float32Array(maxConstraints);
  const diagLen = Math.hypot(dxStep, dyStep);
  let cCount = 0;

  const pushConstraint = (a, b, rest) => {
    cA[cCount] = a;
    cB[cCount] = b;
    cRest[cCount] = rest;
    cCount++;
  };

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (c + 1 < cols) pushConstraint(idx, idx + 1, dxStep);
      if (r + 1 < rows) pushConstraint(idx, idx + cols, dyStep);
      if (c + 1 < cols && r + 1 < rows) {
        pushConstraint(idx, idx + cols + 1, diagLen);
        pushConstraint(idx + 1, idx + cols, diagLen);
      }
    }
  }

  // Preallocate triangle indices
  const triIndices = new Uint16Array((rows - 1) * (cols - 1) * 6);
  let ptr = 0;
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      const b = a + 1;
      const d = a + cols;
      const e = d + 1;
      triIndices[ptr++] = a; triIndices[ptr++] = d; triIndices[ptr++] = b;
      triIndices[ptr++] = b; triIndices[ptr++] = d; triIndices[ptr++] = e;
    }
  }

  const geometry = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(pos, 3);
  const nrmAttr = new THREE.BufferAttribute(nrmArr, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  nrmAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('position', posAttr);
  geometry.setAttribute('normal', nrmAttr);
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  geometry.setIndex(new THREE.BufferAttribute(triIndices, 1));
  geometry.computeVertexNormals();

  let ownedMat = null;
  let mat = o.material ?? null;
  if (!mat) {
    ownedMat = makeStandardMaterial({
      color: o.color ?? 0xb83a2d,
      roughness: 0.78,
      metalness: 0.04,
      side: THREE.DoubleSide,
    });
    mat = ownedMat;
  }

  const mesh = new THREE.Mesh(geometry, mat);
  mesh.name = 'vfx:verlet:cloth';
  mesh.frustumCulled = false;

  let engineHook = null;
  let attachToken = 0;
  let disposed = false;

  const step = (dt, wind) => {
    if (disposed || !Number.isFinite(dt) || dt <= 0) return;
    const h = Math.min(dt, MAX_DT);
    const h2 = h * h;
    readWind(wind, windScratch);
    const wx = windScratch[0];
    const wy = windScratch[1];
    const wz = windScratch[2];
    const gx = gravity[0];
    const gy = gravity[1];
    const gz = gravity[2];

    for (let i = 0; i < count; i++) {
      if (pinned[i]) continue;
      const i3 = i * 3;
      const x = pos[i3];
      const y = pos[i3 + 1];
      const z = pos[i3 + 2];
      const vx = (x - prev[i3]) * damping;
      const vy = (y - prev[i3 + 1]) * damping;
      const vz = (z - prev[i3 + 2]) * damping;

      // Blend directional wind with surface-normal aerodynamic pressure
      const nx = nrmArr[i3];
      const ny = nrmArr[i3 + 1];
      const nz = nrmArr[i3 + 2];
      const wDotN = wx * nx + wy * ny + wz * nz;
      const ax = gx + wx * 0.45 + nx * wDotN * 0.55;
      const ay = gy + wy * 0.45 + ny * wDotN * 0.55;
      const az = gz + wz * 0.45 + nz * wDotN * 0.55;

      prev[i3] = x;
      prev[i3 + 1] = y;
      prev[i3 + 2] = z;
      pos[i3] = x + vx + ax * h2;
      pos[i3 + 1] = y + vy + ay * h2;
      pos[i3 + 2] = z + vz + az * h2;
    }

    for (let iter = 0; iter < iterations; iter++) {
      for (let k = 0; k < cCount; k++) {
        const a = cA[k];
        const b = cB[k];
        const pA = pinned[a];
        const pB = pinned[b];
        if (pA && pB) continue;
        const a3 = a * 3;
        const b3 = b * 3;
        const dx = pos[b3] - pos[a3];
        const dy = pos[b3 + 1] - pos[a3 + 1];
        const dz = pos[b3 + 2] - pos[a3 + 2];
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq < MIN_LEN_SQ) continue;
        const d = Math.sqrt(dSq);
        const diff = (d - cRest[k]) / d;
        if (pA) {
          pos[b3] -= dx * diff;
          pos[b3 + 1] -= dy * diff;
          pos[b3 + 2] -= dz * diff;
        } else if (pB) {
          pos[a3] += dx * diff;
          pos[a3 + 1] += dy * diff;
          pos[a3 + 2] += dz * diff;
        } else {
          const half = diff * 0.5;
          pos[a3] += dx * half;
          pos[a3 + 1] += dy * half;
          pos[a3 + 2] += dz * half;
          pos[b3] -= dx * half;
          pos[b3 + 1] -= dy * half;
          pos[b3 + 2] -= dz * half;
        }
      }
      resolveCollisions(pos, prev, pinned, count, groundY, 0.015, obsBuf, obsCount);
    }

    geometry.computeVertexNormals();
    posAttr.needsUpdate = true;
    nrmAttr.needsUpdate = true;
  };

  const setAnchor = (index, targetPos) => {
    if (!Number.isInteger(index) || index < 0 || index >= count) return;
    const p = toVec3Tuple(targetPos);
    const i3 = index * 3;
    pos[i3] = p[0]; pos[i3 + 1] = p[1]; pos[i3 + 2] = p[2];
    prev[i3] = p[0]; prev[i3 + 1] = p[1]; prev[i3 + 2] = p[2];
  };

  const pin = (index, targetPos) => {
    if (!Number.isInteger(index) || index < 0 || index >= count) return;
    pinned[index] = 1;
    if (targetPos !== undefined) setAnchor(index, targetPos);
  };

  const unpin = index => {
    if (!Number.isInteger(index) || index < 0 || index >= count) return;
    pinned[index] = 0;
  };

  const setObstacles = list => {
    obsCount = packObstacles(list, obsBuf);
  };

  const detachEngine = () => {
    if (engineHook) {
      engineHook.remove();
      engineHook = null;
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    attachToken += 1;
    detachEngine();
    mesh.removeFromParent();
    geometry.dispose();
    if (ownedMat) disposeMaterial(ownedMat);
  };

  const attachToEngine = (engine, attachOpts = {}) => {
    if (disposed) {
      throw new Error('attachToEngine(): cannot attach a disposed Verlet cloth');
    }
    const ao = normalizeOpts(attachOpts);
    if (!engine?.scene || typeof engine.onFixed !== 'function') {
      throw new TypeError('attachToEngine(): expected an engine instance with scene and onFixed()');
    }
    attachToken += 1;
    const myToken = attachToken;
    detachEngine();
    if (mesh.parent !== engine.scene) engine.scene.add(mesh);
    const windScale = Number.isFinite(ao.windScale) ? ao.windScale : 1.0;
    const windDir = toVec3Tuple(ao.windDir, [0.4, 0, 1.0]);
    const windOut = [0, 0, 0];

    const fixedHandle = engine.onFixed(dt => {
      if (typeof ao.wind === 'function') {
        step(dt, ao.wind(dt));
      } else if (ao.wind !== undefined) {
        step(dt, ao.wind);
      } else {
        const w = engine.gfx?.uniforms?.uWind?.value ?? 0;
        windOut[0] = windDir[0] * w * windScale;
        windOut[1] = windDir[1] * w * windScale;
        windOut[2] = windDir[2] * w * windScale;
        step(dt, windOut);
      }
    });
    engineHook = fixedHandle;

    let detached = false;
    const removeAttachment = () => {
      if (detached) return;
      detached = true;
      fixedHandle.remove();
      if (attachToken === myToken && engineHook === fixedHandle) {
        engineHook = null;
        mesh.removeFromParent();
      }
    };
    return { remove: removeAttachment, dispose };
  };

  return {
    mesh,
    geometry,
    cols,
    rows,
    particleCount: count,
    step,
    pin,
    unpin,
    setAnchor,
    setObstacles,
    getPositions: () => pos,
    attachToEngine,
    remove: dispose,
    dispose,
  };
}
