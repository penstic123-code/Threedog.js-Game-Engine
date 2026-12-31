// Reuse only the *existing*, depth-only targets of engine-owned cascades.
// Three still positions the lights, updates the shadow matrices, handles
// filters and owns the redraw budget. Never write a light's autoUpdate flag.
import { BasicShadowMap, PCFShadowMap, PCFSoftShadowMap, BufferAttribute, EventDispatcher, InterleavedBuffer, InstancedMesh, LightShadow, Material, Mesh,
  OrthographicCamera, ShadowNode,
  MeshBasicMaterial, MeshStandardMaterial, Object3D, StaticDrawUsage } from 'three/webgpu';
import { hasDirectAttributes, hasDrawNodes, perObjectDraw, staticFlag } from '../../../engine/render/staticGeometry.js';
import { listOf } from '../../../engine/render/materialClone.js';
import { cascadeShadowNodesOf, drawnShadowMap } from '../../../engine/render/threeCompat.js';
import { usesReceiverPlane } from '../../../engine/render/shadowBlur.tsl.js';
import { detailGeometry } from './detail.js';
import { updateRegions } from './shadowRegions.js';

const { onBeforeRender, onAfterRender } = Object3D.prototype;
const { onBeforeCompile, onBeforeRender: materialBefore } = Material.prototype;

// Compare values exactly, including mutable properties with no version.
// No hashes, stringify, per-frame arrays or changes to user objects.
export class Inputs {
  constructor() {
    this.values = [];
    this.identities = new WeakMap();
    this.generation = 0;
    this.epoch = -1;
    this.valid = false;
  }
  begin() { this.n = 0; this.same = this.valid; this.valid = false; }
  add(x) {
    // A camera can keep moving for minutes after a scene was unloaded.
    // Keep stable tokens in the last snapshot, never the objects/resources.
    if (x !== null && typeof x === 'object') {
      let token = this.identities.get(x);
      if (token === undefined) this.identities.set(x, token = Symbol());
      x = token;
    }
    const i = this.n++;
    if (!Object.is(this.values[i], x)) { this.same = false; this.values[i] = x; }
  }
  matrix(m) {
    const a = m.elements;
    for (let i = 0; i < a.length; i++) this.add(a[i]);
  }
  // Renderer-wide sampler settings affect mipmapped alpha coverage even
  // when neither Texture.version nor the shadow material has changed.
  viewState(backend) {
    // Check only the interval that writes this image. Do not compare a
    // different view's missed draw to the last frame's completed image.
    this.unreadyDraws = backend.unreadyDraws;
    this.add(this.historyRevision = backend.historyRevision);
    this.add(this.lodBias = backend.textureLodBias);
    this.add(this.anisotropy = backend.materialAnisotropy);
  }
  sameViewState(backend) {
    return this.unreadyDraws === backend.unreadyDraws && this.historyRevision === backend.historyRevision &&
      this.lodBias === backend.textureLodBias && this.anisotropy === backend.materialAnisotropy;
  }
  finish() {
    if (!this.same || this.n !== this.values.length) this.generation++;
    this.values.length = this.n;
    this.valid = true;
    return this.generation;
  }
}

export function attribute(k, a) {
  k.add(a);
  if (!a) return true;
  const data = a.isInterleavedBufferAttribute ? a.data : a;
  if (data.usage !== StaticDrawUsage || data.isStorageBufferAttribute ||
      data.isStorageInstancedBufferAttribute || data.isGLBufferAttribute ||
      data.onUploadCallback !== (a.isInterleavedBufferAttribute ? InterleavedBuffer : BufferAttribute).prototype.onUploadCallback) return false;
  if (k.resources) k.resources.watch(data);
  k.add(data); k.add(data.version); k.add(a.count);
  return true;
}

// A texture-to-texture copy can overwrite a sampled texture without
// changing Texture.version. Track only textures used as retained inputs.
const writes = new WeakMap();
export function textureWritten(t) {
  const generation = writes.get(t);
  if (generation !== undefined) writes.set(t, generation + 1);
}

