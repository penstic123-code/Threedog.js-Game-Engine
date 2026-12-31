// Resident views borrow programs, geometry and textures. Native patches
// use independent storage so Three's live uniform shadows stay coherent.
import { Matrix4 } from 'three/src/math/Matrix4.js';
import VelocityNode from 'three/src/nodes/accessors/VelocityNode.js';
import { AmbientLightNode, DirectionalLightNode, HemisphereLightNode, Node, PointLightNode } from 'three/webgpu';
import { cameraProjectionMatrix, cameraViewMatrix, cameraPosition, cameraWorldMatrix,
  lightPosition, lightTargetPosition, lightViewPosition, renderGroup } from 'three/tsl';
import RenderObject from 'three/src/renderers/common/RenderObject.js';
import { NodeUpdateType } from 'three/src/nodes/core/constants.js';
import PMREMNode from 'three/src/nodes/pmrem/PMREMNode.js';
import { native } from '../addon.js';
import { updateRecordUniforms, viewRecordIssue } from './records.js';
import { isStockVelocity } from './motion.js';
import { beforeSettled } from './reflection.js';
import { denseSurface, instanceRange, rangeCandidate, rangeProjection } from './instanceRange.js';
import { setRecordInstances } from '../CommandStream.js';

// Keep only idle, untyped storage. Before use, either an ordered uniform
// write or a view patch replaces every shader input. GPU draws retain
// their versioned allocation, never a pointer to this CPU shadow.
const pools = new WeakMap();
const idleLimit = 4096, byteLimit = 4 * 1024 * 1024;
function poolFor(renderer) {
  let pool = pools.get(renderer);
  if (!pool) {
    pool = { free: new Map(), count: 0, bytes: 0 };
    pools.set(renderer, pool);
  }
  return pool;
}

function acquire(renderer, byteLength) {
  const pool = poolFor(renderer), list = pool.free.get(byteLength);
  if (list) {
    const owner = list.pop();
    if (!list.length) pool.free.delete(byteLength);
    --pool.count;
    pool.bytes -= byteLength;
    return owner;
  }
  const owner = { byteLength, buffer: null, onUniformRejected: null };
  renderer.backend.createUniformBuffer(owner);
  return owner;
}

function recycle(renderer, owner) {
  owner.buffer = owner.onUniformRejected = null;
  const pool = poolFor(renderer), size = owner.byteLength;
  if (pool.count >= idleLimit || pool.bytes + size > byteLimit) {
    renderer.backend.destroyUniformBuffer(owner);
    return;
  }
  let list = pool.free.get(size);
  if (!list) pool.free.set(size, list = []);
  list.push(owner);
  pool.bytes += size;
  ++pool.count;
}

// Keep a single reader inline for the common one-record/one-slot case.
// Entries carry their current slot, so renumbering needs no index walks.
function retain(index, key, entry) {
  const readers = index.get(key);
  if (!readers) index.set(key, entry);
  else if (readers instanceof Set) readers.add(entry);
  else if (readers !== entry) index.set(key, new Set([readers, entry]));
  return !readers;
}

function release(index, key, entry) {
  const readers = index.get(key);
  if (readers instanceof Set) {
    readers.delete(entry);
    if (readers.size) return false;
  } else if (readers !== entry) return false;
  return index.delete(key);
}

function layout(rec) {
  const { state, cls, ro } = rec;
  // Shadow references have OBJECT update frequency in r188 even when
  // their destination is the shared render group.
  const updates = state.updateNodes.filter(n => n.updateType !== NodeUpdateType.OBJECT ||
    n === cls.velocity || cls.splitBuffers?.has(n) || n.node?.groupNode?.shared || n.uniformNode?.groupNode?.shared);
  const groups = rec.uniforms.filter(b => b.groupNode.shared);
  const scratch = rec.groups.map(b => b.clone());
  return { members: new Set(), ro, updates, groups, scratch, before: state.updateBeforeNodes, velocity: cls.velocity,
    clipping: rec.clipping, clippingVersion: rec.clippingVersion, key: ro.initialNodesCacheKey };
}

// r188's single-camera TSL accessors are Fn(...).once() wrappers. Resolve
// their actual shared UniformNodes by identity, never by a shader label.
const cameraAccessors = new Map(Object.entries({ cameraProjectionMatrix, cameraViewMatrix, cameraPosition, cameraWorldMatrix })
  .map(([name, call]) => [name, call.shaderNode?.jsFunc]));
