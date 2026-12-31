// Renderer-local owner of compiled views. Three supplies the initial pipeline
// and bindings. Once published, a view consumes the native projection without
// enumerating its items again in JS. Gaps are dispatched at their original
// positions, never as a second visibility or consolidation pass.
import { native } from '../addon.js';
import { prepareFrameSequence } from './frameSequence.js';
import { RenderWorld } from './renderWorld.js';
import { ViewBindings } from './viewBindings.js';
import { coverageWords, coverageTarget, ordinaryCoverageInput } from './visibleOpaque.js';
import { reconcileRuns, updateRuns } from './viewRuns.js';
import { prepareRemap, refreshView } from './viewChanges.js';

export function attachRenderWorld(renderer, scene) {
  if (!native.residentMotionSlots) throw new Error('Resident motion needs the matching Native addon');
  if (renderer._worldViews) throw new Error('RenderWorld already installed');
  const db = renderer._nativeDrawing.resident.get(scene);
  const world = new RenderWorld(scene);
  new ResidentViews(renderer, db, world).activate();
  return world;
}

// The host owns the view-swap transaction. Preparing a candidate never
// publishes a scene, replaces draw stamps or invalidates an editor.
export function prepareRenderWorldSwap(renderer, engine, scene) {
  const old = renderer._worldViews;
  if (!old || old.world !== engine.renderWorld || renderer._renderDepth)
    throw new Error('Cannot switch the resident scene during an active render');
  const db = renderer._nativeDrawing.resident.get(scene);
  if (db.contract) throw new Error('RenderWorld already installed for this scene');
  old.db.beforeSync?.();
  const world = new RenderWorld(scene);
  world.engine = engine;
  const next = new ResidentViews(renderer, db, world);
  return {
    rollback() { world.dispose(); },
    commit() {
      next.activate();
      engine.renderWorld = world;
      old.db.contract = null;
      old.world.dispose();
    },
    retire() { old.retire(); },
  };
}

// Preserve the animator's last-drawn query without visiting every mesh to
// populate drawnAt. The compatibility path continues to write to its WeakMap.
class DrawStamps extends WeakMap {
  constructor(views) {
    super();
    this.views = views;
    this.slots = new WeakMap();
    this.retire = (nodes, tree) => {
      const stamps = native.sceneViewStamp(this.views.db.handle);
      for (let i = 0; i < stamps.length; i++) {
        const o = nodes[i];
        if (o && stamps[i] > (super.get(o) ?? -1)) super.set(o, stamps[i]);
      }
      const remap = prepareRemap(this.views, tree, this.slots);
      this.slots = new WeakMap();
      return remap;
    };
  }
  get(object) {
    const prior = super.get(object);
    const slot = this.slots.get(object);
    if (slot === undefined || !this.views) return prior;
    const { db, world } = this.views;
    if (db.contract !== world) return prior;
    const frame = native.sceneViewStamp(db.handle, slot);
    return frame >= 0 && (prior === undefined || frame > prior) ? frame : prior;
  }
  has(object) { return this.get(object) !== undefined; }
}

const counters = () => ({ published: 0, selections: 0, hits: 0, draws: 0, misses: 0, patched: 0,
  requests: 0, fullViews: 0, partialViews: 0, compatViews: 0, abortedViews: 0,
  missingItems: 0, reusedItems: 0, fallbackItems: 0, nativeSegments: 0, sharedUpdates: 0, sharedGroups: 0,
  historyInputs: 0, runMatrices: 0, mergedDraws: 0, retiredViews: 0, retiredSlots: 0, localRetiredSlots: 0,
  coldViews: 0, reasons: {},
  coldItems: 0, coverageInputs: 0, layoutUpdates: 0, failures: 0, reason: null,
  raysReused: 0, rayScans: 0, rayPatches: 0, byView: [0, 0, 0, 0, 0] });

