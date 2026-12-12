// Mid-distance layer of world models (world.define(kind, { present: { standIn } })): between the full model and nothing, a cheap stand-in (a capsule,
// a low mesh, a card) out to a picture radius, so a thing seen across open ground exists on screen while only its record is simulated (far, cheap).
// Three tiers per record, each with one owner:
//   full model   built by views.js within the presenter's radius of the stream sources (near simulation needs it: an NPC's mover moves it)
//   stand-in     this file: within standIn.radius of the nearest render camera, where the full model is missing or fading out
//   nothing      beyond standIn.radius
// Which tier is drawn goes by viewDistance from the render cameras (core/assets/assetLod.js, the engine's one "how far it looks" measure), never by the
// player or a stream source: a zoom lens brings stand-ins in from farther, a wide one pushes them out. The full model switches to the stand-in at the
// presenter's radius (as the camera sees it), so a full model the stream keeps but the camera sees far off is drawn as the stand-in.
// Split screen: every view draws the same scene, so a record takes the tier of the camera that sees it nearest (assetLod viewSet / nearestView, as terrain
// chunks do; an orthographic view counts only when no view is perspective): no player's view loses a full model standing next to it. The dither measures from that same camera (one Vector3 per record), so in that
// view the fade is exact and the other views see the level it chose.
// Fades: the shared distance dither of render/fx/lodFade.tsl.js (vegetation's levels use the same), on both edges: full ↔ stand-in across a band at the
// full radius, stand-in ↔ nothing across a band at the picture radius. It follows distance only (no timer), so it is the same at 30 and 144 fps, and a
// thing walking in from the edge starts with every pixel discarded. Hysteresis (HYSTERESIS) only decides when a level is built / hidden on the CPU, so a
// camera resting on a band edge does not build and tear down every frame.
// The dither goes into copies of the materials, never the materials themselves (as vegetation copies a game material, modules/vegetation/draw.js): an NPC's
// capsule material is the one the player and every other character share, a loaded model's is the asset cache's. One patched copy per source material
// (clones: WeakMap source → copy), so every stand-in of one look still shares one program; a mesh gets its own material back when its level is torn down.
// Two forms of standIn: { build, update?, dispose?, radius? } draws what the game builds (a capsule for an NPC; any positionFrom), and { model: rec => name | null,
// radius?, place? } draws the far level of a named model (assetLod.farParts at the table's `near`), only for records that stay where they are (positionFrom 'record').
// place(rec, out) says where the full model stands (content's props: models.js placementOf, the ground snap included); without it the record's position, rot and scale. A model
// form switches at `near` (engine.stream.standIns.near) instead of at the presenter's distance, and yields as soon as something claims the member table
// (engine.stream.standIns.claim: a module that draws all far versions of a cell as one): then no single stand-in is drawn for it, the claimant draws them.
// Every record of a model form is one member of that table (sync below: written when the record is indexed, moved or set; resident is 'absent' while its show says
// no or it is in another zone), claimed or not: the table is the one place that says where the far versions stand, and the single drawer below reads its matrix.
// Picture only: nothing here is saved, read by gameplay or simulated; a load just finds the records again.
import * as THREE from 'three/webgpu';
import { reportError } from '../../core/base/errors.js';
import { rotOf, scaleOf } from '../../core/base/math.js';
import { NEAR_HYSTERESIS } from '../../core/stream/standInTable.js';
import { DEV, warnOnce } from '../../core/base/validate.js';
import { codedError } from '../../core/base/errorHints.js';
import { engineOwned } from '../../core/scene/things.js';
import { viewDistance, viewSet, nearestView } from '../../core/assets/assetLod.js';
import { lodPatch } from '../../render/fx/lodFade.tsl.js';
import { patchMaterial, cloneMaterial } from '../../render/patches.js';
import { holdFar, releaseFar } from '../../render/occlusion.js';

