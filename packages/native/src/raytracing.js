// Raytracing scene orchestration: resident TLAS/instance/material/light sync, ReGIR, and diagnostics.
// Lighting model hooks live in ray/lightingModel.js, BLAS/deformation in ray/blas.js, material table in ray/materials.js.
import { warnOnce } from '../../engine/core/base/validate.js';
import { boundUniforms } from '../../engine/render/engineUniforms.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { Color } from 'three/src/math/Color.js';
import { getRTUniforms, REGIR_DIMS, REGIR_CELLS, REGIR_MIN_LIGHTS } from './rtNodes.js';
import { lightStoreOf } from './lightStore.js';
import { updateSkyMap, disposeSkyMap } from './sky.js';
import { EmitterTable } from './emitters.js';
import { getRtFeature } from './gi/registry.js';
import { ensureNativeRt } from './gi/rtLoader.js';
import { collectRayDraws, raySource, rayTriangleCount, isAutoScatterExcluded, isRayOptedOut, rayMaterialOf, rayModeOf, wantsRayGeometry, geometryTriCount, XF_FROM, instanceFlagsOf, syncRayMaterial } from './raySceneRules.js';
import { isDrawOnly } from '../../engine/core/scene/drawOnly.js';
import { installRaytracingLibrary } from './ray/lightingModel.js';
import { heapOf, morphsOf, refreshGeometry, disposeGeomRec, ensureStaticBlas, releaseDeformRec, syncDeformMesh, addGeomRec } from './ray/blas.js';
import { MATERIAL_STRIDE, growMaterialTable, ignoredNodeSlots, NO_MATERIAL, instMatrixOf, instCountOf, refreshMaterial } from './ray/materials.js';
export { syncRayMaterial, installRaytracingLibrary, ignoredNodeSlots };

const _stateByBackend = new WeakMap();
const INSTANCE_STRIDE = 32; // bytes: uint4 bufs (position, normal, index buffer, flags), uint4 extra (uv buffer, material index, material table, vertex color buffer)
const _v0 = new Vector3();
const _v1 = new Vector3();

/** The light list rays and ReSTIR/RIS read: how many lights, total power, buffer capacity (null before the first raytraced frame). */
export function getLightTable(backend) {
  return _stateByBackend.get(backend)?.lightTable || null;
}

/** The emitter table (emitters.js: glowing meshes as lights, two levels) as the last ray-scene sync left it; null while per-pixel GI has not been compiled in (nothing builds it before). */
export function getEmitterTable(backend) {
  return _stateByBackend.get(backend)?.emit || null;
}

/** The emitter table for describe(): its size, what was left out and why */
export function describeEmitters(backend) {
  return getEmitterTable(backend)?.describe() || { built: false, why: 'not built: no per-pixel GI (tier below high)' };
}

/** The ReGIR grid's levers, from Quality (the one caller): mode 'auto' (on above REGIR_MIN_LIGHTS local lights) | 'on' | 'off', maxSlots = slots per cell of the
 *  best tier (the buffer is made that big once, on first use), slots = the current tier's (0 = off on this tier). null = no grid (Quality disposed).
 *  Only uniforms and whether the build is recorded change: no shader recompiles. */
export function setRegirLevers(renderer, levers) {
  const state = levers ? getState(renderer.backend) : _stateByBackend.get(renderer.backend);
  if (!state) return;
  const g = state.regir;
  g.mode = levers?.mode ?? 'off';
  g.unavailable = false;
  g.maxSlots = levers?.maxSlots ?? 0;
  g.slots = levers?.slots ?? 0;
  if (!levers) {
    // Keep the renderer's pool. A new Quality supplies its own camera, tier and cell size.
    g.cell = 0; g.hasCam = g.on = false; g.why = 'off: quality released';
  }
}

/** The grid as of the last sync, for describe(): on, why, cells, slots per cell, alias draws per slot, cell size and covered extent (metres). */
export function describeRegir(backend) {
  const s = _stateByBackend.get(backend), g = s?.regir;
  if (!g) return { on: false, why: 'no ray-traced frame yet' };
  const cov = g.cell ? REGIR_DIMS.map(d => +(d * g.cell).toFixed(2)) : null;
  return { on: g.on, why: g.why, mode: g.mode, cells: REGIR_CELLS, slots: g.on ? g.slots : 0, maxSlots: g.maxSlots, buildCand: g.gpu ? g.gpu.u.cand.value : null, cellSize: g.cell || null, coverage: cov };
}

/** The native handle of the grid's slot buffer (0 before the grid first ran), for checks that watch its render graph states (examples/regir-tier-check.mjs). */
export function getRegirBufferId(backend) {
  const g = _stateByBackend.get(backend)?.regir.gpu;
  return g ? backend.get(g.grid.value).id ?? 0 : 0;
}

/** Materials in the ray scene whose TSL nodes hit shading ignores, for describe(): total and the first few with their slots. */
export function describeIgnoredNodes(backend) {
  const n = _stateByBackend.get(backend)?.ignoredNodes;
  return n ? { count: n.count, list: n.list.map(x => ({ ...x, slots: [...x.slots], estimated: [...x.estimated], unsupported: [...x.unsupported] })) } : { count: 0, list: [] };
}

const tracesRays = rt => !!(rt && (rt.shadows || rt.reflections || rt.probes));

/** Diagnostics for the active ray scene. Resident tables can outlive probe demand. */
export function describeRayDiagnostics(backend) {
  const s = _stateByBackend.get(backend);
  if (!s || !tracesRays(backend.renderer?.raytracing)) return null;
  const d = s.diag;
  return {
    meshCount: d.rayMeshes,
    instanceCount: d.rayInstances,
    triangleCount: d.rayTriangles,
    alphaTestCount: d.alphaTestMeshes,
    alphaTestTriangles: d.alphaTestTriangles,
    opaqueCutoutCount: d.opaqueCutoutMeshes,
    opaqueCutoutTriangles: d.opaqueCutoutTriangles,
    drawOnlyCount: d.drawOnlyMeshes,
    drawOnlyTriangles: d.drawOnlyTriangles,
    autoExcluded: d.autoExcluded.map(item => ({ ...item })),
    derivedMaterials: d.derivedMaterials.map(x => ({ material: x.material, slots: [...x.slots], source: x.source })),
    ignoredInstanceColors: d.ignoredInstanceColors,
    ignoredNodes: describeIgnoredNodes(backend),
  };
}