// A reused shadow may skip many frames without losing its resources.
// Bound idle owners by count instead of expiring them after two frames.
const maxIdleViews = 8;
const rejected = ['legacy selection', 'projection', 'released packet', 'instance membership', 'winding', 'model range', 'instance transform'];
const unavailable = ['missing view', 'cold projection', 'invalid projection slot'];

class ResidentViews {
  constructor(renderer, db, world) {
    this.r = renderer;
    this.db = db;
    this.world = world;
    this.views = new Set();
    this.requests = new WeakMap();
    this.stats = counters();
    this.serial = 0;
    this.id = 0;
    this.stamps = new DrawStamps(this);
  }

  activate() {
    this.db.contract = this.r.renderWorld = this.world;
    this.r._worldViews = this;
    this.r.drawnAt = this.stamps;
  }

  beginFrame() {
    const w = this.world;
    // Game inputs (notably StepPoses) still change after opening the device
    // frame. Consume their accumulated journal exactly once in sequence.sync.
    if (w.engine?.host.nativeFrames) {
      ++this.serial;
      this.stats = counters();
      this.frameOwner = 'native';
      return;
    }
    w.beginFrame();
    const edited = this.content !== w.content && !!w.stats.edits &&
      !(native.residentLocalSlots && this.content === w.fromContent);
    // Suppress repeated compilation only if we actually tried to build
    // a view. A previous custom hook had nothing eligible to throw away.
    this.changing = edited && this.edited && (this.stats.coldViews > 0 || this.changing);
    this.edited = edited;
    this.content = w.content;
    ++this.serial;
    this.stats = counters();
    const p = this.r._nativeDrawing.policy;
    let idle;
    for (const view of this.views) {
      // Dispose only at frame boundaries. Nested views can still use the
      // previous projection and shared bindings during a render.
      const changed = view.content !== w.content;
      if (view.dead || view.policy !== p || (changed && view.content !== w.fromContent) ||
          ((changed || (view.bindings && !view.bindings.valid)) && !refreshView(this, view, changed))) this.drop(view);
      else if (view.serial + 1 < this.serial) (idle ??= []).push(view);
    }
    if (idle?.length > maxIdleViews) {
      idle.sort((a, b) => a.serial - b.serial);
      for (let i = 0; i < idle.length - maxIdleViews; ++i) this.drop(idle[i]);
    }
  }

  drop(view) {
    this.views.delete(view);
    this.clear(view);
  }

  clear(view) {
    const count = view.bindings?.entries.size;
    if (count) {
      ++this.stats.retiredViews;
      this.stats.retiredSlots += count;
    }
    native.sceneViewDrop(this.db.handle, view.id);
    view.bindings?.dispose();
    view.bindings = null;
    if (view.runs) for (const run of view.runs.values()) run.release();
    view.runs = null;
    view.runHeads = null;
    view.live = null;
    view.covered = null;
    view.transparent = undefined;
    view.target = null;
  }

  prepareGame(engine,warmup=false) {
    const sequence=this.prepareFrames(engine.camera,{game:engine,warmup});
    if (warmup) return sequence.warm();
  }

