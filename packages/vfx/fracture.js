// Deterministic mesh fracture via @dgreenheck/three-pinata and Rapier rigid-body bridge for engine.rigid.
import * as THREE from 'three/webgpu';
import { DestructibleMesh, FractureOptions } from '@dgreenheck/three-pinata';
import {
  createRng,
  disposeMaterial,
  makeStandardMaterial,
  normalizeOpts,
  randRange,
  toVec3Tuple,
  validateAndClampInt,
} from './common.js';

const MAX_FRAGMENTS = 64;
const MIN_FRAGMENTS = 2;
const MIN_SHARD_EXTENT = 0.04;
const MIN_LAUNCH_MASS = 0.15; // kg, the previous mass floor now limits launch speed only

const _pos = new THREE.Vector3();
const _center = new THREE.Vector3();
const _size = new THREE.Vector3();
const _dir = new THREE.Vector3();

function isFiniteGeometry(geo) {
  const pos = geo?.attributes?.position;
  if (!pos || pos.count < 3) return false;
  for (let i = 0; i < pos.count; i++) {
    if (!Number.isFinite(pos.getX(i)) || !Number.isFinite(pos.getY(i)) || !Number.isFinite(pos.getZ(i))) {
      return false;
    }
  }
  return true;
}

/**
 * Fracture a THREE.Mesh or THREE.BufferGeometry into deterministic shards using @dgreenheck/three-pinata.
 * Fragment count is validated and clamped to [2, 64] to prevent runaway geometry allocations.
 *
 * @param {THREE.Mesh | THREE.BufferGeometry} meshOrGeo
 * @param {{
 *   count?: number,
 *   seed?: number,
 *   mode?: 'voronoi' | 'voronoi25d' | 'simple',
 *   outsideMaterial?: THREE.Material,
 *   insideMaterial?: THREE.Material,
 *   impactPoint?: [number, number, number] | THREE.Vector3,
 *   impactRadius?: number,
 *   textureScale?: [number, number],
 * }} [opts]
 * @returns {{
 *   shards: Array<{ index: number, mesh: THREE.Mesh, geometry: THREE.BufferGeometry, position: THREE.Vector3, quaternion: THREE.Quaternion, size: THREE.Vector3, volume: number }>,
 *   geometries: THREE.BufferGeometry[],
 *   materials: THREE.Material[],
 *   bounds: THREE.Box3,
 *   count: number,
 *   dispose: () => void,
 * }}
 */
