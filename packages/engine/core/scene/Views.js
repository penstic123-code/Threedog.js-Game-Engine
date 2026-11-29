// Named fixed camera views declared by the game, so a screenshot of "the same place" can be taken again after any change:
//   engine.views.define('gate', { position: [10, 4, 12], target: [0, 1, 0], fov: 50 });
//   engine.views.show('gate');   // or the URL ?view=gate, or `npm run shot -- -w my-game --view gate`
//   engine.views.show({ position: [0, 20, -300], target: [0, 15, -500] });   // a pose with no name: a look from outside nobody declared (?view=0,20,-300,0,15,-500, `threedog state view=...`, `shot --cam`)
// A view takes over the camera with engine.takeCamera('views') (the same claim cutscenes use) until release() or the handle's remove(): a cutscene that
// held the camera before gets it back, instead of the camera going to nobody. It is a diagnostic aid, not a camera mode.
import { warnMissing } from '../base/validate.js';
import { readParams, keysSchema } from '../base/params.js';
import { codedError } from '../base/errorHints.js';
import { holdFov, baseFov } from './view.js';
import { defineOwned, dropOwned } from '../ops/owned.js';

const fovOk = f => Number.isFinite(f) && f > 0 && f < 180;   // degrees; 0 and 180 make a degenerate projection
const vec3 = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);

/** A view as given, checked: { position, target, fov } @param {string} where @param {any} v */
function checked(where, v) {
  readParams(where, keysSchema(['position', 'target', 'fov']), v);
  if (!vec3(v.position)) throw codedError('views-define', `${where}: position must be [x, y, z], got ${JSON.stringify(v.position)}`);
  if (v.target !== undefined && !vec3(v.target)) throw codedError('views-define', `${where}: target must be [x, y, z], got ${JSON.stringify(v.target)}`);
  if (v.fov !== undefined && !fovOk(v.fov)) throw codedError('views-define', `${where}: fov is degrees above 0 and below 180, got ${JSON.stringify(v.fov)}`);
  return { position: v.position, target: v.target ?? [0, 0, 0], fov: v.fov };
}

export class Views {
  /** @param {any} engine */
  constructor(engine) {
    /** @internal */ this.engine = engine;
    this.map = new Map(); this._cam = null;
    /** Name of the view in use, null while none is @type {string | null} */ this.current = null;
  }
  /**
   * Declare a view. position and target are [x, y, z]; fov (degrees) is optional (the camera's own when left out). Returns { remove() } (undeclares it).
   * @param {string} name @param {{ position: number[], target?: number[], fov?: number }} v
   * @returns {{ remove(): void }}
   */
  define(name, v) {
    const rec = checked(`views.define('${name}')`, v);
    this.map.set(name, rec);
    return { remove: () => { if (this.map.get(name) === rec) { if (this.current === name) this.release(); this.map.delete(name); } } };
  }
  /** @param {string} name */
  has(name) { return this.map.has(name); }
  /** @returns {string[]} the declared view names */
  list() { return [...this.map.keys()]; }
  /**
   * A pose written as text, 'x,y,z,targetX,targetY,targetZ[,fov]' (meters, fov in degrees): the form a URL's ?view= and `threedog state view=` carry. null when the text is not one
   * @param {string} text @returns {{ position: number[], target: number[], fov?: number } | null}
   */
  static pose(text) {
    const n = String(text).split(',').map(s => (s.trim() === '' ? NaN : Number(s)));
    return [6, 7].includes(n.length) && n.every(Number.isFinite) && (n.length === 6 || fovOk(n[6])) ? { position: n.slice(0, 3), target: n.slice(3, 6), ...(n.length === 7 && { fov: n[6] }) } : null;
  }
  /**
   * Put the camera on a view and keep it there (the camera rigs leave it alone) until release() or the returned handle's remove(); null for an unknown name.
   * A pose { position, target?, fov? } in place of a name shows that pose without declaring it (current reads '(pose)')
   * @param {string | { position: number[], target?: number[], fov?: number }} view @returns {{ remove(): void } | null}
   */
  show(view) {
    const name = typeof view === 'string' ? view : '(pose)', v = typeof view === 'string' ? this.map.get(view) : checked('views.show()', view);
    if (!v) { warnMissing('view', name, this.list()); return null; }
    const e = this.engine;
    // focus: the world loads around what the view looks at, not around a player far away (the view was an empty sheet of ground without it)
    const focus = e.camera.position.clone().fromArray(v.target);
    // onTop: a newer claim (a timeline shot) that moved the camera has released, and this one is in charge again: the view is put back, not just the claim (stack hook in core/ops/holds.js)
    // The pose is placed once and then held, so a game script that writes the camera every frame (and ignores engine.cameraOverride) undoes the view without a word:
    // the shared "an outside write makes the engine yield, said once" check watches it each frame while this claim is the one in charge
    this._watch(e);
    this._cam = e.takeCamera('views', { focus, onTop: () => this._put(name, v, focus) });
    this._put(name, v, focus);
    const cam = this._cam;   // this showing, not the name: a handle kept from an earlier one must not end a later one
    return { remove: () => { if (this._cam === cam) this.release(); } };
  }
  /** @internal Register the camera pose as owned for this showing and check it every frame while the views claim is in charge (a cutscene on top moves the camera on purpose) */
  _watch(e) {
    this._unwatch();
    const c = e.camera;
    this._owned = defineOwned(e, { id: 'views-camera', part: 'view', key: 'views-camera', objects: [c, c.position, c.quaternion],
      read: () => { const { position: p, quaternion: q } = c; return [p.x, p.y, p.z, q.x, q.y, q.z, q.w]; },
      levels: { manual: "engine.autoView.manual('views-camera'), or make your camera script step aside while engine.cameraOverride is set", back: "engine.autoView.manual('views-camera', false)" } });
    this._tick = e.onFrame(() => { if (e.cameraOverride?.owner === 'views') this._owned.check(); this._owned.mark(); });
  }
  _unwatch() {
    this._tick?.remove(); this._tick = null;
    if (this._owned) dropOwned(this.engine, [this._owned]);
    this._owned = null;
  }
  /** The view's pose and lens, on show and again each time the claim comes back on top */
  _put(name, v, focus) {
    const e = this.engine, c = e.camera;
    e.focus.copy(focus);
    c.position.fromArray(v.position); c.lookAt(...v.target);
    holdFov(e, v.fov ?? baseFov(e));   // a view without a fov shows the base lens: a shot that stood in front of it may have left its own
    c.updateMatrixWorld(true);
    this._owned?.mark();   // what is on the camera now is the view, not an outside write
    this.current = name;
    e.events.emit('camera:shot', { name });   // a cut: what follows the camera (the light pool) settles at once instead of easing over
  }
  /** Give the camera back (to the previous holder, e.g. a running cutscene, or to the rig) */
  release() {
    this._cam?.remove(); this._cam = null; this.current = null; this._unwatch();
  }
}
