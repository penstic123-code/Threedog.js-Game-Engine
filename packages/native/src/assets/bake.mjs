// Bakes one model for 3dog.native: fix what is clearly wrong, compress geometry (meshopt), encode every texture to BC in a KTX2 file, cut LOD levels.
// One function for both callers: `bin/bake.mjs` (pack, CI) and the background bake worker of the runtime (asset1b). Design: docs/plans/done/2026-12-04-native-asset-import.md.
// Reuse, not a second copy: reading, review, stats, LOD and the optimize flags come from packages/tools (the 3.x asset pipeline); only the BC encoder and the fixes are new.
// Cache: <outDir>/<hash16>/ (model.glb, model.lodN.glb, tex/<hash>.ktx2, report.json) + <outDir>/index.json; the key is the source content plus the rule/tool versions.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { readModel } from '../../../tools/assets-check/read.mjs';
import { modelStats, MB } from '../../../tools/assets-check/stats.mjs';
import { textureSlots } from '../../../tools/assets-ktx.mjs';
import { buildLevels, lodSkipReason, triangleCount } from '../../../tools/assets-lod.mjs';
import { geometryFlags, sourceHash, sourceProblems } from '../../../tools/assets-optimize.mjs';
import { writeAtomic } from '../../../tools/lib/atomic.mjs';
import { indexKey, readJson, bakedGeneration } from './bakedIndex.mjs';

/** Bumped by hand whenever a rule below changes: every cached bake is then rebuilt (part of the cache key) */
const BAKE_VERSION = 5;   // 5: derive BC formats from all material texture uses, including extensions
const req = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_TEX = 4096;                 // 1080p on a 1060-class card: texels above this are not visible
const LOD_SHARES = [0.5, 0.2];
const SCENE_DIAGONAL = 30;            // m; a file this big is a room: the camera is inside, LOD would never switch
const UNIT_MIN_LONGEST = 1000, UNIT_FIT = [0.05, 200];   // centimeters exported as meters: > 1000 m long, and /100 is a believable size
const FLIP_SHARE = 0.7;               // area share of triangles whose stored normal opposes the face
const TRIANGLES = 4;

let bcPlugin;
/** The BC encoder plugin (built by npm run build); a missing build is said once, with the command */
function loadBc() {
  if (bcPlugin) return bcPlugin;
  const p = resolve(HERE, '../../build-bc/threedog_bc.node');
  if (!existsSync(p)) throw codedError('asset-bake-failed', `BC encoder plugin not built (${p}). Run npm run build in packages/native`);
  return bcPlugin = req(p);
}

/** The @gltf-transform/cli entry the 3.x tools also call (its package.json is not exported, so the version is read next to this path) */
const cliBinPath = () => resolve(dirname(req.resolve('@gltf-transform/cli')), '../bin/cli.js');
const sha = (...parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest('hex'); };

/** The 3.x flags with `--compress false`: meshopt compression quantizes positions over the whole scene volume (a 849 m scene put 1.5 cm errors on a 4 m room, books and mugs came out
 *  distorted), and the runtime cannot read 6-byte vertex attributes anyway. The cache is local, so the larger geometry costs nothing that matters. */
const NO_QUANTIZE = flags => flags.map((f, i) => flags[i - 1] === '--compress' ? 'false' : f);

/** Vec3 attribute as a flat Float32Array (de-normalized when the file quantized it) */
function vec3(acc) {
  if (acc.getComponentType() === 5126) return acc.getArray();
  const n = acc.getCount(), out = new Float32Array(n * 3), t = [0, 0, 0];
  for (let i = 0; i < n; i++) { acc.getElement(i, t); out.set(t, i * 3); }
  return out;
}

/** Does `x` hold (a.k.a. exists) a triangle list with indices we can edit */
const triPrims = doc => doc.getRoot().listMeshes().flatMap(m => m.listPrimitives().filter(p => p.getMode() === TRIANGLES && p.getAttribute('POSITION')).map(p => ({ mesh: m, p })));
const meshName = m => m.getName() || '(unnamed mesh)';