  renderGame(engine) {
    if (this.world.engine !== engine || this.world.scene !== engine.scene) throw new Error('Stale game scene');
    if (!this.sequence) this.prepareGame(engine);
    const timer=this.r._nativeDrawing.resident.timer;
    const prior=timer?.enter('submit');
    let stats;
    try { ({stats}=this.sequence.render()); }
    finally { timer?.enter(prior); }
    const [visible,casters,main,shadow,tested,culled,triangles,sources,castersDrawn,trimmed,patched,,
      probes,mirrors,,reflected,post,reused,depthTris,reflectedTris,rebuilt,instances,layers] = stats;
    const s = this.stats;
    const draws=main+shadow+reflected+post;
    s.draws+=draws;
    s.frameProbeUpdates=probes;
    s.frameMirrorViews=mirrors;
    s.frameReflectionDraws=reflected;
    s.framePostDraws=post;
    s.frameShadowTriangles=depthTris;
    s.frameReflectionTriangles=reflectedTris;
    s.frameCascades=layers;
    s.frameRayInstances=instances;
    s.raysReused=reused;
    s.rayUpdates=rebuilt;
    s.rayScans=stats[24];
    s.rangeDraws=stats[49]; s.rayPatches=stats[50]; s.hitUploadBytes=stats[51];
    s.pathReprojection=stats[52]; s.raySun=stats[53];
    s.mirrorPixels=stats[54]; s.mirrorTargetPixels=stats[55]; s.mirrorRejected=stats[56];
    s.mirrorSkipped=stats[57]; s.gridSources=stats[58]; s.coveredInstances=stats[59];
    s.coverBlocks=stats[60]; s.lightCandidates=stats[61]; s.lightSkipped=stats[62];
    s.lightTiles=stats[63]; s.gridPasses=stats[64]; s.fullLightViews=stats[65];
    s.reusedCascades=stats[25];
    s.reusedReflections=stats[26];
    s.opaqueDepthDraws=stats[27];
    s.maskedDepthDraws=stats[28];
    s.hardwareCullDraws=stats[29];
    s.shadowDirty=stats[30];
    s.shadowMoved=stats[31];
    s.shadowCold=stats[32];
    s.reflectionDynamic=stats[33];
    s.coverageTests=stats[34]; s.coverageHidden=stats[35]; s.cellTests=stats[36]; s.cellCulled=stats[37];
    s.deformations=stats[38]; s.pathSamples=stats[39];
    s.byView[4]+=reflected;
    s.nativeSegments++;
    s.frameTests = tested;
    s.frameCulled = culled;
    s.frameTriangles = triangles;
    this.r.info.render.triangles += triangles;
    s.frameInstances = visible+casters;
    s.frameMainDraws = main;
    s.frameShadowDraws = shadow;
    s.byView[1] += sources;
    s.byView[3] += castersDrawn;
    s.mergedDraws += stats[40];
    s.splitDraws=stats[41]; s.instanceFineTests=stats[42]; s.cellInside=stats[43];
    s.modelUploadBytes=stats[44]; s.materialUploadBytes=stats[45]; s.instanceIndexBytes=stats[46]; s.instanceCandidates=stats[47];
    s.patched += patched;
    this.r.frame.trimmedInstances += trimmed;
    this.r.info.render.drawCalls += draws;
    this.frameOwner = 'native';
  }

  prepareFrames(camera, options) {
    if (this.r._worldViews !== this || this.r._renderDepth || this.r.backend._passDepth)
      throw new Error('Cannot prepare frames outside the idle resident scene');
    this.sequence?.dispose();
    this.sequence = null;
    return this.sequence = prepareFrameSequence(this.r, this.world.scene, camera, options);
  }

  retire() {
    this.sequence?.dispose();
    this.sequence = null;
    if (this.tree?.beforeRegister === this.stamps.retire) this.tree.beforeRegister = undefined;
    this.stamps.views = null;
    if (this.r.drawnAt === this.stamps) this.r.drawnAt = new WeakMap();
    for (const v of this.views) this.drop(v);
  }

  dispose() {
    this.retire();
    ViewBindings.releasePool(this.r);
    this.world.dispose();
    this.db.contract = this.r.renderWorld = this.r._worldViews = null;
  }

  forget(list) { this.requests.delete(list); }

  current(v) {
    const w = this.world;
    return this.db.contract === w && v.g.contract === w && !w.pending && !w.fallback &&
      w.revision === v.revision && v.g.contractRevision === v.revision &&
      this.r._nativeDrawing.policy === v.policy && this.r._currentRenderContext === v.ctx;
  }

  describe() {
    const w = this.world;
    return { owner:this.frameOwner, revision: w.revision, content: w.content, ...w.stats, lastInvalidation: w.stats.reason, ...this.stats,
      reasons: { ...this.stats.reasons }, byView: this.stats.byView.slice(),
      reason: w.fallback ?? this.stats.reason, pending: !!w.pending };
  }

