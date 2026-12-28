// The chunk table of one visible generator kind (a kind with `show`): the third ChunkStream user after terrain and ground vegetation, so the ring, the
// queue order, the frustum test and the time collision takes effect are the same as theirs (core/stream/chunkStream.js).
//
// A chunk is one cell of the kind. Its life: queued (the instance is generating: a gen lane worker, or one engine.jobs step on the main thread when there is
// none) -> built (the output is here, the part models are ready) -> ready (the shell and the parts are in the scene). Only what has to be on the main thread is
// a jobs step: wrapping the shell into a BufferGeometry and cloning parts (a step per few dozen parts), so gen shares the one per-frame budget with every other loader.
//
// What a visible kind returns (plain data, so it can cross a worker and be hashed):
//   shell:     { position, normal?, color?, index?, material? }  typed arrays of one mesh; material is a name engine.gen.materials answers to (else neutral gray)
//   parts:     [{ model, m }]  model: a model name (or [name, ...params]) of engine.assets; m: Float32Array of 16 floats per copy (world matrix, column-major)
//   colliders: Float32Array  circles [x, z, radius, ...] that block walking, solid from the tick bookCollision sets
// A far table (a `engine: 'proxy'` kind, genProxy.js) holds the cell's stand-in instead: its output is `meshes` (merged per material), drawn by whoever claims engine.stream.standIns
// (modules/hlod): each ready chunk is one member of that table, standing for the full cell of the kind it reads, 'pending' until that cell is ready so the stand-in is not taken away before
// the cell is there. The table loads as far as the stream's view range (no distance of its own), and the full kind it stands for only as far as a camera would not draw its stand-in.
// Culling uses the sphere of what was really made (shell and parts), not the cell: a roof or a wall that sticks out of its cell stays drawn while the
// cell itself is off screen.
import * as THREE from 'three/webgpu';
import { ChunkStream, bookCollision, collidersChanged, collidersNear, ringsFor, ringsReady } from '../../core/stream/chunkStream.js';
import { protoOf, copyLeft } from '../../core/assets/namedModel.js';
import { cloneModel } from '../../core/base/freeParts.js';
import { partMeshes } from './genProxy.js';
import { reportError } from '../../core/base/errors.js';
import { warnOnce } from '../../core/base/validate.js';
import { list } from '../../core/base/util.js';
import { entityList } from './genEntities.js';
import { geometryOf } from './genGeometry.js';

const FALLBACK_VIEW = 230;   // metres: the terrain's own default (a game without terrain still gets a view)
const PART_STEP = 48;        // parts cloned per jobs step: a house block is a few hundred, so one chunk is a handful of steps
const ENTITY_STEP = 32;      // world records made per jobs step (a record is added, its parts attached, its cell indexed)

export class GenChunks {
  /** @param {import('./Gen.js').Gen} graph @param {string} kind @param {{ cell: number, show: { distance?: number | null } }} info */
  constructor(graph, kind, info) {
    this.graph = graph; this.engine = graph.e; this.kind = kind;
    this.chunkSize = info.cell; this.distance = info.show.distance ?? null; this.far = !!info.show.far;
    this.chunks = new Map();
    /** bumped when every chunk is dropped: a ticket or a late result of an older table does nothing */
    this.gen = 0;
    this.stats = { loaded: 0, visible: 0, parts: 0, queued: 0, mountMs: 0, entities: 0, ...(this.far && { bytes: 0, triangles: 0 }) };
    this._want = [];
    this._stream = new ChunkStream(this, { show: (c, v) => { if (c.group) c.group.visible = v; }, level() {}, count: c => c.parts });
  }

  /**
   * Metres drawn around each source. A stand-in table: the stream's view range. Else the kind's own `show.distance`, else the terrain's view distance, which a kind with a stand-in
   * keeps no farther than the stream builds what has one (a camera past it draws the stand-in, so the full cell would be built to be hidden)
   */
  get viewDistance() {
    if (this.far) return this.engine.stream.activeRadius;
    if (this.distance != null) return this.distance;
    const own = this.engine.terrain?.viewDistance ?? FALLBACK_VIEW;
    return this.graph.standInFor(this.kind) ? Math.min(own, this.engine.stream.standReach()) : own;
  }
  /** @internal chunk size in meters (what the shared stream helper reads from every chunk table) */
  get chunkMeters() { return this.chunkSize; }
  get _viewChunks() { return ringsFor(this.viewDistance, this.chunkSize); }

  /** @internal frame hook: queue / release chunks around the sources, then cull */
  update(sources, camera) {
    this._stream.follow(sources, this.chunkSize, this._viewChunks);
    const { visible, instances } = this._stream.cull(camera), st = this.stats;
    st.loaded = this.chunks.size; st.visible = visible; st.parts = instances;
    st.queued = 0; st.entities = 0; if (this.far) st.bytes = st.triangles = 0;
    for (const c of this.chunks.values()) { if (c.state !== 'ready') st.queued++; st.entities += c.entities.size; if (this.far) { st.bytes += c.bytes; st.triangles += c.triangles; } }
  }