/** Closed (every edge shared by two triangles, vertices joined by position) and the signed volume: negative = faces point inward */
function volumeIfClosed(pos, idx) {
  const ids = new Map(), map = new Uint32Array(pos.length / 3);
  for (let i = 0; i < map.length; i++) { const k = `${pos[i * 3]},${pos[i * 3 + 1]},${pos[i * 3 + 2]}`; let id = ids.get(k); if (id === undefined) ids.set(k, id = ids.size); map[i] = id; }
  const edges = new Map(); let vol = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const a = map[idx[t]], b = map[idx[t + 1]], c = map[idx[t + 2]];
    for (const [u, v] of [[a, b], [b, c], [c, a]]) { const k = u < v ? u * 4294967296 + v : v * 4294967296 + u; edges.set(k, (edges.get(k) ?? 0) + 1); }
    const i0 = idx[t] * 3, i1 = idx[t + 1] * 3, i2 = idx[t + 2] * 3;
    vol += pos[i0] * (pos[i1 + 1] * pos[i2 + 2] - pos[i1 + 2] * pos[i2 + 1]) - pos[i0 + 1] * (pos[i1] * pos[i2 + 2] - pos[i1 + 2] * pos[i2]) + pos[i0 + 2] * (pos[i1] * pos[i2 + 1] - pos[i1 + 1] * pos[i2]);
  }
  for (const n of edges.values()) if (n !== 2) return null;
  return vol / 6;
}

/** Area share of triangles whose averaged stored normal opposes the winding's face normal */
function opposedShare(pos, nor, idx) {
  let bad = 0, all = 0;
  for (let t = 0; t < idx.length; t += 3) {
    const i0 = idx[t] * 3, i1 = idx[t + 1] * 3, i2 = idx[t + 2] * 3;
    const ux = pos[i1] - pos[i0], uy = pos[i1 + 1] - pos[i0 + 1], uz = pos[i1 + 2] - pos[i0 + 2], vx = pos[i2] - pos[i0], vy = pos[i2 + 1] - pos[i0 + 1], vz = pos[i2 + 2] - pos[i0 + 2];
    const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;   // cross: length = 2 x area
    const area = Math.hypot(fx, fy, fz);
    if (!area) continue;
    const d = fx * (nor[i0] + nor[i1] + nor[i2]) + fy * (nor[i0 + 1] + nor[i1 + 1] + nor[i2 + 1]) + fz * (nor[i0 + 2] + nor[i1 + 2] + nor[i2 + 2]);
    all += area; if (d < 0) bad += area;
  }
  return all ? bad / all : 0;
}

/**
 * The fixes, in order, on the glTF Transform document (before geometry compression). Each one acts only on a clear signal and appends { code, what, why } to `did`.
 * `ov` is the manifest's `import: { scale, flipNormals }` override: a given value replaces the guess.
 * @returns {Promise<void>}
 */
