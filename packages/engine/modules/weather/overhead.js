// What is overhead of the falling weather: the topmost static surface (roof, eave, bridge, a trunk) at every texel of a square around the camera, so rain,
// snow and a game's own fields stop at the first surface above a point instead of falling through roofs into a house (particles.tsl.js weatherLines / weatherPoints).
//
// What: render/heightField.js, the one top-down map of the static built world (the same "what counts as a roof" as the fog's sky cover and the GI's cover:
// static meshes that cast a sun shadow; no characters, water, leaf cards or ground vegetation). A particle is drawn only while it is above the stored height
// under it; under a roof that height is the roof's top, so nothing falls below it, and on open ground it is the ground, which the particles never go under.
// Why a map of its own and not the GI cover ring's or the fog's: the GI ring exists only with GI on and follows the probe window (its pool, texel and addressing
// change with the GI tier), and the fog's map spans the fog volume's reach (tens to hundreds of metres in 256 texels), too coarse for an eave's drip line; this
// one spans just the particle box. Neither is drawn when its owner is off, and the weather must work without both.
//
// When it draws (each draw is one pass over the static casters inside the square): when the camera leaves the snapped square (every area / 2 metres), when a
// static caster enters or leaves the scene inside the square (a house built, a level added, a tree felled), and when the weather shows again after a clear spell.
// Nothing is drawn while no weather system is shown, so a dry scene pays nothing.
// shortcut: a static mesh moved or hidden in place (not added or removed) is not seen until the next draw (the camera's square moves, or the weather shows
// again); upgrade when the scene has one "static geometry changed here" signal for every top-map reader (the GI cover has its own: a volume's refresh()).
import { Box3 } from 'three/webgpu';
import { heightField } from '../../render/heightField.js';
import { isStaticMesh } from '../../render/staticGeometry.js';
import { sceneVisitor } from '../../core/scene/sceneDelta.js';

/** Texels per side, the same on every tier: a draw costs its draw calls, not its pixels (256 over the default 40 m box: about a quarter metre a texel) */
const SIZE = 256;
/** Metres of the camera's height the map's vertical centre snaps to: the map spans ±500 m around it (heightField.js REACH_Y), far beyond the particle box */
const Y_STEP = 100;

/**
 * The overhead map for one weather drawing: update(camPos, area) keeps it current while weather shows, node(xz) is the world y of the topmost static surface
 * over world xz (TSL; far below where there is none, off the map, or before the first draw: nothing is culled then).
 * @param {any} engine
 */
export function overhead(engine) {
  const field = heightField(engine.renderer, { size: SIZE });
  const at = { cx: NaN, cy: NaN, cz: NaN, half: 0, ms: 0 };
  // static casters that entered or left since the last sync, as one box: a redraw if it reaches the map's square
  const changed = new Box3(), part = new Box3();
  let seeded = false;
  const see = o => { if (seeded && isStaticMesh(o) && o.castShadow === true) { o.updateWorldMatrix(true, false); changed.union(part.setFromObject(o)); } };
  const visitor = sceneVisitor(engine.scene, { enter: see, leave: see });
  visitor.sync(); seeded = true;   // what is in the scene now is drawn by the first draw

  return {
    /** @param {any} xz world xz as a vec2 node @returns {any} world y of the topmost static surface over it */
    node: xz => field.node(xz),
    /**
     * Draw the map when it is stale: the camera's snapped square moved, a static caster entered or left inside it, or stale() was called.
     * area: the particle box's side (metres). The square's centre snaps to area / 2, so the camera stays within area / 4 of it and the box within 3/4 area;
     * the map spans that plus a 2 m margin for a streak's wind lean.
     * @param {any} camPos @param {number} area
     */
    update(camPos, area) {
      visitor.sync();
      const step = area / 2, half = area * 0.75 + 2;
      const cx = Math.round(camPos.x / step) * step, cz = Math.round(camPos.z / step) * step, cy = Math.round(camPos.y / Y_STEP) * Y_STEP;
      const hit = !changed.isEmpty() && changed.max.x >= cx - half && changed.min.x <= cx + half && changed.max.z >= cz - half && changed.min.z <= cz + half;
      changed.makeEmpty();
      if (!hit && cx === at.cx && cz === at.cz && cy === at.cy && half === at.half) return;
      Object.assign(at, { cx, cy, cz, half });
      const t0 = performance.now();   // measure
      field.draw(engine.scene, { x: cx, y: cy, z: cz, half, layers: engine.camera.layers.mask });
      at.ms = performance.now() - t0;   // measure: CPU time of the last draw (the scene walk and the draw calls), for describe()
    },
    /** No weather shows this frame: draw again when it shows (the map is not kept current meanwhile); the scene's entries are still taken so none pile up */
    stale() { visitor.sync(); changed.makeEmpty(); at.cx = NaN; },
    /** describe() of the weather drawing */
    info() { const i = field.info(); return i.draws ? { ...i, lastDrawMs: +at.ms.toFixed(2) } : i; },
    dispose() { visitor.remove(); field.dispose(); },
  };
}