  miss(reason) {
    this.stats.misses++;
    const counts = this.stats.reasons;
    counts[reason] = (counts[reason] ?? 0) + 1;
    this.stats.reason ??= reason;
    return false;
  }

  project(g, camera, list, count, cam, order, castersOnly, clip) {
    if (!count) return false;
    // Compatibility is the default outcome, including lists handled entirely
    // by Three. An executed selection replaces it exactly once in submit().
    ++this.stats.requests;
    ++this.stats.compatViews;
    this.stats.fallbackItems += count;
    const r = this.r, w = this.world, scene = w.scene;
    if (!this.serial || this.db !== g.db || g.db.contract !== w || g.contract !== w ||
        w.pending || w.fallback || g.contractRevision !== w.revision || !g.orderVersion)
      return this.miss(w.fallback || 'unpublished');
    if (this.changing) return this.miss('continuous edits');
    if (!r._nativeDrawing.policy.replay || !r.opaque || list.scene !== scene || g.filteredLayers ||
        !r._residentDispatch(scene, camera))
      return this.miss('view policy');
    const region = r._shadowEntry?.region;
    if (region && (!native.residentShadowSlots || !region.mask || region.tree !== g.tree ||
        region.registration !== g.tree.rebuilds)) return this.miss('shadow region');
    const ctx = r._currentRenderContext, override = scene.overrideMaterial, kind = r._nativeView;
    if (!ctx || ctx.clippingContext?.globalClippingCount || r.clippingPlanes?.length) return this.miss('clipping');
    let view;
    for (const v of this.views) {
      if (v.content === w.content && v.ctx === ctx && v.camera === camera && v.override === override && v.kind === kind &&
          v.lights === list.lightsNode && v.mask === camera.layers.mask && v.castersOnly === castersOnly) {
        view = v;
        break;
      }
    }
    if (!view) {
      // A custom subtree must be projected in traversal order.
      for (let i = 0; i < g.workCount; ++i) if (!g.workLight[i]) return this.miss('custom subtree');
      view = { id: ++this.id, ctx, camera, override, kind, lights: list.lightsNode, mask: camera.layers.mask,
        revision: w.revision, content: w.content, policy: r._nativeDrawing.policy, castersOnly,
        raster: w.raster, registration: g.tree.rebuilds, work: g.work.slice(0, g.workCount),
        token: {}, cam: new Float64Array(cam.length), serial: this.serial, list, g };
      this.views.add(view);
    }
    view.serial = this.serial;
    if (view.raster !== w.raster && !view.busy) {
      // Local edits and held levels preserve existing packets.
      // The roster of lights and the tree must still match. A newly
      // exposed custom subtree needs normal traversal before any replay.
      if (view.block || view.registration !== g.tree.rebuilds || view.work.length !== g.workCount ||
          view.work.some((light, i) => !g.workLight[i] || light !== g.work[i])) {
        view.dead = true;
        return this.miss('projection changed');
      }
      view.raster = w.raster;
    }
    // Item-specific refusals expire as soon as that item leaves this
    // projection. A camera move does not change the scene revision.
    if (view.blocker && g.outIdx.subarray(0, count).indexOf(g.indices.get(view.blocker)) < 0) {
      view.block = view.blocker = null;
    }
    if (view.block || view.dead || view.busy || view.g !== g || view.list !== list ||
        view.policy !== r._nativeDrawing.policy || view.content !== w.content)
      return this.miss(view.block || 'stale view');
    view.revision = w.revision;
    if (view.bindings && (!view.bindings.isCurrent() || view.clipVersion !== clip?.version)) {
      view.dead = true;
      return this.miss('resources changed');
    }
    view.inputCount = view.count = count;
    view.gaps = null;
    view.clip = clip;
    view.order = order;
    view.unready = r.backend.unreadyDraws;
    this.requests.set(list.opaque, view);
    if (!view.bindings) {
      ++this.stats.coldViews;
      return false;
    }
    this.stats.selections++;
    const target = view.target;
    if (target && target !== coverageTarget(r, camera, scene, null)) {
      view.dead = true;
      this.forget(list.opaque);
      return this.miss('coverage target');
    }
    let result = native.sceneViewSelect(this.db.handle, view.id, g.orderVersion, view.bindings.projection(camera, target),
      target?.width, target?.height, !!view.forceHistory, !!(native.residentLocalSlots && view.runs?.size), view.transparent,
      !!native.residentOrderedSlots);
    view.forceHistory = false;
    if (result?.runs) {
      const failed = updateRuns(r, view, result.runs);
      if (failed !== undefined) result = -(6 + 8 * failed);
      else this.stats.runMatrices += result.runs.length / 2;
    }
    view.history = result instanceof Uint32Array ? result : result?.history ?? null;
    if (result !== true && !view.history && !result?.transparent && !result?.runs && !result?.gaps) {
      const code = result === false ? 0 : (-result % 8);
      view.reject = code;
      const detail = Math.floor(-result / 8);
      view.rejectedSlot = code >= 2 && code <= 6 ? detail : undefined;
      if (code === 1 || (code === 7 && detail !== 1)) {
        this.forget(list.opaque);
        if (code === 7) view.dead = true;
      }
      return this.miss((code === 7 ? unavailable[detail] : rejected[code]) ?? 'invalid selection');
    }
    if (result?.gaps) {
      this.stats.missingItems += result.gaps.length;
      if (region || !this.prepareGaps(view, result))
        return this.miss(region ? 'partial shadow region' : 'incompatible gap');
    }
    // Let Three sort and dispatch the actual transparent items, including
    // back/front passes. The indices refer to this exact sorted projection.
    if (result.transparent?.length) {
      view.count -= result.transparent.length;
      r._nativeDrawing._emitItems(g, result.transparent.length, camera, list, clip, null, false, result.transparent);
    }
    // Three tests opaque.length before calling _renderObjects. No fake
    // RenderObject, sorting keys or per-mesh data cross this boundary.
    view.cam.set(cam);
    list.opaque.push(view.token);
    return true;
  }