export function alphaSource(k, t) {
  k.add(t);
  if (!t) return true;
  if (!t.isTexture || t.onUpdate || t.isRenderTargetTexture || t.isVideoTexture || t.isStorageTexture ||
      t.isExternalTexture || t.isFramebufferTexture || t.isDepthTexture) return false;
  if (k.resources) k.resources.watch(t, k.n - 1);
  if (!writes.has(t)) writes.set(t, 0);
  k.add(writes.get(t)); k.add(t.mapping); k.add(t.colorSpace); k.add(t.premultiplyAlpha);
  k.add(t.version); k.add(t.source); k.add(t.source?.version);
  k.add(t.channel); k.add(t.wrapS); k.add(t.wrapT); k.add(t.magFilter); k.add(t.minFilter);
  k.add(t.anisotropy); k.add(t.flipY); k.add(t.matrixAutoUpdate);
  if (t.matrixAutoUpdate) {
    k.add(t.offset.x); k.add(t.offset.y); k.add(t.repeat.x); k.add(t.repeat.y);
    k.add(t.center.x); k.add(t.center.y); k.add(t.rotation);
  } else k.matrix(t.matrix);
  return true;
}

// Reuse the same bounds and geometry identity for both depth and color
// history. Each pass adds its own material and extra vertex attributes.
export function geometryInputs(k, o, geo, detail) {
  if (!hasDirectAttributes(geo)) return false;
  k.add(geo); k.add(geo.drawRange.start); k.add(geo.drawRange.count);
  if (detail) k.add(detailGeometry(geo));
  if (!attribute(k, geo.index) || !attribute(k, geo.attributes.position) || !attribute(k, o.instanceMatrix)) return false;
  if (o.frustumCulled) {
    const b = o.boundingSphere ?? geo.boundingSphere;
    if (!b) return false;
    k.add(b.center.x); k.add(b.center.y); k.add(b.center.z); k.add(b.radius);
  }
  return true;
}

// A resident gather has already excluded camera/light children, custom
// hierarchy updates, query masks and stale projection descriptors. Detail
// pairs can be installed or released independently of the scene journal.
function published(g, c, detail) {
  return !detail && c?.scene && !c.pending && !c.fallback && g.contract === c &&
    g.contractRevision === c.revision && g.synced >= 0 && g.sourceWorld === g.db.world &&
    g.sourceWorld?.registration >= 0 && g.sourceWorld.contractRevision === c.revision &&
    g.sourceWorld.contract === c && g.canFilterShadows && !g.filteredLayers && g.linked === g.n;
}

// A retained depth can outlive its scene. Neither the numeric snapshot nor
// the disposal callback may keep a renderer, scene or resource alive.
function unsubscribe({ refs, release }) {
  for (const ref of refs) ref.deref()?.removeEventListener('dispose', release);
}
const retired = new FinalizationRegistry(unsubscribe);
function onRelease(token) {
  return () => { token.released = true; };
}
class CasterResources {
  constructor(c) {
    this.owner = new WeakRef(c);
    this.content = c.content;
    this.seen = new WeakMap();
    this.refs = [];
    this.maps = [];
    this.token = { released: false };
    this.release = onRelease(this.token);
    retired.register(this, { refs: this.refs, release: this.release }, this);
  }
  watch(resource, offset) {
    const prior = this.seen.get(resource);
    if (prior) {
      // A previous map's matrixAutoUpdate can change its stream length.
      if (offset !== undefined) prior.offset = offset;
      return;
    }
    // InterleavedBuffer has a version but no disposal event in r188.
    // Never call custom listener hooks while inspecting a shadow input.
    if (resource.addEventListener !== EventDispatcher.prototype.addEventListener ||
        resource.removeEventListener !== EventDispatcher.prototype.removeEventListener ||
        !Object.isExtensible(resource)) {
      this.untracked = true;
      return;
    }
    const ref = new WeakRef(resource);
    resource.addEventListener('dispose', this.release);
    this.refs.push(ref);
    if (offset === undefined) this.seen.set(resource, true);
    else {
      const entry = { ref, offset };
      this.seen.set(resource, entry);
      this.maps.push(entry);
    }
  }
  clear() {
    retired.unregister(this);
    unsubscribe(this);
  }
  // Read only the distinct cutout sources. Texture copies, uploads and UV
  // transforms can change outside a material edit. Compare against the
  // original stream without overwriting it (dirty tiles need old values).
  matches(inputs) {
    for (const { ref, offset } of this.maps) {
      const t = ref.deref();
      this.inputs = inputs;
      this.n = offset;
      this.same = true;
      if (!t || !alphaSource(this, t) || !this.same) return false;
    }
    return !this.token.released;
  }
  add(x) {
    if (x !== null && typeof x === 'object') x = this.inputs.identities.get(x);
    if (!Object.is(this.inputs.values[this.n++], x)) this.same = false;
  }
  matrix(m) { Inputs.prototype.matrix.call(this, m); }
}

