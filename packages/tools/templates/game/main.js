// @ts-check
// __NAME__: blank start — an empty scene, a camera and a neutral picture in picture/. No gameplay and no genre yet: build what DESIGN.md describes.
// Wired: start screen (Continue / Start), autosave, Esc = pause + settings. Keep, replace (engine.ui.set) or delete each.
// Add content/index.js -> engine.content.load(data) and assets.js -> engine.assets.manifest(packs) when needed (recipes 04, 20); plain three.js works too.
import { createEngine, presets, world, settings } from 'threedog';
import { createPicture } from './picture/index.js';   // the game's own picture in plain three.js: neutral for now; make it yours, recipe 21

const engine = createEngine({ bindings: { ...presets.bindings.walk, ...presets.bindings.interact }, canvas: typeof document !== 'undefined' ? /** @type {HTMLCanvasElement} */ (document.getElementById('view')) : undefined, ui: { loading: { title: '__NAME__' }, title: { title: '__NAME__' } }, saveKey: '__NAME__' });
engine.use(world(), settings({ freezeWorld: true }));   // settings: Esc pauses and opens the menu
engine.saves.autosave(0.5);   // minutes of play; the game's own state joins with engine.saves.define('game', { version: 1, save, load }), recipe 04
engine.use(createPicture());   // a picture module; to switch looks: engine.use(another(), { replaces: 'picture' })
const { picture } = engine;   // picture.materials: the game's materials by name

// Ready lines (walk + follow camera, talk, press E, a quest, a counter): npx threedog how --read recipes/01-start.md#7-about-twenty-lines, then #4.

// A plain THREE.PerspectiveCamera: place it, or add a rig (engine.cameras.add(followRig(...)); recipe 07)
engine.camera.position.set(0, 6, 12);
engine.camera.lookAt(0, 0, 0);

Object.assign(globalThis, { engine, picture });   // tests, shots and the console rely on it (before start, so the dev bridge can wait)
await engine.start();      // when start returns the modules are ready