  // Only fill independent single-material slots. Three must see every other
  // kind before it sorts the transparent, grouped and query lists.
  prepareGaps(v, { gaps: positions, ends, ticket }) {
    const { g } = v, items = [];
    let retire, register = false;
    for (const pos of positions) {
      if (pos >= v.count) return false;
      const d = g.outIdx[pos], object = g.objects[d];
      const { geometry, material } = object;
      if (!material?.visible || material.transparent || material.transmission > 0 ||
          material.transmissionNode?.isNode || material.backdropNode?.isNode || object.occlusionTest ||
          !ordinaryCoverageInput(object, geometry, material)) return false;
      const head = v.runHeads?.get(object);
      if (head) {
        const slot = this.stamps.slots.get(head);
        if (v.runs?.get(slot)?.sources[0] !== head) return false;
        (retire ??= new Set()).add(slot);
      } else if (v.bindings.entries.has(g.slots[d])) return false;
      if (!object.isSkinnedMesh && !object.morphTargetInfluences && !v.live?.has(object)) register = true;
      items.push({ object, geometry, material, group: null, clippingContext: v.clip });
    }
    v.gaps = { visible: items, partial: true, retire, ends, ticket, register };
    this.r._nativeDrawing.stats.jsListItems += items.length;
    return true;
  }