export function fractureMesh(meshOrGeo, opts = {}) {
  const o = normalizeOpts(opts);
  if (!meshOrGeo || (!meshOrGeo.isMesh && !meshOrGeo.isBufferGeometry)) {
    throw new TypeError('fractureMesh(): first argument must be a THREE.Mesh or THREE.BufferGeometry');
  }

  const rawGeo = meshOrGeo.isMesh ? meshOrGeo.geometry : meshOrGeo;
  if (!isFiniteGeometry(rawGeo)) {
    throw new RangeError('fractureMesh(): input geometry must be non-empty with finite positions');
  }

  const count = validateAndClampInt(o.count ?? 8, MIN_FRAGMENTS, MAX_FRAGMENTS, 'fractureMesh() count');
  const seed = Number.isFinite(o.seed) ? Math.floor(o.seed) : 1;
  const mode = o.mode ?? 'voronoi';
  if (mode !== 'voronoi' && mode !== 'voronoi25d' && mode !== 'simple') {
    throw new RangeError(`fractureMesh(): mode must be 'voronoi', 'voronoi25d', or 'simple', got ${JSON.stringify(mode)}`);
  }

  const ownedMaterials = [];
  let outsideMat = o.outsideMaterial ?? null;
  let insideMat = o.insideMaterial ?? null;

  if (!outsideMat) {
    if (meshOrGeo.isMesh && meshOrGeo.material && !Array.isArray(meshOrGeo.material)) {
      outsideMat = meshOrGeo.material;
    } else {
      outsideMat = makeStandardMaterial({ color: 0xb6a896, roughness: 0.72, metalness: 0.05 });
      ownedMaterials.push(outsideMat);
    }
  }
  if (!insideMat) {
    insideMat = makeStandardMaterial({ color: 0x7d7266, roughness: 0.88, metalness: 0.02 });
    ownedMaterials.push(insideMat);
  }

  const workGeo = rawGeo.clone();
  const worldPos = new THREE.Vector3();
  const worldQuat = new THREE.Quaternion();
  const worldScale = new THREE.Vector3(1, 1, 1);

  if (meshOrGeo.isMesh) {
    meshOrGeo.updateWorldMatrix(true, false);
    meshOrGeo.matrixWorld.decompose(worldPos, worldQuat, worldScale);
    if (
      Math.abs(worldScale.x - 1) > 1e-6 ||
      Math.abs(worldScale.y - 1) > 1e-6 ||
      Math.abs(worldScale.z - 1) > 1e-6
    ) {
      workGeo.scale(worldScale.x, worldScale.y, worldScale.z);
    }
  }

  if (!workGeo.attributes.normal) workGeo.computeVertexNormals();
  if (!workGeo.attributes.uv) {
    const n = workGeo.attributes.position.count;
    workGeo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
  }

  const dm = new DestructibleMesh(workGeo, outsideMat, insideMat);
  dm.position.copy(worldPos);
  dm.quaternion.copy(worldQuat);
  dm.scale.set(1, 1, 1);
  dm.updateMatrixWorld(true);

  const texScale = Array.isArray(o.textureScale)
    ? new THREE.Vector2(o.textureScale[0] ?? 1, o.textureScale[1] ?? 1)
    : new THREE.Vector2(1, 1);

  const fOptsInit = {
    fractureMethod: mode === 'simple' ? 'simple' : 'voronoi',
    fragmentCount: count,
    seed,
    textureScale: texScale,
  };
  if (mode !== 'simple') {
    const vOpts = { mode: mode === 'voronoi25d' ? '2.5D' : '3D' };
    if (o.impactPoint) {
      const ip = toVec3Tuple(o.impactPoint);
      vOpts.impactPoint = new THREE.Vector3(ip[0], ip[1], ip[2]);
    }
    if (Number.isFinite(o.impactRadius) && o.impactRadius > 0) {
      vOpts.impactRadius = o.impactRadius;
    }
    fOptsInit.voronoiOptions = vOpts;
  }

  let rawFragments = [];
  try {
    rawFragments = dm.fracture(new FractureOptions(fOptsInit));
  } catch (err) {
    for (const m of ownedMaterials) disposeMaterial(m);
    throw err;
  } finally {
    workGeo.dispose();
  }

  const shards = [];
  const geometries = [];
  const bounds = new THREE.Box3();
  const matPair = [outsideMat, insideMat];

  for (let i = 0; i < rawFragments.length; i++) {
    const frag = rawFragments[i];
    const geo = frag.geometry;
    if (!isFiniteGeometry(geo)) {
      geo?.dispose();
      continue;
    }
    if (!geo.attributes.normal) geo.computeVertexNormals();
    geo.computeBoundingBox();
    geo.computeBoundingSphere();

    const mesh = new THREE.Mesh(geo, geo.groups.length > 1 ? matPair : outsideMat);
    mesh.name = `vfx:shard:${shards.length}`;
    mesh.position.copy(frag.position);
    mesh.quaternion.copy(frag.quaternion);
    mesh.scale.set(1, 1, 1);
    mesh.castShadow = meshOrGeo.isMesh ? meshOrGeo.castShadow : true;
    mesh.receiveShadow = meshOrGeo.isMesh ? meshOrGeo.receiveShadow : true;

    const sz = new THREE.Vector3();
    geo.boundingBox.getSize(sz);
    const vol = Math.max(1e-5, sz.x * sz.y * sz.z);

    mesh.updateMatrixWorld(true);
    bounds.expandByObject(mesh);

    geometries.push(geo);
    shards.push({
      index: shards.length,
      mesh,
      geometry: geo,
      position: mesh.position.clone(),
      quaternion: mesh.quaternion.clone(),
      size: sz,
      volume: vol,
    });
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const s of shards) {
      s.mesh.removeFromParent();
      s.geometry.dispose();
    }
    for (const m of ownedMaterials) disposeMaterial(m);
  };

  return {
    shards,
    geometries,
    materials: [outsideMat, insideMat],
    bounds,
    count: shards.length,
    dispose,
  };
}

