// Test page: a game with interactions and no key bound for them (tests/specs/interact-key.mjs). Everything else works, which is why the fault hid.
import { createEngine, presets, world, colliders, followRig, characters, interactions, THREE } from '../../index.js';

const engine = createEngine({ canvas: document.getElementById('view'), saveKey: 'test-uinokey', adaptiveResolution: false });
engine.use(world(), colliders(), characters(), interactions({ ...presets.interactions.nearest }));
engine.cameras.add(followRig());
engine.players.add({ body: { ...presets.player.thirdPerson, spawn: { x: 0, z: 0 } } });
Object.assign(window, { engine, THREE });
await engine.start();
