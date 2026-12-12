#!/usr/bin/env node
// Emitter table (src/emitters.js) invariants under random edits, CPU only (no GPU): the table's buffers are byte arrays standing in for the native addon's.
// Random: add / remove glowing meshes (plain, instanced, skinned, glow stand-in, transparent) and ordinary meshes, change emissive intensity (through 0), move, scale,
// with a cap small enough (150 triangles) that meshes get left out. After every frame (begin, flagOf per instance, end), asserted from the uploaded bytes:
//   1  each mesh is in the table whole (its record's triangle count is its geometry's, the runs tile [0, total) without gap or overlap) or not at all
//   2  the triangles in the table never exceed the cap
//   3  every left-out mesh really did not fit when its turn came: the selected meshes keyed at least as high hold, with its triangles, more than the cap
//   4  glow stand-ins, instanced, skinned and morphed meshes never get in (no record, flag 0)
//   5  intensity (through 0) and move / scale never change the set or choose again; adding or removing an ordinary mesh does not either; adding or removing a glowing one does
//   6  every alias segment (each mesh's triangles, and the table over the meshes) has pdf summing to 1 (1e-5), cells stay inside the segment
//   7  sources.js: a material driven by two glow stand-ins is still marked after one is restored; restoring twice does not take the count below the other's
// plus the uploaded transforms equal the meshes' matrices and the uploaded mesh records equal the CPU store. Fixed seed, so a failure repeats.
import '../src/register.js';
const THREE = await import('three');
const { EmitterTable, emitterOf, EMIT_FLAG } = await import('../src/emitters.js');
const { buildAliasTable } = await import('../src/lightStore.js');
const { glowOf, restoreGlow, isGlowMaterial } = await import('../../engine/modules/lights/sources.js');

const fail = (msg) => { console.error('emitter-table-cpu-check FAIL: ' + msg); process.exit(1); };
const CAP = 150;

const bufs = new Map();
let nextBuf = 1;
const native = {
  createBuffer(size) { const id = nextBuf++; bufs.set(id, new Uint8Array(size)); return id; },
  release(id) { bufs.delete(id); },
  writeBuffer(id, offset, bytes) {
    const b = bufs.get(id);
    if (!b || offset + bytes.byteLength > b.byteLength) fail(`writeBuffer out of range (${offset} + ${bytes.byteLength})`);
    b.set(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), offset);
  },
};

let rng = 0x51A7C0DE;
const rand = () => { rng ^= rng << 13; rng >>>= 0; rng ^= rng >>> 17; rng ^= rng << 5; rng >>>= 0; return rng / 4294967296; };
const randInt = (a, b) => a + Math.floor(rand() * (b - a + 1));

function geometry(tris) {
  const g = new THREE.BufferGeometry(), pos = new Float32Array(tris * 9);
  for (let i = 0; i < pos.length; i++) pos[i] = rand() * 2 - 1;
  if (rand() < 0.15) pos.fill(0, 0, 9);   // a degenerate triangle: weight 0
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (rand() < 0.5) {   // indexed, sharing nothing (the index just has to be honoured)
    const idx = new Uint16Array(tris * 3);
    for (let i = 0; i < idx.length; i++) idx[i] = i;
    g.setIndex(new THREE.BufferAttribute(idx, 1));
  }
  return g;
}

const live = [];      // the scene's meshes, in traversal order
let glowSeq = 0;
function makeMesh(kind) {
  const tris = randInt(1, 60), g = geometry(tris);
  const glowing = kind !== 'dark';   // 'plain' = an ordinary glowing mesh, 'dark' = a mesh with no emissive colour
  const mat = new THREE.MeshStandardMaterial({ color: 0x888888, emissive: glowing ? new THREE.Color(rand(), rand() + 0.1, rand()) : 0x000000, emissiveIntensity: 0.5 + rand() * 4 });
  if (kind === 'transparent') mat.transparent = true;
  let mesh;
  if (kind === 'instanced') mesh = new THREE.InstancedMesh(g, mat, 2);
  else if (kind === 'skinned') mesh = new THREE.SkinnedMesh(g, mat);
  else mesh = new THREE.Mesh(g, mat);
  mesh.name = `${kind}${glowSeq++}`;
  mesh.userData.kind = kind;
  mesh.position.set(rand() * 10, rand() * 10, rand() * 10);
  mesh.scale.setScalar(0.3 + rand() * 3);
  mesh.updateMatrixWorld(true);
  if (kind === 'glow') mesh.userData.stand = { glow: glowOf(mat) };
  return mesh;
}