const { updateReference, getUpdateType } = Node.prototype;
const dynamicKey = RenderObject.prototype.getDynamicCacheKey;

function standardInputs(p) {
  const { ro, updates, groups, velocity } = p, group = groups[0];
  if (!native.scenePatchViewGroups || p.before.length || groups.length !== 1 ||
      !group.isNodeUniformsGroup || group.groupNode !== renderGroup || !group.uniforms.length ||
      ro.camera.isArrayCamera || ro.getDynamicCacheKey !== dynamicKey) return null;
  const known = new Set([renderGroup]);
  if (velocity) {
    known.add(velocity);
    known.add(velocity.previousProjectionMatrix);
    known.add(velocity.previousCameraViewMatrix);
    known.add(velocity.currentProjectionMatrix);
  }
  for (const n of updates) {
    const accessor = cameraAccessors.get(n.name);
    if (accessor && accessor(ro) === n) known.add(n);
    const proto = Object.getPrototypeOf(n);
    if (proto !== AmbientLightNode.prototype && proto !== DirectionalLightNode.prototype &&
        proto !== HemisphereLightNode.prototype && proto !== PointLightNode.prototype) continue;
    if (n.update !== proto.update || n.light.colorNode || n.shadowNode) return null;
    known.add(n);
    known.add(n.colorNode);
    if (proto === DirectionalLightNode.prototype) {
      known.add(lightPosition(n.light));
      known.add(lightTargetPosition(n.light));
    } else if (proto === HemisphereLightNode.prototype) {
      known.add(n.lightPositionNode);
      known.add(n.groundColorNode);
    } else if (proto === PointLightNode.prototype) {
      known.add(n.cutoffDistanceNode);
      known.add(n.decayExponentNode);
      const resolve = lightViewPosition(n.light).shaderNode?.jsFunc;
      if (resolve) known.add(resolve(ro));
    }
  }
  for (const n of updates) {
    if (!known.has(n) || n.updateReference !== updateReference || n.getUpdateType !== getUpdateType ||
        (n !== velocity && n.updateType !== NodeUpdateType.RENDER && n.updateType !== NodeUpdateType.FRAME)) return null;
  }
  if (group.uniforms.some(u => !known.has(u.nodeUniform.node))) return null;
  // The render-world contract retires changed object flags. Reuse Three's
  // key function for the live scene, lights and renderer context.
  return { guards: updates.map(node => ({ node, update: node.update, type: node.updateType })),
    _nodes: ro._nodes, renderer: ro.renderer, scene: ro.scene, camera: ro.camera, lightsNode: ro.lightsNode,
    material: { isShadowPassMaterial: ro.material.isShadowPassMaterial }, object: { receiveShadow: ro.object.receiveShadow } };
}

// Consecutive standard layouts consume a single source pack. A special
// callback or nested pass splits the sequence and keeps its original place.
function refreshPlan(layouts, backend) {
  const steps = [];
  let step;
  for (const p of layouts.values()) {
    if (!p.shared) {
      steps.push(p);
      step = null;
      continue;
    }
    const group = p.groups[0];
    if (!step) {
      const pack = group.clone();
      pack.uniforms = [];
      steps.push(step = { pack, keys: [], updates: [], velocity: null, fields: new Map(), rows: [], groups: 0 });
    }
    if (!step.keys.some(k => k.key === p.key && k.clipping === p.clipping && k.clippingVersion === p.clippingVersion))
      step.keys.push({ key: p.key, input: p.shared, clipping: p.clipping, clippingVersion: p.clippingVersion });
    if (p.velocity) step.velocity = p.velocity;
    // NodeFrame calls each standard source once per render/frame. A
    // replaced onRenderUpdate on a stock accessor can still inspect the
    // first consumer. Retain only that context until membership changes.
    const context = { object: p.ro.object, material: p.ro.material };
    for (const guard of p.shared.guards)
      if (!step.updates.some(u => u.node === guard.node)) step.updates.push({ ...guard, context });
    const fields = [];
    for (const u of group.uniforms) {
      const node = u.nodeUniform.node;
      let source = step.fields.get(node);
      if (!source) {
        // UniformsGroup.byteLength assigns offsets and indices. Never
        // let the combined layout mutate the shader's own wrappers.
        source = Object.create(u);
        step.fields.set(node, source);
        step.pack.addUniform(source);
      }
      fields.push([source, u]);
    }
    step.rows.push([backend.get(p.owner).id, fields]);
    ++step.groups;
  }
  for (const step of steps) if (step.pack) {
    const words = [];
    step.input = step.pack.buffer;
    for (const [id, fields] of step.rows) {
      words.push(id, fields.length);
      for (const [source, u] of fields) words.push(source.offset, u.offset, u.itemSize);
    }
    step.ranges = Uint32Array.from(words);
    step.fields = step.rows = null;
  }
  return steps;
}