function casters(k, g, detail, resources, stats) {
  k.indices.length = 0;
  k.add(detail);
  // This is the same flat selection as the shadow camera. A JS projection
  // subtree (LOD, clip, custom layers, etc.) can change it for each view.
  for (let i = 0; i < g.workCount; i++) if (!g.workLight[i]) return false;
  for (let i = 0; i < g.n; ++i) {
    if (stats) stats.casterChecks++;
    const o = g.objects[i];
    if (o.castShadow !== true) continue;
    const same = k.same, ordinal = k.indices.length;
    // Alpha and culling fields have variable length. The same object at
    // the same stream offset can still have moved to another tile slot.
    k.same = k.offsets[ordinal] === k.n;
    k.offsets[ordinal] = k.n;
    const m = o.material, geo = o.geometry;
    if (!m || !geo || (o.constructor !== Mesh && o.constructor !== InstancedMesh) || perObjectDraw(o) ||
        o.morphTargetInfluences || o.morphTexture ||
        geo.indirect || geo.isInstancedBufferGeometry || geo.morphAttributes.position ||
        (m.constructor !== MeshStandardMaterial && m.constructor !== MeshBasicMaterial) ||
        m.allowOverride !== true || m.displacementMap || m.alphaHash || m.clippingPlanes?.length || listOf(m)?.length ||
        m.onBeforeRender !== materialBefore || m.onBeforeCompile !== onBeforeCompile ||
        hasDrawNodes(m)) return false;
    if (resources) {
      resources.watch(geo); resources.watch(m);
      if (o.isInstancedMesh) resources.watch(o);
    }
    k.add(o); k.add(o.visible); k.add(o.layers.mask); k.add(o.count); k.add(o.frustumCulled);
    k.matrix(o.matrixWorld);
    if (!geometryInputs(k, o, geo, detail)) return false;
    k.add(m); k.add(m.version); k.add(m.visible); k.add(m.side); k.add(m.shadowSide);
    k.add(m.transparent); k.add(m.alphaTest); k.add(m.opacity); k.add(m.vertexColors);
    if (m.alphaTest > 0 || m.alphaMap || m.transparent) {
      if (!alphaSource(k, m.map) || !alphaSource(k, m.alphaMap) || !attribute(k, geo.attributes.color) ||
          !attribute(k, o.instanceColor)) return false;
      for (let n = 0; n < 4; n++) if (!attribute(k, geo.attributes[n ? 'uv' + n : 'uv'])) return false;
    }
    // Reuse the exact whole-map input check. A changed position in the
    // ordered set also invalidates both the old and new footprints.
    k.indices.push(i);
    if (staticFlag(o) === false) k.same = k.stable = false;
    if (!k.same || !k.versions[ordinal]) k.versions[ordinal] = ++k.sequence;
    k.same = k.same && same;
  }
  k.offsets.length = k.versions.length = k.indices.length;
  return true;
}

// A sibling's renderShadow/updateMatrices runs after the shared caster
// snapshot. It may change any caster or install a callback before this view.
// Check the short list of shadow owners, never rescan the scene per cascade.
export function stockCascadeUpdates(node, g) {
  if (!g || !node) return false;
  const serial = g.serial ?? g.epoch;
  if (g.customShadowSerial === serial) return false;
  const proto = ShadowNode.prototype;
  for (const n of cascadeShadowNodesOf(node)) {
    const s = n.shadow, camera = s.camera;
    if (n.updateBefore !== proto.updateBefore || n.updateReference !== proto.updateReference ||
        n.updateShadow !== proto.updateShadow || n.renderShadow !== proto.renderShadow ||
        n.getShadowRenderObjectFunction !== proto.getShadowRenderObjectFunction ||
        s.updateMatrices !== LightShadow.prototype.updateMatrices || s._updateMatrix !== LightShadow.prototype._updateMatrix ||
        camera.lookAt !== OrthographicCamera.prototype.lookAt || camera.updateMatrixWorld !== OrthographicCamera.prototype.updateMatrixWorld) {
      // A hook can remove itself after changing a later caster.
      g.customShadowSerial = serial;
      return false;
    }
  }
  return true;
}