const table = new EmitterTable(CAP);
const lastSet = () => new Set(table.selected.map(c => c.mesh));
function frame() {
  const count = live.length;
  table.begin(live, count);
  for (let i = 0; i < count; i++) {
    const flag = table.flagOf(live[i], i);
    live[i].userData.flag = flag;
    live[i].userData.inst = i;
  }
  table.end(native);
}

function check(step) {
  const sel = table.selected, n = table.table.count;
  if (n !== sel.length) fail(`step ${step}: ${n} records for ${sel.length} selected meshes`);
  // 2
  if (table.totalTris > CAP) fail(`step ${step}: ${table.totalTris} triangles in the table, cap ${CAP}`);
  // records as uploaded (mesh buffer, position order)
  const rec = new Float32Array(bufs.get(table.meshGpu.lightBufId).buffer, 0, n * 16);
  for (let i = 0; i < n * 16; i++) if (rec[i] !== table.store.raw[i]) fail(`step ${step}: uploaded mesh record ${i >> 4} differs from the store`);
  const runs = [];
  const seen = new Set();
  for (let p = 0; p < n; p++) {
    const inst = rec[p * 16], base = rec[p * 16 + 1], cnt = rec[p * 16 + 2], slot = rec[p * 16 + 4];
    if (rec[p * 16 + 3] !== 3) fail(`step ${step}: record ${p} type ${rec[p * 16 + 3]}`);
    const mesh = live[inst];
    if (!mesh || mesh.userData.flag !== EMIT_FLAG) fail(`step ${step}: record ${p} names instance ${inst}, which is not flagged`);
    const kind = mesh.userData.kind;
    // 4
    if (kind !== 'plain') fail(`step ${step}: a ${kind} mesh is in the table`);
    if (seen.has(inst)) fail(`step ${step}: instance ${inst} twice`);
    seen.add(inst);
    // 1
    const g = mesh.geometry, tris = Math.floor((g.index ? g.index.count : g.attributes.position.count) / 3);
    if (cnt !== tris) fail(`step ${step}: ${mesh.name} has ${tris} triangles, its record ${cnt}`);
    runs.push([base, cnt]);
    // the transform slot holds the matrix
    const xf = new Float32Array(bufs.get(table.xfBufId).buffer, slot * 48, 12), e = mesh.matrixWorld.elements;
    [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14].forEach((k, j) => { if (xf[j] !== Math.fround(e[k])) fail(`step ${step}: ${mesh.name} transform slot differs at ${j}`); });
  }
  runs.sort((a, b) => a[0] - b[0]);
  let at = 0;
  for (const [b, c] of runs) { if (b !== at) fail(`step ${step}: runs do not tile (a run starts at ${b}, expected ${at})`); at += c; }
  if (at !== table.totalTris) fail(`step ${step}: runs cover ${at}, total says ${table.totalTris}`);
  // flags: exactly the table's meshes carry the bit
  for (let i = 0; i < live.length; i++) {
    const inTable = seen.has(i), flagged = live[i].userData.flag === EMIT_FLAG;
    if (inTable !== flagged) fail(`step ${step}: instance ${i} flag ${flagged} but in table ${inTable}`);
    if (live[i].userData.kind !== 'plain' && flagged) fail(`step ${step}: a ${live[i].userData.kind} mesh is flagged`);
  }
  // 3
  for (const d of table.dropped) {
    if (d.tris === 0) continue;
    let held = d.tris;
    for (const c of sel) if (c.key >= d.key) held += c.tris;
    if (held <= CAP) fail(`step ${step}: ${d.name} (${d.tris} triangles, key ${d.key}) was left out but fits: the better-keyed hold ${held - d.tris} of ${CAP}`);
  }
  // every candidate is either selected or listed as dropped
  const nCand = live.filter(m => emitterOf(m)).length;
  if (nCand !== sel.length + table.dropped.length) fail(`step ${step}: ${nCand} candidates, ${sel.length} selected + ${table.dropped.length} dropped`);
  // 6: triangle segments
  if (table.totalTris) {
    const tri = bufs.get(table.triBufId), f = new Float32Array(tri.buffer), u = new Uint32Array(tri.buffer);
    for (const [b, c] of runs) {
      let sum = 0;
      for (let t = 0; t < c; t++) {
        const o = (b + t) * 4;
        sum += f[o + 2];
        if (u[o + 1] < b || u[o + 1] >= b + c) fail(`step ${step}: alias cell ${b + t} points outside its run [${b}, ${b + c})`);
      }
      if (Math.abs(sum - 1) > 1e-5) fail(`step ${step}: triangle pdf of the run at ${b} sums to ${sum}`);
    }
  }
  // 6: the table over the meshes (what the store uploaded) is the alias of their powers
  if (n) {
    const al = bufs.get(table.meshGpu.aliasBufId), f = new Float32Array(al.buffer, 0, n * 4);
    let sum = 0;
    for (let p = 0; p < n; p++) sum += f[p * 4 + 2];
    if (Math.abs(sum - 1) > 1e-5) fail(`step ${step}: mesh pdf sums to ${sum}`);
    const want = buildAliasTable(Array.from(table.store.power.subarray(0, n)));
    const got = new Uint8Array(al.buffer, 0, n * 16);
    for (let i = 0; i < want.length; i++) if (want[i] !== got[i]) fail(`step ${step}: mesh alias byte ${i} differs from buildAliasTable(power)`);
  }
}

