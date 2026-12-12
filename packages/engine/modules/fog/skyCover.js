// The sky's cover over the fog volume: how much of the sky the air at a point sees, so a room's air is not lit by the sky its roof hides.
//
// Why: the fog's sky light is the isotropic radiance of the open sky. Inside a room the air is lit only by what comes through the openings and off the
// walls, a small share of that; without a cover the 15 m of air in a hall scattered the whole sky toward the camera and veiled the room in a haze brighter
// than its walls. The sun needs nothing here: the volume already reads its shadow maps (froxel.tsl.js), which is how window shafts and dark rooms come out.
//
// What: a height map of the static built world seen from straight above, over the volume's reach around the camera (render/heightField.js: the topmost static mesh
// that casts a sun shadow at every texel, so what blocks the sun's light blocks the sky's, and the sky dome, particles, water, ground vegetation, leaf cards and
// characters do not). The inject pass reads it: per cell, the horizon elevation in 8 directions out to
// a few metres, and the share of the sky above those horizons (heightField.js skyShare, the same share the GI falls back to under a roof).
// On open ground every horizon is below the cell and the share is 1, so outdoor fog is unchanged except next to tall things, where the air does see less sky.
// shortcut: a height field sees only the topmost layer: air under an overhang or a bridge counts as covered and air in an open-sided barn as covered too; the
// game's GI volumes (gi-foundation design, step 3) are the place for a per-room visibility once they exist.
import { heightField, skyShare } from '../../render/heightField.js';

/** Texels per side (the same on every tier: the pass costs its draw calls, not its pixels) */
const SIZE = 256;
/** Volume updates between two draws while the camera stays in the same snapped square (doors, vehicles, a felled tree): about a second at 60 fps */
const EVERY = 60;

/** The cover for one engine: draw(frame) keeps the map current, node(p, turn) is the share of the sky a world point's air sees (TSL, compute side) */
export function skyCover(engine) {
  const field = heightField(engine.renderer, { size: SIZE });
  const snap = { cx: NaN, cz: NaN, half: 0, since: Infinity };   // where the map was last drawn, for the redraw test
  const height = xz => field.node(xz);

  return {
    /**
     * The share of the sky (0-1) the air at world point p sees; 1 while no map is drawn. turn (0-1) rotates the 8 directions: the cell's jitter, so the
     * history blend averages more directions than one frame reads
     * @param {any} p @param {any} turn
     */
    node(p, turn) { return skyShare(height, p, turn); },
    /**
     * Draw the map when the camera's snapped square moved or EVERY volume updates passed (counted in updates, so a headless step-driven page draws the same maps). half: the half-width the volume needs (its distance plus the farthest tap).
     * @param {any} camPos @param {number} half
     */
    draw(camPos, half) {
      snap.since++;
      const texel = 2 * half / SIZE, step = texel * 8;   // snapped to 8 texels: a walking camera redraws every few metres, and the texels stay put between draws (no shimmer)
      const cx = Math.round(camPos.x / step) * step, cz = Math.round(camPos.z / step) * step;
      if (cx === snap.cx && cz === snap.cz && half === snap.half && snap.since < EVERY) return;
      snap.cx = cx; snap.cz = cz; snap.half = half; snap.since = 0;
      field.draw(engine.scene, { x: cx, y: camPos.y, z: cz, half, layers: engine.camera.layers.mask });
    },
    /** describe().fog.volume.skyCover */
    info() { const i = field.info(); return i.draws ? { ...i, from: 'static casters seen from above (render/heightField.js)' } : i; },
    dispose() { field.dispose(); },
  };
}