function textureIssue(r, rec) {
  for (let i = 0; i < rec.textures.length; ++i) {
    const b = rec.textures[i], t = b.texture;
    const quality = r._nativeDrawing.secondary?.engine?.quality;
    const viewTexture = (quality && t === quality._aoSet?.map.value) || rec.state.updateBeforeNodes.some(
      n => n.shadowMap?.depthTexture === t || (n instanceof PMREMNode && n._texture?.value === t));
    if (b.store || t.isStorageTexture || t.isVideoTexture || t.isExternalTexture ||
        (!viewTexture && (t.isRenderTargetTexture || t.isDepthTexture ||
          (rec.cls.textureKeys[i] === undefined && !t.isDataTexture)))) return 'dynamic texture';
    const data = r._textures.get(t);
    // bindingIssue already checks lagging followers against the uploaded
    // texture and sampler. Their private version can lag a shared upload.
    if (data.isDefaultTexture || (!viewTexture && data.version !== t.version) ||
        (b.isSampledTexture && data.generation !== b.generation)) return 'texture pending';
  }
  return null;
}

export class ViewBindings {
  constructor(renderer) {
    this.renderer = renderer;
    this.invalid = false;
    this.dirtySlots = new Set();
    this.layouts = new Map();
    this.entries = new Map();
    this.records = new Map();
    this.resources = new Map();
    this.invalidate = event => this.invalidateResource(event?.target);
    this.pending = [];
    this.words = 2;
    this.buffers = new Map();
    this.textures = renderer.backend._samplerGeneration ?? renderer.backend._texReallocGen;
  }

  get valid() { return !this.invalid && !this.dirtySlots.size; }

  exclusiveBuffer(buffer) {
    const readers = this.buffers.get(buffer);
    return readers instanceof Set ? readers.size === 1 : !!readers;
  }

  invalidateResource(key) {
    if (key == null) { this.invalid = true; return; }
    const readers = this.records.get(key) ?? this.resources.get(key) ?? this.buffers.get(key);
    if (readers instanceof Set) {
      for (const entry of readers) this.dirtySlots.add(entry.slot);
    } else if (readers) this.dirtySlots.add(readers.slot);
  }

  remap(moves) {
    const targets = new Map();
    for (const [from, to] of moves) {
      const entry = this.entries.get(from);
      if (!entry) continue;
      if (entry.pending || !Number.isInteger(to) || to < 0 || to > 0xffffffff ||
          targets.has(to) || (this.entries.has(to) && !moves.has(to))) return false;
      targets.set(to, entry);
    }
    const dirty = [];
    for (const [to, entry] of targets) {
      this.entries.delete(entry.slot);
      if (this.dirtySlots.delete(entry.slot)) dirty.push(to);
    }
    for (const [to, entry] of targets) {
      entry.slot = to;
      this.entries.set(to, entry);
    }
    for (const slot of dirty) this.dirtySlots.add(slot);
    return true;
  }

  static releasePool(renderer) {
    const pool = pools.get(renderer);
    if (!pool) return;
    for (const list of pool.free.values())
      while (list.length) renderer.backend.destroyUniformBuffer(list.pop());
    pools.delete(renderer);
  }

  get owned() {
    return Array.from(this.entries.values()).flatMap(entry => entry.owners);
  }

  isCurrent() {
    const r = this.renderer;
    return this.valid && this.textures === (r.backend._samplerGeneration ?? r.backend._texReallocGen);
  }

