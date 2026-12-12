// Tile map drawing page (tests/specs/tilemap.mjs): 32 px tiles, one art pixel = 2 screen pixels, orthographic shots of the same kind of grid:
// 'side' looks at the xy plane (a side-scroller), 'top' straight down at an xz grid (screen up = -z, the 90 degree case of the oblique view),
// 'rpg' and 'brawler' look from +z toward -z at 45 and 20 degrees below the horizon (oblique maps loaded with rows 1 / sin(pitch) deep, so square art stays square), 'side2' and 'brawler2' are 'side' and 'brawler' moved 10 m right.
// The specs build their grids in the page (window.grids); window.pixel is threedog/pixel for the parallax spec.
import { createEngine, world, grids, fixedRig, THREE } from '../../index.js';
import { pixelGrid, parallax, pixelSprite } from '../../core/scene/pixel.js';

/** An oblique shot at `pitch` around map point (x, 0, z), lifted 1.5 m up the screen so the backdrops behind the map show */
const oblique = (pitch, x, z) => {
  const up = [0, Math.cos(pitch), -Math.sin(pitch)], back = [0, Math.sin(pitch), Math.cos(pitch)], t = [x, 1.5 * up[1], z + 1.5 * up[2]];
  return { position: t.map((v, k) => v + back[k] * 30), lookAt: t };
};
const RPG = Math.PI / 4, BRAWLER = 20 * Math.PI / 180;
const engine = window.engine = createEngine({ canvas: document.getElementById('view'), lights: false, ui: { loading: false }, urlState: false, saveKey: 'test-tilemap', pixelSize: 2 });
engine.use(world(), grids());
engine.cameras.add(fixedRig({
  pixelSnap: { pixelsPerMeter: 32 },
  shots: {
    side: { position: [4, 3, 20], lookAt: [4, 3, 0] }, side2: { position: [14, 3, 20], lookAt: [14, 3, 0] },
    top: { position: [4, 20, 3.1], lookAt: [4, 0, 3] },   // a hair toward +z, so screen up is -z
    // the oblique fixture town.tmj is 10 x 7 cells; rpg loads it at the origin, brawler at x = 40
    rpg: oblique(RPG, 5, 3.5 / Math.sin(RPG)), brawler: oblique(BRAWLER, 45, 3.5 / Math.sin(BRAWLER)), brawler2: oblique(BRAWLER, 55, 3.5 / Math.sin(BRAWLER)),
  },
  start: 'side',
}));
engine.scene.add(new THREE.AmbientLight(0xffffff, Math.PI));   // the engine's tile material is lit; this shows the atlas colors as drawn
window.THREE = THREE; window.grids = grids; window.pixel = { pixelGrid, parallax, pixelSprite }; window.PITCH = { RPG, BRAWLER };
window.frames = n => new Promise(done => { const f = () => (n-- > 0 ? requestAnimationFrame(f) : done()); f(); });
await engine.start();