/** The ray scene's resident tables, for tests and describe: buffer handles and sizes (null before the first raytraced frame). */
export function describeRaytracingScene(backend) {
  const s = _stateByBackend.get(backend);
  return s && s.instBufId ? { instBufId: s.instBufId, instCount: s.instCount, matBufId: s.matBufId, matCount: s.matCount, tlasId: s.tlasId, instStride: INSTANCE_STRIDE, matStride: MATERIAL_STRIDE, blas: s.blasCount } : null;
}

function getState(backend) {
  let s = _stateByBackend.get(backend);
  if (!s) {
    s = {
      samplerId: 0, lightGpu: null, tlasId: 0, compactIn: 0, tlasForce: 0, frame: 0, lastFrame: -1, lastScene: null,
      syncStamp: 0, retry: false,
      deformPsoId: 0,
      blasCount: 0,                         // live BLAS handles (describe; rt-release-check.mjs watches that they go with their geometry)
      heap: new Map(),                      // native handle -> bindless heap index; a handle keeps its slot for its whole life, so each is fetched once
      geoms: new WeakMap(), mats: new WeakMap(),   // GeomRec / MatRec per geometry / material (see refreshGeometry / refreshMaterial)
      liveGeoms: new Set(), liveDeforms: [],
      deforms: new WeakMap(), skeletons: new WeakMap(), instMeshes: new WeakMap(),
      // Resident tables, compared on write: nothing is rebuilt or copied unless a value changed
      instBufId: 0, instCap: 0, instXf: new Float32Array(0), instBlas: new Uint32Array(0), instFlags: new Uint32Array(0), instRec: new Uint32Array(0), instCount: -1,
      ignoredNodes: { count: 0, list: [] },  // materials with TSL nodes the rays ignore, for describe
      diagSeen: new WeakSet(), excluded: new WeakMap(), // Keep warning identities separate from current membership.
      diag: { rayMeshes: 0, rayInstances: 0, rayTriangles: 0, alphaTestMeshes: 0, alphaTestTriangles: 0, opaqueCutoutMeshes: 0, opaqueCutoutTriangles: 0, drawOnlyMeshes: 0, drawOnlyTriangles: 0, autoExcluded: [], derivedMaterials: [] },
      matBufId: 0, matCap: 0, matWords: new Uint32Array(0), matCount: 0, matUploaded: 0, matScratchF: null, matScratchU: null,
      meshes: [], lights: [], lightCount: 0, sun: null, hemi: [], hemiCount: 0,
      ambient: new Color(),                 // the sum of the AmbientLights' color * intensity (three's irradiance on every normal), redone each frame
      emit: null,                           // EmitterTable, made when per-pixel GI is first compiled in (emitters.js)
      collect: null,                        // the traverseVisible callback, made once
      recWord: new Uint32Array(INSTANCE_STRIDE / 4),
      // ReGIR grid (regir.js): levers from Quality, the grid's GPU side once first on, cell size (chosen once from the light list), last camera position
      regir: { mode: 'off', maxSlots: 0, slots: 0, on: false, why: 'off: no levers (Quality sets them)', gpu: null, cell: 0, hasCam: false, cam: new Vector3(), origin: new Vector3() },
    };
    const scratch = new ArrayBuffer(MATERIAL_STRIDE);
    s.matScratchF = new Float32Array(scratch); s.matScratchU = new Uint32Array(scratch);
    // Reuse the backing array across frames. Group draws can rewind length
    // before replacing a contiguous run with its source mesh.
    s.draws = { length: 0, push(draw) { s.meshes[this.length++] = draw; } };
    s.collect = obj => collectObject(s, obj);
    _stateByBackend.set(backend, s);
  }
  return s;
}


/** traverseVisible callback: the meshes rays see go to state.meshes (isRayMesh);
 *  the first sun and all hemisphere lights, the ambient lights' sum (three adds them all) and the hand-placed lights are noted for the code below. */
function recordNonRayMesh(state, obj) {
  if (isDrawOnly(obj) || isRayOptedOut(obj)) {
    const n = obj.isInstancedMesh ? (obj.count | 0) : 1;
    state.diag.drawOnlyMeshes++;
    state.diag.drawOnlyTriangles += geometryTriCount(obj.geometry) * n;
  } else if (obj.isInstancedMesh && isAutoScatterExcluded(obj)) {
    const n = obj.count | 0;
    const tris = rayTriangleCount(obj) * n;
    state.diag.drawOnlyMeshes++;
    state.diag.drawOnlyTriangles += tris;
    const name = obj.name || obj.type || 'InstancedMesh';
    let entry = state.excluded.get(obj);
    if (!entry) {
      entry = { name, instances: n, triangles: tris };
      state.excluded.set(obj, entry);
      warnOnce(`[threedog] ${state.rayLabel}: auto-excluded scatter mesh "${name}" (${n} instances, ${tris} tris, castShadow=false) from DXR BLAS to prevent stalls. Set mesh.userData.raytrace = true to include, 'alpha' for cutouts, or false to exclude explicitly.`, 'native-ray-auto-scatter:' + obj.uuid);
    }
    if (state.diag.autoExcluded.length < 12) {
      entry.name = name; entry.instances = n; entry.triangles = tris;
      state.diag.autoExcluded.push(entry);
    }
  }
}