  add(rec, slot, merged = false, sources) {
    const r = this.renderer, backend = r.backend;
    if (!this.isCurrent()) return 'resource generation';
    if (!Number.isInteger(slot) || slot < 0 || slot > 0xffffffff || this.entries.has(slot)) return 'slot';
    const problem = viewRecordIssue(r, rec) || textureIssue(r, rec);
    if (problem) return problem;
    const { ro, state, cls } = rec;
    if (this.ctx && (this.ctx !== rec.ctx || this.scene !== ro.scene || this.camera !== ro.camera ||
        this.lights !== rec.lightsNode || this.pass !== rec.passId)) return 'different view';
    const ranged = r._nativeDrawing.policy.ranges && rangeCandidate(ro.object, rec.vertexCount, rec.instanceCount) &&
      (!r._meshRuns?.projected.has(ro.object) || denseSurface(rec.vertexCount, rec.instanceCount));
    const edges = ranged ? instanceRange(ro, rec.vertexCount, rec.instanceCount, true) : null;
    if (ranged && !edges) return 'range selection';
    const program = this.layouts.get(state) ?? layout(rec);
    const draw = rec.draw.slice();
    if (edges) setRecordInstances(draw, 0, rec.instanceCount);
    else if (draw[4] !== rec.instanceCount || draw[6]) return 'draw range';
    let index = 11 + draw[9], group = 0, shared = 0, sharedOffset;
    const offsets = [];
    for (const bg of ro.getBindings()) {
      for (const b of bg.bindings) {
        const id = b.isUniformBuffer ? backend.get(b).id :
          b.isSampledTexture ? backend.get(b.texture).id : backend.get(b).sampler;
        if (!id || draw[index] !== id) return 'binding handle';
        if (b.isUniformBuffer) {
          if (!b.isNodeUniformsGroup && !(b.isNodeUniformBuffer && b.groupNode.shared &&
              cls.splitBuffers?.has(b.nodeUniform))) return 'uniform buffer';
          if (b.groupNode.shared) {
            if (program.groups[shared++] !== b) return 'shared layout';
            sharedOffset = index;
          } else {
            if (rec.groups[group++] !== b) return 'object layout';
            offsets.push(index);
          }
        }
        index++;
      }
    }
    if (index !== draw.length || group !== cls.groupCount || shared !== program.groups.length) return 'binding layout';

    // Ask the same TSL nodes to resolve material references and model
    // transforms. Do not copy the last representative's object bytes.
    r._nodes.updateForRender(ro);
    if (merged && cls.velocity && !cls.velocity.previousModelWorldMatrix.value.equals(ro.object.matrixWorld)) return 'velocity history';
    if (!this.isCurrent() || rec.dead) return 'record released';
    const owners = [], buffers = [backend.get(ro.pipeline)], resources = [ro.geometry, rec.material];
    if (rec.source) resources.push(rec.source);
    // A color palette owns a white proxy material. Source materials
    // can stop being eligible without changing the proxy's own version.
    if (sources) {
      const seen = new Set(resources);
      for (const o of sources) if (!seen.has(o.material)) {
        seen.add(o.material);
        resources.push(o.material);
      }
    }
    // Snapshot the actual allocation owners. A record can be recaptured
    // with different arrays before the old view is retired.
    for (let i = 0; i < rec.attrs.length; i += 3) buffers.push(backend.get(rec.attrs[i]));
    for (const b of program.groups) buffers.push(backend.get(b));
    for (const b of rec.textures) {
      buffers.push(backend.get(b.texture));
      resources.push(b.texture);
    }
    const entry = { slot, rec, state, merged, owners, buffers, resources };
    this.entries.set(slot, entry);
    for (const data of buffers)
      if (retain(this.buffers, data, entry)) (data.viewReaders ??= new Set()).add(this);
    for (const resource of resources)
      if (retain(this.resources, resource, entry)) resource.addEventListener('dispose', this.invalidate);
    if (retain(this.records, rec, entry)) (rec.views ??= new Set()).add(this);
    if (!program.members.size) {
      this.plan = null;
      this.layouts.set(state, program);
      program.shared = standardInputs(program);
      if (program.shared) program.owner = acquire(r, program.groups[0].buffer.byteLength);
    }
    if (program.shared) draw[sharedOffset] = backend.get(program.owner).id;
    program.members.add(entry);
    for (let i = 0; i < group; ++i) {
      // CommandStream copies the bytes synchronously. Keep one packer per
      // layout and only the allocation owner for each installed object.
      const pack = program.scratch[i];
      pack.update();
      pack.clearUpdateRanges();
      const owner = acquire(r, pack.buffer.byteLength);
      owners.push(owner);
      owner.onUniformRejected = this.invalidate;
      owner.buffer = pack.buffer;
      try { backend.updateBinding(owner); }
      finally { owner.buffer = null; }
      draw[offsets[i]] = backend.get(owner).id;
    }
    this.ctx = rec.ctx;
    this.scene = ro.scene;
    this.override = ro.scene.overrideMaterial;
    this.mrt = r.getMRT();
    this.camera = ro.camera;
    this.lights = rec.lightsNode;
    this.pass = rec.passId;
    if (edges) {
      this.cameraWords ??= new Float64Array(33);
      this.words += 16 + edges.matrices.length;
    }
    entry.pending = true;
    this.pending.push({ slot, draw, edges, entry });
    this.words += draw.length + 2;
    return null;
  }

