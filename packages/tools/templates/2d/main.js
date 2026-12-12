// @ts-check
// __NAME__: 2D blank start (--2d) — an unlit orthographic pixel view, grids() ready for tile layers or Tiled maps, no genre assumed.
// Wired: start screen (Continue / Start), autosave, Esc = pause + settings. For a side-scroller or oblique RPG/brawler example: threedog init --example side2d | oblique2d.
import { createEngine, presets, world, grids, followRig, settings, THREE } from 'threedog';

const engine = createEngine({ bindings: { ...presets.bindings.walk, ...presets.bindings.interact }, canvas: typeof document !== 'undefined' ? /** @type {HTMLCanvasElement} */ (document.getElementById('view')) : undefined, lights: false, pixelSize: 2, autoExposure: false, ui: { loading: { title: '__NAME__' }, title: { title: '__NAME__' } }, saveKey: '__NAME__' });
engine.use(world(), grids(),
  settings({ freezeWorld: true, sections: [{ id: 'graphics', omit: ['antialias'] }, 'audio', 'controls', 'language', 'saves'] }));
engine.cameras.add(followRig({ yaw: 0, pitch: 0, lockPitch: true, ground: 'none', mouseLook: false, distance: 40, pixelSnap: { pixelsPerMeter: 32 } }));
engine.saves.autosave(0.5);
engine.scene.background = new THREE.Color(0x8c8c8c);

Object.assign(globalThis, { engine });
await engine.start();
