// Shared parts of the camera rigs (followRig / firstPersonRig / fixedRig / topDownRig / shotRig).
//
// A rig is a plain object { camera, update(dt, { input, player, engine }), focus?(out), heading?(), getView?() / setView?(v), enter?(), exit?(), save?(), load?(d) } (core/scene/cameras.js); a rig
// factory such as followRig({ ... }) returns { make(engine) }, and engine.cameras.add(factory) builds a rig from it (again on every new playthrough).
// A rig owns its three.js camera and never reads or writes engine.camera: the service writes the live rig's pose into the output camera once per frame.
// Which way is "forward" for the player's movement is not the rig's to say: engine.cameras.forward(player) reads the output camera (viewForward below).
import * as THREE from 'three/webgpu';
import { vec3 } from '../../core/base/math.js';
import { pointSpotLights } from '../../core/scene/gameLights.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { warnOnce } from '../../core/base/validate.js';
export { screenToGround } from '../../core/scene/screenToGround.js';   // shared with grid placement and click-to-move; lives in core

/**
 * A rig value kept to its range [rig[loName], rig[hiName]] (the documented limit). Asked for outside it, it is said once in dev, naming the option that
 * widens it: a silent clamp made a game's wheel zoom do nothing past the default maxDistance. kept: return the value as given (a start value the first
 * wheel notch or drag pulls in), else the limit
 * @param {any} rig @param {string} kind the rig factory ('followRig') @param {string} call where the value came from ('followRig()', 'rig.setView()')
 * @param {string} name @param {number} v @param {string[]} names [loName, hiName] @param {boolean} [kept]
 * @internal
 */
export function inRange(rig, kind, call, name, v, [loName, hiName], kept = false) {
  const limit = v > rig[hiName] ? hiName : v < rig[loName] ? loName : null;
  if (!limit) return v;
  const at = rig[limit];
  // a factory: the text is built only the one time it is said (a zoom past the limit asks every frame)
  warnOnce(() => coded('camera-clamped', `${call}: ${name} ${v} is ${limit === hiName ? 'above' : 'below'} ${limit} (${at}), so the camera keeps to ${at}. To allow it: ${kind}({ ${limit}: ${v} }) or handle.rig.${limit} = ${v}`), `camera-clamped:${call}:${limit}`);
  return kept ? v : at;
}

/** The mouse look every rig turns by: radians per pixel (the shared value look.sensitivity) and +1 / -1 for vertical look (look.invertY) @param {any} engine @returns {{ k: number, y: number }} */
export function lookGain(engine) { return { k: engine.mod.get('look.sensitivity').value(), y: engine.mod.get('look.invertY').value() ? -1 : 1 }; }


/**
 * What every rig does the same way: owns its camera, finds the object it follows, and snaps to a player placed somewhere else.
 * opts.target: an Object3D or () => Object3D | null to follow (a ragdoll's anchor, a vehicle); left out, the body of the handle's player (opts.player overrides which one).
 * The followed object is never set from outside: it is the target option or the player's body, re-resolved every frame (_resolve), so a game that wants another object passes target (a function for one that changes). A subclass implements _follow(obj) (what changes when the followed object changes) and may implement _snap() (the followed body was placed: character:placed).
 * @internal
 */
export class RigBase {
  constructor(engine, camera, { player = null, target = null, fov = null } = {}) {
    this.engine = engine; this.camera = camera; this.playerId = player; this.targetOpt = target;
    /** The fov this rig asks for (null: the scene's base view); the service puts it on the shared base fov while the rig is live */ this.fov = fov;
    this.target = null;
  }
  /** @internal Resolve a scene node in world space or a plain position supplied by a game. */
  _point(out = this._targetPoint ??= new THREE.Vector3(), obj = this.target) {
    return vec3(obj.isObject3D ? obj : obj.position ?? obj, out);
  }
  /** Per frame, before the rig moves: follow whatever the player's body is now (a new body after possess, a rebuilt character) */
  _resolve(ctx) {
    const o = this.targetOpt, pl = this.engine.players?.get(this.playerId ?? ctx.player);
    const t = (typeof o === 'function' ? o() : o) ?? pl?.character?.root ?? pl?.rideObject ?? null;   // rideObject: a player whose body is a vehicle record
    if (t !== this.target) this._follow(t);
  }
  /** The followed body was teleported (character.placeAt, a stream teleport, ?at / ?pos, a link landing): a rig that eases would glide across the map, so it lands there at once.
   *  character:placed is the one word every placement ends in; another character (an NPC) moving does not touch the camera */
  _watchPlaced() { this._offPlaced = this.engine.events.on('character:placed', ({ character }) => { if (character.root === this.target) this._snap?.(); }); }
  exit() { this._offPlaced?.remove(); this._offPlaced = null; }
  /** What describe().camera shows of the live rig: its kind, the mouse lock state, pixel snap, the current shot */
  describe() {
    return { type: this.kind, ...(this.lockState && { pointerLock: lockView(this.engine, this.lockState) }), ...(this.pixelSnap && { pixelSnap: this.pixelSnap.describe() }),
      ...(this.current !== undefined && { shot: this.current }) };
  }
}