async function fixModel(doc, core, fns, ov, did, problems) {
  const root = doc.getRoot(), scene = root.getDefaultScene() ?? root.listScenes()[0];
  // 1. unit: glTF is meters. Only a model > 1000 m long that becomes believable /100 (centimeters exported as meters) is scaled.
  if (scene) {
    const { min, max } = core.getBounds(scene), size = [0, 1, 2].map(i => max[i] - min[i]), longest = Math.max(...size);
    let k = null, why;
    if (ov?.scale != null) { k = ov.scale; why = 'manifest import.scale'; }
    else if (longest > UNIT_MIN_LONGEST && longest / 100 >= UNIT_FIT[0] && longest / 100 <= UNIT_FIT[1]) { k = 0.01; why = `longest side ${longest.toFixed(0)} m, but ${(longest / 100).toFixed(2)} m after /100 is a believable size (centimeters exported as meters)`; }
    if (k != null && k !== 1) {
      if (root.listSkins().length || root.listAnimations().length) problems.push({ code: 'unit-scale-skipped', msg: `would scale by ${k} (${why}) but the file has skins or animations: scale it in the source` });
      else {
        for (const n of scene.listChildren()) { n.setScale(n.getScale().map(v => v * k)); n.setTranslation(n.getTranslation().map(v => v * k)); }
        did.push({ code: 'unit-scale', what: `scaled x${k}: longest side ${longest.toFixed(1)} m -> ${(longest * k).toFixed(2)} m`, why });
      }
    }
    // orientation: nothing reliable to fix in glTF (+Y up by spec); report a model much longer in Z than tall, which is how a Z-up export looks
    const sz = scene && (() => { const b = core.getBounds(scene); return [0, 1, 2].map(i => b.max[i] - b.min[i]); })();
    if (sz && sz[1] > 0 && sz[2] > 4 * sz[1] && sz[2] > 4 * sz[0]) problems.push({ code: 'orientation-suspect', msg: `size ${sz.map(v => v.toFixed(2)).join(' x ')} m: much longer in Z than tall, may be a Z-up export (not changed: no reliable signal for which way is front)` });
  }
  // 2. winding of closed meshes with negative volume, then normals that oppose the faces (winding first: a flipped mesh often has normals that were right for the original winding)
  if (ov?.flipNormals !== false) {
    const reversed = [], flipped = [], winding = new Map(), normals = new Map();
    // Decide from the source. Only primitives needing the same repair share the edited accessor.
    for (const { mesh, p } of triPrims(doc)) {
      const nor = p.getAttribute('NORMAL');
      if (!nor) continue;
      if (ov?.flipNormals !== true) {
        const ind = p.getIndices();
        if (!ind) continue;
        const pos = vec3(p.getAttribute('POSITION'));
        let idx = ind.getArray();
        if (idx.length / 3 <= 300000 && volumeIfClosed(pos, idx) < 0) {
          if (!winding.has(ind)) {
            const copy = ind.clone(), dst = copy.getArray();
            for (let t = 0; t < dst.length; t += 3) { const x = dst[t + 1]; dst[t + 1] = dst[t + 2]; dst[t + 2] = x; }
            winding.set(ind, copy);
          }
          p.setIndices(winding.get(ind));
          idx = p.getIndices().getArray();
          reversed.push(meshName(mesh));
        }
        if (!(opposedShare(pos, vec3(nor), idx) > FLIP_SHARE)) continue;
      }
      if (!normals.has(nor)) {
        const copy = nor.clone(), v = [0, 0, 0];
        for (let i = 0; i < nor.getCount(); i++) {
          nor.getElement(i, v);
          v[0] *= -1; v[1] *= -1; v[2] *= -1;
          copy.setElement(i, v);
        }
        normals.set(nor, copy);
      }
      p.setAttribute('NORMAL', normals.get(nor));
      flipped.push(meshName(mesh));
    }
    const list = a => [...new Set(a)].slice(0, 6).join(', ') + (new Set(a).size > 6 ? ', ...' : '');
    if (reversed.length) did.push({ code: 'winding', what: `reversed triangle winding of ${reversed.length} closed mesh primitive(s): ${list(reversed)}`, why: 'signed volume was negative: the faces pointed inward' });
    if (flipped.length) did.push({ code: 'flip-normals', what: `flipped normals of ${flipped.length} primitive(s): ${list(flipped)}`, why: ov?.flipNormals === true ? 'manifest import.flipNormals' : `over ${FLIP_SHARE * 100}% of the surface (by area) had stored normals opposing the faces` });
  }
  // 3. missing normals (after the check above: generating normals un-indexes the mesh, and the check needs indices)
  const missing = triPrims(doc).filter(({ p }) => !p.getAttribute('NORMAL')).length;
  if (missing) { await doc.transform(fns.normals({ overwrite: false })); did.push({ code: 'normals', what: `generated normals for ${missing} primitive(s)`, why: 'the primitive had no NORMAL' }); }
  // 4. tangents: normal-mapped primitives without TANGENT (three would use screen derivatives, which do not match MikkTSpace-baked maps)
  const needT = triPrims(doc).filter(({ p }) => { const m = p.getMaterial(); return m?.getNormalTexture() && !p.getAttribute('TANGENT') && p.getAttribute('NORMAL') && p.getAttribute(`TEXCOORD_${m.getNormalTextureInfo().getTexCoord()}`); }).length;
  if (needT) {
    try {
      const { generateTangents } = req('mikktspace');
      // mikktspace wants unwelded triangles and skips an indexed primitive (with a warning, leaving its normal map on screen derivatives); optimize welds again after
      await doc.transform(fns.unweld(), fns.tangents({ generateTangents, overwrite: false }));
      did.push({ code: 'tangents', what: `generated MikkTSpace tangents for ${needT} primitive(s)`, why: 'a normal map without TANGENT' });
    } catch (e) { problems.push({ code: 'tangents-failed', msg: e.message }); }
  }
  // 5. duplicates
  const c0 = { materials: root.listMaterials().length, textures: root.listTextures().length, meshes: root.listMeshes().length };
  await doc.transform(fns.dedup(), fns.prune({ keepLeaves: true }));
  const merged = ['materials', 'textures', 'meshes'].map(k => [k, c0[k] - root[`list${k[0].toUpperCase() + k.slice(1)}`]().length]).filter(([, n]) => n > 0);
  if (merged.length) did.push({ code: 'dedup', what: 'merged or dropped ' + merged.map(([k, n]) => `${n} ${k}`).join(', '), why: 'identical content, or not referenced' });
}