/**
 * Spawn fractured shards into engine.scene with Rapier dynamic rigid bodies via engine.rigid,
 * applying deterministic outward impulse velocities and returning an idempotent scoped cleanup handle.
 *
 * @param {any} engine
 * @param {ReturnType<typeof fractureMesh> | THREE.Mesh | THREE.BufferGeometry} fractureResultOrMesh
 * @param {{
 *   origin?: [number, number, number] | THREE.Vector3,
 *   impulse?: number,
 *   upwardBias?: number,
 *   torque?: number,
 *   totalMass?: number,
 *   shape?: 'box' | 'hull' | 'ball',
 *   friction?: number,
 *   restitution?: number,
 *   damping?: number,
 *   angularDamping?: number,
 *   seed?: number,
 *   count?: number,
 *   mode?: 'voronoi' | 'voronoi25d' | 'simple',
 *   outsideMaterial?: THREE.Material,
 *   insideMaterial?: THREE.Material,
 *   ttl?: number,
 * }} [opts]
 * @returns {{
 *   group: THREE.Group,
 *   shards: THREE.Mesh[],
 *   bodies: any[],
 *   remove: () => void,
 *   dispose: () => void,
 * }}
 */
export function spawnFractureRigids(engine, fractureResultOrMesh, opts = {}) {
  const o = normalizeOpts(opts);
  if (!engine?.scene) {
    throw new TypeError('spawnFractureRigids(): engine with a valid scene is required');
  }
  if (!engine.rigid || !engine.rigid.ready) {
    throw new Error('spawnFractureRigids(): engine.rigid must be installed (engine.use(rigid())) and started before spawning fracture rigids');
  }

  let ownFracture = false;
  let frac = fractureResultOrMesh;
  if (frac?.isMesh || frac?.isBufferGeometry) {
    frac = fractureMesh(frac, {
      count: o.count ?? 8,
      seed: o.seed ?? 1,
      mode: o.mode ?? 'voronoi',
      outsideMaterial: o.outsideMaterial,
      insideMaterial: o.insideMaterial,
    });
    ownFracture = true;
  }
  if (!frac || !Array.isArray(frac.shards)) {
    throw new TypeError('spawnFractureRigids(): expected a fractureMesh() result, THREE.Mesh, or THREE.BufferGeometry');
  }

  const group = new THREE.Group();
  group.name = 'vfx:fracture';
  const shardMeshes = [];
  const bodies = [];
  const clonedGeos = [];
  let ttlTimer = null;
  let removed = false;

  const remove = () => {
    if (removed) return;
    removed = true;
    if (ttlTimer && typeof ttlTimer.remove === 'function') {
      ttlTimer.remove();
      ttlTimer = null;
    }
    for (const b of bodies) {
      if (b && !b.removed && typeof b.remove === 'function') b.remove();
    }
    bodies.length = 0;
    group.removeFromParent();
    for (const m of shardMeshes) m.removeFromParent();
    shardMeshes.length = 0;
    for (const g of clonedGeos) g.dispose();
    clonedGeos.length = 0;
    if (ownFracture) frac.dispose();
  };

  try {
    engine.scene.add(group);
    group.updateWorldMatrix(true, false);

    // Determine explosion origin (centroid of shards by default)
    if (o.origin) {
      const org = toVec3Tuple(o.origin);
      _center.set(org[0], org[1], org[2]);
    } else if (frac.bounds && !frac.bounds.isEmpty()) {
      frac.bounds.getCenter(_center);
    } else {
      _center.set(0, 0, 0);
    }

    const rng = createRng(o.seed ?? 1);
    const impulseMag = Number.isFinite(o.impulse) ? o.impulse : 2.5;
    const upwardBias = Number.isFinite(o.upwardBias) ? o.upwardBias : 0.45;
    const torqueMag = Number.isFinite(o.torque) ? o.torque : 0.35;
    const totalMass = Number.isFinite(o.totalMass) && o.totalMass > 0 ? o.totalMass : 4.0;
    const shape = o.shape ?? 'box';
    const friction = Number.isFinite(o.friction) ? o.friction : 0.65;
    const restitution = Number.isFinite(o.restitution) ? o.restitution : 0.2;
    const damping = Number.isFinite(o.damping) ? o.damping : 0.05;
    const angularDamping = Number.isFinite(o.angularDamping) ? o.angularDamping : 0.15;

    let sumVol = 0;
    for (const s of frac.shards) sumVol += s.volume || 1;
    if (sumVol <= 0) sumVol = 1;

    for (let i = 0; i < frac.shards.length; i++) {
      const s = frac.shards[i];
      const geo = ownFracture ? s.geometry : s.geometry.clone();
      if (!ownFracture) clonedGeos.push(geo);

      const mesh = ownFracture ? s.mesh : new THREE.Mesh(geo, s.mesh.material);
      mesh.position.copy(s.position);
      mesh.quaternion.copy(s.quaternion);
      mesh.scale.set(1, 1, 1);
      group.add(mesh);
      mesh.updateMatrixWorld(true);
      shardMeshes.push(mesh);

      const shardMass = totalMass * ((s.volume || 1) / sumVol);
      _size.copy(s.size);
      const boxSize = [
        Math.max(MIN_SHARD_EXTENT, _size.x),
        Math.max(MIN_SHARD_EXTENT, _size.y),
        Math.max(MIN_SHARD_EXTENT, _size.z),
      ];

      const baseRigidOpts = {
        mass: shardMass,
        friction,
        restitution,
        damping,
        angularDamping,
      };

      let bodyEntry = null;
      if (shape === 'hull') {
        try {
          bodyEntry = engine.rigid.add(mesh, { ...baseRigidOpts, shape: 'hull' });
        } catch {
          bodyEntry = engine.rigid.add(mesh, { ...baseRigidOpts, shape: 'box', size: boxSize });
        }
      } else if (shape === 'ball') {
        const r = Math.max(MIN_SHARD_EXTENT * 0.5, Math.max(boxSize[0], boxSize[1], boxSize[2]) * 0.5);
        bodyEntry = engine.rigid.add(mesh, { ...baseRigidOpts, shape: 'ball', radius: r });
      } else {
        bodyEntry = engine.rigid.add(mesh, { ...baseRigidOpts, shape: 'box', size: boxSize });
      }

      if (bodyEntry) {
        bodies.push(bodyEntry);
        if (impulseMag > 0) {
          _pos.copy(mesh.position);
          _dir.subVectors(_pos, _center);
          if (_dir.lengthSq() < 1e-6) {
            _dir.set(randRange(rng, -1, 1), randRange(rng, 0.2, 1), randRange(rng, -1, 1));
          }
          _dir.normalize();
          _dir.y += upwardBias;
          _dir.normalize();
          const jitter = randRange(rng, 0.75, 1.25);
          // For a fixed collider, both mass and inertia scale with density. Scale both impulses
          // by that ratio so a tiny shard keeps its old launch velocities without extra mass.
          const launchMass = Math.max(MIN_LAUNCH_MASS, shardMass);
          const ratio = shardMass / launchMass;
          const strength = impulseMag * jitter * Math.sqrt(launchMass) * ratio;
          engine.rigid.impulse(bodyEntry, [_dir.x * strength, _dir.y * strength, _dir.z * strength]);
          if (torqueMag > 0 && typeof bodyEntry.body?.applyTorqueImpulse === 'function') {
            const torque = torqueMag * ratio;
            bodyEntry.body.applyTorqueImpulse({
              x: randRange(rng, -torque, torque),
              y: randRange(rng, -torque, torque),
              z: randRange(rng, -torque, torque),
            }, true);
          }
        }
      }
    }

    if (Number.isFinite(o.ttl) && o.ttl > 0 && typeof engine.time?.after === 'function') {
      ttlTimer = engine.time.after(o.ttl, remove);
    }
  } catch (err) {
    remove();
    throw err;
  }

  return {
    group,
    shards: shardMeshes,
    bodies,
    remove,
    dispose: remove,
  };
}