// 7. glow stand-in counts (sources.js)
{
  const m = new THREE.MeshStandardMaterial({ emissive: 0xffffff, emissiveIntensity: 2 });
  const a = { glow: glowOf(m) }, b = { glow: glowOf(m) };
  if (!isGlowMaterial(m)) fail('7: not marked with two stand-ins');
  restoreGlow(a);
  if (!isGlowMaterial(m)) fail('7: unmarked after one of two stand-ins was restored');
  restoreGlow(a);
  if (!isGlowMaterial(m)) fail('7: restoring the same stand-in twice dropped the other one\'s count');
  restoreGlow(b);
  if (isGlowMaterial(m)) fail('7: still marked after both were restored');
  restoreGlow(b); restoreGlow(a);
  if (isGlowMaterial(m)) fail('7: marked after extra restores');
  const c = { glow: glowOf(m) };
  if (!isGlowMaterial(m)) fail('7: a count that went through extra restores can no longer be marked');
  restoreGlow(c);
  if (isGlowMaterial(m)) fail('7: not clean at the end');
}

const KINDS = ['plain', 'plain', 'plain', 'plain', 'instanced', 'skinned', 'glow', 'transparent'];
const ORDINARY = () => { const m = makeMesh('dark'); m.userData.ordinary = true; return m; };
for (let i = 0; i < 6; i++) live.push(makeMesh('plain'));
frame(); check(0);
let setChanges = 0, still = 0, steps = 1;
for (let s = 0; s < 3000; s++) {
  const ops = 1 + randInt(0, 2);
  for (let k = 0; k < ops; k++) {
    const r = rand(), before = lastSet(), sel0 = table.selections;
    let kind = null;   // 'still' = must not choose again, 'change' = must choose exactly once
    if (r < 0.2) { const m = rand() < 0.3 ? ORDINARY() : makeMesh(KINDS[randInt(0, KINDS.length - 1)]); live.splice(randInt(0, live.length), 0, m); kind = m.userData.ordinary ? 'still' : (emitterOf(m) ? 'change' : 'still'); }
    else if (r < 0.35 && live.length) {
      const i = randInt(0, live.length - 1), m = live[i];
      const cand = emitterOf(m);
      live.splice(i, 1);
      if (m.userData.stand) restoreGlow(m.userData.stand);
      kind = cand ? 'change' : 'still';
    } else if (live.length) {
      const m = live[randInt(0, live.length - 1)];
      const x = rand();
      if (x < 0.4) m.material.emissiveIntensity = rand() < 0.3 ? 0 : rand() * 6;           // through 0
      else if (x < 0.7) m.position.set(rand() * 10, rand() * 10, rand() * 10);
      else m.scale.set(0.3 + rand() * 3, 0.3 + rand() * 3, 0.3 + rand() * 3);
      m.updateMatrixWorld(true);
      kind = 'still';
    }
    // an edit that left the table's set alone must not choose again; adding / removing a candidate must
    if (kind) {
      // only one op per frame is judged (the rest of the burst is applied first)
      if (k === ops - 1 && ops === 1) {
        frame();
        if (kind === 'still') {
          if (table.selections !== sel0) fail(`step ${steps}: an edit that cannot change the set chose again`);
          const after = lastSet();
          if (after.size !== before.size || [...after].some(m => !before.has(m))) fail(`step ${steps}: the set changed without a mesh coming or going`);
          still++;
        } else { if (table.selections !== sel0 + 1) fail(`step ${steps}: a glowing mesh came or went and the table chose ${table.selections - sel0} times`); setChanges++; }
        check(steps++);
        continue;
      }
    }
  }
  frame(); check(steps++);
}
if (!setChanges || !still) fail(`the run judged ${setChanges} set changes and ${still} still edits`);
console.log(`emitter-table-cpu-check ok: ${steps} frames, ${setChanges} set changes and ${still} still edits judged, table ends with ${table.selected.length} meshes / ${table.totalTris} triangles, ${table.dropped.length} over the cap`);