const HYSTERESIS = NEAR_HYSTERESIS;   // share of a distance: a level goes away that much past where it came, so a resting camera does not flicker it (one value for every stand-in switch)
const BAND = 0.15;        // share of a switch distance the dither crossfade spans (9 m at a 60 m full radius): wide enough to read as a fade, narrow enough to stay cheap
const RESCAN = 0.5;       // seconds between walks of the cell index for records entering the picture radius; records already listed are checked every frame
const OPTS = ['build', 'update', 'dispose', 'radius', 'model', 'place'];
const MODEL_OPTS = ['model', 'radius', 'place'];   // what a model form takes: the far level is drawn from the asset, nothing of the game's own runs for it
const MANY = 256;         // stand-ins drawn at once from which a hint says each is its own draw call (about what a mid-range GPU draws in a millisecond)
const BOX_MARGIN = 0.1;   // share of an orthographic view box added on each side when asking whether a record is in it: a stand-in standing just outside still shows its top
const _p = new THREE.Vector3(), _s = new THREE.Vector3(), _corner = new THREE.Vector3(), _local = new THREE.Vector3(), _q = new THREE.Quaternion(), _e = new THREE.Euler();

/** @internal */
export class StandIns {
  /** @param {import('./views.js').Views} v */
  constructor(v) {
    this.v = v; this.w = v.w;
    this.map = new Map();      // id → { obj, p, lod: Vector3, cam: Vector3, mats: Map<Mesh, material it had> }: built stand-ins
    this.full = new Map();     // id → { shown, lod: Vector3, cam: Vector3, mats, away: Set<Object3D> | null (what this layer holds on the batch layer) }: tier state of full models whose presenter has a standIn
    this.cand = new Set();     // ids within reach at the last scan (plus the built ones): the per-frame list
    this.wait = 0;             // seconds to the next scan
    this.scanMs = 0;           // duration of the last scan (describe)
    this.views = [];           // per frame, one per render camera (assetLod viewSet): { cam, s: lensScale, at: world position, inv: orthographic only }
    this.clones = new WeakMap();   // source material → its patched copy (see the header)
    this.copies = new Set();       // every copy made, freed by clear()
    this.failed = new WeakSet();   // presenters whose stand-in build failed: reported once, not asked again (see stand)
    this.members = new Map();      // id → { handle (table), p, name, absent, x, y, z }: the table members this layer wrote for model-form records
    this._p = new THREE.Vector3();
  }
  get table() { return this.w.engine.stream.standIns; }

  /** Check a presenter's standIn option when it is registered */
  static read(kind, s, positionFrom = 'record') {
    if (s == null) return;
    const at = `world.define('${kind}', { present: { standIn } })`;
    if (s.model !== undefined && s.build !== undefined) throw codedError('world-present', `${at}: write build (what the game draws) or model (the far level of a named model), not both`);
    for (const k in s) if (!OPTS.includes(k)) throw codedError('world-present', `${at}: unknown key '${k}' (known: ${OPTS.join(', ')})`);
    if (s.model === undefined) {
      if (typeof s.build !== 'function') throw codedError('world-present', `${at} needs build: rec => three.js object (a cheap mid-distance stand-in), or model: rec => model name`);
      return;
    }
    if (typeof s.model !== 'function') throw codedError('world-present', `${at}: model is rec => name of a model (or null for none), got ${JSON.stringify(s.model)}`);
    if (s.place !== undefined && typeof s.place !== 'function') throw codedError('world-present', `${at}: place is (rec, out Matrix4) => Matrix4 (where the full model stands), got ${JSON.stringify(s.place)}`);
    for (const k in s) if (!MODEL_OPTS.includes(k)) throw codedError('world-present', `${at}: '${k}' belongs to the build form; a model form takes only ${MODEL_OPTS.join(', ')}`);
    // a model that walks would need its far version moved (and its cell merged again) every step: such a kind keeps standIn: { build } and is drawn one by one
    if (positionFrom !== 'record') throw codedError('world-present', `${at}: a model form needs positionFrom 'record' (the model stays where the record is); a model that moves itself uses standIn: { build }`);
  }
  /**
   * Picture radius of presenter p in viewDistance metres: standIn.radius (number or function, default none), and never past the far plane, which clips real
   * metres (far × the lens factor in viewDistance terms), so by default stand-ins reach as far as the picture does. The fade band is centred on the radius,
   * so the cap puts its outer edge (radius × (1 + BAND / 2)) on the far plane: the fade ends where the far plane would cut, instead of being cut mid-fade.
   * view: an entry of this.views
   */
  radius(p, view) {
    const r = p.standIn.radius, own = typeof r === 'function' ? r() : r ?? Infinity, far = view.cam.far, s = view.s;
    return Math.min(own, (s ? far * s : far) / (1 + BAND / 2));
  }

