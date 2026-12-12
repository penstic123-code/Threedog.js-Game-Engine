// pixelSnap on a camera rig (followRig, fixedRig). The rig places its camera as it likes, then the cameras service calls apply() once per frame on the live rig: that one call site is why the
// rigs carry no copy of this, and the math itself is pixelGrid's. While it is on, the view height belongs here: buffer rows / pixelsPerMeter, so a resize or
// engine.view.setPixelSize keeps the same world-to-pixel scale. A `size` of the game's would make the grid and the picture disagree, so options refuse it and a later write is
// reported by name.
import { pixelGrid } from '../../core/scene/pixel.js';
import { fitOrtho } from '../../core/scene/view.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { warnOnce } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';

const KEYS = keysSchema(['pixelsPerMeter', 'bounds']);

class RigPixelSnap {
  constructor(engine, camera, { pixelsPerMeter, bounds = null }) {
    this.engine = engine; this.camera = camera; this.bounds = bounds;
    this.grid = pixelGrid({ camera, pixelsPerMeter });
    /** False while something else changed the view height (camera.zoom, the frustum): nothing is rounded then, a grid that does not match the picture means nothing */
    this.agrees = true;
    /** The last rounding, in art pixels on the screen axes */
    this.error = { x: 0, y: 0 };
    this._wrote = null;   // the view height this rig last set: anything else showing means an outside write
  }
  _write() {
    const c = this.engine.renderer.domElement, h = this.grid.viewHeight(c.height);
    if (h !== this._wrote || this.camera.top - this.camera.bottom !== h) fitOrtho(this.camera, h, c.width / c.height);
    this._wrote = h;
  }
  /** The rig became live */
  enter() { this._write(); }
  /** After the rig's update: view height, bounds, rounding (the service calls it once per frame on the live rig) */
  apply() {
    const cam = this.camera, c = this.engine.renderer.domElement, g = this.grid;
    this.agrees = this._wrote == null || g.agrees(this._wrote * g.pixelsPerMeter);
    if (!this.agrees) {
      warnOnce(coded('pixel-conflict', `pixelSnap: something else set the view height (camera.zoom or the frustum), so the camera no longer shows the ${this._wrote} world units `
        + `that pixelsPerMeter ${g.pixelsPerMeter} needs and rounding has stopped. Keep pixelSnap and put them back (to zoom, use engine.view.setPixelSize), or drop pixelSnap`));
      return;
    }
    this._write();
    const r = g.place(cam.position, { columns: c.width, rows: c.height, bounds: this.bounds });
    cam.position.copy(r.position);
    this.error.x = r.error.x; this.error.y = r.error.y;
  }
  describe() { return { pixelsPerMeter: this.grid.pixelsPerMeter, viewHeight: this._wrote, agrees: this.agrees, error: { ...this.error } }; }
}

/**
 * A view pixelSnap can own: no size of its own (pixelSnap makes the camera orthographic and decides the view height). Thrown here, named, at the option that is wrong.
 * @param {string} who the rig, for the message @param {{ size?: number | null }} view
 */
export function checkPixelView(who, { size }) {
  if (size != null) throw codedError('pixel-conflict', `${who}: size ${size} with pixelSnap, which decides the view height itself (buffer height / pixelsPerMeter). Drop size, or drop pixelSnap`);
}

/**
 * The pixelSnap option of a rig: null when not asked for. Each rig calls this from its constructor, and enter() from its enter().
 * @param {any} engine @param {any} camera the rig's orthographic camera @param {any} opts the pixelSnap option @param {string} who the rig's name, for messages
 */
export function rigPixelSnap(engine, camera, opts, who) {
  if (!opts) return null;
  readParams(`${who} pixelSnap`, KEYS, opts);
  return new RigPixelSnap(engine, camera, opts);
}