  _queue(cx, cz, key) {
    const c = { cx, cz, key, state: 'queued', gen: this.gen, rev: 0, outHash: null, group: null, sphere: null, inView: true, solid: false, parts: 0, colliders: {}, ticket: null, made: null, shell: null, entities: new Set(), out: null, protos: null, member: null, bytes: 0, triangles: 0 };
    this.chunks.set(key, c);
    // collision takes effect at a tick fixed by gameplay alone, with the circles in it: a chunk whose output is not here by then makes it on this thread (the same
    // data a worker would give, so how fast the machine is never changes what blocks walking)
    if (!this.far) bookCollision(this, c, this._stream.ring(c), { apply: () => { c.solid = true; }, fallback: () => {
      if (c.state !== 'failed') c.colliders.circles ??= this.graph.getNow(this.kind, [c.cx, c.cz])?.colliders ?? new Float32Array(0);
      collidersChanged(this.chunks);
      return true;
    } });
    this._generate(c);   // reports failures and retains the cell for the next refresh
    return c;
  }
  /** The chunk is still wanted, and no newer generation of it (refresh) has started since `rev` was taken */
  _wanted(c, rev = c.rev) { return this.chunks.get(c.key) === c && c.gen === this.gen && c.rev === rev; }

  /** Make a chunk: its instance (queued, or ready already when this is a swap), then the part prototypes, then the mount in jobs steps */
  async _generate(c, swap = false, resolved = null) {
    c.rollback?.();
    const rev = ++c.rev;
    try {
      return await this._fill(c, rev, swap, resolved);
    } catch (err) {
      if (!this._wanted(c, rev)) return false;
      c.rollback?.();
      if (!swap) { c.state = 'failed'; delete c.colliders.circles; collidersChanged(this.chunks); }
      reportError(this.engine, err, `gen ${this.kind} ${c.key}`, { soft: true });
      return null;
    }
  }

  async _fill(c, rev, swap, resolved) {
    const { out, outHash } = await this.graph._resolve(this.kind, [c.cx, c.cz], 0, [], { stream: true, priority: this._stream.priority(c) });
    resolved?.();
    if (!this._wanted(c, rev)) return false;
    if (swap && outHash === c.outHash) return false;   // the same bytes as what is drawn: early cutoff, nothing to rebuild
    // the part models are shared prototypes of engine.assets: asked for here (async), cloned in the jobs step
    const models = this.far ? [...new Map((out.meshes ?? []).filter(m => m.model).map(m => [JSON.stringify(m.model), m.model])).values()] : (out.parts ?? []).map(p => p.model);
    const loaded = await Promise.all(models.map(m => protoOf(this.engine, this.graph, m))), protos = this.far ? new Map(models.map((m, i) => [JSON.stringify(m), loaded[i]])) : loaded;
    if (!this._wanted(c, rev)) return false;
    if (!swap) { c.state = 'built'; c.colliders.circles = out.colliders ?? new Float32Array(0); collidersChanged(this.chunks); }
    await this._stream.step(c, () => this._mount(c, protos, out, outHash, rev));
    return this._wanted(c, rev);
  }

  /**
   * Fetch every loaded chunk again, nearest to the stream sources first (the jobs and the lane keep that order). A chunk whose new output hash is the same keeps what it has; one that
   * differs is swapped whole: the new group is built beside the old one and replaces it in the jobs step that finishes it (the old one is drawn until then).
   * @returns {Promise<{ swapped: number, same: number, failed: number, outputsMs: number, ms: number, mountMs: number }>} outputsMs: until the last output was here (generation); ms: until the last new group was in the scene; mountMs: main-thread time the mount steps took in all (what engine.jobs spends at its per-frame budget)
   */
  async refresh() {
    const order = [...this.chunks.values()].sort((a, b) => this._stream.priority(b) - this._stream.priority(a));
    const t0 = performance.now(), mount0 = this.stats.mountMs;   // measure
    let outputsMs = 0;
    const recordOutput = () => { outputsMs = performance.now() - t0; };   // measure
    const done = await Promise.all(order.map(c => this._generate(c, c.state === 'ready', recordOutput)));
    const swapped = done.filter(Boolean).length, failed = done.filter(x => x === null).length;
    const r = n => Math.round(n * 10) / 10;
    return { swapped, same: order.length - swapped - failed, failed, outputsMs: r(outputsMs), ms: r(performance.now() - t0), mountMs: r(this.stats.mountMs - mount0) };   // measure
  }