/** Textures whose image cannot be read: removed from their slots (the material keeps its factor), first, because dedup and the review read every image */
async function dropUnreadable(doc, problems) {
  const sharp = req('sharp'), root = doc.getRoot();
  const slots = [['baseColorTexture', 'BaseColorTexture'], ['emissiveTexture', 'EmissiveTexture'], ['normalTexture', 'NormalTexture'], ['occlusionTexture', 'OcclusionTexture'], ['metallicRoughnessTexture', 'MetallicRoughnessTexture']];
  for (const t of root.listTextures()) {
    if (t.getMimeType() === 'image/ktx2') continue;
    let why = null;
    try { const m = await sharp(Buffer.from(t.getImage() ?? [])).metadata(); if (!m.width) why = 'no size'; } catch (e) { why = e.message.split('\n')[0]; }
    if (!why) continue;
    const used = [];
    for (const mat of root.listMaterials()) for (const [slot, name] of slots) if (mat[`get${name}`]() === t) { mat[`set${name}`](null); used.push(`${mat.getName() || '(unnamed)'}.${slot}`); }
    problems.push({ code: 'missing-texture', msg: `${t.getName() || t.getURI() || '(unnamed texture)'} cannot be read (${why}): removed from ${used.join(', ') || 'no slot'}, the material keeps its factor` });
    t.dispose();
  }
}

/** The BC format and flags for the slots a texture is used in; unused textures stay linear */
function chooseFormat(uses, gray) {
  if (uses.some(u => u.color)) return { format: 'bc7', srgb: true, normal: false };
  if (uses.length && uses.every(u => u.normal)) return { format: 'bc5', srgb: false, normal: true };
  if (gray && uses.length && uses.every(u => u.name === 'occlusionTexture')) return { format: 'bc4', srgb: false, normal: false };
  return { format: 'bc7', srgb: false, normal: false };
}
const FORMAT_CODE = { bc7: [145, 146, 134], bc5: [141, 141, 132], bc4: [139, 139, 131] };   // VkFormat unorm / srgb, DFD color model

/** A KTX2 file holding raw BC levels (no supercompression): readable by ktx-parse, and by the runtime loader's byte-range read */
function ktx2File(ktx, levels, { format, srgb }) {
  const c = ktx.createDefaultContainer(), [unorm, srgbFmt, model] = FORMAT_CODE[format];
  c.vkFormat = srgb ? srgbFmt : unorm; c.typeSize = 1; c.pixelWidth = levels[0].width; c.pixelHeight = levels[0].height; c.pixelDepth = 0;
  c.levelCount = levels.length; c.supercompressionScheme = 0;
  c.levels = levels.map(l => ({ levelData: new Uint8Array(l.data), uncompressedByteLength: l.data.length }));
  const bits = format === 'bc7' ? [[0, 127, 0]] : format === 'bc5' ? [[0, 63, 0], [64, 63, 1]] : [[0, 63, 0]];
  const d = c.dataFormatDescriptor[0];
  d.colorModel = model; d.colorPrimaries = 1; d.transferFunction = srgb ? 2 : 1; d.flags = 0;
  d.texelBlockDimension = [3, 3, 0, 0]; d.bytesPlane = [format === 'bc4' ? 8 : 16, 0, 0, 0, 0, 0, 0, 0];
  d.samples = bits.map(([bitOffset, bitLength, channelType]) => ({ bitOffset, bitLength, channelType, samplePosition: [0, 0, 0, 0], sampleLower: 0, sampleUpper: 4294967295 }));
  return ktx.write(c);
}