function collectObject(state, obj) {
  if (state.collectLights && obj.isLight) state.collectLights.push(obj);
  if (obj.isMesh) {
    if (!collectRayDraws(obj, state.draws)) recordNonRayMesh(state, obj);
  }
  else if (!state.sun && obj.isDirectionalLight) state.sun = obj;
  else if (obj.isHemisphereLight) state.hemi[state.hemiCount++] = obj;
  else if (obj.isAmbientLight) { const a = state.ambient, c = obj.color, i = obj.intensity; a.setRGB(a.r + c.r * i, a.g + c.g * i, a.b + c.b * i); }
  else if ((obj.isDirectionalLight || obj.isPointLight || obj.isSpotLight) && obj.intensity > 0 && !obj.userData.lightPoolReal) state.lights[state.lightCount++] = obj;   // pool sources live in the store; their real lights are only the three-side stand-ins
}

/** Bring the ray-traced scene (TLAS, instance and material tables, light table, ray uniforms) up to `scene`. Its owner calls it once per frame for the scene it draws
 *  (engine.js host.render; low-level loops such as bin/shot.mjs and the checks call it themselves); renderer.render() never does. One TLAS per backend: the last scene
 *  updated is the one rays see this frame. Does nothing with shadows, reflections and probes all off.
 *  `camera`: the camera the frame is drawn from; the ReGIR grid is centred on it. A call without one keeps the last camera's position;
 *  the grid stays off until some call gave a camera. */
export function updateRaytracingScene(renderer, scene, { camera = null } = {}) {
  const rt = renderer.raytracing;
  if (!tracesRays(rt)) return;   // no ray code compiled in: nothing to keep current
  const backend = renderer.backend;
  const native = backend.native;
  const state = getState(backend);
  // Resident writes, resource retirement and level selection can occur
  // between two consumers of the same frame. Validate them at consumption.
  const repeated = state.lastFrame === renderer.info.frame && state.lastScene === scene && state.lastRays === rt;
  if (repeated && renderer.renderWorld?.scene !== scene) return;
  if (!repeated) state.noiseSample = state.frame;
  state.lastRays = rt;
  state.lastFrame = renderer.info.frame;
  state.lastScene = scene;
  if (camera) { state.regir.cam.setFromMatrixPosition(camera.matrixWorld); state.regir.hasCam = true; }
  const timer = renderer._nativeDrawing?.resident?.timer, previous = timer?.enter('rays');
  try {
    syncScene(renderer, backend, native, state, scene, repeated);
    state.retry = false;
  } catch (error) {
    // CPU rows may already have changed before either upload or the TLAS build failed.
    // A same-frame retry must revisit the rows and publish both tables again.
    state.lastFrame = -1;
    state.lastScene = null;
    state.retry = true;
    throw error;
  } finally { timer?.enter(previous); }
}

function probeVisible(m) {
  if (m.isInstancedMesh || wantsRayGeometry(m) || !m.geometry) return true;
  if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
  const e = m.matrixWorld.elements;
  const scale = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
  return !((m.geometry.boundingSphere?.radius ?? 1) * scale < .20);
}

function writeTransform(instXf, slot, mesh) {
  const e = mesh.matrixWorld.elements, xo = slot * 12;
  let moved = false;
  for (let j = 0; j < 12; j++) {
    const v = Math.fround(e[XF_FROM[j]]);
    if (instXf[xo + j] !== v) { instXf[xo + j] = v; moved = true; }
  }
  return moved;
}

function writeInstances(instXf, im, mesh, slot, count) {
  const we = mesh.matrixWorld.elements, src = instMatrixOf(mesh), ia = src.array;
  im.world.set(we);
  im.matrixAttr = src;
  im.matrixVer = src.version;
  let patched = 0;
  for (let k = 0; k < count; k++) {
    const mo = k * 16, xo = (slot + k) * 12;
    let moved = false;
    for (let r = 0; r < 3; r++) {
      const ro = xo + r * 4, wr0 = we[r], wr1 = we[4 + r], wr2 = we[8 + r], wr3 = we[12 + r];
      for (let col = 0; col < 4; col++) {
        const mc = mo + col * 4;
        const v = Math.fround(wr0 * ia[mc] + wr1 * ia[mc + 1] + wr2 * ia[mc + 2] + wr3 * ia[mc + 3]);
        if (instXf[ro + col] !== v) { instXf[ro + col] = v; moved = true; }
      }
    }
    if (moved) patched++;
  }
  return patched;
}

// Consume the changed mesh identities already produced by SceneWorld.
// No second branch walk. A prior raster consumer can have run first.
// Validate all sources before writing anything. An absent/tiny mesh may
// have crossed the probe threshold, requiring a new membership decision.
function patchRayRows(world, snapshot, state) {
  const c = world.db.contract;
  const instances = c.instanceOnly && snapshot.content === c.fromContent && c.meshEdits.size;
  if (snapshot.revision !== c.revision && (snapshot.revision + 1 !== c.revision ||
      (snapshot.content !== c.content && !instances) || snapshot.raster !== c.raster ||
      (!c.poses.size && !instances))) return -1;
  const changed = snapshot.pending;
  if (instances) for (const o of c.meshEdits) changed.add(o);
  for (const o of changed) {
    const slot = snapshot.rows.get(o);
    if (snapshot.probeOnly && !probeVisible(o)) {
      if (slot === undefined) continue;
      return -1;
    }
    if (slot === undefined || slot < 0) return -1;
    if (o.isInstancedMesh) {
      const im = state.instMeshes.get(o);
      if (!im || im.baseSlot !== slot || im.count !== instCountOf(o) || im.stamp !== state.syncStamp) return -1;
    }
  }
  let patched = 0;
  for (const o of changed) {
    const slot = snapshot.rows.get(o);
    if (slot === undefined) continue; // below the probe threshold, checked above
    if (o.isInstancedMesh) patched += writeInstances(state.instXf, state.instMeshes.get(o), o, slot, instCountOf(o));
    else if (writeTransform(state.instXf, slot, o)) patched++;
  }
  return patched;
}

/** updateRaytracingScene's work, once the (frame, scene) check let it through. A function of its own, and the uniform writes another (writeRayUniforms):
 *  measured with rt-sync-check.mjs, keeping the checks and the uniform writes in the one function with the per-mesh loop made the optimized sync
 *  box about 50 more bytes of doubles per frame, and only on some runs (V8 inlines and allocates differently from run to run). */
