// engine.assets for 3dog.native: `await engine.assets.model('room')` returns an Object3D at once and keeps it up to date:
//   baked copy in the cache  -> loaded from it (small BC texture levels first, the streamer raises them later);
//   no baked copy            -> the raw file is shown now, a worker thread bakes it, and when done the copies are changed in place (same wrapper object).
// Design: docs/plans/done/2026-12-04-native-asset-import.md section 4. three.js does the loading (GLTFLoader + BakedTextures plugin), LOD switching (THREE.LOD) and
// texture upload; this file only decides what to load, and keeps the records `describe().assets` and `engine.loading` print.
import { cloneModel, freeParts } from '../../../engine/core/base/freeParts.js';
import { Assets } from '../../../engine/core/assets/Assets.js';
import { trackModelMaterial } from '../../../engine/render/terms.js';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { Box3, Cache, DataTexture, Group, LOD, LoadingManager, Texture, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { native } from '../addon.js';
import { lookupShipped, shippedDir } from './bakedIndex.mjs';
import { BakedTextures } from './bakedLoader.js';
import { isLegacy, loadLegacy } from './legacy.js';
import { Streamer, needsLevel, streamBusy } from './stream.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { reportError } from '../../../engine/core/base/errors.js';
import { meshesOf, levelAt, driveLevels, passRays, releaseLod, resetLevels, copyLevelTable,
  levelLayout, cloneLevelPair, unpair } from '../../../engine/core/assets/assetLod.js';
import { authoredLayerMask } from '../../../engine/render/occlusion.js';
import { BATCH_LAYER } from '../../../engine/core/stream/batchGroups.js';
import { createLeaseRegistry } from './lease.js';
import { pairDetail } from '../scene/detail.js';
import { gltfFiles, gltfJson } from '../../../tools/lib/gltf-source.mjs';

// A cold bake inserts a LOD under the delivered group. Both objects can be
// cloned, but only the delivered root owns the original lease.
const cloners = new WeakMap();
let parseId = 0;
const cloneOwned = root => cloners.get(root)?.(root);

class FileRoot extends Group {
  clone(recursive = true) {
    return recursive ? cloneOwned(this) ?? super.clone() : super.clone(false);
  }
}

// Keep Three's level table, hysteresis and clone. A model enlarged by its parent needs
// correspondingly more detail, just as its transformed bounding sphere does for streaming.
export class BakedLOD extends LOD {
  get isBakedLOD() { return true; }
  // Preserve the exact provider pairing for admission and clones. The core
  // ray forwarding table is deliberately private to the picking layer.
  _nativePairs=new WeakMap();
  constructor(engine) {
    super();
    driveLevels(this, engine, true, cloneOwned);
  }
}

const MB = n => `${(n / 1048576).toFixed(1)} MB`;
const VRAM_FLOOR_MB = 256, VRAM_EVERY = 120;   // streaming never gets less than this, whatever the OS says; frames between two reads of the budget

// Same hand-out, removal traversal and shutdown as manifest models. Only file acquisition,
// streaming and reload need a native device.
export class NativeAssets extends Assets {
  /** @internal Manifest levels use the same checks as baked file copies. */
  _levelLayout(root) { return levelLayout(root); }
  constructor(engine, options) {
    super(engine);
    this._fileOptions = options;
    this._report();
    this.engine.describe.add('vram', () => this._files?.vram() ?? null);
  }
  // Setup may acquire geometry before D3D12 starts. Preserve its leases when the device arrives.
  open(options = this._fileOptions) {
    this._files ??= createAssets(this.engine, options);
    this._files.refreshVram();
  }
  async _textureFromBytes(bytes, hdr, task) {
    task.signal.throwIfAborted();
    task.phase('decode');
    let texture;
    if (hdr) {
      const { HDRLoader } = await import('three/addons/loaders/HDRLoader.js');
      const { data, width, height, type, colorSpace, minFilter, magFilter, generateMipmaps, flipY } = new HDRLoader().parse(bytes);
      texture = new DataTexture(data, width, height);
      Object.assign(texture, { type, colorSpace, minFilter, magFilter, generateMipmaps, flipY });
    } else {
      const { data, width, height } = await this.engine.host.decodeImage(new Uint8Array(bytes));
      texture = new Texture({ data, width, height });
    }
    texture.needsUpdate = true;
    return texture;
  }
  async model(name, options) {
    try {
      if (this.entries.has(name) && !options?.raw) return await super.model(name, options);
      if (!this._files && this._fileOptions) this._files = createAssets(this.engine, this._fileOptions);
      if (!this._files) throw codedError('asset-load-failed', 'Model storage is closed');
      const root = await this._files.model(name, options);
      try { return this.handOut(root, name, options); }
      catch (err) { this._giveBack(root); throw err; }
    } catch (err) { this.engine.faults.resourceFailed(err); throw err; }
  }
  _giveBack(obj) {
    super._giveBack(obj);
    this._files?.release(obj, false);   // never detach while traversing a parent
  }
  release(obj) {
    if (typeof obj === 'string') return super.release(obj);
    if (this._files?.release(obj)) { super._giveBack(obj); return true; }
  }
  _holders() { return { ...super._holders(), ...this.describe() }; }
  describe() { return this._files?.describe() ?? {}; }
  tasks() { return this._files?.tasks() ?? []; }
  get workerCount() { return this._files?.workerCount ?? 0; }
  get baking() { return !!this._files?.baking; }
  get streamer() { return this._files?.streamer ?? null; }
  update(camera, height) { this._files?.update(camera, height); }
  async settle() { return this._files?.settle() ?? null; }
  async reload(file, options) { return this._files?.reload(file, options) ?? false; }
  recordOf(file) { return this._files?.recordOf(file) ?? null; }
  modelsUsingImage(file) { return this._files?.modelsUsingImage(file) ?? []; }
  dispose() {
    try { this._files?.dispose(); }
    finally { this._fileOptions = null; this._files = null; super.dispose(); }
  }
}

function createAssets(engine, { root = process.cwd(), cacheDir = join(root, '.threedog/baked'), manifest = {}, bake = true, vramShare = 0.5 } = {}) {
  // A packed game has <root>/baked/index.json: models load from it by key, nothing is baked, and the source glb may not be there (tools/pack.mjs leaves it out)
  const shipped = shippedDir(root);
  if (shipped) { cacheDir = shipped; bake = false; }
  let bakeLib = null;   // bake.mjs pulls in glTF-Transform, sharp and the BC plugin: dev only, loaded on first use (tools/pack.mjs DEV_ONLY leaves it out of a package)
  const lookup = async source => {
    if (shipped) return lookupShipped(source, { outDir: cacheDir, root });
    if (!existsSync(join(cacheDir, 'index.json'))) return null;
    return (bakeLib ??= await import('./bake.mjs')).lookupBaked(source, { outDir: cacheDir, root });
  };
  const records = new Map();   // source path -> record
  // Watchers can change the case of a Windows path. A folded name alone
  // is not an identity on a case-sensitive volume. Confirm only new
  // spellings and keep the original source for dependencies and bake keys.
  const spellings = new Map();
  function recordOf(file) {
    const path = resolve(file);
    const direct = records.get(file) ?? records.get(path);
    if (direct || shipped) return direct ?? null;
    const bucket = spellings.get(path.toLowerCase());
    if (!bucket) return null;
    if (bucket.has(path)) return bucket.get(path);
    let real;
    try { real = realpathSync.native(path); } catch { return null; }
    for (const rec of bucket.values()) {
      try {
        if (realpathSync.native(rec.source) !== real) continue;
        bucket.set(path, rec);
        return rec;
      } catch { /* a removed source cannot prove identity */ }
    }
    return null;
  }
  const owners = new WeakMap();   // handed-out root -> its exact provider record and lease
  let closed = false;
  let worker = null, queue = Promise.resolve(), jobId = 0;
  let activeJob = null;   // one bake at a time, including during shutdown
  // Admit one source (including its dependencies), never each caller of
  // its shared Promise. Explicit reload can supersede a blocked old read;
  // don't hold a slot through publication, a nested LOD or a reload hook.
  const admit = (start, reloadCurrent = null, publish = null) => {
    const budget = engine._runtime?.workBudget;
    if (budget) return budget.model(start, reloadCurrent, publish);
    const result = start();
    return publish ? Promise.resolve(result).then(value => value == null ? value : publish(value)) : result;
  };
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

  const modelPath = file => dirname(file).split('\\').join('/') + '/';
  async function makeLoader(rec, file, stagedTextures = null) {
    decoder ??= createRequire(import.meta.url)('meshoptimizer').MeshoptDecoder;
    await decoder.ready;
    // Native register.js installs file-aware asynchronous fetch. FileLoader joins
    // concurrent URLs globally, so isolate a reload from an older in-flight parse.
    const manager = new LoadingManager();
    const base = modelPath(file), suffix = '?threedogParse=' + ++parseId;
    manager.setURLModifier(u => {
      if (!u.startsWith(base)) return u;
      // Only the URI came from JSON. The OS directory may contain literal % and #.
      const path = decodeURIComponent(u.slice(base.length).split(/[?#]/, 1)[0]);
      return pathToFileURL(base + path).href + suffix;
    });
    manager.onProgress = url => {
      if (!url.endsWith(suffix)) return;
      Cache.remove('file:' + url);
      Cache.remove('image-bitmap:' + url);
    };
    const loader = new GLTFLoader(manager);
    loader.setMeshoptDecoder(decoder);
    loader.register(p => new BakedTextures(p, {
      onTexture: (tex, ktx) => {
        if (stagedTextures) stagedTextures.push({ tex, ktx });
        else { streamer.add(tex, ktx); rec.textures.add(tex); }
      },
    }));
    return loader;
  }
  function commitStagedTextures(rec, stagedTextures, replaceSet = false) {
    if (!stagedTextures?.length) {
      if (replaceSet) rec.textures = new Set();
      return;
    }
    if (replaceSet) rec.textures = new Set();
    for (const { tex, ktx } of stagedTextures) {
      streamer.add(tex, ktx);
      rec.textures.add(tex);
    }
  }
  // An error that already carries an asset-* code (the bake worker sends its code beside the message) keeps it; anything else gets the code of the stage that failed
  const loadError = (file, e) => e.code?.startsWith('asset-') ? e : codedError('asset-load-failed', `${file}: ${e.message}`);
  const bakeError = (source, m) => m.code?.startsWith('asset-') ? Object.assign(new Error(m.error), { code: m.code }) : codedError('asset-bake-failed', `${basename(source)}: ${m.error}`);
  /** Reads and parses a glb/gltf; every failure (file gone, corrupt, texture unreadable) says which file and why */
  const parse = async (loader, file, buf) => {
    try {
      buf ??= await readFile(file);
      const bytes = buf.byteLength === buf.buffer.byteLength ? buf.buffer : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      return await loader.parseAsync(bytes, modelPath(file));
    } catch (e) {
      throw loadError(file, e);
    }
  };
  /** The raw stage of `file`: glb/gltf through GLTFLoader, fbx/obj through three's FBXLoader / OBJLoader (legacy.js: meters and +Y up, what it assumed goes to rec.problems-free `did` of the bake report later) */
  async function readRaw(rec, file, stagedTextures, bytes, inputs) {
    try {
      if (!isLegacy(file)) {
        const gltf = await parse(await makeLoader(rec, file, stagedTextures), file, bytes);
        for (const p of gltfFiles(file, gltf.parser.json)) inputs.add(p.toLowerCase());
        return withClips(gltf);
      }
      const r = await loadLegacy(file, p => inputs.add(p.toLowerCase()));
      rec.problems.push(...r.problems);
      return withClips({ scene: r.object, animations: r.animations });
    } catch (e) { throw loadError(file, e); }
  }
  /** A model whose textures are Basis KTX2 (KHR_texture_basisu) has no raw stage: GLTFLoader would need a KTX2Loader with a GPU to show them, so the bake (which transcodes) comes first */
  const bakeFirst = (source, bytes) => !!bytes && !!gltfJson(source, bytes)?.extensionsUsed?.includes('KHR_texture_basisu');
  const readForBake = source => bake && !isLegacy(source) ? readFile(source).catch(e => { throw loadError(source, e); }) : null;
  // Capture dependencies at load time. A watcher event must not synchronously
  // reread every large model on the render thread.
  const bakedInputs = (source, found) => new Set(found.inputs?.slice(1).map(i => resolve(dirname(source), i.path).toLowerCase()));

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
    core.traverse(o => { if (o.isMesh) for (const m of Array.isArray(o.material) ? o.material : [o.material]) for (const t of Object.values(m ?? {})) {
      if (t?.isTexture && !seen.has(t) && t.image?.width) { seen.add(t); n += Math.round(t.image.width * t.image.height * 4 * 4 / 3); }
    } });
    return n;
  }

  // Automatic baking optimizes a copy already handed to the game. An explicit
  // source reload, by contrast, asks for the new materials. Never adopt a
  // project material, but keep any textures it borrowed from the file alive.
  const BATCH_MASK = (1 << BATCH_LAYER) >>> 0;
  function carryFlags(from, to, old, lease, baking) {
    const a = meshesOf(from), b = meshesOf(to);
    if (a.length !== b.length) return;
    const batching = engine.gfx?.batching;
    a.forEach((m, i) => {
      const t = b[i];
      t.castShadow = m.castShadow; t.receiveShadow = m.receiveShadow; t.visible = m.visible;
      t.renderOrder = m.renderOrder;
      let mask = authoredLayerMask(m);
      if (m.userData?.batched && mask === BATCH_MASK) mask = 1;
      t.layers.mask = mask;
      t.frustumCulled = m.frustumCulled;
      Object.assign(t.userData, m.userData);
      delete t.userData.batched;
      delete t.userData.lodLevel;
      if (!baking) return;
      const baseMat = batching?.baseMaterialOf?.(m) ?? m.material;
      const materials = Array.isArray(baseMat) ? baseMat : [baseMat];
      if (materials.every(mat => old.owned.has(mat))) return;
      t.material = baseMat;
      for (const mat of materials) {
        if (old.owned.has(mat)) retain(lease, mat);
        for (const v of Object.values(mat ?? {})) if (v?.isTexture && old.owned.has(v)) retain(lease, v);
      }
    });
  }

  async function loadBaked(rec, found, stagedTextures = null) {
    const file = join(found.dir, 'model.glb');
    const loader = await makeLoader(rec, file, stagedTextures), gltf = await parse(loader, file);
    return withClips(gltf);
  }
  /** The loaded scene with its clips at three's place for them (Object3D.animations, as core assets.model does): batching reads which parts they move, a mixer plays them */
  function withClips(gltf) { gltf.scene.animations = gltf.animations ?? []; return gltf.scene; }

  /** LOD levels (model.lodN.glb) are read after level 0 is showing; each gets level 0's materials, meshes paired by order, then joins the THREE.LOD */
  async function addLevels(rec, copy) {
    const { dir, report } = rec.baked, lease = copy.lease, source = rec.sourceLease;
    const files = report.lods?.files ?? [];
    if (!files.length || !copy.lod) return;
    // Capture before waiting for reduced files. An edit during loading
    // must not be mistaken for a transform authored in both assets.
    const layout = copy.layout ??= levelLayout(copy.core);
    const full = meshesOf(copy.model);
    const diag = new Box3().setFromObject(copy.model).getSize(new Vector3()).length() || 1;
    for (const [i, file] of files.entries()) {
      if (i < (copy.nextLevel ?? 0)) continue;
      if (!rec.copies.has(copy) || lease !== copy.lease) return;
      if (!rec.levels.has(file)) {
        const loader = new GLTFLoader().setMeshoptDecoder(decoder);
        const previous = i ? rec.levels.get(files[i - 1]) : rec.scene;
        const task = admit(() => rec.sourceLease === source ? parse(loader, join(dir, file)) : null, null, async result => {
          const { scene } = result;
          const prior = await previous;
          if (rec.sourceLease !== source) { drop(rec, acquire(scene, false)); return null; }
          const meshes = meshesOf(scene);
          for (const m of meshes) retain(source, m.geometry);
          // Pair the provider's originals, never a released or edited copy.
          if (prior) pairDetail(meshesOf(prior), meshes);
          return scene;
        });
        rec.levels.set(file, task);
      }
      const template = await rec.levels.get(file);
      if (!template || !rec.copies.has(copy) || lease !== copy.lease) return;
      const level = cloneModel(template), low = meshesOf(level);
      if (low.length !== full.length) continue;
      for (const m of low) retain(lease, m.geometry);
      for (const m of low) m.userData.lodLevel = i + 1;
      const reduced=levelLayout(level);
      copy.lod._nativePairs.set(level,{full,low,source:layout,reduced});
      passRays(level, full, low, layout, reduced);
      copy.lod.addLevel(level, levelAt(diag, i));
      copy.nextLevel = i + 1;
    }
  }

  function queueLevels(rec, copy) {
    if (!copy.lod || !rec.baked) return;
    const lease = copy.lease;
    copy.levelsReady = addLevels(rec, copy).catch(e => {
      if (lease === copy.lease && rec.copies.has(copy) && !rec.problems.some(p => p.msg === e.message))
        rec.problems.push({ code: 'lod-load-failed', msg: e.message });
    });
  }

  function createLOD(core) {
    const lod = new BakedLOD(engine);
    lod.addLevel(core, 0);
    return lod;
  }

  function bakeInBackground(rec, source, force) {
    const job = queue.then(() => new Promise(res => {
      if (closed || records.get(source) !== rec) return res({ ok: false, error: 'asset no longer active' });
      if (!worker) {
        const active = worker = new Worker(new URL('./worker.js', import.meta.url));
        const failure = e => {
          if (worker !== active) return;
          worker = null;
          const job = activeJob;
          activeJob = null;
          job?.resolve({ ok: false, error: e.message, code: e.code });
        };
        active.on('message', m => {
          if (activeJob?.id !== m.id) return;
          const job = activeJob;
          activeJob = null;
          active.unref();
          job.resolve(m);
        });
        active.on('error', failure);
        active.on('exit', code => failure(new Error('Bake worker exited (' + code + ')')));
      }
      const id = ++jobId;
      activeJob = { id, resolve: res };
      rec.task = 'baking';
      worker.ref();
      try { worker.postMessage({ id, file: source, outDir: cacheDir, root, force }); }
      catch (error) { activeJob = null; worker.unref(); throw error; }
    }));
    queue = job.catch(() => {});
    return job;
  }

  // Token-based idempotent lease registry (M2 Step 7 / Task 3).
  // Captures loader ownership before handing the tree to project code; borrowed project materials/textures are never adopted or freed.
  const leases = createLeaseRegistry({
    onRetain: resource => { engine.assets?.shared?.add(resource); },
    onRelease: resource => {
      if (resource.isTexture) {
        streamer.remove(resource);
        for (const rec of records.values()) rec.textures.delete(resource);
      }
      resource.dispose?.();
    },
  });

  // Subscribe to Batching aggregate hold edges (0->1 and 1->0) so geometries, materials, and their owned textures
  // stay alive while any live InstancedMesh batch references them, even after assets.release(lastCopy).
  const batchTokens = new Map();
  const batchEdgeSub = engine.gfx?.batching?.onHoldEdge?.((resource, held) => {
    if (held) {
      if (leases.refCount(resource) <= 0 || batchTokens.has(resource)) return;
      const token = leases.acquireOwner('batching');
      leases.retain(token, resource);
      if (resource.isMaterial) {
        for (const v of Object.values(resource)) {
          if (v?.isTexture && leases.refCount(v) > 0) leases.retain(token, v);
        }
      }
      batchTokens.set(resource, token);
    } else {
      const token = batchTokens.get(resource);
      if (!token) return;
      batchTokens.delete(resource);
      leases.releaseOwner(token);
    }
  }) ?? null;

  function retain(lease, resource) {
    if (!resource || lease.owned.has(resource)) return;
    lease.owned.add(resource);
    leases.retain(lease.token, resource);
  }
  function acquire(scene, placed = true, label = placed ? 'copy' : 'source', borrowed = false) {
    const token = leases.acquireOwner(label);
    const lease = { token, triangles:0, owned: new Set(), skins: new Set(), untrack: placed ? streamer.track(scene) : null };
    scene.traverse(o => {
      if (o.isMesh) lease.triangles+=(o.geometry.index?.count??o.geometry.attributes.position?.count??0)/3;
      if (o.isSkinnedMesh || o.isInstancedMesh || o.isBatchedMesh) lease.skins.add(o);
      if (!borrowed || leases.refCount(o.geometry)) retain(lease, o.geometry);
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        if (!m || lease.owned.has(m)) continue;
        if (!borrowed || leases.refCount(m)) {
          if (o.isMesh) trackModelMaterial(engine, m);
          retain(lease, m);
        }
        for (const t of Object.values(m)) if (t?.isTexture && (!borrowed || leases.refCount(t))) retain(lease, t);
      }
    });
    return lease;
  }
  // Listener failures must not prevent other owners from receiving or releasing their resources.
  function attempt(errors, fn) {
    try { fn(); } catch (err) { errors.push(err); }
  }
  function drop(rec, lease, freeBones = true) {
    if (!lease || lease.dropped) return;
    lease.dropped = true;
    // engine.remove already frees the bones when it walks a detached subtree.
    if (freeBones && lease.skins.size) freeParts([...lease.skins], () => false, { own: o => lease.skins.has(o) });
    lease.untrack?.();
    leases.releaseOwner(lease.token);
    lease.owned.clear();
  }

  // The source never leaves the provider. Clones may be edited or detached.
  // Its lease is retired with the last copy or when a replacement is published.
  function setSource(rec, scene) {
    const old = rec.sourceLease;
    rec.sourceLease = scene ? acquire(scene, false) : null;
    rec.scene = scene;
    rec.levels = new Map();
    if (old) drop(rec, old);
  }

  /** @typedef {(scene: import('three').Object3D, copy: object, index: number) => import('three').Object3D} StageCopy */
  /** @typedef {{ baking?: boolean, stagedTextures?: object[], replaceTextures?: boolean, stageCopy?: StageCopy }} StageOptions */
  /** @typedef {(commit: () => void) => void | Promise<void>} Defer */

  /**
   * Two-phase whole-record atomic replacement:
   * Phase 1 stages the new source lease and every eligible copy's clone + flags + lease without mutating live state.
   * If any copy fails to stage (e.g. second copy failure), every candidate lease is rolled back and all live copies/source remain untouched.
   * Phase 2 commits metadata, swaps live copies synchronously, and retires old leases last.
   * @param rec
   * @param scene
   * @param {StageOptions & { commitMeta?: () => void }} [options]
   */
  function publishAtomic(rec, scene, { baking = false, stagedTextures = null, replaceTextures = false, commitMeta = null, stageCopy = cloneModel } = {}) {
    const previous = rec.scene;
    const full = baking && previous ? meshesOf(previous) : null;
    const nextSourceLease = acquire(scene, false, 'source-candidate');
    const stagedCopies = [];
    try {
      for (const copy of rec.copies) {
        if (baking && copy.raw) continue;
        // Leave a rebuilt or detached project subtree alone. New copies can still use the bake.
        if (full) {
          const parts = meshesOf(copy.model);
          if (copy.model.parent !== copy.core || parts.length !== full.length ||
              parts.some((m, i) => m.geometry !== full[i].geometry)) continue;
        }
        const next = stageCopy(scene, copy, stagedCopies.length);
        const nextLease = acquire(next, false, 'copy-candidate');
        try {
          carryFlags(copy.model, next, copy.lease, nextLease, baking);
        } catch (err) {
          drop(rec, nextLease);
          throw err;
        }
        stagedCopies.push({ copy, next, nextLease, oldLease: copy.lease, slot: copy.core.children.indexOf(copy.model) });
      }
    } catch (err) {
      for (const item of stagedCopies) drop(rec, item.nextLease);
      drop(rec, nextSourceLease);
      throw err;
    }

    // Phase 2: All candidates validated and staged; commit atomically.
    const oldSourceLease = rec.sourceLease;
    commitMeta?.();
    commitStagedTextures(rec, stagedTextures, replaceTextures);
    // Link the final material slots only after their textures exist in the
    // streamer. Otherwise a cold bake stays at the smallest mip until reload.
    for (const { next, nextLease } of stagedCopies) nextLease.untrack = streamer.track(next);
    rec.sourceLease = nextSourceLease;
    rec.scene = scene;
    rec.levels = new Map();

    // Once published, a listener cannot veto installation. Three sends added/removed
    // after changing the tree. Finish every copy before reporting observer failures.
    const errors = [];
    const notify = fn => attempt(errors, fn);
    // Reentrant release() must retire the new lease even for a sibling still waiting its turn.
    for (const { copy, nextLease } of stagedCopies) copy.lease = nextLease;
    for (const { copy, next, slot } of stagedCopies) {
      if (!rec.copies.has(copy)) continue;
      notify(() => engine.gfx?.batching?.refresh(copy.root));
      if (copy.lod) notify(() => resetLevels(copy.lod));
      copy.nextLevel = 0;
      if (!rec.copies.has(copy)) continue;
      notify(() => copy.core.remove(copy.model));
      if (!rec.copies.has(copy)) continue;
      if (copy.lod) {
        for (const lv of copy.lod.levels.splice(1)) {
          unpair(lv.object);
          notify(() => lv.object.removeFromParent());
        }
        copy.layout = null;
        copy.core.visible = true;
      }
      // A cold bake can deliver levels after the game has received the root.
      // Keep the root and the project's own children in place.
      if (!copy.lod && rec.baked && rec.report?.lods?.files?.length) {
        copy.core = new Group();
        copy.lod = createLOD(copy.core);
        notify(() => copy.root.add(copy.lod));
        cloners.set(copy.lod, cloners.get(copy.root));
      }
      copy.model = next;
      notify(() => copy.core.add(next));
      const children = copy.core.children;
      if (slot >= 0 && slot < children.length - 1) children.splice(slot, 0, children.pop());
      copy.root.animations = copy.core.animations = scene.animations;
    }
    for (const { copy } of stagedCopies) {
      if (!rec.copies.has(copy)) continue;
      notify(() => engine.assets.animatorOf(copy.root)?._rebind());
      if (rec.copies.has(copy)) notify(() => engine.assets.restatic(copy.root));
    }
    for (const { oldLease } of stagedCopies) notify(() => drop(rec, oldLease));
    if (oldSourceLease) notify(() => drop(rec, oldSourceLease));
    // new geometry and materials are in the scene (hot reload, baked swap): the quality pipeline's content-dependent parts (GI probes, baked grid) redo theirs.
    notify(() => engine.quality?.contentChanged());
    return errors;
  }

  // A tick-boundary callback may run after another reload, release or shutdown.
  const current = (rec, gen) => records.get(rec.source) === rec && rec.gen === gen;
  /**
   * @param rec
   * @param {number} gen
   * @param scene
   * @param {Defer} defer
   * @param {() => void} commitMeta
   * @param {StageOptions} [options]
   */
  async function publish(rec, gen, scene, defer, commitMeta, { baking = false, stagedTextures = null, replaceTextures = false, stageCopy = cloneModel } = {}) {
    let taken = false, open = true, failedInAtomic = false;
    try {
      if (!current(rec, gen)) return false;
      await defer(() => {
        if (!open || taken || !current(rec, gen)) return;
        for (const copy of rec.copies) {
          const why = engine.assets.animatorOf(copy.root)?._swapProblem(scene);
          if (why) {
            rec.problems.push({ code: 'reload-failed', msg: 'Keeping the previous rig: ' + why });
            rec.task = 'done';
            return;
          }
        }
        try {
          const errors = publishAtomic(rec, scene, { baking, stagedTextures, replaceTextures, commitMeta, stageCopy });
          taken = true;
          for (const error of errors) engine.faults.resourceFailed(error);
        } catch (err) {
          failedInAtomic = true;
          throw err;
        }
      });
      return taken && current(rec, gen);
    } finally {
      open = false;
      if (!taken && !failedInAtomic) {
        drop(rec, acquire(scene, false, 'abandoned-candidate'));
      }
    }
  }

  /** The baked version is ready: every live copy gets it in place. `defer(fn)` runs fn at a moment the caller picks (hot reload: the tick boundary) and resolves after it ran */
  async function swapIn(rec, gen, found, defer = fn => fn(), reloadCurrent = null) {
    const stagedTextures = [];
    const installed = await admit(() => current(rec, gen) ? loadBaked(rec, found, stagedTextures) : null, reloadCurrent,
      baked => publish(rec, gen, baked, defer, () => {
        rec.baked = found;
        rec.inputs = bakedInputs(rec.source, found);
        rec.report = found.report;
        rec.state = 'baked'; rec.task = 'streaming';
        rec.rawBytes ??= rec.report?.vram?.before;
      }, { baking: true, stagedTextures, replaceTextures: false }));
    if (!installed || !current(rec, gen)) return false;
    for (const copy of rec.copies) queueLevels(rec, copy);
    return true;
  }

  /** Bakes `rec` in the worker and swaps the result in when done. A newer reload (rec.gen) makes an older bake's result stale: it is dropped.
   * @param rec
   * @param {{ force?: boolean, defer?: Defer, onBaked?: () => void, reloadCurrent?: () => boolean }} [options]
   */
  function startBake(rec, { force = false, defer, onBaked, reloadCurrent } = {}) {
    const gen = rec.gen, source = rec.source;
    rec.t0 = performance.now(); rec.error = null;
    rec.baking = bakeInBackground(rec, source, force).then(async m => {
      if (!current(rec, gen)) return false;
      rec.bakeMs = Math.round(performance.now() - rec.t0);
      if (!m.ok) { rec.state = 'failed'; rec.task = 'done'; rec.error = m.error; const err = bakeError(source, m); reportError(engine, err, `bake of ${basename(source)}`); return false; }
      const installed = await swapIn(rec, gen, { dir: m.dir, report: m.report, inputs: m.inputs }, defer, reloadCurrent);
      if (installed) onBaked?.();
      return installed && current(rec, gen);
    }).catch(e => { if (!current(rec, gen)) return false; rec.state = 'failed'; rec.task = 'done'; rec.error = e.message; const err = codedError('asset-bake-failed', `${basename(source)}: ${e.message}`); reportError(engine, err, `bake of ${basename(source)}`); return false; });
    return rec.baking;
  }

  async function model(nameOrPath, { raw = false, batch } = {}) {
    if (closed) throw codedError('asset-load-failed', 'assets.model called after disposal');
    const source = resolveSource(nameOrPath);
    let rec = recordOf(source);
    if (!rec) {
      records.set(source, rec = { name: nameOrPath, source, gen: 0, loading: 0, state: 'raw', task: 'reading', copies: new Set(), textures: new Set(), report: null, baked: null, problems: [], reading: null, scene: null, sourceLease: null, t0: performance.now(), bakeMs: null, rawBytes: 0 });
      if (!shipped) {
        const key = resolve(source).toLowerCase();
        if (!spellings.has(key)) spellings.set(key, new Map());
        spellings.get(key).set(resolve(source), rec);
      }
    }
    rec.loading++;
    try { return await loadCopy(rec, nameOrPath, raw, batch); }
    finally { rec.loading--; forgetUnused(rec); }
  }

  function forgetUnused(rec) {
    if (rec.loading || rec.copies.size || records.get(rec.source) !== rec) return;
    records.delete(rec.source);
    if (!shipped) {
      const key = resolve(rec.source).toLowerCase(), bucket = spellings.get(key);
      for (const [path, owner] of bucket) if (owner === rec) bucket.delete(path);
      if (!bucket.size) spellings.delete(key);
    }
    setSource(rec, null);
  }

  async function prepareSource(rec) {
    const { source, gen } = rec;
    let found = await lookup(source);
    const bytes = !found && await readForBake(source);
    if (!found && bakeFirst(source, bytes)) {
      const m = await bakeInBackground(rec, source, false);
      if (!m.ok) throw bakeError(source, m);
      found = { dir: m.dir, report: m.report, inputs: m.inputs };
    }
    if (!current(rec, gen)) return false;
    const stagedTextures = [], inputs = found ? bakedInputs(source, found) : new Set();
    const scene = found ? await loadBaked(rec, found, stagedTextures) : await readRaw(rec, source, stagedTextures, bytes, inputs);
    if (!current(rec, gen) || rec.scene) { drop(rec, acquire(scene, false)); return false; }
    commitStagedTextures(rec, stagedTextures, false);
    setSource(rec, scene);
    rec.inputs = inputs;
    if (found) {
      rec.baked = found;
      rec.report = found.report; rec.state = 'baked'; rec.task = 'streaming';
    } else {
      rec.state = 'raw'; rec.task = 'reading'; rec.rawBytes = rawTextureBytes(scene);
      if (bake) startBake(rec);
    }
    return true;
  }

  async function loadCopy(rec, nameOrPath, raw, batch) {
    const { source } = rec;
    for (;;) {
      if (closed || records.get(source) !== rec) throw codedError('asset-load-failed', 'assets disposed during model load');
      if (raw) {
        // Explicit raw reads bypass the source cache, including during hot reload.
        const gen = rec.gen;
        const inputs = new Set();
        const root = await admit(() => current(rec, gen) ? readRaw(rec, source, null, undefined, inputs) : null, null, candidate => {
          if (!current(rec, gen)) { drop(rec, acquire(candidate, false)); return null; }
          rec.inputs ??= inputs;
          if (!rec.scene) rec.rawBytes = rawTextureBytes(candidate);
          // The generation check and registration share one turn. A
          // watcher can run before the caller resumes after publication.
          return registerCopy(rec, candidate, nameOrPath, raw, batch);
        });
        if (root) return root;
      } else if (rec.scene) {
        return registerCopy(rec, cloneModel(rec.scene), nameOrPath, raw, batch);
      } else {
        const gen = rec.gen;
        rec.reading ??= admit(() => current(rec, gen) && prepareSource(rec)).finally(() => { rec.reading = null; });
        await rec.reading;
      }
    }
  }

  function registerCopy(rec, scene, nameOrPath, raw, batch) {
    const core = new FileRoot(); core.name = nameOrPath; core.add(scene); core.animations = scene.animations;
    const copy = { raw, core, model: scene, root: core, lod: null, lease: acquire(scene) };
    if (raw && copy.lease.triangles>=1000)
      engine.quality?.limit?.('explicit raw models bypass baked LOD and compression. See profiler.optimizations.rawModels');
    if (!raw && rec.state === 'baked' && (rec.report.lods?.files?.length ?? 0)) { copy.root = copy.lod = createLOD(core); }
    // the shared rule (Batching.markRepeats): a model repeating a part inside itself draws those as InstancedMeshes; batch: false keeps plain meshes; a LOD copy is never batched
    if (!engine.host?.nativeFrames && batch !== false && !copy.lod) engine.gfx?.batching?.markRepeats(core);
    copy.root.animations = scene.animations;
    copy.root.userData.assetName = nameOrPath;
    return register(rec, copy);
  }

  function register(rec, copy) {
    rec.copies.add(copy);
    owners.set(copy.root, { rec, copy });
    const clone = root => duplicate(rec, copy, root);
    cloners.set(copy.root, clone);
    if (copy.lod) cloners.set(copy.lod, clone);
    queueLevels(rec, copy);
    return copy.root;
  }

  // Reproduce the live wrapper, not a new load of the file. Project edits are
  // borrowed; only objects already in the provider registry may gain a lease.
  function duplicate(rec, source, root) {
    releaseLod(source.lod);
    const model = cloneModel(source.model);
    const core = (source.lod ? new Group() : new FileRoot()).copy(source.core, false);
    for (const child of source.core.children) core.add(child === source.model ? model : child.clone());
    const copy = { raw: source.raw, core, model, root: core, lod: null, nextLevel: source.nextLevel };
    if (source.lod) {
      const original = source.lod, lod = copy.lod = new BakedLOD(engine);
      copy.layout = source.layout;
      const full = meshesOf(model), children = new Set();
      copyLevelTable(original, lod, object => {
        children.add(object);
        if (object === source.core) return core;
        const level = cloneModel(object);
        cloneLevelPair(level, full, object);
        const pair=original._nativePairs.get(object);
        if (pair) lod._nativePairs.set(level,{...pair,full,low:meshesOf(level)});
        return level;
      });
      for (const child of original.children) if (!children.has(child)) lod.add(child.clone());
      copy.root = lod;
      if (root !== original) {
        copy.root = new FileRoot().copy(root, false);
        for (const child of root.children) copy.root.add(child === original ? lod : child.clone());
      }
    }
    copy.lease = acquire(model, true, 'copy', true);
    for (const level of copy.lod?.levels.slice(1) ?? []) {
      for (const mesh of meshesOf(level.object)) if (leases.refCount(mesh.geometry)) retain(copy.lease, mesh.geometry);
    }
    return register(rec, copy);
  }

  /** Source models referencing an external image, buffer or material library. */
  const modelsUsingImage = file => {
    const path = resolve(file).toLowerCase();
    return [...records.values()].filter(r => r.inputs?.has(path)).map(r => r.source);
  };

  /**
   * The source file changed (hot reload): two stages. 1) the raw file is parsed and swapped into every live copy now; 2) it is baked in the worker and the baked
   * version swaps in. Copies, wrapper objects and the game's references stay the same. A file that cannot be read keeps the old content on screen and reports
   * asset-load-failed. `force` rebakes even when the source file looks unchanged (an image beside the glb changed).
   * @param {string} file
   * @param {{ force?: boolean, defer?: Defer, onStage?: (stage: 'raw' | 'baked') => void, _stageCopy?: StageCopy }} [options]
   */
  async function reload(file, { force = false, defer = fn => fn(), onStage = () => {}, _stageCopy = cloneModel } = {}) {
    const rec = recordOf(file);
    if (!rec) return false;
    const gen = ++rec.gen;
    const stagedTextures = [], inputs = new Set();
    const reloadCurrent = () => current(rec, gen);
    const bakeOptions = { force, defer, reloadCurrent, onBaked: () => onStage('baked') };
    let publishing = false;
    const install = scene => {
      publishing = true;
      return publish(rec, gen, scene, defer, () => {
        rec.inputs = inputs;
        rec.report = null; rec.baked = null; rec.problems = rec.problems.filter(p => p.code !== 'reload-failed');
        rec.rawBytes = rawTextureBytes(scene); rec.state = 'raw'; rec.task = 'reading';
      }, { baking: false, stagedTextures, replaceTextures: true, stageCopy: _stageCopy });
    };
    try {
      // Release the source slot before the bake worker, its own loadBaked
      // admission or a deferred swap. A queued old generation does no I/O.
      let needsBake = false;
      const installed = await admit(async () => {
        const bytes = await readForBake(rec.source);
        if (!reloadCurrent()) return null;
        needsBake = bakeFirst(rec.source, bytes);
        return needsBake ? null : readRaw(rec, rec.source, stagedTextures, bytes, inputs);
      }, reloadCurrent, install);
      if (!installed) return needsBake && reloadCurrent() ? await startBake(rec, bakeOptions) : false;
    } catch (e) {
      if (publishing) throw e;
      if (!current(rec, gen)) return false;
      rec.problems.push({ code: 'reload-failed', msg: e.message }); reportError(engine, e, `reload of ${basename(rec.source)}`); throw e;
    }
    if (!reloadCurrent()) return false;
    onStage('raw');
    if (bake && reloadCurrent()) await startBake(rec, bakeOptions).catch(() => {});   // startBake reports its own failures in rec.error
    return true;
  }

  /** `copy` is what model() returned: its root leaves the game's hands, the record is dropped with the last copy */
  function release(obj, detach = true) {
    const owner = owners.get(obj);
    if (!owner) return false;
    const { rec, copy } = owner;
    owners.delete(obj);
    cloners.delete(obj);
    if (copy.lod) cloners.delete(copy.lod);
    rec.copies.delete(copy);
    releaseLod(copy.lod);
    if (copy.lod) for (const { object } of copy.lod.levels.slice(1)) unpair(object);
    engine.assets.removeStatic(obj);
    if (detach) obj.removeFromParent();
    drop(rec, copy.lease, detach || closed);
    forgetUnused(rec);
    return true;
  }

  /** Resolves when every bake has finished and no texture is waiting to be raised (for demos and tests; the game never needs to wait) */
  async function settle() {
    await Promise.all([...records.values()].map(async r => {
      await r.reading;
      await r.baking;
      await Promise.all([...r.copies].map(copy => copy.levelsReady));
    }));
    for (const r of records.values()) if (r.state !== 'failed') r.task = 'streaming';
    return streamer;
  }

  function describe() {
    const out = {};
    for (const rec of records.values()) {
      const entries = Array.from(rec.textures, t => streamer.entries.get(t)).filter(Boolean);
      const resident = entries.reduce((s, e) => s + (e.info.levels.slice(e.top).reduce((a, l) => a + l.length, 0)), 0);
      const rep = rec.report;
      out[rec.name] = {
        provider: 'native', copies: rec.copies.size,
        rawCopies: Array.from(rec.copies).filter(copy=>copy.raw).length,
        lodCopies: Array.from(rec.copies).filter(copy=>copy.lod?.levels.length>1).length,
        source: rec.source.split('\\').join('/'), state: rec.state,
        vram: { before: MB(rep?.vram?.before ?? rec.rawBytes), after: rep ? MB(rep.vram.after) : null, resident: rec.state === 'baked' ? MB(resident) : MB(rec.rawBytes) },
        textures: { count: entries.length, topLevels: entries.map(e => `${e.info.levels[e.top].width}x${e.info.levels[e.top].height}/${e.info.levels[0].width}x${e.info.levels[0].height}`).slice(0, 8) },
        did: rep?.did ?? [],
        problems: [...(rep?.problems ?? []), ...rec.problems,
          ...entries.filter(e => e.failed).map(e => ({ code: 'asset-load-failed', msg: e.failed })), ...(rec.error ? [{ code: 'bake-failed', msg: rec.error }] : [])],
        stream: { pending: entries.filter(e => e.pending).length, lowOnly: entries.filter(needsLevel).length, limited: entries.filter(e => e.limited).length },
        override: rep?.override ?? null,
        bakeMs: rec.bakeMs,
      };
    }
    return out;
  }

  /** One task per asset for engine.loading: reading / baking / streaming until nothing is left */
  function tasks() {
    return [...records.values()].map(rec => {
      const entries = Array.from(rec.textures, t => streamer.entries.get(t)).filter(Boolean);
      const busy = entries.some(streamBusy);
      // 'reading': model() has not returned yet, so nothing of it is in the scene (engine.js holds back the quality pipeline's prepare for it)
      const what = rec.state === 'raw' && rec.task === 'reading' && !rec.copies.size ? 'reading'
        : rec.state === 'raw' && rec.task === 'baking' ? 'baking' : rec.state === 'failed' ? 'failed' : busy ? 'streaming' : 'done';
      return { name: rec.name, what, done: what === 'done' || what === 'failed', failed: what === 'failed' };
    });
  }

  return {
    get workerCount() { return Number(!!worker); },
    get baking() { return activeJob !== null; },
    model, release, reload, recordOf, modelsUsingImage, describe, tasks, settle, streamer, refreshVram,
    /** Per frame, before rendering */
    update(camera, viewH) { if (++vramFrames % VRAM_EVERY === 0) refreshVram(); streamer.update(camera, viewH, engine._runtime?.workBudget); },
    /** the video memory numbers the streaming budget comes from (engine.describe().vram) */
    vram: () => ({ ...vram }),
    dispose() {
      closed = true;
      const errors = [];
      attempt(errors, () => batchEdgeSub?.remove?.());
      for (const tok of batchTokens.values()) attempt(errors, () => leases.releaseOwner(tok));
      batchTokens.clear();
      worker?.terminate(); worker = null;
      activeJob?.resolve({ ok: false, error: 'assets disposed' });
      activeJob = null;
      streamer.ready.length = 0;
      for (const rec of records.values()) {
        rec.gen++;
        for (const copy of [...rec.copies]) attempt(errors, () => release(copy.root, false));
        if (rec.sourceLease) attempt(errors, () => setSource(rec, null));
      }
      records.clear();
      spellings.clear();
      for (const error of errors) engine.faults.resourceFailed(error);
    },
  };
}