  frame(dt) {
    const V = this.v, W = this.w;
    let any = false;
    for (const p of V.presenters.values()) if (p.standIn) { any = true; break; }
    if (!any && !this.map.size && !this.full.size) return;
    for (const v of viewSet(W.engine.cameras.renderCameras(), this.views)) if (v.s === null) (v.inv ??= new THREE.Matrix4()).copy(v.cam.matrixWorld).invert();   // orthographic: inBox reads points in the camera's own space
    if ((this.wait -= dt) <= 0) { this.wait = RESCAN; this.scan(); }
    for (const [id, v] of V.map) if (v.obj && v.p.standIn) this.visit(id, v.p, v.obj, dt);
    for (const id of this.cand) {
      const v = V.map.get(id);
      if (v?.obj && v.p.standIn) continue;   // visited above with its full model
      const rec = W.records.get(id), p = rec && V.presenters.get(rec.kind);
      if (p?.standIn) this.visit(id, p, null, dt); else { this.unstand(id); this.cand.delete(id); }
    }
  }
  /** List the records of standIn presenters within reach of any render camera (real metres: the picture radius over the lens factor, capped by the far plane) */
  scan() {
    const t0 = performance.now();   // measure
    this.walk();
    this.scanMs = performance.now() - t0;   // measure
  }
  /** One walk of the cell index (scan() times it for describe) */
  walk() {
    const V = this.v, W = this.w, add = rec => { if (V.presenters.get(rec.kind)?.standIn) this.cand.add(rec.id); };
    this.cand = new Set(this.map.keys());
    for (const view of this.views) {
      let reach = 0;
      for (const p of V.presenters.values()) if (p.standIn) reach = Math.max(reach, this.radius(p, view) * (1 + BAND / 2) * (1 + HYSTERESIS));
      if (!reach) continue;   // this view reaches nothing (a stand-in radius of 0 for its lens): the other views still scan
      // walks every record in the square around each camera, props included, twice a second: measured at 0.17 ms median for 5000 records in reach, so no per-kind index (describe().perf.standInScanMs shows the live cost)
      if (view.s !== null) { W._cells.forEach({ x: view.at.x, z: view.at.z }, Math.min(reach / view.s, view.cam.far), add); continue; }
      // orthographic: every point looks the same size, so the picture radius says nothing about where; what is drawn is the view box, which an isometric
      // camera standing far back puts far from itself. Walk the square around the box's ground footprint and keep what is in the box
      const c = view.cam, z = c.zoom, x0 = c.left / z, x1 = c.right / z, y0 = c.bottom / z, y1 = c.top / z;
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
      for (const lx of [x0, x1]) for (const ly of [y0, y1]) for (const lz of [-c.near, -c.far]) {
        _corner.set(lx, ly, lz).applyMatrix4(c.matrixWorld);
        minX = Math.min(minX, _corner.x); maxX = Math.max(maxX, _corner.x); minZ = Math.min(minZ, _corner.z); maxZ = Math.max(maxZ, _corner.z);
      }
      W._cells.forEach({ x: (minX + maxX) / 2, z: (minZ + maxZ) / 2 }, Math.max(maxX - minX, maxZ - minZ) / 2, rec => { if (this.inBox(view, rec.position)) add(rec); });
    }
  }
  /** Whether a world point is inside an orthographic camera's view box (grown by BOX_MARGIN on each side) */
  inBox(view, pt) {
    const c = view.cam, z = c.zoom, m = BOX_MARGIN * Math.max(c.right - c.left, c.top - c.bottom) / z;
    _local.set(pt.x, pt.y, pt.z).applyMatrix4(view.inv);
    return _local.x >= c.left / z - m && _local.x <= c.right / z + m && _local.y >= c.bottom / z - m && _local.y <= c.top / z + m && -_local.z >= c.near - m && -_local.z <= c.far + m;
  }
  /** Decide the tiers of one record from its viewDistance and set both levels' dither */
  visit(id, p, full, dt) {
    const W = this.w, rec = W.records.get(id);
    if (!rec || !W.inZone(rec) || p.show && !p.show(rec)) { this.unstand(id); return; }
    if (p.standIn.model && this.table.claimed) { this.unstand(id); if (full) this.fullGone(id, full); return; }   // the claimant draws it (see the header)
    const { view, vd } = nearestView(this.views, this._p.set(rec.position.x, rec.position.y, rec.position.z)), s = view.s;
    const D = p.standIn.model ? this.table.near : this.v.distance(p), bD = D * BAND, R = this.radius(p, view), bR = R * BAND, had = this.map.get(id);
    let inner = false;
    if (full) {
      let f = this.full.get(id);
      if (!f) this.full.set(id, f = { shown: true, lod: new THREE.Vector3(), cam: new THREE.Vector3(), mats: new Map(), away: null });
      f.shown = vd < (D + bD / 2) * (f.shown ? 1 + HYSTERESIS : 1);
      this.hide(f, full, !f.shown);
      f.cam.copy(view.at);
      this.fade(full, this.params(f.lod, D, bD, 0, view), f.cam, f.mats);
      inner = f.shown;
    }
    const h = had ? 1 + HYSTERESIS : 1;
    // orthographic: the same viewDistance everywhere, so the view box decides where (a stand-in that left the box goes, as a perspective one past its radius does)
    const want = vd < (R + bR / 2) * h && (!inner || vd > (D - bD / 2) / h) && (s !== null || inner || this.inBox(view, rec.position));
    if (!want) { if (had) this.unstand(id); return; }
    const e = had ?? this.stand(rec, p);
    if (!e) return;
    if (!p.standIn.model) e.obj.position.set(rec.position.x, rec.position.y, rec.position.z);   // a model form stands where its matrix puts it
    // the near edge only matters while a full model is there to trade pixels with; otherwise the stand-in is whole down to the camera
    if (inner && vd < (D + R) / 2) this.params(e.lod, D, bD, 1, view); else this.params(e.lod, R, bR, 0, view);
    e.cam.copy(view.at);
    this.fade(e.obj, e.lod, e.cam, e.mats);
    p.standIn.update?.(rec, e.obj, dt);
  }
  /**
   * Dither parameters in real metres from the camera (the shader measures plain distance; thresholds are viewDistance metres, so divided by the lens factor).
   * Orthographic: no distance in the picture, so a hard choice by the view box against the switch. The shader keeps level 0 nearer than the center and level 1
   * farther, so a center out of reach (1e9) keeps level 0 and drops level 1, a center at 0 the other way round: the same center for both levels, which
   * makes them complementary (exactly one is drawn at every zoom)
   */
  params(v, at, band, level, view) {
    const s = view.s;
    if (s === null) return v.set(viewDistance(view.cam, this._p) < at ? 1e9 : 0, 0, level);
    return v.set(at / s, band / s, level);
  }
  /**
   * Point every mesh of obj at its dither parameters and the record's camera position, drawing through the patched copy of its material. Every frame, so a
   * part added meanwhile or a material the game (or the characters module's capsule swap) put on since is copied too; mats remembers what each mesh had
   */
  fade(obj, lod, cam, mats) {
    obj.traverse(m => {
      if (!m.isMesh) return;
      m.userData.lod = lod; m.userData.lodCamera = cam;
      if (this.ours(m.material)) return;
      mats.set(m, m.material);
      m.material = Array.isArray(m.material) ? m.material.map(x => this.copy(x)) : this.copy(m.material);
    });
  }
  /** Whether a mesh's material (or every entry of its array) is one of the patched copies */
  ours(mat) { return Array.isArray(mat) ? mat.every(x => !x || this.copies.has(x)) : !mat || this.copies.has(mat); }
  /** The patched copy of a source material, made once (strict: false: a game material may already carry patches, cloneMaterial keeps them) */
  copy(src) {
    if (!src || this.copies.has(src)) return src;
    let c = this.clones.get(src);
    if (!c) { c = patchMaterial(cloneMaterial(src), [lodPatch()], { strict: false }); this.clones.set(src, c); this.copies.add(c); }
    return c;
  }
  /** Give each mesh the material it had, unless something else replaced the copy since (that write stands) */
  restore(mats) {
    for (const [m, had] of mats) if (this.ours(m.material)) m.material = had;
    mats.clear();
  }
  /**
   * Hide a full model past its band the way assets.lod hides a far full model: on the batch layer (not drawn, no shadow, engine.rays still hit it), visible untouched
   * because the character and the game own visible. Layers are per object, hence the walk; it runs every hidden frame so a part added meanwhile goes too
   */
  hide(f, obj, on) {
    if (on) {
      f.away ??= new Set();
      obj.traverse(o => { if (!f.away.has(o)) { f.away.add(o); holdFar(o, f); } });
    } else if (f.away) {
      for (const o of f.away) releaseFar(o, f);
      f.away = null;
    }
  }
  /**
   * Build one stand-in (sync: it is meant to be cheap). A build that throws or returns no three.js object (a Promise, null) is reported once and its presenter
   * is not asked again: records of that kind simply have none, instead of a build and a report every frame for every record in reach. Registering the kind
   * again (a fixed build) makes a new presenter, which is tried afresh
   */
  stand(rec, p) {
    if (this.failed.has(p)) return null;
    if (p.standIn.model) return this.standModel(rec, p);
    const where = `standIn build of world.define('${rec.kind}', { present })`;
    let obj;
    try { obj = p.standIn.build(rec); } catch (err) { this.failed.add(p); reportError(this.w.engine, err, where, { soft: true }); return null; }
    if (!obj?.isObject3D) {
      this.failed.add(p);
      const got = typeof obj?.then === 'function' ? 'a Promise (build is sync: load the model first, then build copies of it)' : String(obj);
      reportError(this.w.engine, codedError('world-present', `${where} must return a three.js object, got ${got}`), where, { soft: true });
      return null;
    }
    const e = { obj, p, rec, lod: new THREE.Vector3(), cam: new THREE.Vector3(), mats: new Map() };   // rec: what dispose gets when the record is already gone (a load or rollback pruned it)
    this.map.set(rec.id, e); this.cand.add(rec.id);
    if (DEV && this.map.size === MANY) warnOnce(`world stand-ins: ${MANY} drawn at once, one draw call each (describe().world.standIns). A shorter standIn.radius brings the count down; compare describe().perf`);
    this.w.engine.scene.add(engineOwned('world', obj));
    return e;
  }
  /**
   * Model form: an empty group in the scene at once (so the record is drawn from the next frame on as soon as the level has loaded), filled when
   * assets.farParts(name, near, scale) answers; its lease is given back with the entry. A record whose model() says null has none (no entry, asked again at the next scan);
   * a load that fails is reported once per presenter, like a build that throws
   */
  standModel(rec, p) {
    const where = `standIn model of world.define('${rec.kind}', { present })`;
    let name;
    try { name = p.standIn.model(rec); } catch (err) { this.failed.add(p); reportError(this.w.engine, err, where, { soft: true }); return null; }
    if (name == null) return null;
    const group = new THREE.Group(), e = { obj: group, p, lod: new THREE.Vector3(), cam: new THREE.Vector3(), mats: new Map(), far: null, gone: false };
    const mem = this.members.get(rec.id)?.handle.member, sc = new THREE.Vector3();
    if (mem) group.matrix.copy(this.table.placeOf(mem)); else group.matrix.compose(_p.set(rec.position.x, rec.position.y, rec.position.z), _q.setFromEuler(_e.set(...rotOf(rec))), sc.set(...scaleOf(rec)));
    group.matrixAutoUpdate = false;   // placed by the member's matrix (the same one a merging drawer reads), not by position / rot / scale
    sc.setFromMatrixScale(group.matrix);
    this.map.set(rec.id, e); this.cand.add(rec.id);
    this.w.engine.scene.add(engineOwned('world', group));
    this.w.engine.assets.farParts(name, this.table.near, sc.x).then(far => {
      if (e.gone) { far.release(); return; }
      e.far = far;
      for (const part of far.parts) {
        const m = new THREE.Mesh(part.geometry, part.material);
        m.matrixAutoUpdate = false; m.matrix.copy(part.matrix);
        group.add(m);
      }
    }, err => { this.failed.add(p); reportError(this.w.engine, err, where, { soft: true }); });
    return e;
  }
  /**
   * Keep the table member of one record true (called wherever a record is indexed or set): a record whose presenter has a model-form standIn is one member,
   * standing where place() says, resident 'absent' while show says no or it is in another zone; any other record has none. A moved record, a changed model name
   * or a changed absent state tells the table, which marks the cell for its drawer to merge again. force: a set() may have changed rot, scale or model
   */
  sync(rec, force = false) {
    const p = this.v.presenters.get(rec.kind), had = this.members.get(rec.id);
    if (!p?.standIn?.model || this.failed.has(p)) { if (had) this.unmember(rec.id); return; }
    let name;
    try { name = p.standIn.model(rec); } catch (err) { this.failed.add(p); reportError(this.w.engine, err, `standIn model of world.define('${rec.kind}', { present })`, { soft: true }); if (had) this.unmember(rec.id); return; }
    if (had && (had.p !== p || had.name !== name)) this.unmember(rec.id);
    if (typeof name !== 'string') return;   // none (null), or not a named model (a prop whose model is not a name has no far version)
    const { x, y, z } = rec.position, absent = !this.w.inZone(rec) || !!p.show && !p.show(rec);
    let m = this.members.get(rec.id);
    if (!m) {
      const id = rec.id, W = this.w, V = this.v, place = out => this.place(W.records.get(id) ?? rec, p, out);
      const handle = this.table.add({
        model: name, matrix: place(new THREE.Matrix4()), place,
        resident: () => { const r = W.records.get(id); return !r || !W.inZone(r) || p.show && !p.show(r) ? 'absent' : V.map.get(id)?.obj ? 'built' : 'pending'; },
        object: () => V.map.get(id)?.obj ?? null,
      });
      this.members.set(id, m = { handle, p, name, absent, x, y, z });
      return;
    }
    const moved = x !== m.x || y !== m.y || z !== m.z;
    if (moved || force) { m.x = x; m.y = y; m.z = z; m.handle.move(this.place(rec, p, new THREE.Matrix4())); }
    if (absent !== m.absent) { m.absent = absent; m.handle.changed(); }
  }
  /** Where the full model of rec stands: the standIn's place(), else the record's own position, rot and scale */
  place(rec, p, out) {
    const f = p.standIn.place;
    return f ? f(rec, out) : out.compose(_p.set(rec.position.x, rec.position.y, rec.position.z), _q.setFromEuler(_e.set(...rotOf(rec))), _s.set(...scaleOf(rec)));
  }
  unmember(id) { const m = this.members.get(id); if (!m) return; this.members.delete(id); m.handle.remove(); }
  /** A zone change or a presenter's show now answering otherwise for many records: every member says whether it is absent now */
  resync() { for (const [id, m] of this.members) { const rec = this.w.records.get(id); if (rec) this.sync(rec, false); } }
  /** Members and stand-ins of records the world no longer holds (a load replaced them) go */
  prune() {
    for (const id of [...this.members.keys()]) if (!this.w.records.has(id)) this.unmember(id);
    for (const id of [...this.map.keys()]) if (!this.w.records.has(id)) this.unstand(id);   // and their drawn far versions, with the leases they hold
  }
  /** A presenter was registered: the records of its kind that are already there become members */
  adopt(kind) { for (const rec of this.w.query({ kind })) this.sync(rec); }