function syncScene(renderer, backend, native, state, scene, repeated) {
  if (!state.samplerId) {
    state.samplerId = native.createSampler({
      addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat',
      magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4, compare: null,
    });
  }
  const smpHeapIdx = heapOf(state, native, state.samplerId);

  const world = renderer.drawingPipeline === renderer._nativeDrawing && renderer._nativeDrawing?.worldFor(scene);
  const updated = world && world.update(scene);
  if (!updated) scene.updateMatrixWorld();
  const contract = updated && world.db.contract;
  const published = contract && !contract.pending && !contract.fallback && world.contractRevision === contract.revision &&
    !renderer.engineGI?.perPixel && renderer._worldViews;
  const snapshot = state.published;
  const probeOnly = !!(renderer.raytracing?.probes && !renderer.raytracing?.shadows && !renderer.raytracing?.reflections);
  // Retain geometry and instance/material rows, never view-dependent
  // uniforms, light intensities, compaction state or a previous TLAS build.
  let patches = 0;
  if (published && snapshot && snapshot.resources.valid && !state.retry && snapshot.owner === contract &&
      snapshot.rays === renderer.raytracing && snapshot.probeOnly === probeOnly &&
      snapshot.samplers === backend._samplerGeneration &&
      snapshot.geometries === state.liveGeoms.size && snapshot.blas === state.blasCount &&
      snapshot.deforms === state.liveDeforms.length &&
      snapshot.registration === world.registration && world.rayChanges === snapshot.pending &&
      ((!snapshot.pending.size && snapshot.revision === contract.revision) || (patches = patchRayRows(world, snapshot, state)) >= 0)) {
    if (repeated && !patches && snapshot.revision === contract.revision && !state.regir.on && !snapshot.deforms) {
      snapshot.pending.clear();
      return;
    }
    // The existing deform owner checks bind matrices, bone words and morph
    // weights even when only the latter changed. A separate sample stamp
    // keeps the last complete instance-slot registration intact.
    let deformed = false;
    if (snapshot.deforms) {
      const stamp = state.poseSample = (state.poseSample ?? -1) - 1;
      for (const d of state.liveDeforms) {
        const result = syncDeformMesh(state, backend, native, d.mesh, d.rec, d.geom, d.alphaTest, stamp, d.skinned, d.morphed);
        if (result.updated) deformed = true;
      }
    }
    state.lightCount = state.hemiCount = 0;
    state.sun = null;
    state.ambient.setRGB(0, 0, 0);
    for (const light of snapshot.lights) collectObject(state, light);
    state.lights.length = state.lightCount;
    state.hemi.length = state.hemiCount;
    syncAcceleration(state, native, patches > 0 || deformed);
    published.stats.rayPatches += patches;
    syncLights(renderer, backend, state, native, scene);
    snapshot.pending.clear();
    snapshot.revision = contract.revision;
    snapshot.content = contract.content;
    published.stats.raysReused++;
    return;
  }
  state.published = null;
  if (world) world.rayChanges = null;
  state.resources = published ? { valid: true } : null;
  if (contract && renderer._worldViews) renderer._worldViews.stats.rayScans++;
  const inputs = published ? [] : null;
  state.collectLights = inputs;
  state.dynamicTexture = false;
  const { meshes, lights } = state;
  state.draws.length = 0; state.lightCount = 0;
  state.sun = null; state.hemiCount = 0;
  state.ambient.setRGB(0, 0, 0);
  const diag = state.diag;
  state.rayLabel = probeOnly ? 'ddgi probe scene (per-pixel RT off)' : 'ray scene';
  diag.autoExcluded.length = 0;
  diag.derivedMaterials.length = 0;
  diag.ignoredInstanceColors = 0;
  state.ignoredNodes.count = 0;
  state.ignoredNodes.list.length = 0;
  diag.drawOnlyMeshes = 0; diag.drawOnlyTriangles = 0;
  try {
    if (!updated || !world.visible(state.collect)) scene.traverseVisible(state.collect);
  } finally { state.collectLights = null; }
  meshes.length = state.draws.length;
  const { hemi } = state;
  lights.length = state.lightCount;
  hemi.length = state.hemiCount;

  // Probe-only geometry omits tiny props (world radius < 0.20 m) unless explicitly included.
  if (probeOnly && meshes.length > 0) {
    let keep = 0;
    for (let i = 0; i < meshes.length; i++) {
      const m = raySource(meshes[i]);
      if (!probeVisible(m)) continue;
      meshes[keep++] = meshes[i];
    }
    meshes.length = keep;
  }
  const meshCount = meshes.length;
  let totalInstances = 0;
  for (let i = 0; i < meshCount; i++) {
    const m = raySource(meshes[i]);
    const count = m.isInstancedMesh ? instCountOf(m) : 1;
    if (m.isInstancedMesh && m.instanceColor) diag.ignoredInstanceColors += count;
    totalInstances += count;
  }
  // the emitter table follows rtGI: it lives only while a per-pixel GI is compiled in, and its buffers are freed when the tier drops it (going back up rebuilds it)
  if (state.emit && !renderer.engineGI?.perPixel) {
    const e = state.emit;
    for (const id of [e.meshGpu.lightBufId, e.meshGpu.aliasBufId, e.triBufId, e.xfBufId]) state.heap.delete(id);   // buffer ids are reused: no stale heap slot may survive
    e.dispose(native);
    state.emit = null;
    getRTUniforms().emitMeshTotal.value = 0;
  }
  const emit = renderer.engineGI?.perPixel ? (state.emit ||= new EmitterTable()) : null;
  if (emit) emit.begin(meshes, meshCount);
  const needCap = Math.max(16, totalInstances);
  let instDirty = state.retry, moved = state.retry, resetSlots = state.retry;
  if (!state.instBufId || needCap > state.instCap) {
    let cap = 64;
    while (cap < needCap) cap *= 2;
    const next = native.createBuffer(cap * INSTANCE_STRIDE, 'structured', INSTANCE_STRIDE);
    if (state.instBufId) { state.heap.delete(state.instBufId); native.release(state.instBufId); }
    state.instBufId = next;
    state.instCap = cap;
    state.instXf = new Float32Array(cap * 12); state.instBlas = new Uint32Array(cap); state.instFlags = new Uint32Array(cap); state.instRec = new Uint32Array(cap * (INSTANCE_STRIDE / 4));
    instDirty = moved = resetSlots = true;
  }
  if (totalInstances !== state.instCount) { state.instCount = totalInstances; instDirty = moved = true; }
  const { instXf, instBlas, instFlags, instRec, recWord } = state;

  // Material table: one record per distinct material used this frame, shared by hit shading of every ray effect (shadow alpha test, reflection, rtGI).
  const matStride = MATERIAL_STRIDE / 4;
  let matCount = 0, matDirty = state.retry, slot = 0;
  const stamp = ++state.syncStamp;   // distinct even on a retry before the noise frame advances
  const rows = published ? new WeakMap() : null;
  let totalRayTris = 0, alphaTestMeshes = 0, alphaTestTris = 0, opaqueCutouts = 0, opaqueCutoutTris = 0, traced = 0;

  for (let i = 0; i < meshCount; i++) {
    const draw = meshes[i], mesh = raySource(draw);
    const instN = mesh.isInstancedMesh ? instCountOf(mesh) : 1;
    if (instN <= 0) continue;
    const geom = draw.geometry;
    const mat = rayMaterialOf(draw) || NO_MATERIAL;

    let rec = state.geoms.get(geom);
    if (!rec) rec = addGeomRec(state, backend, native, geom);
    if (rec.stamp !== stamp) { rec.stamp = stamp; refreshGeometry(state, backend, native, rec, geom); }

    let mrec = state.mats.get(mat);
    if (!mrec) {
      mrec = { stamp: -1, slot: 0, ovVer: -1, hasAlb: false, ar: 1, ag: 1, ab: 1, hasEm: false, er: 0, eg: 0, eb: 0, hasRough: false, rough: 1, hasMetal: false, metal: 0, derivedColor: false, derivedEmissive: false };
      state.mats.set(mat, mrec);
    }
    if (mrec.stamp !== stamp) {
      // grow the resident table first (its heap index changes with the buffer, which every instance record carries)
      if (matCount >= state.matCap) growMaterialTable(state, native, matCount + 1);
      mrec.stamp = stamp; mrec.slot = matCount++;
      if (refreshMaterial(state, renderer, backend, native, mat === NO_MATERIAL ? null : mat, mrec, mrec.slot, smpHeapIdx)) matDirty = true;
    }
    const matK = mrec.slot;
    const matFlags = state.matWords[matK * matStride + 22];
    let uvHeapIdx = 0, flags = rec.flags;
    if ((matFlags && !rec.uvWanted) || (mat.vertexColors && !rec.colorWanted)) {
      rec.uvWanted ||= !!matFlags;
      rec.colorWanted ||= !!mat.vertexColors;
      refreshGeometry(state, backend, native, rec, geom);
    }
    const colorHeap = mat.vertexColors && rec.color.attr ? rec.color.heap : 0;
    if (colorHeap && rec.color.attr.itemSize === 4) flags |= 64;
    if (matFlags && rec.uv.attr) { uvHeapIdx = rec.uv.heap; flags |= 8; }

    // Alpha-test instances (alphaTest > 0) get a non-opaque BLAS/instance only when any-hit testing is needed.
    // Honor mesh.userData.raytrace === 'opaque', and default DDGI probe-only traces to fast opaque hits unless opted into 'alpha'.
    const mode = rayModeOf(mesh, mat);
    const cutout = mat.alphaTest > 0;
    const alphaTest = cutout && mode !== 'opaque' && (!probeOnly || mode === 'alpha');
    // Count the flags we actually send. Counts can stay constant while a source
    // texture, geometry or authored mode changes on a hot reload.
    const tris = geometryTriCount(geom) * instN;
    totalRayTris += tris;
    traced++;
    if (alphaTest) { flags |= 16; alphaTestMeshes++; alphaTestTris += tris; }
    else if (cutout) { opaqueCutouts++; opaqueCutoutTris += tris; }
    if (mesh.isInstancedMesh && tris > 150000 && !state.diagSeen.has(mesh)) {
      state.diagSeen.add(mesh);
      warnOnce(`[threedog] ${state.rayLabel}: instanced mesh "${mesh.name || mesh.type}" adds ${tris} tris (${instN} instances) to DXR BLAS/TLAS. For a local comparison, save mesh.userData.raytrace, set it to false and restore the original value after the test.`, 'native-ray-heavy-inst:' + mesh.uuid);
    }

    // A skinned or morphing mesh is traced in its posed shape: the deform pass writes its vertices into its own buffers, its BLAS and instance record point there.
    // An InstancedMesh shares one pose (mesh.morphTargetInfluences) across its instances, as three draws it without a morphTexture (raySceneRules.js leaves those out).
    const skinned = !!(mesh.isSkinnedMesh && mesh.skeleton?.bones?.length > 0 && geom.attributes.skinIndex && geom.attributes.skinWeight);
    const morphed = morphsOf(mesh, geom);
    let posHeap = rec.pos.heap, normHeap = rec.norm.attr?.itemSize === 3 ? rec.norm.heap : 0, blasId;
    if (skinned || morphed) {
      if ((skinned && !rec.skinWanted) || (morphed && !rec.morphWanted)) { rec.skinWanted ||= skinned; rec.morphWanted ||= morphed; refreshGeometry(state, backend, native, rec, geom); }
      const dRes = syncDeformMesh(state, backend, native, draw, rec, geom, alphaTest, stamp, skinned, morphed);
      if (published) {
        const d = state.deforms.get(draw);
        d.skinned = skinned;
        d.morphed = morphed;
        d.alphaTest = alphaTest;
      }
      blasId = dRes.blasId;
      posHeap = dRes.posHeap;
      normHeap = dRes.normHeap;
      if (dRes.updated) moved = true;
    } else {
      blasId = ensureStaticBlas(state, native, rec, alphaTest);
    }

    if (rows) rows.set(mesh, rows.has(mesh) || draw !== mesh ? -1 : slot);
    if (mesh.isInstancedMesh) {
      let im = state.instMeshes.get(draw);
      if (!im) {
        im = { world: new Float64Array(16), matrixAttr: null, matrixVer: -1, stamp: -1, count: -1, baseSlot: -1, blasId: 0, tlasFlag: -1, w0: 0, w1: 0, w2: 0, w3: 0, w4: 0, w5: 0, colorHeap: 0 };
        state.instMeshes.set(draw, im);
      }
      // An absent mesh can return to the same range after another batch used it.
      // Only the immediately preceding sync proves ownership of every slot in that range.
      const sameSlot = !resetSlots && im.stamp === stamp - 1 && im.baseSlot === slot && im.count === instN;
      const we = mesh.matrixWorld.elements, mw = im.world;
      const srcAttr = instMatrixOf(mesh);
      let xfSame = sameSlot && im.matrixAttr === srcAttr && im.matrixVer === srcAttr.version;
      if (xfSame) {
        for (let j = 0; j < 16; j++) { if (mw[j] !== we[j]) { xfSame = false; break; } }
      }
      if (!xfSame && writeInstances(instXf, im, mesh, slot, instN)) moved = true;

      const tlasFlag = instanceFlagsOf(mesh, alphaTest, mode);
      const w0 = posHeap, w1 = normHeap, w2 = rec.idx.attr ? rec.idx.heap : 0, w3 = flags, w4 = uvHeapIdx, w5 = matK;
      if (!sameSlot || im.blasId !== blasId || im.tlasFlag !== tlasFlag || im.w0 !== w0 || im.w1 !== w1 || im.w2 !== w2 || im.w3 !== w3 || im.w4 !== w4 || im.w5 !== w5 || im.colorHeap !== colorHeap) {
        im.blasId = blasId; im.tlasFlag = tlasFlag; im.w0 = w0; im.w1 = w1; im.w2 = w2; im.w3 = w3; im.w4 = w4; im.w5 = w5; im.colorHeap = colorHeap;
        for (let k = 0; k < instN; k++) {
          const s = slot + k;
          if (instBlas[s] !== blasId) { instBlas[s] = blasId; moved = true; }
          if (instFlags[s] !== tlasFlag) { instFlags[s] = tlasFlag; moved = true; }
          const ro = s * (INSTANCE_STRIDE / 4);
          if (instRec[ro] !== w0) { instRec[ro] = w0; instDirty = true; }
          if (instRec[ro + 1] !== w1) { instRec[ro + 1] = w1; instDirty = true; }
          if (instRec[ro + 2] !== w2) { instRec[ro + 2] = w2; instDirty = true; }
          if (instRec[ro + 3] !== w3) { instRec[ro + 3] = w3; instDirty = true; }
          if (instRec[ro + 4] !== w4) { instRec[ro + 4] = w4; instDirty = true; }
          if (instRec[ro + 7] !== colorHeap) { instRec[ro + 7] = colorHeap; instDirty = true; }
          if (instRec[ro + 5] !== w5) { instRec[ro + 5] = w5; instDirty = true; }
        }
      }
      im.stamp = stamp;
      im.baseSlot = slot;
      im.count = instN;
      slot += instN;
      continue;
    }

    if (emit) flags |= emit.flagOf(draw, slot);

    // transform: 12 numbers of the world matrix (row-major 3x4), written only where different (compared after rounding to float32, as stored)
    if (writeTransform(instXf, slot, mesh)) moved = true;
    if (instBlas[slot] !== blasId) { instBlas[slot] = blasId; moved = true; }
    const tlasFlag = instanceFlagsOf(mesh, alphaTest, mode);
    if (instFlags[slot] !== tlasFlag) { instFlags[slot] = tlasFlag; moved = true; }

    // instance record (matches _RTInstance); word 6 is the material table's heap index, set below once the table's final buffer is known
    recWord[0] = posHeap; recWord[1] = normHeap; recWord[2] = rec.idx.attr ? rec.idx.heap : 0; recWord[3] = flags;
    recWord[4] = uvHeapIdx; recWord[5] = matK; recWord[7] = colorHeap;
    const ro = slot * (INSTANCE_STRIDE / 4);
    for (let w = 0; w < 8; w++) if (w !== 6 && instRec[ro + w] !== recWord[w]) { instRec[ro + w] = recWord[w]; instDirty = true; }
    slot++;
  }

  if (totalRayTris > 500000 && diag.rayTriangles <= 500000) {
    warnOnce(`[threedog] ${state.rayLabel}: total BLAS/TLAS geometry is ${totalRayTris} tris (${traced} meshes, ${totalInstances} instances), exceeding 500k budget. Lower detail or exclude decorative scatter with mesh.userData.raytrace = false.`, 'native-ray-heavy-total');
  }
  if (alphaTestTris > 150000 && diag.alphaTestTriangles <= 150000) {
    warnOnce(`[threedog] ${state.rayLabel}: alpha-tested geometry is ${alphaTestTris} tris across ${alphaTestMeshes} mesh(es). Any-hit tests are expensive. Consider 'opaque' for distant cutouts or false for decorative scatter in mesh.userData.raytrace.`, 'native-ray-heavy-alpha');
  }
  diag.rayMeshes = traced;
  diag.rayInstances = totalInstances;
  diag.rayTriangles = totalRayTris;
  diag.alphaTestMeshes = alphaTestMeshes;
  diag.alphaTestTriangles = alphaTestTris;
  diag.opaqueCutoutMeshes = opaqueCutouts;
  diag.opaqueCutoutTriangles = opaqueCutoutTris;

  // Material table upload, then its heap index goes into every instance record.
  if (!state.matBufId) growMaterialTable(state, native, 1);
  if (matCount !== state.matCount) { state.matCount = matCount; matDirty = true; }
  if (matDirty || state.matUploaded !== state.matBufId) {
    native.writeBuffer(state.matBufId, 0, new Uint8Array(state.matWords.buffer, 0, Math.max(1, matCount) * MATERIAL_STRIDE));
    state.matUploaded = state.matBufId;
  }
  const matHeapIdx = heapOf(state, native, state.matBufId);
  for (let s = 0; s < totalInstances; s++) {
    const o = s * (INSTANCE_STRIDE / 4) + 6;
    if (instRec[o] !== matHeapIdx) { instRec[o] = matHeapIdx; instDirty = true; }
  }

  // Instance table: upload only when something in it changed (material edit, new mesh).
  if (instDirty) native.writeBuffer(state.instBufId, 0, new Uint8Array(instRec.buffer, 0, Math.max(1, totalInstances) * INSTANCE_STRIDE));

  syncAcceleration(state, native, moved);
  meshes.fill(null);
  // Evict SkinRecs not visited this frame so removed SkinnedMeshes with shared geometries cannot leak handles.
  if (state.liveDeforms.length > 0) {
    for (let i = state.liveDeforms.length - 1; i >= 0; i--) {
      const srec = state.liveDeforms[i];
      if (srec.seenStamp !== stamp) releaseDeformRec(state, native, srec);
    }
  }
  if (emit) emit.end(native, state.heap);
  syncLights(renderer, backend, state, native, scene);
  if (published && !state.dynamicTexture && !contract.pending && !contract.fallback) {
    state.published = { owner: contract, revision: contract.revision, rays: renderer.raytracing, lights: inputs, resources: state.resources,
      content: contract.content, raster: contract.raster, registration: world.registration, rows, probeOnly,
      pending: world.rayChanges = new Set(),
      samplers: backend._samplerGeneration,
      geometries: state.liveGeoms.size, blas: state.blasCount, deforms: state.liveDeforms.length };
  }
}