  // the shell, then the parts in slices, then the chunk is ready (or, for a swap, the new group replaces the old); a chunk released meanwhile stops
  // Use the actual job completion so a thrown mount cannot be counted as a successful swap.
  *_mount(c, protos, out, outHash, rev) {
    const it = this.far ? this._buildFar(c, protos, out, outHash, rev) : this._build(c, protos, out, outHash, rev);
    for (;;) {
      const t = performance.now(), s = it.next();   // measure
      this.stats.mountMs += performance.now() - t;   // measure
      if (s.done) return;
      yield;
    }
  }
  *_build(c, protos, out, outHash, rev) {
    if (!this._wanted(c, rev)) return;
    const E = this.engine, group = new THREE.Group(), box = new THREE.Box3();
    let shell = null;
    group.name = `gen:${this.kind}:${c.key}`;
    group.userData.batchParts = true;   // a chunk is one root with many repeated parts: batching cells them by their own place (core/stream/Batching.js)
    if (out.shell?.position?.length) {
      const s = out.shell, g = geometryOf(s);
      g.computeBoundingBox();
      const mesh = new THREE.Mesh(g, this.graph.material(s.material, !!s.color));
      mesh.castShadow = mesh.receiveShadow = true;
      group.add(mesh); box.union(g.boundingBox); shell = mesh;
    }
    yield;
    const lists = out.parts ?? [], p = new THREE.Box3(), mat = new THREE.Matrix4(), made = [];
    let reach = 0, n = 0;
    for (let i = 0; i < lists.length; i++) {
      const { m, model } = lists[i], proto = protos[i], name = list(model)[0];
      reach = Math.max(reach, proto.size.length());   // the part's own size around its place: a generous radius, so a part on the edge is not cut either
      for (let k = 0; k < m.length / 16; k++) {
        if (!this._wanted(c, rev)) { this._free(group, shell, made); return; }
        const o = cloneModel(proto.obj);
        mat.fromArray(m, k * 16).decompose(o.position, o.quaternion, o.scale);
        p.expandByPoint(o.position);
        E.assets.handOut(o, name);
        group.add(o); made.push(o); n++;
        if (n % PART_STEP === 0) yield;
      }
    }
    if (n) box.union(p.expandByScalar(reach));
    // A cell can be empty visually yet own colliders and several batches of world records.
    // Do not announce readiness or replace the old drawing until registration finishes.
    if (this._wanted(c, rev)) {
      try { yield* this._register(c, out, rev); }
      catch (err) { this._free(group, shell, made); throw err; }
    }
    if (!this._wanted(c, rev)) { this._free(group, shell, made); return; }
    const old = c.group && { group: c.group, shell: c.shell, made: c.made };
    c.parts = n; c.made = made; c.shell = shell; c.outHash = outHash;
    c.sphere = box.isEmpty() ? new THREE.Sphere(new THREE.Vector3((c.cx + 0.5) * this.chunkSize, 0, (c.cz + 0.5) * this.chunkSize), 0) : box.getBoundingSphere(new THREE.Sphere());
    // a cell with nothing in it (outside the town) puts nothing in the scene
    c.group = group.children.length ? group : null;
    if (c.group) { E.add(group, { owner: 'stream' }); group.visible = old ? old.group.visible : true; }
    c.colliders.circles = out.colliders ?? new Float32Array(0);
    collidersChanged(this.chunks);
    if (old) this._free(old.group, old.shell, old.made);
    c.state = 'ready';
    c.ticket?.resolve(true);
  }