  remove(slot) {
    const entry = this.entries.get(slot);
    if (!entry || entry.pending) return false;
    const { rec, state, resources, buffers, owners } = entry;
    this.entries.delete(slot);
    this.dirtySlots.delete(slot);
    if (release(this.records, rec, entry)) rec.views.delete(this);
    for (const resource of resources)
      if (release(this.resources, resource, entry)) resource.removeEventListener('dispose', this.invalidate);
    for (const data of buffers)
      if (release(this.buffers, data, entry)) data.viewReaders.delete(this);
    const program = this.layouts.get(state);
    program.members.delete(entry);
    if (!program.members.size) {
      this.plan = null;
      this.layouts.delete(state);
      if (program.owner) recycle(this.renderer, program.owner);
    } else if (!program.ro || program.ro === rec.ro) {
      this.plan = null;
      const next = program.members.values().next().value;
      // A released representative can already have lost its node state.
      // Wait until the next surviving member is safe to inspect.
      if (this.dirtySlots.has(next.slot)) program.ro = null;
      else {
        const replacement = layout(next.rec);
        replacement.members = program.members;
        replacement.shared = program.shared;
        replacement.owner = program.owner;
        this.layouts.set(state, replacement);
      }
    }
    for (const owner of owners) recycle(this.renderer, owner);
    return true;
  }

  motionWords() {
    let size = 0;
    for (const { entry } of this.pending)
      if (!entry.merged) size += 3 + entry.owners.length + entry.rec.cls.patches.length;
    const words = new Uint32Array(size);
    let p = 0;
    for (const { slot, entry } of this.pending) {
      if (entry.merged) continue;
      const patches = entry.rec.cls.patches;
      words[p++] = slot;
      words[p++] = entry.owners.length;
      words[p++] = patches.length / 3;
      for (const owner of entry.owners) words[p++] = this.renderer.backend.get(owner).id;
      words.set(patches, p);
      p += patches.length;
    }
    return words;
  }

  // r188 stores history by camera, object and frame in the VelocityNode
  // module. A private instance reads it without changing the live draw.
  _velocity(camera, object, velocity) {
    const node = this.motion ??= new VelocityNode();
    node.projectionMatrix = velocity.projectionMatrix;
    try { node.update({ frameId: this.renderer._nodes.nodeFrame.frameId, camera, object }); }
    finally { node.projectionMatrix = null; }
    return node;
  }

  previous(slots, camera) {
    const velocity = this.renderer.getMRT()?.outputNodes?.velocity;
    if (!this.isCurrent() || camera !== this.camera || !isStockVelocity(velocity)) return null;
    for (const slot of slots) {
      const entry = this.entries.get(slot);
      if (!entry || entry.merged || entry.rec.cls.velocity !== velocity) return null;
    }
    const matrices = new Float64Array(16 * slots.length);
    for (let i = 0; i < slots.length; ++i) {
      const object = this.entries.get(slots[i]).rec.ro.object;
      this._velocity(camera, object, velocity).previousModelWorldMatrix.value.toArray(matrices, 16 * i);
    }
    return matrices;
  }

  projection(camera, coverage) {
    if (coverage) this.cameraWords ??= new Float64Array(33);
    return this.cameraWords && rangeProjection(camera, this.cameraWords);
  }

  finish() {
    // v2 adds one metadata length per item, then optional binary64 sphere
    // and error support, followed by binary32 instance matrices.
    const words = new Uint32Array(this.words + (this.cameraWords ? this.pending.length : 0));
    words[0] = this.cameraWords ? 2 : 1;
    words[1] = this.pending.length;
    let p = 2;
    for (const { slot, draw, edges, entry } of this.pending) {
      entry.pending = false;
      words[p++] = slot;
      words[p++] = draw.length;
      words.set(draw, p);
      p += draw.length;
      if (this.cameraWords) words[p++] = edges ? 16 + edges.matrices.length : 0;
      if (edges) {
        words.set(new Uint32Array(edges.support.buffer), p);
        words.set(edges.matrices, p + 16);
        p += 16 + edges.matrices.length;
      }
    }
    this.pending.length = 0;
    this.words = 2;
    this.plan ??= refreshPlan(this.layouts, this.renderer.backend);
    return words;
  }