function syncAcceleration(state, native, moved) {
  // BLAS compaction moves memory. Keep the original four-frame rebuild window.
  if (state.compactIn > 0 && --state.compactIn === 0) {
    native.compactBLAS();
    state.tlasForce = 4;
  }
  const rebuild = moved || state.tlasForce > 0 || !state.tlasId;
  if (state.tlasForce > 0) state.tlasForce--;
  state.tlasId = rebuild ? native.buildTLAS(state.instCount, state.instXf, state.instBlas, state.instFlags) : native.buildTLAS(null);
}

function syncLights(renderer, backend, state, native, scene) {
  const { lights, sun, hemi, tlasId } = state;
  // Light list (besides the sun): the one array hit shading reads and ReSTIR/RIS samples (lightStore.js). Pool sources are already in it; hand-placed three lights are synced here
  // (a few, compared field by field); only changed records go up, the alias table only when a power changed.
  const store = lightStoreOf(scene), tl = performance.now();
  store.syncHand(lights);
  state.lightGpu ||= { lightBufId: 0, aliasBufId: 0, cap: 0, store: null };
  state.lightTable = store.upload(native, state.lightGpu, state.heap);
  store.cpuMs += performance.now() - tl;
  writeRayUniforms(renderer, state, native, tlasId, state.lightTable, sun, hemi, scene);
  syncRegir(renderer, backend, state, store, state.lightTable);
  // Release scene references without dropping the backing stores on every
  // frame. Resetting length to zero makes the next push allocate again.
  lights.fill(null); state.sun = null; hemi.fill(null);
}

