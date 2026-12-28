// @ts-check
// __NAME__: 2D blank start (--2d) — unlit orthographic pixel view + grids(). Examples: threedog init --example side2d | oblique2d.
// Engine choices and active modules: GAMEMAP.md
// Check one capability: npx threedog how --card time
import { createEngine, world, grids, followRig, THREE } from 'threedog';
import { settings } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';

const engine = createEngine({ bindings: { ...presets.bindings.walk, ...presets.bindings.interact }, canvas: typeof document !== 'undefined' ? /** @type {HTMLCanvasElement} */ (document.getElementById('view')) : undefined, lights: false, pixelSize: 2, autoExposure: false, ui: { loading: { title: '__NAME__' }, title: { title: '__NAME__' } }, saveKey: '__NAME__' });
engine.use(world(), grids(),
  settings({ freezeWorld: true, sections: [{ id: 'graphics', omit: ['antialias'] }, 'audio', 'controls', 'language', 'saves'] }));
engine.cameras.add(followRig({ yaw: 0, pitch: 0, lockPitch: true, ground: 'none', mouseLook: false, distance: 40, pixelSnap: { pixelsPerMeter: 32 } }));
engine.saves.autosave(0.5);
engine.scene.background = new THREE.Color(0x8c8c8c);

Object.assign(globalThis, { engine });
await engine.start();