/** Target size: capped at MAX_TEX on the long side, each side rounded to the nearest power of two (BC wants multiples of 4, a clean mip chain wants powers of two) */
function targetSize(w, h) {
  const k = Math.min(1, MAX_TEX / Math.max(w, h)), p2 = v => Math.max(1, 2 ** Math.round(Math.log2(Math.max(1, v * k))));
  return [Math.min(MAX_TEX, p2(w)), Math.min(MAX_TEX, p2(h))];
}

/** Every png/jpeg/webp texture -> BC KTX2 (image bytes replaced, mime image/ktx2). A texture that cannot be decoded is removed from its slots, the factor stays. */
async function encodeTextures(doc, did, problems) {
  const sharp = req('sharp'), ktx = req('ktx-parse'), bc = loadBc();
  const counts = {}, resized = [], bytes = { after: 0 }, list = [];
  const byTexture = textureSlots(doc);
  for (const t of doc.getRoot().listTextures()) {
    const uses = byTexture.get(t) ?? [];
    const slots = [...new Set(uses.map(u => u.name))];
    const label = t.getName() || t.getURI() || '(unnamed texture)', mime = t.getMimeType();
    if (!/^image\/(png|jpeg|webp)$/.test(mime)) { problems.push({ code: 'texture-not-encoded', msg: `${label}: format ${mime} is not decoded here, kept as it is` }); continue; }
    let raw, info;
    try {
      ({ data: raw, info } = await sharp(Buffer.from(t.getImage())).ensureAlpha().toColourspace('srgb').raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true }));
    } catch (e) { throw new Error(`decode texture ${label} (${slots.join(', ')}): ${e.message.split('\n')[0]}`); }
    let { width: w, height: h } = info, px = raw;
    const [tw, th] = targetSize(w, h);
    if (tw !== w || th !== h) {
      px = await sharp(raw, { raw: { width: w, height: h, channels: 4 } }).resize(tw, th, { fit: 'fill', kernel: 'lanczos3' }).raw().toBuffer();
      resized.push(`${label} ${w}x${h}->${tw}x${th}`); w = tw; h = th;
    }
    let gray = true;   // for BC4: red == green == blue everywhere
    for (let i = 0; i < px.length; i += 4) if (px[i] !== px[i + 1] || px[i] !== px[i + 2]) { gray = false; break; }
    const fmt = chooseFormat(uses, gray);
    if (fmt.srgb && uses.some(u => !u.color)) problems.push({ code: 'shared-color-and-data', msg: `${label} is used as color and as data (${slots.join(', ')}): encoded as color, so the data slot reads it as sRGB-decoded` });
    const { levels } = bc.encodeTexture(new Uint8Array(px.buffer, px.byteOffset, px.length), w, h, fmt);
    const file = ktx2File(ktx, levels, fmt);
    t.setImage(file).setMimeType('image/ktx2');
    const key = fmt.format + (fmt.srgb ? '-srgb' : '');
    counts[key] = (counts[key] ?? 0) + 1;
    const gpu = levels.reduce((s, l) => s + l.data.length, 0);
    bytes.after += gpu; list.push({ name: label, slots, format: key, width: w, height: h, gpuBytes: gpu });
  }
  const parts = Object.entries(counts).map(([k, n]) => `${k.toUpperCase()} ${n}`);
  if (parts.length) did.push({ code: 'bc-encode', what: `${list.length} texture(s) -> ${parts.join(' / ')}`, why: 'format by slot (color BC7 sRGB, normal BC5, single channel BC4, other data BC7 linear), sampled natively by D3D12' });
  if (resized.length) did.push({ code: 'downsize', what: resized.slice(0, 8).join(', ') + (resized.length > 8 ? `, ... (${resized.length} in total)` : ''), why: `longest side capped at ${MAX_TEX}, sides rounded to powers of two (BC wants multiples of 4, a clean mip chain wants powers of two)` });
  return { bytes: bytes.after, list };
}