/** The ReGIR grid for this frame: decide on / off (levers, local light count, a camera seen), place it on the camera and record its build. Recorded here,
 *  right after the light list and alias table went up (both passes), so it runs before every reader this frame (the scene pass, restir.*). Off: the readers'
 *  uniform regirSlots is 0 and every candidate comes from the alias table, exactly as without a grid. */
function syncRegir(renderer, backend, state, store, table) {
  const g = state.regir, u = getRTUniforms();
  const local = table.count - table.dirCount;
  let why = null;
  if (g.maxSlots === 0 || g.mode === 'off') why = g.maxSlots === 0 && g.mode !== 'off' ? 'off: no grid on the best tier' : 'off: disabled';
  else if (g.slots === 0) why = 'off: not on this tier';
  else if (local === 0) why = 'off: no local lights';
  else if (g.mode === 'auto' && local <= REGIR_MIN_LIGHTS) why = `off: ${local} local lights <= ${REGIR_MIN_LIGHTS} (auto)`;
  else if (!g.hasCam) why = 'off: no camera yet';
  if (!why) {
    // A DDGI-only installation can still sample the light alias table. Retry when Quality reapplies levers.
    if (!g.unavailable) {
      try { ensureNativeRt('regir'); }
      catch (err) {
        if (g.mode !== 'auto' || err?.code !== 'native-rt-unavailable') throw err;
        g.unavailable = true;
      }
    }
    if (g.unavailable) why = 'off: native-rt unavailable (auto)';
  }
  if (why) { g.on = false; g.why = why; u.regirSlots.value = 0; return; }
  const { createRegirGrid, regirCellSize, regirOrigin } = getRtFeature('regir');
  if (!g.cell) g.cell = regirCellSize(store.raw, table.count, table.dirCount);   // shortcut: chosen once, a later big change of the lights' scale keeps it, recompute when a game needs that
  if (!g.gpu || g.gpu.maxSlots < g.maxSlots) g.gpu = createRegirGrid(g.maxSlots);   // a later Quality with a better tier: the smaller buffer is left to the renderer to free
  const slots = Math.min(g.slots, g.gpu.maxSlots);
  regirOrigin(g.cam, g.cell, g.origin);
  u.regirIdx.value = g.gpu.heapIndex(backend);
  u.regirSlots.value = slots;
  u.regirStride.value = g.gpu.maxSlots;
  u.regirOrigin.value.copy(g.origin);
  u.regirCell.value = g.cell;
  g.gpu.setSlots(slots);
  for (const n of g.gpu.nodes) renderer.compute(n);   // presample, then build
  g.on = true;
  g.why = `on: ${local} local lights (${g.mode})`;
}