/**
 * Hiding the followed character from the view (first person always, follow on a close-up): its meshes move to the rig's hideLayer, which the
 * camera does not render but every shadow camera does, so the shadow stays. Object.assign(Class.prototype, HIDE_RIG); watch the visible subtree only while hiding it.
 * Three child events fire on the immediate parent, including for reparenting.
 */
export const HIDE_RIG = {
  _hideTarget() {
    if (this._releaseBody) return;
    const masks = this._hidden;
    const attach = o => {
      o.addEventListener('childadded', added);
      o.addEventListener('childremoved', removed);
      if ((o.isMesh || o.isPoints || o.isLine) && !o.layers.isEnabled(this.hideLayer)) {
        masks.set(o, o.layers.mask);
        o.layers.set(this.hideLayer);
      }
    };
    const detach = o => {
      o.removeEventListener('childadded', added);
      o.removeEventListener('childremoved', removed);
      if (masks.has(o)) { o.layers.mask = masks.get(o); masks.delete(o); }
    };
    const added = ({ child }) => child.traverse(attach);
    const removed = ({ child }) => child.traverse(detach);
    const root = this.target;
    root.traverse(attach);
    this._releaseBody = () => root.traverse(detach);
  },
  _unhide() {
    if (!this._releaseBody) return;
    this._releaseBody();
    this._releaseBody = null;
    // the body shows again: carried lights get hideLayer back (a body that is seen casts its shadow from every light, as in plain three.js)
    if (this._lightTook?.size) { for (const l of this._lightTook) hideBit(l, this.hideLayer, true); this._lightTook.clear(); }
  },
  // Every light present now gets the hidden layer; point / spot lights added later get it from _carriedLights on the frame they show up
  _shadowLayers() { this.engine.scene.traverse(o => { if (o.isLight && o.shadow?.camera) hideBit(o, this.hideLayer, true); }); },
  /**
   * A light the player carries (head lamp, torch, flashlight) is not shadowed by the player's own hidden body; the sun and other lights still are.
   * Why: the hidden body still casts shadows on purpose (you see your shadow from the sun), but a lamp that sits in or right next to the body
   * sees that body fill half its view, so every frame shows a hard black wedge the player cannot explain (the body they would explain it with is hidden).
   * Rule, automatic, no new option: while the body is hidden, a casting point / spot light whose world position is inside the body's box,
   * grown by one body width on every side, is "carried", and its shadow camera drops hideLayer. Both renderers then draw that light's shadow
   * with the view camera's layers (three.js: a shadow camera with only layer 0 falls back to the camera's layers, WebGLShadowMap and ShadowNode alike),
   * and the view camera does not see hideLayer, so the body is left out. A sun / directional light is never carried.
   * The engine writes only the hideLayer bit, and only puts it back on a light it took it from; a game that clears the bit itself keeps it cleared.
   * Cost: per frame one loop over the scene's point / spot lights (gameLights keeps the set) and, while hidden with a casting one, one box of the body.
   */
  _carriedLights() {
    const lights = pointSpotLights(this.engine), seen = this._lightSeen ??= new WeakSet(), took = this._lightTook ??= new Set(), bit = this.hideLayer;
    // a carried light that left the scene gets its bit back now: it may come back later, or be added to another scene, as the game left it
    for (const l of took) if (!lights.has(l)) { hideBit(l, bit, true); took.delete(l); }
    if (!lights.size) return;
    let box = null;
    for (const l of lights) {
      const c = l.shadow?.camera; if (!c) continue;
      if (!seen.has(l)) { seen.add(l); hideBit(l, bit, true); }   // a light added after onEnter also gets the body's shadow
      let carried = false;
      if (l.castShadow && this._hidden.size) {
        if (!box) {
          box = (this._carrierBox ??= new THREE.Box3()).setFromObject(this.target);
          if (!box.isEmpty()) { const s = box.getSize(_sz); box.expandByScalar(Math.max(s.x, s.z)); }
        }
        carried = !box.isEmpty() && box.containsPoint(l.getWorldPosition(_lp));
      }
      if (carried && c.layers.isEnabled(bit)) { hideBit(l, bit, false); took.add(l); }
      else if (!carried && took.delete(l)) hideBit(l, bit, true);
    }
  },
};
const _sz = new THREE.Vector3(), _lp = new THREE.Vector3();
/** Set or clear the hidden layer on a light's shadow camera; only a real change asks for a redraw (needsUpdate), so a light whose game redraws it
 *  rarely (autoUpdate off, a shadow budget) does not keep the old shadow (a wedge, or no body) until its next turn, and one that did not change costs nothing */
function hideBit(l, bit, on) {
  const ly = l.shadow.camera.layers; if (ly.isEnabled(bit) === on) return;
  if (on) ly.enable(bit); else ly.disable(bit);
  l.shadow.needsUpdate = true;
}


