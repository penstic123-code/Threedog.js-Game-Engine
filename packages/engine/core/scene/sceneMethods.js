// Scene and render settings on the engine (split out of Engine.js): add / detach / remove objects, pixel ratio, one-off renders (renderOnce).
// add registers each root in the thing registry (things.js) so engine.thing / hit.thing can say what it is and what a save keeps. A plain
// engine.scene.add(obj) is registered the same way (things.js adopts roots added under the scene), so both ways in give the same answer.
import { DEV } from '../base/validate.js';
import { codedError } from '../base/errorHints.js';
import { readParams, keysSchema } from '../base/params.js';
import { thing } from './thingOps.js';
import { isUnder } from '../base/util.js';
import { freezeContent } from '../../render/staticGeometry.js';
import { freeParts, partsOf as parts, copyOwns, kept } from '../base/freeParts.js';
/**
 * How many objects in the scene use each geometry and material. Why remove asks: disposing a kit that other streamed blocks still draw makes the renderer
 * rebuild all of them (worst frame 270 ms against 79 in the city stress run). One walk per task, so removing ten thousand objects in a loop walks once; an object
 * added later in that task is not counted, so its geometry may be disposed and uploaded again, which costs time and nothing else; one that left by plain scene.remove
 * in that task still counts, so its model waits for the next engine.remove. Batches are left out:
 * batching.held speaks for them, and it lets go when a batch dissolves in the same task.
 * shortcut: one walk of the scene per frame that removes something (not measured at 100k objects); if it shows up in a profile, keep the counts on the scene-add hook instead.
 */
function sceneUsers(e) {
  if (e._users) return e._users;
  const users = e._users = new Map(), skip = e.gfx.batching.root;
  const walk = o => { if (o === skip) return; for (const x of parts(o)) users.set(x, (users.get(x) ?? 0) + 1); for (const c of o.children) walk(c); };
  walk(e.scene);
  queueMicrotask(() => { e._users = null; });
  return users;
}

/** A short stack for "added at main.js:50" (dev): 4 frames are enough (this, add, its caller) and keep the cost low; it is formatted only when read */
function captureStack() {
  const lim = Error.stackTraceLimit; Error.stackTraceLimit = 4;
  try { return new Error(); } finally { Error.stackTraceLimit = lim; }
}

const ADD_KEYS = ['id', 'save', 'owner'];   // owner: the engine's own callers (world, stream)
// Owners whose roots are static content and keep their matrices (render/staticGeometry.js freezeContent): stream builds and level files. Not 'world': world
// places a record's model every frame and its present update(rec, obj, dt) moves parts for the picture
const STILL = new Set(['stream', 'level']);

