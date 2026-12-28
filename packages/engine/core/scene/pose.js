// engine.dev.pose({ position, target, fov }): puts the camera on a pose nobody declared, for a picture from outside (the URL's ?cam=x,y,z,tx,ty,tz[,fov], `threedog state cam=...`,
// `threedog shot --cam`). A named view lives only in shots.json ({ "name": "gate", "cam": "10,4,12,0,1,0,50" }), one place, so a name has no engine side.
// The pose is a camera of its own (engine.cameras, a shotRig at priority 1000) until the handle's remove(): the camera that was live before gets the view
// back, instead of the camera going to nobody. It is a diagnostic aid, not a camera mode.
import { readParams, keysSchema } from '../base/params.js';
import { codedError } from '../base/errorHints.js';
import { shotRig } from './shotRig.js';
import { PRIORITY } from './viewDefaults.js';


const fovOk = f => Number.isFinite(f) && f > 0 && f < 180;   // degrees; 0 and 180 make a degenerate projection
const vec3 = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);

/** A view as given, checked: { position, target, fov } @param {string} where @param {any} v */
function checked(where, v) {
  readParams(where, keysSchema(['position', 'target', 'fov']), v);
  if (!vec3(v.position)) throw codedError('pose-define', `${where}: position must be [x, y, z], got ${JSON.stringify(v.position)}`);
  if (v.target !== undefined && !vec3(v.target)) throw codedError('pose-define', `${where}: target must be [x, y, z], got ${JSON.stringify(v.target)}`);
  if (v.fov !== undefined && !fovOk(v.fov)) throw codedError('pose-define', `${where}: fov is degrees above 0 and below 180, got ${JSON.stringify(v.fov)}`);
  return { position: v.position, target: v.target ?? [0, 0, 0], fov: v.fov };
}

export class Pose {
  /** @param {any} engine */
  constructor(engine) {
    /** @internal */ this.engine = engine;
    this._cam = null;
  }
  /**
   * A pose written as text, 'x,y,z,targetX,targetY,targetZ[,fov]' (meters, fov in degrees): the form a URL's ?cam= and `threedog state cam=` carry. null when the text is not one
   * @param {string} text @returns {{ position: number[], target: number[], fov?: number } | null}
   */
  static parse(text) {
    const n = String(text).split(',').map(s => (s.trim() === '' ? NaN : Number(s)));
    return [6, 7].includes(n.length) && n.every(Number.isFinite) && (n.length === 6 || fovOk(n[6])) ? { position: n.slice(0, 3), target: n.slice(3, 6), ...(n.length === 7 && { fov: n[6] }) } : null;
  }
  /**
   * Put the camera on a pose { position, target?, fov? } and keep it there (the other cameras are below it) until the returned handle's remove()
   * @param {{ position: number[], target?: number[], fov?: number }} pose @returns {{ remove(): void }}
   */
  show(pose) {
    const v = checked('engine.dev.pose()', pose), e = this.engine;
    this._release();   // a second pose replaces the first: one camera at a time
    // a shot camera above every game camera and the cutscene; its focus is what the pose looks at, so the world loads there (not around a player far away). A cut: no blend
    const h = e.cameras.addOwn(shotRig({ position: v.position, lookAt: v.target, fov: v.fov }), { priority: PRIORITY.pose, blend: 0, name: 'pose' });
    this._cam = h;
    e.events.emit('camera:shot', { name: '(pose)' });   // a cut: what follows the camera (the light pool) settles at once instead of easing over
    return { remove: () => { if (this._cam === h) this._release(); } };
  }
  /** Give the camera back (to the previous camera, e.g. a running cutscene, or to the rig) */
  _release() { this._cam?.remove(); this._cam = null; }
}