export function stockCascade(g, camera) {
  for (let j = 0; j < g.workCount; j++) {
    const node = g.work[j].shadow?.shadowNode;
    if (!node?.isEngineCascade) continue;
    for (const n of cascadeShadowNodesOf(node)) if (n.shadow.camera === camera) return stockCascadeUpdates(node, g) ? n : null;
  }
  return null;
}

export class CascadeReuse {
  constructor() {
    this.depths = new WeakMap();
    this.inputs = new WeakMap();
    this.hits = 0;
  }
  // Also covers an external clear, texture copy or a render without reuse.
  written(depth) {
    const entry = depth && this.depths.get(depth);
    if (entry) entry.valid = false;
  }

  // The adaptive pass scheduler and exact depth reuse must agree about
  // changes to cutouts, transforms and writable instance data.
  inputsFor(g, detail) {
    let inputs = this.inputs.get(g);
    if (!inputs) {
      inputs = new Inputs();
      inputs.indices = []; inputs.versions = []; inputs.offsets = []; inputs.sequence = 0;
      this.inputs.set(g, inputs);
    }
    const serial = g.serial ?? g.epoch;
    if (inputs.busy) { inputs.interrupted = true; return null; }
    const c = g.db?.contract, revision = c?.revision;
    const active = published(g, c, detail);
    let resources = inputs.resources;
    const same = inputs.epoch === serial && inputs.detail === detail;
    if (same && (!resources || !inputs.valid)) return inputs.valid ? inputs : null;
    inputs.busy = true;
    inputs.interrupted = false;
    try {
      const released = resources?.token.released;
      if (resources && (released || !active || resources.owner.deref() !== c || resources.content !== c.content)) {
        resources.clear();
        resources = inputs.resources = null;
        if (released) {
          inputs.valid = false;
          inputs.offsets.length = 0;
        }
      }
      if (resources && inputs.valid && inputs.revision === revision && (same || (inputs.stable && !resources.untracked)) &&
          g.customShadowSerial === inputs.customShadowSerial &&
          resources.matches(inputs) && !inputs.interrupted && !c.pending && !c.fallback &&
          revision === c.revision && (g.serial ?? g.epoch) === serial) {
        if (!same) c.stats.casterReuses++;
        inputs.epoch = serial;
        return inputs;
      }
      if (active && !resources) inputs.resources = resources = new CasterResources(c);
      inputs.detail = detail;
      inputs.stable = true;
      inputs.begin();
      if (casters(inputs, g, detail, resources, c?.stats) && !inputs.interrupted &&
          (g.serial ?? g.epoch) === serial && !resources?.token.released &&
          (!active || (published(g, c, detail) && c.revision === revision))) {
        inputs.finish();
        inputs.revision = revision;
        inputs.customShadowSerial = g.customShadowSerial;
      } else {
        inputs.values.length = inputs.offsets.length = 0;
      }
      inputs.epoch = serial;
      return inputs.valid ? inputs : null;
    } catch (err) {
      inputs.valid = false;
      inputs.offsets.length = 0;
      throw err;
    } finally {
      inputs.busy = false;
    }
  }