/**
 * Click-to-lock the mouse for a camera with a pointerLock flag (first person, over-the-shoulder follow); call from enter().
 * Locked, mouse motion turns the view without dragging (input.look); Esc releases. Touch screens keep dragging.
 * The press that locks is swallowed (not Mouse0, not a click) unless the rig sets swallowLockClick: false
 */
export function clickToLock(rig) {
  const e = rig.engine, canvas = e.renderer.domElement;
  const wouldLock = () => st.supported && rig.pointerLock && e.cameras.isLive(rig) && e.input.enabled
    && !e.host.surface.matches('(pointer: coarse)') && e.host.page.lockElement() !== canvas;
  // Last outcome, shown by describe(): the drag fallback stays, but a refused lock is no longer silent
  const st = rig.lockState = { configured: !!rig.pointerLock, requested: false, locked: e.host.page.lockElement() === canvas, lastError: null,
    supported: typeof canvas.requestPointerLock === 'function' };
  const fail = err => { st.locked = false; st.lastError = String(err?.message ?? err ?? 'refused'); st.failedAt = e.time.now('real'); };
  const lock = () => {
    st.configured = !!rig.pointerLock;
    if (!wouldLock()) return;
    st.requested = true;
    try { const r = canvas.requestPointerLock?.(); r?.catch?.(fail); } catch (err) { fail(err); }   // browser refused the lock: fall back to dragging
  };
  rig._off = new AbortController();
  const sig = { signal: AbortSignal.any([e.signal, rig._off.signal]) };
  const change = e.events.on('page:pointerlock', ({ locked }) => { st.locked = locked; if (locked) st.lastError = null; else st.requested = false; });
  sig.signal.addEventListener('abort', change.remove);
  e.host.page.listenDoc('pointerlockerror', () => fail('pointerlockerror (browser refused: needs a user gesture, or the page lost focus)'), sig);
  const swallow = () => rig.swallowLockClick !== false && !st.lastError && wouldLock();
  e.input.swallowLockClick = swallow; rig._swallow = swallow;
  canvas.addEventListener('click', lock, sig);   // removed on switch-away or engine.dispose()
}
/**
 * The pointer-lock state machine for describe(): off (not configured) / unsupported / locked / refused (browser denied) / requesting / waiting-click;
 * plus covered (an element other than the canvas sits at its centre, so a click never reaches it) and the last failure
 * @internal
 */
function lockView(e, st) {
  if (!st?.configured) return { state: 'off' };
  const state = !st.supported ? 'unsupported' : st.locked ? 'locked' : st.lastError ? 'refused' : st.requested ? 'requesting' : 'waiting-click';
  const c = e.renderer.domElement, r = c.getBoundingClientRect();
  const top = e.host.surface.elementAt(r.left + r.width / 2, r.top + r.height / 2);
  return { ...st, state, covered: top && top !== c ? (top.id ? '#' + top.id : top.className ? '.' + String(top.className).split(' ')[0] : top.tagName.toLowerCase()) : null,
    lastFailure: st.lastError ? { reason: st.lastError, agoSec: Math.round((e.time.now('real') - st.failedAt) * 10) / 10 } : null };
}
/** Release the mouse lock; stop listening for clicks (call from exit()) */
export function releaseLock(rig) {
  rig._off?.abort(); if (rig.engine.input.swallowLockClick === rig._swallow) rig.engine.input.swallowLockClick = null;
  if (rig.engine.host.page.lockElement() === rig.engine.renderer.domElement) rig.engine.page.releaseLock();
}


/**
 * A rig placed its camera outside its update (a fixed cut, a top-down moveTo instant) while its camera is also the output camera: that write is the engine's,
 * not the game's, so the next frame's ownership check (core/scene/cameras.js) must not take it for an outside write. Rigs call this from the one method
 * that writes the pose (_place).
 * @internal
 */
export function rigPlaced(rig) { rig.engine.cameras.placed(rig); }

/** Shared camera rig text */
export const CAMERA_STRINGS = {
  'zh-CN': { 'camera.rotateLeft': '视角左转', 'camera.rotateRight': '视角右转' },
  en: { 'camera.rotateLeft': 'Rotate view left', 'camera.rotateRight': 'Rotate view right' },
};

export const handRolled = [{ kind: 'follow', docRef: 'recipes/07-camera.md', seen: 'a camera follow of its own', use: 'engine.cameras.add(followRig({ ... })): collision, smoothing and priority are handled; a shot of your own: engine.cameras.add(shotRig({ position, lookAt }), { priority: 100 })', quiet: /\b(?:follow|firstPerson|fixed|topDown|shot)Rig\(|\bopenWorld\(|\b(engine|e|eng|ctx)\.cameras\.add\b/, code: /\bcamera\.position\.(?:lerp|copy|set)\s*\(/, raw: /player|hero|target|character|avatar/i, near: [{ re: /\bonFrame\b|\bonRender\b|\bonFixed\b|requestAnimationFrame|\bupdate\b|\btick\b|\banimate\b/, lines: 12 }] }];