/** Patches a GLB so each image points at tex/<hash>.ktx2 instead of an embedded copy (images were replaced by 1-byte placeholders, the orphaned bufferViews stay valid) */
function repointImages(glb, uris) {
  const jsonLen = glb.readUInt32LE(12), json = JSON.parse(glb.subarray(20, 20 + jsonLen).toString('utf8'));
  (json.images ?? []).forEach((im, i) => { delete im.bufferView; im.uri = uris[i]; im.mimeType = 'image/ktx2'; });
  let js = Buffer.from(JSON.stringify(json), 'utf8');
  js = Buffer.concat([js, Buffer.alloc((4 - js.length % 4) % 4, 0x20)]);
  const rest = glb.subarray(20 + jsonLen), out = Buffer.concat([glb.subarray(0, 12), Buffer.alloc(8), js, rest]);
  out.writeUInt32LE(out.length, 8); out.writeUInt32LE(js.length, 12); out.writeUInt32LE(0x4E4F534A, 16);
  return out;
}

/** The bake itself, into `dir` (empty, will be renamed to the hash by the caller) */
async function bakeInto(file, dir, ov, converted) {
  const t0 = Date.now(), did = [], problems = [];
  const fns = req('@gltf-transform/functions'), core = req('@gltf-transform/core'), gx = req('@gltf-transform/extensions');
  const { MeshoptEncoder, MeshoptDecoder } = req('meshoptimizer');
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  if (!/\.(glb|gltf|fbx|obj)$/i.test(file)) throw codedError('asset-format-unsupported', `${file}: baked formats are .glb .gltf .fbx .obj`);
  // fbx / obj: three's loader + GLTFExporter make a glb first (legacy.js), then it is the same bake as any glb; what the import assumed (unit, orientation) leads the report
  let readFrom = file;
  if (converted) {
    readFrom = resolve(dir, 'tmp-src.glb'); writeFileSync(readFrom, converted.glb);
    did.push(...converted.did); problems.push(...converted.problems);
  }
  const src = await readModel(readFrom), doc = src.doc;
  doc.setLogger(new core.Logger(core.Logger.Verbosity.WARN));
  await (await import('./basis.mjs')).transcodeBasisu(doc, did, problems);
  // the source may hold an image that cannot be read (the review and the stats then throw): count what can be read, report the rest at the texture step
  await dropUnreadable(doc, problems);
  const before = { triangles: triangleCount(doc), count: doc.getRoot().listTextures().length, gpuBytes: doc.getRoot().listTextures().reduce((s, t) => { try { const z = core.ImageUtils.getSize(t.getImage(), t.getMimeType()); return s + Math.round(z[0] * z[1] * 4 * 4 / 3); } catch { return s; } }, 0) };
  try { problems.push(...sourceProblems(doc, core, Infinity, 0)); } catch (e) { problems.push({ code: 'review-skipped', msg: `source review failed: ${e.message}` }); }
  await fixModel(doc, core, fns, ov, did, problems);
  // geometry: the same CLI call and flags as `assets optimize` (geometryFlags), textures left alone
  const tmpA = resolve(dir, 'tmp-in.glb'), tmpB = resolve(dir, 'tmp-out.glb'), io = new core.NodeIO().registerExtensions(gx.ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder });
  for (const x of doc.getRoot().listExtensionsUsed()) if (x.extensionName === 'EXT_meshopt_compression') x.dispose();
  await io.write(tmpA, doc);
  const cliBin = cliBinPath();
  const r = spawnSync(process.execPath, [cliBin, 'optimize', tmpA, tmpB, ...NO_QUANTIZE(geometryFlags())], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`geometry optimize: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ')}`);
  const g0 = statSync(tmpA).size, g1 = statSync(tmpB).size;
  did.push({ code: 'meshopt', what: `geometry optimized, not quantized (file ${(g0 / 1048576).toFixed(1)} -> ${(g1 / 1048576).toFixed(1)} MB with textures still raw)`, why: 'same optimize flags as 3.x except no meshopt compression (prune, dedup; names and hierarchy kept)' });
  // textures
  const opt = await readModel(tmpB), od = opt.doc;
  od.setLogger(new core.Logger(core.Logger.Verbosity.WARN));
  const enc = await encodeTextures(od, did, problems);
  const after = modelStats(od, core);   // before the images become placeholders
  // LOD from the optimized model with its final textures (stripLook drops them): same rules and skip reasons as 3.x
  const full = resolve(dir, 'tmp-full.glb');
  await io.write(full, od);
  const { min, max } = core.getBounds(od.getRoot().listScenes()[0]), diag = Math.hypot(...[0, 1, 2].map(i => max[i] - min[i]));
  let lods = { skipped: null, triangles: [triangleCount(od)], files: [] };
  const skip = lodSkipReason(od) ?? (diag > SCENE_DIAGONAL ? `scene size (diagonal ${diag.toFixed(0)} m): the camera is inside, a level would never switch` : null);
  if (skip) { lods.skipped = skip; did.push({ code: 'lod-skip', what: 'no LOD levels', why: skip }); }
  else {
    const l = await buildLevels(full, dir, 'model', LOD_SHARES);
    lods = { skipped: null, triangles: l.triangles, files: l.files, note: l.note };
    did.push({ code: 'lod', what: `${l.files.length} level(s): ${l.triangles.join(' -> ')} triangles`, why: 'meshoptimizer simplification, shares ' + LOD_SHARES.join(', ') + (l.note ? '; ' + l.note : '') });
  }
  // final model.glb: images are placeholders in the bin, the glTF JSON points at tex/<hash>.ktx2
  mkdirSync(resolve(dir, 'tex'), { recursive: true });
  const uris = [];
  for (const t of od.getRoot().listTextures()) {
    if (t.getMimeType() !== 'image/ktx2') { uris.push(null); continue; }
    const bytes = t.getImage(), name = `tex/${sha(bytes).slice(0, 24)}.ktx2`;
    writeFileSync(resolve(dir, name), bytes); uris.push(name); t.setImage(new Uint8Array(1));
  }
  const glb = Buffer.from(await io.writeBinary(od));
  // shortcut: a format that cannot be decoded here (avif ...) fails the bake instead of staying embedded; upgrade when such a source shows up
  if (uris.some(u => !u)) throw new Error('texture-not-encoded: a texture format could not be encoded, the baked file would be incomplete');
  writeFileSync(resolve(dir, 'model.glb'), uris.length ? repointImages(glb, uris) : glb);
  for (const f of ['tmp-src.glb', 'tmp-in.glb', 'tmp-out.glb', 'tmp-full.glb']) rmSync(resolve(dir, f), { force: true });
  const report = {
    did, problems, lods,
    vram: { before: before.gpuBytes, after: enc.bytes },
    textureFiles: uris, textures: enc.list, stats: { before: { triangles: before.triangles, textures: before.count }, after: { triangles: after.triangles } },
    override: ov ?? null, ms: Date.now() - t0,
  };
  writeFileSync(resolve(dir, 'report.json'), JSON.stringify(report, null, 1));
  return report;
}