/** The ray uniforms (heap indices, light counts, sun, sky and ambient colors) for this frame; apart from syncScene so that the doubles written here stay unboxed there. */
function writeRayUniforms(renderer, state, native, tlasId, table, sun, hemi, scene) {
  const rtUniforms = getRTUniforms();
  rtUniforms.tlasIdx.value = heapOf(state, native, tlasId);
  rtUniforms.instIdx.value = heapOf(state, native, state.instBufId);
  rtUniforms.lightsIdx.value = heapOf(state, native, state.lightGpu.lightBufId);
  rtUniforms.aliasIdx.value = heapOf(state, native, state.lightGpu.aliasBufId);
  rtUniforms.lightTotal.value = table.count;
  rtUniforms.dirCount.value = table.dirCount;
  const emit = state.emit;
  if (emit) {
    rtUniforms.emitMeshIdx.value = heapOf(state, native, emit.meshGpu.lightBufId);
    rtUniforms.emitMeshAliasIdx.value = heapOf(state, native, emit.meshGpu.aliasBufId);
    rtUniforms.emitMeshTotal.value = emit.table.count;
    rtUniforms.emitTriAliasIdx.value = heapOf(state, native, emit.triBufId);
    rtUniforms.emitXfIdx.value = heapOf(state, native, emit.xfBufId);
    rtUniforms.emitPowerTotal.value = emit.powerTotal;
  }
  rtUniforms.frameIndex.value = state.noiseSample;
  state.frame = state.noiseSample + 1;
  // the engine's cloud shadow (rtNodes.js _rtCloud): this frame's values of the uniforms the 'clouds' patch reads on screen; no engine, no clouds
  const E = boundUniforms(renderer);
  if (E) {
    const ph = E.uCloudShadowPhase.value;
    rtUniforms.cloudDrift.value.set(ph.x, ph.y, E.uCloudShadowScale.value, E.uWeatherCloud.value);
    rtUniforms.cloudDark.value = E.uCloudShadow.value;
  } else rtUniforms.cloudDark.value = 0;
  const angDeg = renderer.raytracing?.sunAngularSize || 0;
  rtUniforms.sunTanHalfAngle.value = angDeg > 0 ? Math.tan((angDeg * 0.5) * Math.PI / 180) : 0;

  if (sun) {
    _v0.setFromMatrixPosition(sun.matrixWorld);
    _v1.setFromMatrixPosition(sun.target.matrixWorld);
    rtUniforms.sunDir.value.subVectors(_v0, _v1).normalize();
    rtUniforms.sunColor.value.set(sun.color.r * sun.intensity, sun.color.g * sun.intensity, sun.color.b * sun.intensity);
  } else {
    rtUniforms.sunColor.value.set(0, 0, 0);   // no directional light: no sun in the ray effects either (the uniform's default is a placeholder sun)
  }
  // the sky rays see on a miss: one cube drawn from the scene's background (sky.js), read by direction in rtNodes.js _rtSky
  const skyTex = updateSkyMap(renderer, scene, hemi, state.ambient);
  rtUniforms.skyIdx.value = heapOf(state, native, renderer.backend.get(skyTex).id);
  rtUniforms.skySmp.value = heapOf(state, native, state.samplerId);
  // specular-ray hits without per-pixel GI have no GI of their own: the scene's ambient stands in, as the radiance a diffuse albedo of 1 sends back under it.
  // A hemisphere light: three's irradiance mix(ground, sky) * intensity averaged over normals is (sky + ground) / 2 * intensity, radiance = irradiance / PI.
  // Ambient lights: irradiance color * intensity on every normal, radiance that / PI.
  // An environment map that states its mean radiance (the engine's default ambient map, engine render/lights.js) adds that x environmentIntensity, so the
  // hits see the same ambient as the raster surfaces in Chrome
  const amb = rtUniforms.ambientColor.value.set(0, 0, 0);
  for (const light of hemi) {
    const k = light.intensity * 0.5 / Math.PI;
    const c = light.color, g = light.groundColor;
    amb.set(amb.x + (c.r + g.r) * k, amb.y + (c.g + g.g) * k, amb.z + (c.b + g.b) * k);
  }
  const a = state.ambient;
  amb.set(amb.x + a.r / Math.PI, amb.y + a.g / Math.PI, amb.z + a.b / Math.PI);
  const mean = scene.environment?.userData.meanRadiance, ei = scene.environmentIntensity ?? 1;
  if (mean) amb.set(amb.x + mean.r * ei, amb.y + mean.g * ei, amb.z + mean.b * ei);
}