  // A real draw is allowed to allocate a pipeline or update uniforms. Run
  // each gap in order. Install new packets only after the final segment.
  submitGaps(v, camera, scene, lights, passId, previous) {
    const r = this.r, stream = r.backend._stream;
    const dispatch = r._currentRenderObjectFunction;
    const plan = v.gaps, { visible, ends, ticket } = plan;
    for (let i = 0; ; ++i) {
      if (stream.pos) stream.flush();
      if (!this.current(v) || !v.bindings.isCurrent() || dispatch !== r._currentRenderObjectFunction ||
          scene.overrideMaterial !== v.override ||
          r.getMRT() !== v.bindings.mrt || v.clipVersion !== v.clip?.version || camera.layers.mask !== v.mask)
        throw new Error('Resident view changed during ordered submission');
      ++this.stats.nativeSegments;
      const result = native.sceneViewDraw(this.db.handle, v.id, r.info.frame, previous,
        r._nodes.nodeFrame.frameId, undefined, ticket, i);
      if (i === ends.length) return result;
      const first = i ? ends[i - 1] : 0, end = ends[i];
      // Never combine across a retained draw. The existing run owner makes
      // exactly one decision for this contiguous, newly exposed interval.
      if (end === first + 1) {
        const item = visible[first];
        r._currentRenderObjectFunction(item.object, scene, camera, item.geometry, item.material,
          item.group, lights, item.clippingContext, passId);
      } else {
        const window = ends.length === 1 ? visible : visible.slice(first, end);
        r._submitObjects(window, camera, scene, lights, passId, plan, first);
      }
    }
  }

  submit(items, camera, scene, lights, passId) {
    const v = this.requests.get(items);
    if (!v) return false;
    this.forget(items);
    const r = this.r;
    const selected = items.at(-1) === v.token;
    v.busy = true;
    try {
      if (!selected) {
        if (r._shadowEntry?.active) {
          // A partial pass has no current draw record for omitted casters.
          r._submitObjects(items, camera, scene, lights, passId);
          return true;
        }
        const plan = { visible: items };
        v.forceHistory = true;
        r._submitObjects(items, camera, scene, lights, passId, plan);
        this.capture(v, items, scene, lights, passId, plan);
        return true;
      }
      items.pop();
      // A background is prepended by Three *after* projection.
      if (items.length) r._submitObjects(items, camera, scene, lights, passId);
      const reason = v.lights !== lights || !this.current(v) || passId !== null ||
        (v.gaps && (!r._residentDispatch(scene, camera) || r._shadowEntry?.active)) ||
        !v.bindings.valid ? 'invalidated' : v.bindings.refresh(camera, this.stats);
      const previous = !reason && v.history ? v.bindings.previous(v.history, camera) : undefined;
      if (reason || previous === null || !this.current(v) || !v.bindings.isCurrent()) {
        // No native item has been recorded yet. Recover the immutable
        // projection, including when a nested shadow changed the order.
        v.dead = true;
        this.miss(reason || 'invalidated');
        this.stats.failures++;
        const pipe = r._nativeDrawing;
        if (!this.current(v)) v.g.collect(scene);
        const n = v.g.cull(v.cam, v.order, v.castersOnly, false, pipe.stats);
        items.length = 0;
        const { transparent, transparentDoublePass } = v.list;
        const nt = transparent.length, nd = transparentDoublePass.length;
        pipe._emitItems(v.g, n, camera, v.list, v.clip, null, true);
        // The transparent lists were already sorted before this fallback.
        transparent.length = nt;
        transparentDoublePass.length = nd;
        pipe.stats.jsListItems += items.length;
        r._submitObjects(items, camera, scene, lights, passId);
        return true;
      }
      const stream = r.backend._stream;
      if (stream.pos) stream.flush();
      const shadow = r._shadowEntry;
      const mask = v.kind === 3 && shadow?.active ? shadow.region.mask : undefined;
      if (!v.gaps) ++this.stats.nativeSegments;
      const [draws, triangles, trimmed, merged, sources, tests, hidden, patched, skipped] = v.gaps ?
        this.submitGaps(v, camera, scene, lights, passId, previous) :
        native.sceneViewDraw(this.db.handle, v.id, r.info.frame, previous, r._nodes.nodeFrame.frameId, mask);
      if (skipped) r.frame.views.shadowSkippedCasters += skipped;
      this.stats.patched += patched;
      this.stats.historyInputs += v.history?.length ?? 0;
      v.history = null;
      if (merged) {
        this.stats.mergedDraws += merged;
        r.frame.mergedDraws += merged;
        if (r.getMRT()?.outputNodes?.velocity) r.frame.views.velocityMerged += merged;
      }
      if (v.target && v.count + v.background >= 16) {
        const stats = this.db.stats;
        stats.coveragePasses++;
        stats.coverageSources += sources;
        stats.coverageTests += tests;
        stats.occluded += hidden;
      }
      r.frame.trimmedInstances += trimmed ?? 0;
      r.info.render.drawCalls += draws;
      r.info.render.triangles += triangles;
      this.stats.draws += draws;
      this.stats.byView[v.kind] += draws;
      if (v.gaps) {
        const { visible } = v.gaps;
        if (v.gaps.register || v.gaps.retire)
          this.capture(v, visible, scene, lights, passId, v.gaps);
        ++this.stats.partialViews;
      } else {
        ++this.stats.fullViews;
        ++this.stats.hits;
      }
      --this.stats.compatViews;
      const retained = v.count - (v.gaps?.visible.length ?? 0);
      this.stats.fallbackItems -= retained;
      this.stats.reusedItems += retained - hidden - skipped;
      return true;
    } catch (error) {
      --this.stats.compatViews;
      ++this.stats.abortedViews;
      this.stats.fallbackItems -= v.inputCount;
      v.dead = true;
      if (v.gaps) native.sceneViewDrop(this.db.handle, v.id);
      throw error;
    } finally { v.busy = false; v.gaps = null; }
  }