export const sceneMethods = {
  /**
   * Add objects to the scene and register them (engine.thing). The last argument may be an options object: id makes the object's thing.set /
   * thing.remove changes saved (unique, no '#'; with several objects pass id for one object only); without it a unique obj.name is used, else a
   * session id obj#n. save: true says you expect it to be saved: dev warns when it cannot be (no id, or added during play). Returns the first object.
   * @example engine.add(windmill, { id: 'windmill' });   // at setup: thing.set changes to it are saved
   * @example engine.add(spark);                          // fine for effects: lives this session only
   * @template {import('three/webgpu').Object3D} T
   * @param {[T, ...any[]]} objs  Object3D roots, optionally followed by { id?, save? }
   * @returns {T}
   */
  add(...objs) {
    const last = objs.at(-1), opts = last && !last.isObject3D ? objs.pop() : null;
    const what = o => o === undefined ? 'undefined' : o && typeof o === 'object' ? `an object with keys { ${Object.keys(o).join(', ')} }${o.scene?.isObject3D ? ' (a loader result: add its .scene)' : ''}` : String(o);
    if (!objs.length) throw codedError('engine-misuse', `engine.add(): needs a three.js Object3D first (then an optional { id, save }); got ${what(opts)}`);
    for (const o of objs) if (!o?.isObject3D) throw codedError('engine-misuse', `engine.add(): every argument but the last options bag ({ id, save }) is a three.js Object3D; got ${what(o)}`);
    if (opts !== null) readParams('engine.add()', keysSchema(ADD_KEYS), opts);   // a typo key (idd) says so
    if (opts?.id != null && objs.length > 1) throw codedError('thing-id', `engine.add(a, b, …, { id: '${opts.id}' }): an id names one object; add the others in their own call`);
    const T = this._things;
    if (!T && (opts?.id != null || opts?.save)) throw codedError('thing-id', 'Persistent scene identity requires the gameplay service');
    const stack = DEV && !opts?.owner && T?.wantStack() ? captureStack() : null;
    if (DEV && T && opts?.owner !== 'world') for (const o of objs) {
      const rid = this._things.idOf(o);
      if (rid) throw codedError('thing-owned', `engine.add(): this object is the model of world record '${rid}' (world builds, places and tears it down). Change the record instead: ops.run('thing.set', { id: '${rid}', position }) or world.set / world.move`);
    }
    // register first: scene.add below would otherwise adopt each root as a plain game object (thingOps adoptPlainAdds) before opts are seen
    if (T) for (const o of objs) T.add(o, opts, stack);
    // Registration may consume a saved removal. Only unhide may return that exact object to its parent.
    const attach = T?.gone.size ? objs.filter(o => T.gone.get(T.byObj.get(o)?.id)?.obj !== o) : objs;
    if (attach.length) this.scene.add(...attach);
    // Static placement is a rendering decision and also applies without gameplay services.
    for (const o of objs) if (o.parent === this.scene && STILL.has(T?.byObj.get(o)?.owner ?? opts?.owner)) freezeContent(o);
    return objs[0];
  },
  /**
   * What a thing is and what a save keeps: a world record id, an id / name given to engine.add, or any Object3D (its registered ancestor).
   * Returns { id, kind, owner, at, phase, saved: 'record' | 'code' | 'session' | 'engine', keeps, loses, edit, object } (object is the live
   * Object3D); throws with the closest id when nothing matches. Change it with ops.run('thing.set', { id, position }) or 'thing.remove'.
   * @example engine.thing('windmill').saved   // 'code': rebuilt by code each start, thing.set changes saved
   * @example engine.thing(engine.rays.pick(0, 0).object).edit
   * @param {string | import('three/webgpu').Object3D} idOrObj
   * @returns {import('../../types/core').Thing}
   */
  thing(idOrObj) { return thing(this, idOrObj); },
  /** @internal Dev: a module found two systems managing one object; listed in describe().scene.conflicts and warned once (code thing-owned) */
  thingConflict(text) { this._things?.conflict(text); },
  /**
   * Delete an object for good: detach it, unregister its rays and dispose the geometries and materials nothing else in the scene uses (textures are kept).
   * One still used by another object stays, and goes with its last user. Geometry and materials shared by assets model clones are only decremented in use count (see Assets.js).
   * The call is the game handing the object over (design.md 6.2), so a part the game made goes too; a model copy's own bones go with the copy
   */
  remove(...objs) {
    // every root leaves and is uncounted first, then one free over all of them: two roots sharing a material free it once, and a part one root still
    // drew while the other was freed is not kept by a root that is leaving in the same call
    for (const o of objs) {
      const counted = isUnder(o, this.scene) && !!this._users;   // the count was made while this object was still in the scene
      o.removeFromParent();
      this._things?.forget(o);
      this.rays?.forget(o);
      this.assets.forget(o);
      this._poses.forget(o);
      this.audio?.forget(o);
      if (counted) o.traverse(c => { for (const x of parts(c)) this._users.set(x, (this._users.get(x) ?? 0) - 1); });
    }
    const shared = this.assets.shared, held = this.gfx.batching.held;   // a batch still drawing the same geometry / material keeps it alive
    // The whole-scene count only for a part nothing else keeps (mine asks the cheap sets first): unloading a streamed block whose kit is all held by batches
    // walked every object of the district for nothing (7 ms in one frame of the city run). A kept part (keepPart) is its maker's to free
    freeParts(objs, x => !shared.has(x) && !held.has(x) && !kept(x) && !(sceneUsers(this).get(x) > 0), { own: c => copyOwns(shared, c) || c.isInstancedMesh || c.isBatchedMesh });
  },
  /**
   * Terrain's view range as the engine layer of the shared value 'view.far.base': camera.far follows it up and down. A game's own entry on that value (game layer) stays above it, and
   * so does a game that owns camera.far (engine.view.manual('far') or a direct write). @param {number} far
   */
  viewFar(far) { this.mod('view.far.base', { owner: 'terrain', layer: 'engine', set: far }); },
};
