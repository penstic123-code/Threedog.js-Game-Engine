// engine.assets for 3dog.native: `await engine.assets.model('room')` returns an Object3D at once and keeps it up to date:
//   baked copy in the cache  -> loaded from it (small BC texture levels first, the streamer raises them later);
//   no baked copy            -> the raw file is shown now, a worker thread bakes it, and when done the copies are changed in place (same wrapper object).
// Design: docs/plans/done/2026-12-04-native-asset-import.md section 4. three.js does the loading (GLTFLoader + BakedTextures plugin), LOD switching (THREE.LOD) and
// texture upload; this file only decides what to load, and keeps the records `describe().assets` and `engine.loading` print.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { Box3, Group, LOD, LoadingManager, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { native } from '../addon.js';
import { lookupShipped, shippedDir } from './bakedIndex.mjs';
import { BakedTextures } from './bakedLoader.js';
import { isLegacy, loadLegacy } from './legacy.js';
import { Streamer } from './stream.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { reportError } from '../../../engine/core/base/errors.js';
import { meshesOf, levelAt } from '../../../engine/core/assets/assetLod.js';   // the same LOD distance table as engine assets.lod

const MB = n => `${(n / 1048576).toFixed(1)} MB`;
const VRAM_FLOOR_MB = 256, VRAM_EVERY = 120;   // streaming never gets less than this, whatever the OS says; frames between two reads of the budget

