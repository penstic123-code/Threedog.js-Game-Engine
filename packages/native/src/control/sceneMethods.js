// scene.*, entity.*, and camera.* control methods (with priority camera.hold that resists per-frame game writes).
import { Box3, BoxGeometry, Color, Frustum, Group, Matrix4, Mesh, MeshStandardMaterial, Quaternion, Raycaster, SphereGeometry, Vector2, Vector3 } from 'three/webgpu';
import { RpcError } from './index.js';
import { invalidateScreen } from '../host/devBridge.js';

const _box = new Box3();
const _size = new Vector3();
const _center = new Vector3();
const _v = new Vector3();
const _v2 = new Vector3();
const _q = new Quaternion();
const _mat = new Matrix4();
const _frustum = new Frustum();
const _ndc = new Vector2();

const PRIORITIES = { script: 10, cutscene: 20, dev: 30 };
const v3 = v => [+v.x.toFixed(4), +v.y.toFixed(4), +v.z.toFixed(4)];

export function registerSceneMethods(reg, engine, ctx) {
  const savedCameras = new Map();
  let nextHoldSeq = 1;
  let hold = null; // { owner, priority, token, cameraRef, saved, pose, followId, followOffset, viewHandle, hook, autoSubs }

  function idOf(obj) {
    return obj.userData?.id ?? obj.uuid;
  }

  function findObject(ref) {
    if (!ref) return null;
    if (ref === 'scene') return engine.scene;
    if (ref === 'camera') return engine.camera;
    let byName = null;
    let found = null;
    engine.scene.traverse(o => {
      if (found) return;
      if (o.uuid === ref || o.userData?.id === ref) found = o;
      else if (!byName && o.name && o.name === ref) byName = o;
    });
    return found || byName;
  }

  function requireObject(ref) {
    const o = findObject(ref);
    if (!o) throw new RpcError('not_found', `entity not found: "${ref}"`);
    return o;
  }

  function computeBounds(obj) {
    obj.updateWorldMatrix(true, true);
    _box.setFromObject(obj);
    if (_box.isEmpty()) {
      obj.getWorldPosition(_v);
      return { empty: true, min: v3(_v), max: v3(_v), center: v3(_v), size: [0, 0, 0] };
    }
    _box.getCenter(_center);
    _box.getSize(_size);
    return { empty: false, min: v3(_box.min), max: v3(_box.max), center: v3(_center), size: v3(_size) };
  }

  function isInFrustum(obj) {
    const cam = engine.camera;
    cam.updateWorldMatrix(true, false);
    obj.updateWorldMatrix(true, true);
    _mat.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_mat, cam.coordinateSystem, cam.reversedDepth);
    _box.setFromObject(obj);
    if (_box.isEmpty()) { obj.getWorldPosition(_v); return _frustum.containsPoint(_v); }
    return _frustum.intersectsBox(_box);
  }

  // Raycaster retains range, camera and layers across set() calls. Each
  // independent diagnostic owns these settings, including on exceptional exits.
  function sceneHits(ray) {
    engine.scene.updateMatrixWorld();
    // World-space rays skip setFromCamera, but a sprite still faces the active camera.
    if (!ray.camera) {
      engine.camera.updateWorldMatrix(true, false);
      ray.camera = engine.camera;
    }
    return ray.intersectObjects(engine.scene.children, true).filter(hit => {
      for (let p = hit.object; p; p = p.parent) if (!p.visible) return false;
      return true;
    });
  }

  function summarize(obj, detail = false) {
    obj.updateWorldMatrix(true, false);
    obj.getWorldPosition(_v);
    const out = {
      id: idOf(obj),
      uuid: obj.uuid,
      name: obj.name || '',
      type: obj.type,
      visible: !!obj.visible,
      position: v3(_v),
      children: obj.children.length,
    };
    if (obj.userData?.tags) out.tags = obj.userData.tags;
    if (!detail) return out;
    out.parent = obj.parent ? idOf(obj.parent) : null;
    out.localPosition = v3(obj.position);
    out.rotation = [+obj.rotation.x.toFixed(4), +obj.rotation.y.toFixed(4), +obj.rotation.z.toFixed(4)];
    out.scale = v3(obj.scale);
    out.castShadow = !!obj.castShadow;
    out.receiveShadow = !!obj.receiveShadow;
    if (obj.isMesh) {
      out.geometry = obj.geometry ? { type: obj.geometry.type, vertices: obj.geometry.attributes?.position?.count ?? 0, indexed: !!obj.geometry.index } : null;
      const mats = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : [];
      // Preserve material indices referenced by geometry groups, including sparse slots.
      out.materials = Array.from(mats, m => m == null ? null : {
        name: m.name || '', type: m.type, color: m.color ? '#' + m.color.getHexString() : null, visible: m.visible !== false,
      });
    }
    return out;
  }

  // Held poses and camera.set are local. Convert world-space controls at their boundary.
  function cameraLocal(point) {
    engine.camera.parent?.worldToLocal(point);
    return point.toArray();
  }

  function snapshotCam() {
    const c = engine.camera;
    return {
      position: c.position.toArray(),
      quaternion: c.quaternion.toArray(),
      fov: c.fov,
      near: c.near,
      far: c.far,
      zoom: c.zoom,
    };
  }

  function applyPose(pose) {
    const c = engine.camera;
    if (pose.position) c.position.fromArray(pose.position);
    if (pose.quaternion) c.quaternion.fromArray(pose.quaternion);
    if (pose.fov !== undefined && c.isPerspectiveCamera) c.fov = pose.fov;
    if (pose.near !== undefined) c.near = pose.near;
    if (pose.far !== undefined) c.far = pose.far;
    if (pose.zoom !== undefined) c.zoom = pose.zoom;
    if (c.updateProjectionMatrix && (pose.fov !== undefined || pose.near !== undefined || pose.far !== undefined || pose.zoom !== undefined)) c.updateProjectionMatrix();
    c.updateMatrixWorld(true);
  }

  function bindAutoRelease(h, enable) {
    for (const s of h.autoSubs || []) s?.remove?.();
    h.autoSubs = [];
    if (enable && engine.events?.on) {
      const tok = h.token;
      for (const ev of ['window:blur', 'device:lost', 'scene:reset']) {
        h.autoSubs.push(engine.events.on(ev, () => {
          if (hold && hold.token === tok) releaseHold(true, { token: tok });
        }));
      }
    }
  }

  function ensureHold(owner = 'ai', priorityName = 'dev', { autoReleaseOnBlur = false } = {}) {
    const priority = typeof priorityName === 'number' ? priorityName : (PRIORITIES[priorityName] ?? 30);
    if (hold) {
      if (priority < hold.priority && hold.owner !== owner) {
        throw new RpcError('state', `camera held by "${hold.owner}" (priority ${hold.priority} > ${priority})`);
      }
      const ownerChanged = hold.owner !== owner;
      if (ownerChanged) {
        hold.owner = owner;
        hold.token = `hold-${nextHoldSeq++}-${owner}`;
      }
      hold.priority = priority;
      bindAutoRelease(hold, autoReleaseOnBlur);
      return hold;
    }
    const token = `hold-${nextHoldSeq++}-${owner}`;
    const saved = snapshotCam();
    const cameraRef = engine.camera;
    const viewHandle = engine.dev?._previewCamera?.();
    const h = { owner, priority, token, cameraRef, saved, pose: { ...saved }, followId: null, followOffset: null, viewHandle, hook: null, autoSubs: [] };
    h.hook = engine.onBeforeDraw(() => {
      if (!hold) return;
      if (hold.cameraRef !== engine.camera) {
        // The game swapped the active camera: release without clobbering the new camera.
        releaseHold(false, { token: hold.token });
        return;
      }
      if (hold.followId) {
        const target = findObject(hold.followId);
        if (target) {
          target.getWorldPosition(_v);
          const off = hold.followOffset || [0, 8, 12];
          hold.pose.position = cameraLocal(_v2.fromArray(off).add(_v));
          engine.camera.position.fromArray(hold.pose.position);
          engine.camera.lookAt(_v);
          hold.pose.quaternion = engine.camera.quaternion.toArray();
        }
      }
      applyPose(hold.pose);
    });
    bindAutoRelease(h, autoReleaseOnBlur);
    hold = h;
    return h;
  }

  function releaseHold(restore = true, { token = null, owner = null } = {}) {
    if (!hold) return { released: false, restored: false };
    if (token && hold.token !== token) {
      throw new RpcError('state', `camera hold token mismatch (held by "${hold.owner}")`);
    }
    if (owner && hold.owner !== owner) {
      throw new RpcError('state', `camera held by "${hold.owner}", cannot be released by "${owner}"`);
    }
    const h = hold;
    hold = null;
    let restored = false;
    try {
      h.hook?.remove();
      for (const s of h.autoSubs || []) s?.remove?.();
      if (restore && h.saved && h.cameraRef === engine.camera) {
        applyPose(h.saved);
        restored = true;
      }
    } finally { h.viewHandle?.remove(); }
    return { released: true, restored };
  }

  reg.onDispose(() => releaseHold(true));

  // --- scene.* ---
  reg.register('scene.list', {
    summary: 'List active scene (native engine owns one primary scene).',
    handler: () => ({ scenes: [{ name: engine.scene.name || 'main', uuid: engine.scene.uuid, active: true, children: engine.scene.children.length }] }),
  });

  reg.register('scene.status', {
    summary: 'Summary of the active scene.',
    handler() {
      const stats = collectStats(engine.scene);
      return { name: engine.scene.name || 'main', background: engine.scene.background?.isColor ? '#' + engine.scene.background.getHexString() : (engine.scene.background?.type ?? null), hasFog: !!(engine.scene.fog || engine.scene.fogNode), ...stats };
    },
  });

  reg.register('scene.statistics', {
    summary: 'Detailed object, mesh, light, and triangle counts.',
    handler: () => collectStats(engine.scene),
  });

  reg.register('scene.bounds', {
    summary: 'World-space bounding box of the scene.',
    handler: () => computeBounds(engine.scene),
  });

  reg.register('scene.hierarchy', {
    summary: 'Paginated tree hierarchy of the scene.',
    params: { root: { type: 'string' }, maxDepth: { type: 'number', integer: true, min: 0, max: 16 }, limit: { type: 'number', integer: true, min: 1, max: 500 } },
    handler({ root, maxDepth = 3, limit = 200 }) {
      const start = root ? requireObject(root) : engine.scene;
      let count = 0, truncated = false;
      const walk = (o, d) => {
        if (count >= limit) { truncated = true; return null; }
        count++;
        const node = { id: idOf(o), name: o.name || '', type: o.type, visible: !!o.visible, childCount: o.children.length };
        if (d < maxDepth && o.children.length) {
          node.children = [];
          for (const ch of o.children) {
            const sub = walk(ch, d + 1);
            if (sub) node.children.push(sub); else break;
          }
        }
        return node;
      };
      return { root: walk(start, 0), count, truncated };
    },
  });

  reg.register('scene.inspect', {
    summary: 'Run engine core scene inspector (culling/visibility/material anomalies).',
    async handler() {
      await engine.dev.loadTools?.();
      if (typeof engine.dev.inspect === 'function' && engine.dev._inspectScene) return engine.dev._inspectScene();
      return engine.describe().scene;
    },
  });

  // --- entity.* ---
  reg.register('entity.list', {
    summary: 'List entities with pagination and optional type/name/visible filter.',
    params: {
      type: { type: 'string' },
      name: { type: 'string' },
      tag: { type: 'string' },
      visible: { type: 'boolean' },
      offset: { type: 'number', integer: true, min: 0 },
      limit: { type: 'number', integer: true, min: 1, max: 500 },
      detail: { type: 'boolean' },
    },
    handler({ type, name, tag, visible, offset = 0, limit = 50, detail = false }) {
      const all = [];
      const needle = name ? name.toLowerCase() : null;
      engine.scene.traverse(o => {
        if (o === engine.scene) return;
        if (type && o.type !== type) return;
        if (visible !== undefined && !!o.visible !== visible) return;
        if (needle && !(o.name || '').toLowerCase().includes(needle)) return;
        if (tag && !(Array.isArray(o.userData?.tags) && o.userData.tags.includes(tag))) return;
        all.push(o);
      });
      return { total: all.length, offset, limit, items: all.slice(offset, offset + limit).map(o => summarize(o, detail)) };
    },
  });

  reg.register('entity.find', {
    summary: 'Find entities matching name substring, type, tag, or id.',
    params: { query: { type: 'string', required: true }, limit: { type: 'number', integer: true, min: 1, max: 100 } },
    handler({ query, limit = 20 }) {
      const q = query.toLowerCase();
      const hits = [];
      engine.scene.traverse(o => {
        if (o === engine.scene || hits.length >= limit) return;
        const id = String(idOf(o)).toLowerCase();
        const nm = (o.name || '').toLowerCase();
        const tp = (o.type || '').toLowerCase();
        const tags = Array.isArray(o.userData?.tags) ? o.userData.tags.join(' ').toLowerCase() : '';
        if (id.includes(q) || nm.includes(q) || tp === q || tags.includes(q)) hits.push(summarize(o, false));
      });
      return { count: hits.length, items: hits };
    },
  });

  reg.register('entity.get', {
    summary: 'Inspect an entity by id, uuid, or name, including attached geometry and materials for meshes. Empty material slots are null.',
    params: { id: { type: 'string', required: true } },
    handler: ({ id }) => summarize(requireObject(id), true),
  });

  reg.register('entity.transform', {
    summary: 'Get world and local transform of an entity.',
    params: { id: { type: 'string', required: true } },
    handler({ id }) {
      const o = requireObject(id);
      o.updateWorldMatrix(true, false);
      o.getWorldPosition(_v);
      o.getWorldQuaternion(_q);
      o.getWorldScale(_v2);
      return { id: idOf(o), world: { position: v3(_v), quaternion: _q.toArray().map(n => +n.toFixed(4)), scale: v3(_v2) }, local: { position: v3(o.position), rotation: [+o.rotation.x.toFixed(4), +o.rotation.y.toFixed(4), +o.rotation.z.toFixed(4)], scale: v3(o.scale) } };
    },
  });

  reg.register('entity.bounds', {
    summary: 'Get world-space AABB of an entity.',
    params: { id: { type: 'string', required: true } },
    handler: ({ id }) => ({ id, ...computeBounds(requireObject(id)) }),
  });

  reg.register('entity.visible', {
    summary: 'Inspect object visibility and check frustum containment with an optional center occlusion ray.',
    params: { id: { type: 'string', required: true }, occlusion: { type: 'boolean' } },
    handler({ id, occlusion = false }) {
      const o = requireObject(id);
      const inFrustum = isInFrustum(o);
      let effectiveVisible = true;
      for (let p = o; p; p = p.parent) if (!p.visible) { effectiveVisible = false; break; }
      const out = { id: idOf(o), visible: !!o.visible, effectiveVisible, inFrustum };
      if (occlusion && effectiveVisible && inFrustum) {
        const b = computeBounds(o);
        _center.fromArray(b.center);
        const origin = engine.camera.getWorldPosition(_v2);
        const dir = _v.copy(_center).sub(origin);
        const dist = dir.length();
        if (dist > 1e-4) {
          const hits = sceneHits(new Raycaster(origin, dir.divideScalar(dist), 0, dist));
          const first = hits[0];
          const isSelf = first && (first.object === o || isDescendant(first.object, o));
          out.occluded = !!(first && !isSelf && first.distance < dist - 0.05);
          if (out.occluded) out.occluder = { id: idOf(first.object), name: first.object.name || '', distance: +first.distance.toFixed(3) };
        }
      }
      return out;
    },
  });

  reg.register('entity.components', {
    summary: 'Inspect entity type, flags and userData keys.',
    params: { id: { type: 'string', required: true } },
    handler({ id }) {
      const o = requireObject(id);
      return { id: idOf(o), type: o.type, isMesh: !!o.isMesh, isLight: !!o.isLight, isCamera: !!o.isCamera, isGroup: !!o.isGroup, isInstancedMesh: !!o.isInstancedMesh, userDataKeys: Object.keys(o.userData || {}) };
    },
  });

  reg.register('entity.create', {
    summary: 'Create a simple debug primitive (box, sphere, group) in the scene.',
    mutates: true,
    params: {
      kind: { type: 'string', enum: ['box', 'sphere', 'group'] },
      name: { type: 'string' },
      id: { type: 'string' },
      position: { type: 'vec3' },
      scale: { type: 'vec3' },
      color: { type: 'string' },
      parent: { type: 'string' },
    },
    handler({ kind = 'box', name = '', id, position = [0, 0, 0], scale = [1, 1, 1], color = '#cccccc', parent }) {
      const target = parent ? requireObject(parent) : engine.scene;
      let obj;
      if (kind === 'group') obj = new Group();
      else {
        const geo = kind === 'sphere' ? new SphereGeometry(0.5, 16, 12) : new BoxGeometry(1, 1, 1);
        const mat = new MeshStandardMaterial({ color: new Color(color) });
        obj = new Mesh(geo, mat);
      }
      if (name) obj.name = name;
      if (id) obj.userData.id = id;
      obj.position.fromArray(position);
      obj.scale.fromArray(scale);
      // Three dispatches user listeners after attachment or detachment. Even if a
      // listener throws, the previous framebuffer no longer describes the scene.
      invalidateScreen(engine);
      target.add(obj);
      return summarize(obj, true);
    },
  });

  reg.register('entity.set', {
    summary: 'Set transform, visibility, name, or tags on an entity.',
    mutates: true,
    params: {
      id: { type: 'string', required: true },
      name: { type: 'string' },
      visible: { type: 'boolean' },
      position: { type: 'vec3' },
      rotation: { type: 'vec3' },
      scale: { type: 'vec3' },
      tags: { type: 'array' },
    },
    handler({ id, name, visible, position, rotation, scale, tags }) {
      const o = requireObject(id);
      if (name !== undefined || visible !== undefined || position || rotation || scale) invalidateScreen(engine);
      if (name !== undefined) o.name = name;
      if (visible !== undefined) o.visible = visible;
      if (position) o.position.fromArray(position);
      if (rotation) o.rotation.set(rotation[0], rotation[1], rotation[2]);
      if (scale) o.scale.fromArray(scale);
      if (tags) o.userData.tags = tags;
      o.updateMatrixWorld(true);
      return summarize(o, true);
    },
  });

  reg.register('entity.delete', {
    summary: 'Remove an entity from its parent.',
    mutates: true,
    params: { id: { type: 'string', required: true } },
    handler({ id }) {
      const o = requireObject(id);
      if (o === engine.scene || o === engine.camera) throw new RpcError('arg.invalid', 'cannot delete root scene or active camera');
      invalidateScreen(engine);
      o.removeFromParent();
      return { deleted: true, id: idOf(o) };
    },
  });

  reg.register('entity.clone', {
    summary: 'Clone an entity and attach to the same parent (generates a fresh id).',
    mutates: true,
    params: { id: { type: 'string', required: true }, newId: { type: 'string' }, name: { type: 'string' }, position: { type: 'vec3' } },
    handler({ id, newId, name, position }) {
      const o = requireObject(id);
      const c = o.clone(true);
      c.userData = { ...c.userData };
      if (newId) c.userData.id = newId;
      else delete c.userData.id;
      if (name) c.name = name;
      if (position) c.position.fromArray(position);
      invalidateScreen(engine);
      (o.parent || engine.scene).add(c);
      c.updateMatrixWorld(true);
      return summarize(c, true);
    },
  });

  const entityId = { required: ['id'], properties: { id: { minLength: 1 } } };
  const cameraTargets = [{ required: ['target'] }, entityId];
  reg.register('entity.project', {
    summary: 'Project a world [x,y,z] point or entity center to screen pixels and NDC.',
    params: { id: { type: 'string' }, point: { type: 'vec3' } },
    anyOf: [entityId, { required: ['point'] }],
    handler({ id, point }) {
      if (id) _v.fromArray(computeBounds(requireObject(id)).center);
      else _v.fromArray(point);
      const camera = engine.camera;
      camera.updateWorldMatrix(true, false);
      _v.applyMatrix4(camera.matrixWorldInverse);
      const inFront = -_v.z >= camera.near && -_v.z <= camera.far;
      _v.applyMatrix4(camera.projectionMatrix);
      const x = (_v.x * 0.5 + 0.5) * engine.width;
      const y = (-_v.y * 0.5 + 0.5) * engine.height;
      return { x: +x.toFixed(1), y: +y.toFixed(1), ndcX: +_v.x.toFixed(4), ndcY: +_v.y.toFixed(4), ndcZ: +_v.z.toFixed(4), inFront, onScreen: inFront && x >= 0 && x <= engine.width && y >= 0 && y <= engine.height };
    },
  });

  reg.register('entity.pick', {
    summary: 'Pick an entity by raycast from a screen pixel (x, y). Check the returned hits against object identity.',
    params: { x: { type: 'number', required: true }, y: { type: 'number', required: true }, limit: { type: 'number', integer: true, min: 1, max: 20 } },
    handler({ x, y, limit = 5 }) {
      engine.camera.updateWorldMatrix(true, false);
      _ndc.set((x / (engine.width || 1)) * 2 - 1, -(y / (engine.height || 1)) * 2 + 1);
      const ray = new Raycaster();
      ray.setFromCamera(_ndc, engine.camera);
      const hits = sceneHits(ray).slice(0, limit);
      return { count: hits.length, hits: hits.map(h => ({ id: idOf(h.object), name: h.object.name || '', type: h.object.type, distance: +h.distance.toFixed(4), point: v3(h.point), normal: h.face?.normal ? v3(h.face.normal) : null })) };
    },
  });

  reg.register('entity.distance', {
    summary: 'Compute Euclidean distance between two entities.',
    params: { a: { type: 'string', required: true }, b: { type: 'string', required: true } },
    handler({ a, b }) {
      const oa = requireObject(a), ob = requireObject(b);
      oa.updateWorldMatrix(true, false); ob.updateWorldMatrix(true, false);
      oa.getWorldPosition(_v); ob.getWorldPosition(_v2);
      return { a: idOf(oa), b: idOf(ob), distance: +_v.distanceTo(_v2).toFixed(4), dx: +(_v2.x - _v.x).toFixed(4), dy: +(_v2.y - _v.y).toFixed(4), dz: +(_v2.z - _v.z).toFixed(4) };
    },
  });

  reg.register('entity.checkPlacement', {
    summary: 'Check placement of a floating or sunk object with one downward center ray. Does not check corners or general intersections.',
    params: { id: { type: 'string', required: true }, tolerance: { type: 'number', min: 0.001, max: 10 } },
    handler({ id, tolerance = 0.08 }) {
      const o = requireObject(id);
      const b = computeBounds(o);
      if (b.empty) return { id: idOf(o), status: 'empty_bounds' };
      const origin = new Vector3(b.center[0], b.min[1] + 0.5, b.center[2]);
      const ray = new Raycaster(origin, new Vector3(0, -1, 0), 0, 200);
      const ground = sceneHits(ray).find(h => h.object !== o && !isDescendant(h.object, o));
      if (!ground) return { id: idOf(o), status: 'no_ground', minY: b.min[1] };
      const gap = b.min[1] - ground.point.y;
      const status = gap > tolerance ? 'floating' : gap < -tolerance ? 'sunk' : 'grounded';
      return { id: idOf(o), status, gap: +gap.toFixed(4), groundY: +ground.point.y.toFixed(4), groundEntity: idOf(ground.object) };
    },
  });

  // --- camera.* ---
  const credentials = { token: { type: 'string' }, owner: { type: 'string' } };
  function cameraAccess({ token, owner }) {
    if (token !== undefined && hold?.token !== token) throw new RpcError('state', 'camera hold token mismatch');
    if (hold && ((owner !== undefined && owner !== hold.owner) ||
        (token === undefined && owner === undefined && hold.owner !== 'ai'))) {
      throw new RpcError('state', `camera held by "${hold.owner}"; pass matching token or owner`);
    }
    return hold;
  }

  // A temporary pose must not replace an existing owner's handle, priority,
  // follow target or auto-release subscription, even on capture failure.
  async function withCapturePose(auth, run) {
    const previous = cameraAccess(auth);
    const h = previous ?? ensureHold(auth.owner ?? 'ai-capture');
    const { token, pose, followId, followOffset } = h;
    const saved = snapshotCam();
    h.pose = { ...pose };
    h.followId = null;
    try {
      const result = await run(token);
      cameraAccess({ token });
      return result;
    } finally {
      if (hold?.token === token) {
        if (!previous || h.cameraRef !== engine.camera) releaseHold(true, { token });
        else {
          Object.assign(h, { pose, followId, followOffset });
          applyPose(saved);
        }
      }
    }
  }

  reg.register('camera.get', {
    summary: 'Read active camera position, rotation, projection and hold state.',
    handler() {
      const c = engine.camera;
      c.updateMatrixWorld();
      c.getWorldDirection(_v);
      return {
        position: v3(c.position),
        direction: v3(_v),
        quaternion: c.quaternion.toArray().map(n => +n.toFixed(4)),
        fov: c.fov,
        near: c.near,
        far: c.far,
        zoom: c.zoom,
        aspect: c.aspect,
        held: hold ? { owner: hold.owner, priority: hold.priority, token: hold.token, followId: hold.followId } : null,
      };
    },
  });

  reg.register('camera.hold', {
    summary: 'Take priority ownership of the camera (resists per-frame game writes) and return a session token.',
    mutates: true,
    params: {
      owner: { type: 'string' },
      priority: { type: 'string', enum: ['script', 'cutscene', 'dev'] },
      autoReleaseOnBlur: { type: 'boolean' },
    },
    handler({ owner = 'ai', priority = 'dev', autoReleaseOnBlur = false }) {
      const h = ensureHold(owner, priority, { autoReleaseOnBlur });
      return { held: true, owner: h.owner, priority: h.priority, token: h.token };
    },
  });

  reg.register('camera.release', {
    summary: 'Release camera hold (verified by optional session token/owner) and optionally restore saved pose.',
    mutates: true,
    params: { restore: { type: 'boolean' }, token: { type: 'string' }, owner: { type: 'string' } },
    handler: ({ restore = true, token, owner }) => releaseHold(restore, { token, owner }),
  });

  reg.register('camera.save', {
    summary: 'Save current camera pose under a named slot.',
    mutates: true,
    params: { name: { type: 'string' } },
    handler({ name = 'default' }) { savedCameras.set(name, snapshotCam()); return { saved: name }; },
  });

  reg.register('camera.restore', {
    summary: 'Restore a previously saved camera pose.',
    mutates: true,
    params: { name: { type: 'string' }, ...credentials },
    handler({ name = 'default', ...auth }) {
      cameraAccess(auth);
      const pose = savedCameras.get(name);
      if (!pose) throw new RpcError('not_found', `no saved camera "${name}"`);
      if (hold) { hold.pose = { ...pose }; hold.followId = null; }
      applyPose(pose);
      return { restored: name, position: pose.position.map(n => +n.toFixed(4)) };
    },
  });

  reg.register('camera.set', {
    summary: 'Set camera position, quaternion/lookAt target, fov/near/far (auto-holds if hold=true).',
    mutates: true,
    params: {
      position: { type: 'vec3' },
      quaternion: { type: 'array' },
      lookAt: { type: 'vec3' },
      fov: { type: 'number', min: 1, max: 175 },
      near: { type: 'number', min: 0.001, max: 10000 },
      far: { type: 'number', min: 0.1, max: 1000000 },
      hold: { type: 'boolean' },
      ...credentials,
    },
    handler({ position, quaternion, lookAt, fov, near, far, hold: take, token, owner }) {
      cameraAccess({ token, owner });
      // Reject invalid poses before acquiring a hold or interrupting an active follow.
      const current = hold?.pose ?? engine.camera;
      if ((near !== undefined || far !== undefined) && (near ?? current.near) >= (far ?? current.far)) {
        throw new RpcError('arg.range', 'camera.set: near must be less than far');
      }
      if (quaternion !== undefined) {
        if (quaternion.length !== 4 || !quaternion.every(Number.isFinite)) {
          throw new RpcError('arg.type', 'camera.set: quaternion must be [x, y, z, w] finite numbers');
        }
        const length = Math.hypot(...quaternion);
        if (!length || !Number.isFinite(length)) throw new RpcError('arg.range', 'camera.set: quaternion must have finite, non-zero length');
        quaternion = quaternion.map(n => n / length);
      }
      const h = take ? (hold ?? ensureHold(owner || 'ai', 'dev')) : hold;
      const pose = h ? h.pose : snapshotCam();
      if (h) h.followId = null;
      if (position) pose.position = [...position];
      if (quaternion) pose.quaternion = quaternion;
      if (fov !== undefined) pose.fov = fov;
      if (near !== undefined) pose.near = near;
      if (far !== undefined) pose.far = far;
      applyPose(pose);
      if (lookAt) {
        engine.camera.lookAt(lookAt[0], lookAt[1], lookAt[2]);
        engine.camera.updateMatrixWorld(true);
        pose.quaternion = engine.camera.quaternion.toArray();
      }
      return { position: v3(engine.camera.position), held: !!h };
    },
  });

  reg.register('camera.lookAt', {
    summary: 'Point camera at a world [x,y,z] point or entity id.',
    mutates: true,
    params: { target: { type: 'vec3' }, id: { type: 'string' }, hold: { type: 'boolean' }, ...credentials },
    anyOf: cameraTargets,
    handler({ target, id, ...auth }) {
      const pt = id ? computeBounds(requireObject(id)).center : target;
      return reg.invoke('camera.set', { lookAt: pt, ...auth }).then(r => r.value);
    },
  });

  reg.register('camera.move', {
    summary: 'Translate camera by world delta [dx, dy, dz].',
    mutates: true,
    params: { delta: { type: 'vec3', required: true }, hold: { type: 'boolean' }, ...credentials },
    handler({ delta, ...auth }) {
      const position = cameraLocal(engine.camera.getWorldPosition(_v).add(_v2.fromArray(delta)));
      return reg.invoke('camera.set', { position, ...auth }).then(r => r.value);
    },
  });

  reg.register('camera.follow', {
    summary: 'Hold camera and follow an entity with an offset.',
    mutates: true,
    params: { id: { type: 'string', required: true }, offset: { type: 'vec3' }, ...credentials },
    handler({ id, offset = [0, 8, 12], ...auth }) {
      requireObject(id);
      const h = cameraAccess(auth) ?? ensureHold(auth.owner ?? 'ai', 'dev');
      h.followId = id;
      h.followOffset = [...offset];
      return { following: id, offset };
    },
  });

  reg.register('camera.orbit', {
    summary: 'Place camera on an orbit around a target point or entity.',
    mutates: true,
    anyOf: cameraTargets,
    params: {
      target: { type: 'vec3' },
      id: { type: 'string' },
      distance: { type: 'number', min: 0.1, max: 10000, required: true },
      yawDeg: { type: 'number', required: true },
      pitchDeg: { type: 'number', min: -89, max: 89 },
      hold: { type: 'boolean' },
      ...credentials,
    },
    handler({ target, id, distance, yawDeg, pitchDeg = 25, hold: take = true, ...auth }) {
      const c = id ? computeBounds(requireObject(id)).center : target;
      const yaw = yawDeg * Math.PI / 180, pitch = pitchDeg * Math.PI / 180;
      const position = cameraLocal(_v.set(
        c[0] + Math.sin(yaw) * Math.cos(pitch) * distance,
        c[1] + Math.sin(pitch) * distance,
        c[2] + Math.cos(yaw) * Math.cos(pitch) * distance,
      ));
      return reg.invoke('camera.set', { position, lookAt: c, hold: take, ...auth }).then(r => r.value);
    },
  });

  reg.register('camera.captureOrbit', {
    summary: 'Capture screenshots at multiple orbit angles around a target, advancing time. Restores the camera, including an authorized hold.',
    mutates: true,
    advances: true,
    anyOf: cameraTargets,
    params: {
      target: { type: 'vec3' },
      id: { type: 'string' },
      distance: { type: 'number', min: 0.1, max: 10000, required: true },
      angles: { type: 'array' },
      pitchDeg: { type: 'number', min: -89, max: 89 },
      outDir: { type: 'string', required: true },
      prefix: { type: 'string' },
      settleFrames: { type: 'number', integer: true, min: 1, max: 60 },
      width: { type: 'number', integer: true, min: 64, max: 3840 },
      ...credentials,
    },
    async handler({ target, id, distance, angles = [0, 90, 180, 270], pitchDeg = 25, outDir, prefix = 'orbit', settleFrames = 2, width, ...auth }) {
      if (!angles.length || !angles.every(Number.isFinite)) throw new RpcError('arg.invalid', 'angles must be a non-empty list of finite degrees');
      return withCapturePose(auth, async token => {
        const shots = [];
        for (const deg of angles) {
          await reg.invoke('camera.orbit', { target, id, distance, yawDeg: deg, pitchDeg, token });
          await reg.invoke('engine.step', { frames: settleFrames });
          cameraAccess({ token });
          const path = `${outDir}/${prefix}_${deg}.png`;
          const cap = await reg.invoke('capture.frame', { path, width, diagnose: true });
          shots.push({ angle: deg, path: cap.value.path, diagnostics: cap.value.diagnostics });
        }
        return { count: shots.length, shots };
      });
    },
  });

  // Alias for convenience
  reg.register('camera.capture', {
    summary: 'Move camera briefly (optional) and capture a frame.',
    advances: true,
    mutates: true,
    params: { position: { type: 'vec3' }, lookAt: { type: 'vec3' }, path: { type: 'string' }, width: { type: 'number', integer: true, min: 64, max: 3840 }, withUI: { type: 'boolean' }, diagnose: { type: 'boolean' }, ...credentials },
    async handler({ position, lookAt, token, owner, ...options }) {
      const capture = async () => (await reg.invoke('capture.frame', options)).value;
      if (!position && !lookAt) return capture();
      return withCapturePose({ token, owner }, async heldToken => {
        await reg.invoke('camera.set', { position, lookAt, token: heldToken });
        await reg.invoke('engine.step', { frames: 1 });
        cameraAccess({ token: heldToken });
        return capture();
      });
    },
  });
}

function isDescendant(child, ancestor) {
  for (let p = child.parent; p; p = p.parent) if (p === ancestor) return true;
  return false;
}

function collectStats(scene) {
  let objects = 0, meshes = 0, instancedMeshes = 0, instances = 0, lights = 0, triangles = 0, visibleMeshes = 0;
  const geometries = new Set(), materials = new Set();
  scene.traverse(o => {
    objects++;
    if (o.isLight) lights++;
    if (o.isMesh) {
      meshes++;
      if (o.visible) visibleMeshes++;
      if (o.geometry) {
        geometries.add(o.geometry);
        const tri = o.geometry.index ? o.geometry.index.count / 3 : (o.geometry.attributes?.position?.count ?? 0) / 3;
        const mult = o.isInstancedMesh ? o.count : 1;
        triangles += tri * mult;
      }
      if (o.isInstancedMesh) { instancedMeshes++; instances += o.count; }
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m) materials.add(m);
    }
  });
  return { objects, meshes, visibleMeshes, instancedMeshes, instances, lights, geometries: geometries.size, materials: materials.size, triangles: Math.round(triangles) };
}