  // null = ordinary pass. A returned entry becomes valid only after the
  // nested render finishes successfully. An identical valid entry is a hit.
  before(r, scene, camera, g) {
    if (g) g.cascadeCamera = null;
    if (r._nativeDrawing.policy?.views === false) return null;
    const type = r.shadowMap.type, target = r.getRenderTarget();
    if (!g || g.epoch !== r._renderEpoch || !target?.depthTexture || target.textures.length !== 0 ||
        target.scissorTest || !camera.isOrthographicCamera || camera.isArrayCamera || !r.records.enabled || r.records.probe ||
        r.backend._stream.step || r.backend._compileScope ||
        r._nativeDrawing.verify || r._currentRenderBundle || r._precompilationState ||
        scene.matrixWorldAutoUpdate || scene.onBeforeRender !== onBeforeRender || scene.onAfterRender !== onAfterRender ||
        r.shadowMap.transmitted || (type !== BasicShadowMap && type !== PCFShadowMap && type !== PCFSoftShadowMap)) return null;
    const node = stockCascade(g, camera);
    const scheduler = r._nativeDrawing.secondary, engine = scheduler.engine;
    const source = engine?._cascades?.light;
    if (!node || node.shadowMap !== target || !node.shadow.autoUpdate || r.shadowMap.autoUpdate === false ||
        engine?.draw || engine?.quality?.pending || (source && (!source.shadow.autoUpdate || engine._gameLights?.budgeted(source))) ||
        drawnShadowMap(r, node.shadow) !== target ||
        r.getRenderObjectFunction() !== node.getShadowRenderObjectFunction(r, node.shadow)) return null;
    if (g.canFilterShadows && g.nonCasters !== 0 && r.getRenderObjectFunction()?.shadowType === type) g.cascadeCamera = camera;

    // A changed view must draw anyway. Do not scan thousands of casters
    // while the camera is moving. After motion, one matching view records
    // a baseline before reuse starts again.
    const depth = target.depthTexture;
    let entry = this.depths.get(depth);
    if (!entry) {
      entry = { view: new Inputs(), source: null, generation: -1, valid: false };
      this.depths.set(depth, entry);
    }
    const view = entry.view;
    view.begin();
    view.add(node); view.add(target); view.add(depth.version); view.add(r.backend.get(depth).id);
    view.add(target.width); view.add(target.height); view.add(target.samples);
    const vp = target.viewport;
    view.add(vp.x); view.add(vp.y); view.add(vp.z); view.add(vp.w);
    view.add(r.getActiveCubeFace()); view.add(r.getActiveMipmapLevel()); view.add(r.getClearDepth());
    view.add(camera.layers.mask); view.add(camera.reversedDepth); view.add(type); view.add(usesReceiverPlane(camera));
    view.add(r.opaque); view.add(r.transparent);
    // Invalidate the entire map, including tiles outside moving casters.
    view.viewState(r.backend);
    // Report the first incompatible component. XY alone still requires
    // a redraw: no claim about texel alignment or overlap is implied.
    let reason = !view.generation ? 'views.cascadeCold' : !view.same ? 'views.cascadeSettings' : null;
    view.matrix(camera.projectionMatrix);
    if (!view.same) reason ??= 'views.cascadeProjection';
    const m = camera.matrixWorldInverse.elements;
    for (let i = 0; i < 12; i++) view.add(m[i]);
    view.add(m[15]);
    if (!view.same) reason ??= 'views.cascadeBasis';
    view.add(m[14]);
    if (!view.same) reason ??= 'views.cascadeDepth';
    view.add(m[12]); view.add(m[13]);
    const last = view.generation;
    if (view.finish() !== last) {
      const evidence = r._nativeDrawing.evidence;
      if (evidence) {
        evidence.changedViews++;
        evidence.skip(reason ?? 'views.cascadeXY');
      }
      entry.valid = false;
      return null;
    }
    const inputs = this.inputsFor(g, scheduler.level > 1 && !!scheduler.adaptive);
    if (!inputs) return r._nativeDrawing.evidence?.skip('views.casterInputs') ?? null;
    const retain = entry.valid && entry.source === inputs && !node.shadow.needsUpdate && !r.shadowMap.needsUpdate;
    if (retain && entry.generation === inputs.generation) {
      g.cascadeCamera = null;
      this.hits++;
      return true;
    }
    // updateRegions mutates the tile versions while computing footprints.
    // If a later attribute read throws, the next attempt must rebuild all.
    entry.valid = false;
    if (entry.source && entry.generation !== inputs.generation && r._nativeDrawing.evidence)
      r._nativeDrawing.evidence.changedCasters++;
    entry.depthId = r.backend.get(depth).id;
    entry.accepted = entry.active = false;
    const whole = vp.x === 0 && vp.y === 0 && vp.z === target.width && vp.w === target.height;
    const tiled = whole && !target.samples && !scheduler.adaptive;
    entry.region = tiled ? updateRegions(entry, inputs, g, target, camera, retain) : null;
    if (!tiled) entry.tiles = null;
    entry.source = inputs;
    entry.generation = inputs.generation;
    return entry;
  }
}