  unstand(id) {
    const e = this.map.get(id); if (!e) return;
    this.map.delete(id);
    if (e.far !== undefined) { e.gone = true; e.far?.release(); e.far = null; }   // a model form: the level meshes share the asset's geometry, only the lease goes
    this.restore(e.mats);   // before dispose: a dispose that frees materials must free its own, not a copy other stand-ins share
    if (!e.p.standIn?.dispose) { e.obj.removeFromParent(); return; }   // (a model form has no dispose)
    const rec = this.w.records.get(id) ?? e.rec;   // the record as it is now, else as it was when built
    // a dispose that throws did not take the object out: the engine does, or it would stay drawn with no entry left to remove it
    try { e.p.standIn.dispose(rec, e.obj); } catch (err) { e.obj.removeFromParent(); reportError(this.w.engine, err, `standIn dispose of world.define('${rec.kind}', { present })`, { soft: true }); }
  }
  /** A full model is being torn down: give back its layers and materials first (a model the game passed in is kept for the next build) */
  fullGone(id, obj) {
    const f = this.full.get(id); if (!f) return;
    this.full.delete(id);
    this.restore(f.mats);
    if (obj) this.hide(f, obj, false);
  }
  /** A presenter went away (removed or registered again): its stand-ins go with it */
  forget(p) { for (const [id, e] of this.map) if (e.p === p) this.unstand(id); for (const [id, m] of this.members) if (m.p === p) this.unmember(id); }
  /** Everything goes (world cleared or disposed; views.clear tore the full models down first, so no mesh still draws a copy) */
  clear() {
    for (const id of [...this.map.keys()]) this.unstand(id);
    for (const id of [...this.members.keys()]) this.unmember(id);
    this.cand.clear(); this.wait = 0;
    for (const c of this.copies) c.dispose();
    this.copies.clear(); this.clones = new WeakMap();
  }
}