  /** The stand-in of a cell is here: its place and size are known and it is a member of the stand-in table (a new output of a loaded cell tells the table to merge again) */
  *_buildFar(c, protos, out, outHash, rev) {
    if (!this._wanted(c, rev)) return;
    const box = new THREE.Box3(), b = new THREE.Box3();
    c.bytes = 0; c.triangles = 0;
    for (const m of out.meshes) { box.union(b.setFromArray(m.position)); c.bytes += m.position.byteLength + (m.normal?.byteLength ?? 0) + (m.color?.byteLength ?? 0) + (m.uv?.byteLength ?? 0) + (m.index?.byteLength ?? 0); c.triangles += (m.index?.length ?? m.position.length / 3) / 3; }
    c.out = out; c.protos = protos;
    c.parts = out.meshes.length; c.outHash = outHash;
    c.sphere = box.isEmpty() ? new THREE.Sphere(new THREE.Vector3((c.cx + 0.5) * this.chunkSize, 0, (c.cz + 0.5) * this.chunkSize), 0) : box.getBoundingSphere(new THREE.Sphere());
    c.state = 'ready';
    if (c.member) c.member.changed(); else if (out.meshes.length) c.member = this._member(c);
    yield;
  }
  /** The table member of a cell's stand-in: it stands where the cell's centre is, for the full cell of the kind this one reads */
  _member(c) {
    const cs = this.chunkSize;
    return this.engine.stream.standIns.add({
      made: () => this._made(c), matrix: new THREE.Matrix4().makeTranslation((c.cx + 0.5) * cs, 0, (c.cz + 0.5) * cs),
      resident: () => { const f = this._full()?.chunks.get(c.key); return !this._full() ? 'absent' : f?.state === 'ready' ? 'built' : 'pending'; },
      object: () => this._full()?.chunks.get(c.key)?.group ?? null,
    });
  }
  /** The chunk table of the visible kind this stand-in reads, when it has the same cells. shortcut: the first visible input only, a stand-in over several visible kinds waits for the first one's cell; upgrade when a game has such a kind */
  _full() {
    const from = this.graph._info.get(this.kind).inputs.find(i => this.graph._tables.has(i.from))?.from, t = from && this.graph._tables.get(from);
    return t && t.chunkSize === this.chunkSize ? t : null;
  }
  /** The meshes of a stand-in, new each time the table asks (it merges them into its proxy and frees them): the geometry shares the typed arrays of the output */
  _made(c) {
    if (!c.out) return [];
    return c.out.meshes.map(m => {
      const part = m.model ? c.protos.get(JSON.stringify(m.model)) : null;
      const material = part ? partMeshes(part.obj)[m.mesh].material : this.graph.material(m.material, !!m.color);
      return new THREE.Mesh(geometryOf(m), material);
    });
  }

  /**
   * The cell's gameplay entities become initial records of engine.world, a jobs step per ENTITY_STEP of them: ids this chunk made before and the output no longer has are let go (a
   * changed one keeps its changes as saved changes waiting, an orphan once reported), the others are rebased to the output (the generator may have changed their fields). Then the
   * cell counts as run for world.orphans(). A game without a world module has no records to make: the entities are ignored (said once).
   */
  *_register(c, out, rev) {
    const W = this.engine.world, E = this.engine, list = entityList(this.kind, [c.cx, c.cz], out);
    if (!W) { if (list.length) warnOnce(`gen: kind '${this.kind}' makes entities but no world module is installed (engine.use(world()), or openWorld): they are ignored`); return; }
    const now = new Set(list.map(e => e.id)), undo = [];
    c.rollback = () => {
      c.rollback = null;
      E.ops.allow(() => { for (let i = undo.length - 1; i >= 0; i--) undo[i](); });
    };
    let n = 0;
    for (const { id, def } of list) {
      if (!this._wanted(c, rev)) return;
      E.ops.allow(() => W.rebase(id, def, undo));
      if (++n % ENTITY_STEP === 0) yield;
    }
    if (!this._wanted(c, rev)) return;
    for (const id of c.entities) if (!now.has(id)) E.ops.allow(() => W.release(id, { toPending: true }));
    c.entities = now;
    c.rollback = null;
    W.genRan(this.kind, [c.cx, c.cz]);
  }

  /** Give back what a chunk built: the copies of the shared part models (their geometry is the prototype's, so they leave the group before it is freed), then the shell with its group */
  _free(group, shell, made) {
    for (const o of made) { group.remove(o); this.engine.assets.dropCopy(o); }
    if (group.parent) this.engine.remove(group);
    else shell?.geometry.dispose();
    copyLeft(this.engine);
  }
  _dispose(c) {
    if (c.member) { c.member.remove(); c.member = null; }
    c.out = c.protos = null;
    if (c.group) this._free(c.group, c.shell, c.made);
    c.group = c.shell = c.made = null; c.rev++;
  }

  // Logical ownership ends on eviction. Waiting for the deferred graphics release can remove
  // the replacement cell's records when the camera returns before the cleanup job runs.
  _release(c) {
    c.rollback?.();
    c.solid = false;
    const W = this.engine.world;
    if (W && c.entities.size) {
      const release = () => { for (const id of c.entities) W.release(id); };
      if (this.engine.ops) this.engine.ops.allow(release); else release();
    }
    c.entities.clear();
  }

  /** Drop every chunk; the next update queues them again around the sources (the kind's code changed) */
  rebuild() { this._stream.drop(); this.gen++; }
  dispose() { this.rebuild(); }

  /** @internal Collision circles of solid chunks near (x, z): fn(x, z, r). Joined into engine.ground.forEachCollider */
  forEachCollider(x, z, range, fn) { collidersNear(this.chunks, this.chunkSize, x, z, range, fn); }

  /** Whether chunks within `rings` (default 1) of a position are in the scene (the loading screen waits for it) */
  readyAt(position, { rings = 1 } = {}) { return ringsReady(this.chunks, this.chunkSize, position, rings, c => c?.state === 'ready'); }
}