  _shared(step, camera, stats) {
    const r = this.renderer, velocity = step.velocity;
    for (const k of step.keys) {
      if (dynamicKey.call(k.input) !== k.key || (k.clipping && k.clipping.version !== k.clippingVersion)) return 'view state';
    }
    if (velocity && (!isStockVelocity(velocity) || r.getMRT()?.outputNodes?.velocity !== velocity)) return 'velocity';
    let frame, current;
    for (const { node, update, type, context } of step.updates) {
      if (node.updateReference !== updateReference || node.getUpdateType !== getUpdateType ||
          node.update !== update || node.updateType !== type) return 'view state';
      if (context !== current) {
        current = context;
        frame = r._nodes.getNodeFrame(r, this.scene, context.object, camera, context.material);
      }
      if (stats) ++stats.sharedUpdates;
      this._update(frame, node, velocity, camera);
    }
    if (!this.isCurrent()) return 'resource generation';
    const ready = step.ready;
    step.ready = false;
    const changed = step.pack.update();
    step.pack.clearUpdateRanges();
    if (changed || !ready) {
      // Pooled owners can still have ordered writes from their previous
      // users. Flush before writing the private shadow and record no GPU
      // command here. DrawRecorder resolves its exact version at draw time.
      const stream = r.backend._stream;
      if (stream.pos) stream.flush();
      if (!this.isCurrent() || r._currentRenderContext !== this.ctx) return 'resource generation';
      native.scenePatchViewGroups(step.ranges, step.input);
      if (stats) stats.sharedGroups += step.groups;
    }
    step.ready = true;
    return null;
  }

  _update(frame, n, velocity, camera) {
    if (n !== velocity) return frame.updateNode(n);
    // The layout representative may be invisible. Advance only camera
    // history here, leaving selected objects to previous().
    const node = this._velocity(camera, this.placeholder ??= { matrixWorld: new Matrix4() }, n);
    n.previousProjectionMatrix.value.copy(node.previousProjectionMatrix.value);
    n.previousCameraViewMatrix.value.copy(node.previousCameraViewMatrix.value);
    n.currentProjectionMatrix.value.copy(node.currentProjectionMatrix.value);
  }

  refresh(camera, stats) {
    const r = this.renderer, nodes = r._nodes;
    if (!this.isCurrent()) return 'resource generation';
    if (!this.ctx || camera !== this.camera || camera.isArrayCamera || this.scene.overrideMaterial !== this.override ||
        r.getMRT() !== this.mrt || this.ctx !== r._currentRenderContext ||
        r._currentSourceMaterial || r._currentRenderBundle || r.records.inCallback) return 'pass';
    for (const p of this.plan ??= refreshPlan(this.layouts, r.backend)) {
      if (p.pack) {
        const issue = this._shared(p, camera, stats);
        if (issue) return issue;
        continue;
      }
      if (stats) ++stats.layoutUpdates;
      if (p.key !== p.ro.getDynamicCacheKey() || (p.clipping && p.clipping.version !== p.clippingVersion)) return 'view state';
      if (p.velocity && (!isStockVelocity(p.velocity) || r.getMRT()?.outputNodes?.velocity !== p.velocity)) return 'velocity';
      p.ro.camera = camera;
      if (p.before.length) {
        nodes.updateBefore(p.ro);
        if (!this.isCurrent() || !beforeSettled(r, p.before) || this.ctx !== r._currentRenderContext) return 'shadow update';
      }
      const frame = nodes.getNodeFrameForRender(p.ro);
      for (const n of p.updates) this._update(frame, n, p.velocity, camera);
      if (!this.isCurrent()) return 'resource generation';
      updateRecordUniforms(r, p.groups);
    }
    return null;
  }

  dispose() {
    this.invalid = true;
    this.dirtySlots.clear();
    for (const rec of this.records.keys()) rec.views.delete(this);
    for (const resource of this.resources.keys()) resource.removeEventListener('dispose', this.invalidate);
    this.resources.clear();
    for (const data of this.buffers.keys()) data.viewReaders.delete(this);
    this.buffers.clear();
    this.records.clear();
    for (const p of this.layouts.values()) if (p.owner) recycle(this.renderer, p.owner);
    this.layouts.clear();
    this.plan = null;
    this.pending.length = 0;
    this.words = 2;
    for (const entry of this.entries.values())
      for (const owner of entry.owners) recycle(this.renderer, owner);
    this.entries.clear();
  }
}