/** Cache key pieces shared by the lookup and the bake: the index key (path relative to the game folder) and the tool hash (rule + tool versions + override) */
function cacheKeys(file, root, override) {
  const key = indexKey(file, root);
  const gtVersion = readJson(resolve(dirname(cliBinPath()), '../package.json')).version;
  const toolKey = JSON.stringify({ bake: BAKE_VERSION, bc: loadBc().version, gltfTransform: gtVersion, override });
  return { key, toolKey, toolHash: sha(toolKey).slice(0, 16) };
}

// Warm lookup compares file metadata only. Hashing and conversion stay on the worker.
function stamp(path) {
  const st = statSync(path, { throwIfNoEntry: false });
  return st?.isFile() ? [st.size, st.mtimeMs, st.ctimeMs].join('/') : null;
}
function unchanged(file, inputs) {
  return Array.isArray(inputs) && inputs[0]?.path === '' && inputs[0].stamp &&
    inputs.every(item => typeof item?.path === 'string' && item.stamp === stamp(item.path ? resolve(dirname(file), item.path) : file));
}

export function lookupBaked(file, { outDir, root = dirname(file), override = null }) {
  file = resolve(file); outDir = resolve(outDir);
  const { key, toolHash } = cacheKeys(file, root, override);
  const e = readJson(resolve(outDir, 'index.json'))?.entries?.[key];
  if (e?.toolHash !== toolHash || !unchanged(file, e.inputs)) return null;
  const result = bakedGeneration(outDir, key, e.hash);
  return result && { ...result, inputs: e.inputs };
}