  capture(v, items, scene, lights, passId, plan) {
    const r = this.r, g = v.g;
    const stop = (why, blocker) => {
      v.block = why;
      v.blocker = blocker;
      this.miss(why);
      if (v.bindings) this.clear(v);
    };
    if (r.backend.unreadyDraws !== v.unready || !this.current(v) || v.lights !== lights) return this.miss('preparing');
    const glass = v.list.transparent;
    const start = plan.partial ? 0 : items.length - (v.count - glass.length);
    if (start < 0 || (start > 0 && (start !== 1 || items[0].object !== r._background.get(scene)?.backgroundMesh)) ||
        passId !== null || (glass.length && (!native.residentLocalSlots || v.override))) return stop('mixed list');
    const target = v.kind === 1 && coverageTarget(r, v.camera, scene, passId);
    const slotOf = o => g.slots[g.indices.get(o)];
    if (!plan.partial && glass.length) {
      const mask = v.transparent ??= new Uint32Array(Math.ceil(g.slots.length / 32));
      for (const { object, material, group } of glass) {
        const slot = slotOf(object);
        if (slot === undefined || group !== null || object.material !== material || !material.transparent)
          return stop('transparent layout', object);
        r.drawnAt.slots.set(object, slot);
        mask[slot >>> 5] |= 1 << (slot & 31);
      }
    }
    let removals;
    if (v.bindings && (!plan.partial || plan.retire)) {
      if (v.bindings.valid && (v.reject !== 2 || native.residentOrderedSlots)) removals = reconcileRuns(v, plan, slotOf);
      if (!removals || !v.bindings.valid) { this.clear(v); removals = undefined; }
      else {
        this.stats.retiredSlots += removals.length;
        this.stats.localRetiredSlots += removals.length;
      }
    }
    v.reject = v.rejectedSlot = undefined;
    let coverage;
    if (target && (items.length >= 16 || v.target)) {
      if (start && scene.backgroundNode) return stop('custom background');
      this.stats.coverageInputs += items.length - start;
      const data = coverageWords(r, start ? items.slice(start) : items, v.camera, lights, passId, o => {
        const slot = slotOf(o);
        if (!v.bindings?.entries.has(slot) && !v.runHeads?.has(o)) {
          r.drawnAt.slots.set(o, slot);
          (v.covered ??= new Map()).set(o, o.material);
        }
        return slot;
      });
      if (!data) return stop('coverage inputs');
      coverage = new Float64Array(1 + data.length);
      coverage[0] = plan.partial ? v.background ?? 0 : start;
      coverage.set(data, 1);
      v.target = target;
      v.background = coverage[0];
    } else if (plan.visible !== items) return stop('coverage target');
    const bindings = v.bindings ??= new ViewBindings(r);
    const slots = bindings.entries, before = slots.size;
    const members = [];
    let exceptions = 0;
    items = plan.visible;
    for (let i = start; i < items.length; i++) {
      ++this.stats.coldItems;
      const { object, material, group } = items[i], d = g.indices.get(object);
      if (d === undefined || g.objects[d] !== object || group !== null || !object.isMesh ||
          object.material !== material || material.transparent || !material.visible) return stop('draw layout');
      const slot = g.slots[d];
      const run = plan.runs?.get(i);
      if (!run && native.residentOrderedSlots && (object.isSkinnedMesh || object.morphTargetInfluences ||
          v.live?.has(object)) && ordinaryCoverageInput(object, object.geometry, material)) continue;
      if (run) {
        this.stats.coldItems += run.count - 1;
        if (slots.has(slot)) {
          i += run.count - 1;
          continue;
        }
        const release = r._meshRuns.retain(run);
        if (!release) return stop('instance lifetime');
        const sources = [];
        (v.runs ??= new Map()).set(slot, { release, sources, mesh: run });
        members.push(run.count);
        for (let end = i + run.count; i < end; i++) {
          const source = items[i].object, member = slotOf(source);
          if (member === undefined || slots.has(member)) {
            v.dead = true;
            return stop('instance membership');
          }
          members.push(member);
          sources.push(source);
          v.covered?.delete(source);
          (v.runHeads ??= new WeakMap()).set(source, object);
          r.drawnAt.slots.set(source, member);
        }
        --i;
      } else if (slots.has(slot)) continue;
      const rec = r.records._find(run || object, run?.material || v.override || material, v.ctx, lights, v.override ? material : null, passId);
      const reason = bindings.add(rec, slot, !!run, run ? v.runs.get(slot).sources : undefined);
      if (reason) {
        // Only local, stock exceptions can safely stay in their original
        // position. Callbacks and unknown dependencies keep the full guard.
        if (native.residentOrderedSlots && !run && (reason === 'material' || reason === 'override coverage') &&
            ordinaryCoverageInput(object, object.geometry, material) &&
            (plan.partial || ++exceptions <= (items.length - start) / 2)) {
          (v.live ??= new WeakSet()).add(object);
          this.miss(reason);
          continue;
        }
        if (reason === 'velocity history' || reason === 'resource generation' || reason === 'texture pending' ||
            reason === 'pass' || reason === 'record released') v.dead = true;
        return stop(reason, object);
      }
      v.covered?.delete(object);
      r.drawnAt.slots.set(object, slot);
    }
    if (this.tree && this.tree !== g.tree && this.tree.beforeRegister === this.stamps.retire)
      this.tree.beforeRegister = undefined;
    this.tree = g.tree;
    this.tree.beforeRegister = this.stamps.retire;
    const motion = bindings.motionWords();
    if (plan.partial && before === slots.size && !removals?.length && !coverage && bindings.isCurrent()) return;
    if ((before === slots.size && !removals?.length && !glass.length && !coverage) ||
        !bindings.isCurrent() || !native.sceneViewInstall(this.db.handle, v.id,
        bindings.finish(), coverage, members.length ? new Uint32Array(members) : undefined, motion, removals)) {
      v.dead = true;
      return stop('resource lifetime');
    }
    this.stats.published += slots.size - before;
    v.clipVersion = v.clip?.version;
  }
}