export function createAssets(engine, { root = process.cwd(), cacheDir = join(root, '.threedog/baked'), manifest = {}, bake = true, vramShare = 0.5 } = {}) {
  // A packed game has <root>/baked/index.json: models load from it by key, nothing is baked, and the source glb may not be there (tools/pack.mjs leaves it out)
  const shipped = shippedDir(root);
  if (shipped) { cacheDir = shipped; bake = false; }
  let bakeLib = null;   // bake.mjs pulls in glTF-Transform, sharp and the BC plugin: dev only, loaded on first use (tools/pack.mjs DEV_ONLY leaves it out of a package)
  const lookup = async (source) => shipped
    ? lookupShipped(source, { outDir: cacheDir, root })
    : (bakeLib ??= await import('./bake.mjs')).lookupBaked(source, { outDir: cacheDir, root });
  const records = new Map();   // source path -> record
  let worker = null, queue = Promise.resolve(), jobId = 0;
  const waiting = new Map();   // job id -> { resolve }
  let decoder;
  // The streamed-texture budget follows what the OS says is left (DXGI QueryVideoMemoryInfo): what streaming already holds plus `vramShare` of the free video memory
  // (the rest stays for render targets and buffers made later). It is re-read every VRAM_EVERY frames, because other programs take and give memory. When DXGI does not
  // answer, `vramShare` of the dedicated memory is used and the fault exit logs it once (describe().vram.source says which).
  let vram = { source: 'default', budgetMB: null, usageMB: null, streamBudgetMB: 0 }, vramFrames = 0, vramReported = false;
  const refreshVram = () => {
    try {
      const { budgetMB, usageMB } = native.queryVideoMemory();
      vram = { source: 'dxgi', budgetMB, usageMB, streamBudgetMB: Math.max(VRAM_FLOOR_MB, streamer.residentBytes() / 1048576 + (budgetMB - usageMB) * vramShare) };
    } catch (e) {
      if (!vramReported) { vramReported = true; engine.faults?.vramUnreadable(e); }
      vram = { source: 'default', budgetMB: null, usageMB: null, streamBudgetMB: Math.max(VRAM_FLOOR_MB, native.queryAdapter().vramMB * vramShare) };
    }
    streamer.budgetBytes = vram.streamBudgetMB * 1048576;
  };
  const streamer = new Streamer({ budgetBytes: VRAM_FLOOR_MB * 1048576 });
  refreshVram();

  async function makeLoader(rec, textures = rec.textures) {
    if (!decoder) decoder = createRequire(import.meta.url)('meshoptimizer').MeshoptDecoder, await decoder.ready;
    // Node's fetch cannot read a file path: the files a .gltf points at (.bin, images) are handed over as data URLs.
    // shortcut: whole file base64 in memory, fine for the few external files a .gltf has; upgrade if big external textures appear (read by range / Blob from fs)
    const manager = new LoadingManager();
    manager.setURLModifier(u => { const f = decodeURIComponent(u); return f.startsWith('data:') || !isAbsolute(f) || !existsSync(f) ? u : `data:application/octet-stream;base64,${readFileSync(f).toString('base64')}`; });
    const loader = new GLTFLoader(manager);
    loader.setMeshoptDecoder(decoder);
    loader.register(p => new BakedTextures(p, { onTexture: (tex, ktx) => { streamer.add(tex, ktx); textures.add(tex); } }));
    return loader;
  }
  // An error that already carries an asset-* code (the bake worker sends its code beside the message) keeps it; anything else gets the code of the stage that failed
  const loadError = (file, e) => e.code?.startsWith('asset-') ? e : codedError('asset-load-failed', `${file}: ${e.message}`);
  const bakeError = (source, m) => m.code?.startsWith('asset-') ? Object.assign(new Error(m.error), { code: m.code }) : codedError('asset-bake-failed', `${basename(source)}: ${m.error}`);
  /** Reads and parses a glb/gltf; every failure (file gone, corrupt, texture unreadable) says which file and why */
  const parse = async (loader, file) => {
    try {
      const buf = readFileSync(file);
      return await loader.parseAsync(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), dirname(file).split('\\').join('/') + '/');
    } catch (e) {
      throw loadError(file, e);
    }
  };
  /** The raw stage of `file`: glb/gltf through GLTFLoader, fbx/obj through three's FBXLoader / OBJLoader (legacy.js: meters and +Y up, what it assumed goes to rec.problems-free `did` of the bake report later) */
  async function readRaw(rec, file, textures) {
    if (!isLegacy(file)) return withClips(await parse(await makeLoader(rec, textures), file));
    try {
      const r = await loadLegacy(file);
      rec.problems.push(...r.problems);
      return r.object;
    } catch (e) { throw loadError(file, e); }
  }
  /** The glTF JSON of a .glb / .gltf (glb: the JSON chunk after the 12-byte header + 8-byte chunk head), or null when it cannot be read */
  function gltfJson(source) {
    try { const buf = readFileSync(source); return JSON.parse(buf.readUInt32LE(0) === 0x46546C67 ? buf.toString('utf8', 20, 20 + buf.readUInt32LE(12)) : buf.toString('utf8')); } catch { return null; }
  }
  /** A model whose textures are Basis KTX2 (KHR_texture_basisu) has no raw stage: GLTFLoader would need a KTX2Loader with a GPU to show them, so the bake (which transcodes) comes first */
  const bakeFirst = source => !isLegacy(source) && !!gltfJson(source)?.extensionsUsed?.includes('KHR_texture_basisu');
  /** Absolute paths (lower case) of the external image files a source model points at, read from its JSON only (a hot-reloaded image finds the models that show it through this) */
  function imageFilesOf(source) {
    try {
      if (isLegacy(source)) return new Set();   // shortcut: textures beside an fbx/obj are not tracked, so a changed image does not reload the model; upgrade by reading the texture names from the FBX / MTL
      const json = gltfJson(source);
      return new Set((json?.images ?? []).filter(i => i.uri && !i.uri.startsWith('data:')).map(i => resolve(dirname(source), decodeURIComponent(i.uri)).toLowerCase()));
    } catch { return new Set(); }
  }

  /** name or path -> absolute source file; names: manifest, then assets/<name>.glb|.gltf|.fbx|.obj under the game folder */
  function resolveSource(nameOrPath) {
    const cands = [manifest[nameOrPath], nameOrPath, ...['.glb', '.gltf', '.fbx', '.obj'].map(e => join('assets', nameOrPath + e))].filter(Boolean).map(p => isAbsolute(p) ? p : resolve(root, p));
    const hit = cands.find(p => existsSync(p) && statSync(p).isFile()) ?? (shipped ? cands.find(p => lookupShipped(p, { outDir: cacheDir, root })) : null);
    if (hit) return hit;
    const near = existsSync(join(root, 'assets')) ? readdirSync(join(root, 'assets')).filter(f => /\.(glb|gltf|fbx|obj)$/i.test(f)).map(f => basename(f, extname(f))).slice(0, 8) : [];
    throw codedError('asset-not-found', `'${nameOrPath}' (looked in the manifest and ${join(root, 'assets')}; names there: ${near.join(', ') || 'none'})`);
  }

  function rawTextureBytes(core) {   // original size: RGBA8 + mips of every texture the meshes show
    const seen = new Set(); let n = 0;
    core.traverse(o => { if (o.isMesh) for (const m of Array.isArray(o.material) ? o.material : [o.material]) for (const t of Object.values(m)) {
      if (t?.isTexture && !seen.has(t) && t.image?.width) { seen.add(t); n += Math.round(t.image.width * t.image.height * 4 * 4 / 3); }
    } });
    return n;
  }

  /** Flags a game sets on meshes after loading (shadows, layers, user data) follow the mesh to its baked replacement: meshes are paired by traversal order */
  function carryFlags(from, to) {
    const a = meshesOf(from), b = meshesOf(to);
    if (a.length !== b.length) return;
    a.forEach((m, i) => { const t = b[i]; t.castShadow = m.castShadow; t.receiveShadow = m.receiveShadow; t.visible = m.visible; t.renderOrder = m.renderOrder; t.layers.mask = m.layers.mask; t.frustumCulled = m.frustumCulled; Object.assign(t.userData, m.userData); });
  }

  async function loadBaked(rec, found) {
    const loader = await makeLoader(rec), gltf = await parse(loader, join(found.dir, 'model.glb'));
    rec.baked = { dir: found.dir, report: found.report };
    return withClips(gltf);
  }
  /** The loaded scene with its clips at three's place for them (Object3D.animations, as core assets.model does): batching reads which parts they move, a mixer plays them */
  function withClips(gltf) { gltf.scene.animations = gltf.animations ?? []; return gltf.scene; }

  /** LOD levels (model.lodN.glb) are read after level 0 is showing; each gets level 0's materials, meshes paired by order, then joins the THREE.LOD */
  async function addLevels(rec, copy) {
    const files = rec.baked.report.lods?.files ?? [];
    if (!files.length || !copy.lod) return;
    const loader = new GLTFLoader().setMeshoptDecoder(decoder), full = meshesOf(copy.core);
    const diag = new Box3().setFromObject(copy.core).getSize(new Vector3()).length() || 1;
    for (const [i, f] of files.entries()) {
      const level = (await parse(loader, join(rec.baked.dir, f))).scene, low = meshesOf(level);
      if (low.length !== full.length) continue;
      low.forEach((m, j) => { m.material = full[j].material; m.userData.lodLevel = i + 1; });
      copy.lod.addLevel(level, levelAt(diag, i));
    }
  }

  function bakeInBackground(rec, source, force) {
    const job = queue.then(() => new Promise(res => {
      if (!worker) {
        worker = new Worker(new URL('./worker.js', import.meta.url));
        worker.unref();
        worker.on('message', m => { waiting.get(m.id)?.(m); waiting.delete(m.id); });
        worker.on('error', e => { for (const [id, fn] of waiting) { fn({ id, ok: false, error: e.message, code: e.code }); waiting.delete(id); } });
      }
      const id = ++jobId;
      waiting.set(id, res);
      rec.task = 'baking';
      worker.postMessage({ id, file: source, outDir: cacheDir, root, force });
    }));
    queue = job.catch(() => {});
    return job;
  }

  /** Every live copy gets `scene` in place (same wrapper object, flags carried, first copy takes the scene itself and the others a clone); the old content is disposed */
  function replaceInCopies(rec, scene) {
    let first = true;
    for (const copy of rec.copies) {
      const next = first ? scene : scene.clone(true);
      first = false;
      carryFlags(copy.core, next);
      const old = [...copy.core.children];
      copy.core.clear(); copy.core.add(next);
      copy.core.animations = scene.animations;
      for (const o of old) disposeTree(o);
      engine.gfx?.batching?.refresh(copy.root);   // new parts in the same wrapper: batching takes them as a fresh model (it would read the swap as a part re-parented and keep the copy unbatched)
      if (copy.lod) for (const lv of copy.lod.levels.splice(1)) { lv.object.removeFromParent(); disposeTree(lv.object); }   // levels of the old version
      streamer.track(next);
    }
    // new geometry and materials are in the scene (hot reload, baked swap): the quality pipeline's content-dependent parts (GI probes, baked grid) redo theirs.
    engine.quality?.contentChanged();
  }

  /** The baked version is ready: every live copy gets it in place. `defer(fn)` runs fn at a moment the caller picks (hot reload: the tick boundary) and resolves after it ran */
  async function swapIn(rec, found, defer = fn => fn()) {
    const baked = await loadBaked(rec, found);
    await defer(() => {
      replaceInCopies(rec, baked);
      rec.state = 'baked'; rec.task = 'streaming';
      rec.rawBytes ??= rec.report?.vram?.before;
    });
    for (const copy of rec.copies) addLevels(rec, copy).catch(e => { rec.problems.push({ code: 'lod-load-failed', msg: e.message }); });
  }

  function disposeTree(root) {
    root.traverse(o => {
      o.geometry?.dispose();
      for (const m of Array.isArray(o.material) ? o.material : o.material ? [o.material] : []) {
        for (const t of Object.values(m)) if (t?.isTexture) { streamer.remove(t); t.dispose(); }
        m.dispose();
      }
    });
  }

  /** Bakes `rec` in the worker and swaps the result in when done. A newer reload (rec.gen) makes an older bake's result stale: it is dropped. */
  function startBake(rec, { force = false, defer, onBaked } = {}) {
    const gen = rec.gen, source = rec.source;
    rec.t0 = performance.now(); rec.error = null;
    rec.baking = bakeInBackground(rec, source, force).then(async m => {
      if (gen !== rec.gen) return;
      rec.bakeMs = Math.round(performance.now() - rec.t0);
      if (!m.ok) { rec.state = 'failed'; rec.task = 'done'; rec.error = m.error; const err = bakeError(source, m); reportError(engine, err, `bake of ${basename(source)}`); return; }
      rec.report = m.report;
      await swapIn(rec, { dir: m.dir, report: m.report }, defer);
      onBaked?.();
    }).catch(e => { if (gen !== rec.gen) return; rec.state = 'failed'; rec.task = 'done'; rec.error = e.message; const err = codedError('asset-bake-failed', `${basename(source)}: ${e.message}`); reportError(engine, err, `bake of ${basename(source)}`); });
    return rec.baking;
  }

  async function model(nameOrPath, { raw = false, batch } = {}) {
    const source = resolveSource(nameOrPath);
    let rec = records.get(source);
    if (!rec) records.set(source, rec = { name: nameOrPath, source, gen: 0, state: 'raw', task: 'reading', copies: new Set(), textures: new Set(), report: null, baked: null, problems: [], tc: null, scene: null, t0: performance.now(), bakeMs: null, rawBytes: 0 });
    let found = raw ? null : await lookup(source);
    if (!found && !raw && bake && bakeFirst(source)) {   // shortcut: the first frame waits for this bake (seconds); upgrade by showing a placeholder until it is done
      const m = await bakeInBackground(rec, source, false);
      if (!m.ok) throw bakeError(source, m);
      found = { dir: m.dir, report: m.report };
    }
    let scene;
    if (found) {
      scene = await loadBaked(rec, found);
      rec.report = found.report; rec.state = 'baked'; rec.task = 'streaming';
    } else {
      scene = await readRaw(rec, source);
      rec.state = 'raw'; rec.task = 'reading'; rec.rawBytes = rawTextureBytes(scene);
    }
    const core = new Group(); core.name = nameOrPath; core.add(scene); core.animations = scene.animations;
    const copy = { core, root: core, lod: null };
    if (rec.state === 'baked' && (rec.report.lods?.files?.length ?? 0)) { copy.lod = new LOD(); copy.lod.addLevel(core, 0); copy.root = copy.lod; }
    // the shared rule (Batching.markRepeats): a model repeating a part inside itself draws those as InstancedMeshes; batch: false keeps plain meshes; a LOD copy is never batched
    if (batch !== false && !copy.lod) engine.gfx?.batching?.markRepeats(core);
    copy.root.userData.assetName = nameOrPath;
    rec.copies.add(copy);
    streamer.track(scene);
    if (copy.lod) addLevels(rec, copy).catch(e => rec.problems.push({ code: 'lod-load-failed', msg: e.message }));
    if (!found && !raw && bake) startBake(rec);
    else rec.baking = Promise.resolve();
    return copy.root;
  }

  /** The record whose source file is `file` (path compared case-insensitively: Windows file watchers report their own spelling), or null */
  const recordOf = file => [...records.values()].find(r => r.source.toLowerCase() === resolve(file).toLowerCase()) ?? null;
  /** Source paths of the loaded models that show the external image file `file` */
  const modelsUsingImage = file => [...records.values()].filter(r => imageFilesOf(r.source).has(resolve(file).toLowerCase())).map(r => r.source);

  /**
   * The source file changed (hot reload): two stages. 1) the raw file is parsed and swapped into every live copy now; 2) it is baked in the worker and the baked
   * version swaps in. Copies, wrapper objects and the game's references stay the same. A file that cannot be read keeps the old content on screen and reports
   * asset-load-failed. `force` rebakes even when the source file looks unchanged (an image beside the glb changed).
   * @param {{ force?: boolean, defer?: (fn: Function) => Promise<void>, onStage?: (stage: 'raw' | 'baked') => void }} o
   */
  async function reload(file, { force = false, defer = fn => fn(), onStage = () => {} } = {}) {
    const rec = recordOf(file);
    if (!rec) return false;
    const gen = ++rec.gen;
    const textures = new Set();
    if (bake && bakeFirst(rec.source)) { await startBake(rec, { force, defer, onBaked: () => onStage('baked') }).catch(() => {}); return true; }
    let scene;
    try { scene = await readRaw(rec, rec.source, textures); }
    catch (e) { rec.problems.push({ code: 'reload-failed', msg: e.message }); reportError(engine, e, `reload of ${basename(rec.source)}`); throw e; }
    if (gen !== rec.gen) return false;   // the file changed again while it was read: the newer reload wins
    await defer(() => {
      rec.textures = textures; rec.report = null; rec.baked = null; rec.problems = rec.problems.filter(p => p.code !== 'reload-failed');
      rec.rawBytes = rawTextureBytes(scene); rec.state = 'raw'; rec.task = 'reading';
      replaceInCopies(rec, scene);
    });
    onStage('raw');
    if (bake) await startBake(rec, { force, defer, onBaked: () => onStage('baked') }).catch(() => {});   // startBake reports its own failures in rec.error
    return true;
  }

  /** `copy` is what model() returned: its root leaves the game's hands, the record is dropped with the last copy */
  function release(obj) {
    for (const rec of records.values()) for (const c of rec.copies) if (c.root === obj) {
      rec.copies.delete(c); c.root.removeFromParent(); disposeTree(c.root);
      if (!rec.copies.size) records.delete(rec.source);
      return true;
    }
    return false;
  }

  /** Resolves when every bake has finished and no texture is waiting to be raised (for demos and tests; the game never needs to wait) */
  async function settle() {
    await Promise.all([...records.values()].map(r => r.baking));
    for (const r of records.values()) if (r.state !== 'failed') r.task = 'streaming';
    return streamer;
  }

  function describe() {
    const out = {};
    for (const rec of records.values()) {
      const entries = [...streamer.entries.values()].filter(e => rec.textures.has(e.texture));
      const resident = entries.reduce((s, e) => s + (e.info.levels.slice(e.top).reduce((a, l) => a + l.length, 0)), 0);
      const rep = rec.report;
      out[rec.name] = {
        source: rec.source.split('\\').join('/'), state: rec.state,
        vram: { before: MB(rep?.vram?.before ?? rec.rawBytes), after: rep ? MB(rep.vram.after) : null, resident: rec.state === 'baked' ? MB(resident) : MB(rec.rawBytes) },
        textures: { count: entries.length, topLevels: entries.map(e => `${e.info.levels[e.top].width}x${e.info.levels[e.top].height}/${e.info.levels[0].width}x${e.info.levels[0].height}`).slice(0, 8) },
        did: rep?.did ?? [],
        problems: [...(rep?.problems ?? []), ...rec.problems, ...(rec.error ? [{ code: 'bake-failed', msg: rec.error }] : [])],
        stream: { pending: entries.filter(e => e.pending).length, lowOnly: entries.filter(e => e.want < e.top).length },
        override: rep?.override ?? null,
        bakeMs: rec.bakeMs,
      };
    }
    return out;
  }

  /** One task per asset for engine.loading: reading / baking / streaming until nothing is left */
  function tasks() {
    return [...records.values()].map(rec => {
      const entries = [...streamer.entries.values()].filter(e => rec.textures.has(e.texture));
      const busy = entries.some(e => e.pending || e.want < e.top);
      // 'reading': model() has not returned yet, so nothing of it is in the scene (engine.js holds back the quality pipeline's prepare for it)
      const what = rec.state === 'raw' && rec.task === 'reading' && !rec.copies.size ? 'reading'
        : rec.state === 'raw' && rec.task === 'baking' ? 'baking' : rec.state === 'failed' ? 'failed' : busy ? 'streaming' : 'done';
      return { name: rec.name, what, done: what === 'done' || what === 'failed', failed: what === 'failed' };
    });
  }

  return {
    model, release, reload, recordOf, modelsUsingImage, describe, tasks, settle, streamer,
    /** Per frame, before rendering */
    update(camera, viewH) { if (++vramFrames % VRAM_EVERY === 0) refreshVram(); streamer.update(camera, viewH); },
    /** the video memory numbers the streaming budget comes from (engine.describe().vram) */
    vram: () => ({ ...vram }),
    dispose() { worker?.terminate(); worker = null; },
  };
}