/**
 * Bake `file` into the cache `outDir` unless it is there already.
 * @param {string} file        source .glb / .gltf / .fbx / .obj
 * @param {{ outDir: string, root?: string, override?: { scale?: number, flipNormals?: boolean } | null, force?: boolean }} o
 *   root: the game folder the index key is relative to (default: the file's folder)
 * @returns {Promise<{ hit: boolean, hash: string, dir: string, key: string, report: any, ms: number }>}
 */
export async function bakeAsset(file, { outDir, root = dirname(file), override = null, force = false }) {
  const t0 = Date.now();
  file = resolve(file); outDir = resolve(outDir);
  // quick hit: same size and mtime and tool versions as when baked, and the baked folder is still there (no hashing of a 100 MB file)
  if (!force) { const q = lookupBaked(file, { outDir, root, override }); if (q) return { hit: true, ...q, ms: Date.now() - t0 }; }
  const { key, toolKey, toolHash } = cacheKeys(file, root, override);
  mkdirSync(outDir, { recursive: true });
  const indexPath = resolve(outDir, 'index.json');
  const inputs = [{ path: '', stamp: stamp(file) }];
  const record = p => inputs.push({ path: relative(dirname(file), p), stamp: stamp(p) });
  let converted;
  try {
    if (/\.(fbx|obj)$/i.test(file)) {
      await import('../register.js');
      converted = await (await import('./legacy.js')).fileToGlb(file, record);
    }
    const digest = sourceHash(file, toolKey, record);
    const source = (converted ? sha(digest, converted.glb) : digest).slice(0, 16);
    const prior = readJson(indexPath)?.entries?.[key];
    const cached = !force && (bakedGeneration(outDir, key, prior?.source === source ? prior.hash : source));
    let hash = cached ? cached.hash : source;
    let report = cached && cached.report;
    if (!cached) {
      // Private staging and immutable generations. Older files can be serving
      // other models, a live texture stream or a pack in another process.
      const tmp = mkdtempSync(resolve(outDir, '.tmp-'));
      try {
        report = await bakeInto(file, tmp, override, converted);
        if (!unchanged(file, inputs)) throw Error('Source changed during bake. Retry with the latest files.');
        if (existsSync(resolve(outDir, hash))) hash = sha(source, tmp).slice(0, 16);
        renameSync(tmp, resolve(outDir, hash));
      } catch (err) {
        rmSync(tmp, { recursive: true, force: true });
        throw err;
      }
    }
    // Read the newest index after the asynchronous work, never publish a
    // snapshot taken before another model finished baking.
    const prev = readJson(indexPath)?.entries;
    const entries = prev && typeof prev === 'object' && !Array.isArray(prev) ? prev : {};
    entries[key] = { hash, source, toolHash, inputs };
    writeAtomic(indexPath, JSON.stringify({ version: 1, entries }, null, 1) + '\n');
    return { hit: !!cached, hash, dir: resolve(outDir, hash), key, report, inputs, ms: Date.now() - t0 };
  } catch (err) {
    throw err.code?.startsWith('asset-') ? err : codedError('asset-bake-failed', `${key}: ${process.env.BAKE_STACK ? err.stack : err.message}`);
  }
}

export { MB };
