// @ts-check
// __NAME__: blank start (empty scene, camera, neutral picture/). Wired: title screen, autosave, Esc pause + settings.
// Engine choices and active modules: GAMEMAP.md
// Check one capability: npx threedog how --card vegetation
import { createEngine, world } from 'threedog';
import { settings } from '@threedog/kits/open-world';
import { presets } from '@threedog/kits/presets';
import { createPicture } from './picture/index.js';

const engine = createEngine({ bindings: { ...presets.bindings.walk, ...presets.bindings.interact }, canvas: typeof document !== 'undefined' ? /** @type {HTMLCanvasElement} */ (document.getElementById('view')) : undefined, ui: { loading: { title: '__NAME__' }, title: { title: '__NAME__' } }, saveKey: '__NAME__' });
engine.use(world(), settings({ freezeWorld: true }));
engine.saves.autosave(0.5);   // game state joins with engine.saves.define('game', { version: 1, save, load }), recipe 04
engine.use(createPicture());   // swap looks: engine.use(another(), { replaces: 'picture' })
const { picture } = engine;

engine.camera.position.set(0, 6, 12);
engine.camera.lookAt(0, 0, 0);

Object.assign(globalThis, { engine, picture });
await engine.start();
