// A `engine: 'proxy'` kind (a cell's far stand-in): the engine's own run. It reads the outputs of the cell's input instances (a visible kind at ctx.lod 2) and merges what they draw:
// each input's `shell` and every copy of every part model (`parts: [{ model, m }]`) into one geometry per material, so a far cell is a few draw calls however many windows the houses have.
//   out: { meshes: [{ material?: name, model?: model, mesh?: i, position, normal?, color?, uv?, index? }] }
//   material: the name engine.gen.materials answers to (a shell); model + mesh: the part model and which of its meshes (partMeshes order), whose material it draws with
// On the main thread because the part prototypes (engine.assets, shared with the full cells) are three.js objects; the merge runs in engine.jobs steps (PART_STEP copies each), the same
// budget every loader spends. Merging only, no simplification: the input is already the generator's own low level of detail (ctx.lod 2), so there is little to reduce.
import * as THREE from 'three/webgpu';
import { mergeCommon } from '../../render/mergeCommon.js';
import { protoOf } from '../../core/assets/namedModel.js';
import { hashValue } from '../../core/base/hash.js';
import { codedError } from '../../core/base/errorHints.js';
import { warnOnce } from '../../core/base/validate.js';
import { geometryOf } from './genGeometry.js';

const PART_STEP = 64;   // part copies transformed per jobs step
/** Bump when the merge itself changes what it outputs: part of every proxy key */
export const PROXY_VERSION = 2;

/** The meshes of a part prototype that a proxy can merge, in the order `mesh` of an output entry counts them: plain static meshes with one material @param {THREE.Object3D} obj @returns {THREE.Mesh[]} */
export function partMeshes(obj) {
  const out = [];
  obj.updateMatrixWorld(true);
  obj.traverse(o => {
    if (!o.isMesh) return;
    if (o.isInstancedMesh || o.isSkinnedMesh || Array.isArray(o.material)) { warnOnce(`gen proxy: a part mesh '${o.name}' (instanced, skinned or with several materials) is left out of the far version`); return; }
    out.push(o);
  });
  return out;
}

/** The model names the output of an instance asks for (what a proxy merges): [JSON of the model, ...] without repeats, sorted @param {any} out @returns {string[]} */
export const usesOf = out => [...new Set((out?.parts ?? []).map(p => JSON.stringify(p.model)))].sort();

/**
 * Merge the inputs of one proxy instance. Returns a promise of { out, outHash, ms }; the work is in engine.jobs steps (or at once in an engine without jobs).
 * @param {import('./Gen.js').Gen} graph @param {any} msg the run message (inputs: kind input name -> output, or a list of { cx, cz, out })
 * @param {{ priority?: number }} o
 */
export async function runProxy(graph, msg, o) {
  const E = graph.e, outs = Object.values(msg.inputs).flatMap(v => (Array.isArray(v) ? v.map(c => c.out) : [v])).filter(Boolean);
  const models = new Map();   // JSON of the model -> the model
  for (const out of outs) for (const p of out.parts ?? []) models.set(JSON.stringify(p.model), p.model);
  const protos = new Map(await Promise.all([...models].map(async ([k, m]) => [k, await protoOf(E, graph, m)])));
  const it = steps(outs, protos, msg);
  let r;
  if (E.jobs && (o.stream || E.jobs.live)) r = await E.jobs.add(it, { priority: o.priority, label: 'gen:' + msg.kind + ' merge' });
  else { let s; while (!(s = it.next()).done); r = s.value; }
  graph._stats.merges += r.merged;   // mergeCommon calls: what a second start with the output in the cache does not make
  return r;
}

function* steps(outs, protos, msg) {
  const t0 = performance.now(), groups = new Map();   // measure
  const put = (key, entry, geometry) => { let g = groups.get(key); if (!g) groups.set(key, g = { entry, geos: [] }); g.geos.push(geometry); };
  for (const out of outs) {
    const s = out.shell;
    if (s?.position?.length) put('s|' + (s.material ?? '') + '|' + !!s.color, { material: s.material ?? null }, geometryOf(s));
    yield;
  }
  // Each job can suspend between copies of a mesh and resume after another job.
  const transform = new THREE.Matrix4(), relative = new THREE.Matrix4();
  let n = 0;
  for (const out of outs) for (const { model, m } of out.parts ?? []) {
    const key = JSON.stringify(model), meshes = partMeshes(protos.get(key).obj), root = protos.get(key).obj;
    root.updateMatrixWorld(true);
    for (let i = 0; i < meshes.length; i++) {
      relative.copy(root.matrixWorld).invert().multiply(meshes[i].matrixWorld);
      for (let k = 0; k < m.length / 16; k++) {
        transform.fromArray(m, k * 16).multiply(relative);
        put('p|' + key + '|' + i, { model, mesh: i }, meshes[i].geometry.clone().applyMatrix4(transform));
        if (++n % PART_STEP === 0) yield;
      }
    }
  }
  const meshes = [];
  for (const { entry, geos } of groups.values()) {
    const g = mergeCommon(geos), a = g.attributes;
    meshes.push({ ...entry, position: a.position.array, ...(a.normal && { normal: a.normal.array }), ...(a.color && { color: a.color.array }), ...(a.uv && { uv: a.uv.array }), ...(g.index && { index: g.index.array }) });
    g.dispose();
    yield;
  }
  const out = { meshes }, ms = performance.now() - t0;   // measure
  let outHash;
  try { outHash = hashValue(out); } catch (err) { throw codedError('gen-kind', `gen: the proxy of '${msg.kind}' is not plain data (${err.message})`); }
  return { out, outHash, ms, merged: groups.size };
}