/** Releases all native raytracing resources owned by `backend` before device shutdown. */
export function disposeRaytracing(backend) {
  const state = _stateByBackend.get(backend);
  if (!state) return;
  _stateByBackend.delete(backend);
  if (backend.renderer?.raytracing) backend.renderer.raytracing = null;
  const native = backend.native;
  disposeSkyMap(backend.renderer);
  while (state.liveDeforms.length > 0) releaseDeformRec(state, native, state.liveDeforms[state.liveDeforms.length - 1]);
  for (const rec of state.liveGeoms) disposeGeomRec(state, native, backend, rec);
  state.liveGeoms.clear();
  if (state.deformPsoId) { native.release(state.deformPsoId); state.deformPsoId = 0; }
  if (state.samplerId) { native.release(state.samplerId); state.samplerId = 0; }
  if (state.instBufId) { native.release(state.instBufId); state.instBufId = 0; }
  if (state.matBufId) { native.release(state.matBufId); state.matBufId = 0; }
  if (state.lightGpu) {
    if (state.lightGpu.lightBufId) native.release(state.lightGpu.lightBufId);
    if (state.lightGpu.aliasBufId) native.release(state.lightGpu.aliasBufId);
    state.lightGpu = null;
  }
  state.emit?.dispose(native);
  state.emit = null;
  state.heap.clear();
}
