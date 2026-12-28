// Page for the picture parts guard (packages/tools/tests/picture-parts.mjs). ?case=together: three parts in three styles, one game. ?case=plain: engine sky() plus a part
// holding fog, for the built-in module's slot. Every collision is installed by the guard from window.clash once the page runs, so its console sees them.
import * as THREE from 'three';
import { createEngine, PICTURE_SLOTS } from 'threedog';
import { calendar, weather, sky, fog } from '@threedog/kits/open-world';
import { GradientSky } from './parts/sky.js';
import { rain } from './parts/rain.js';
import { sea } from './parts/sea.js';
import * as clash from './parts/clash.js';

const params = new URLSearchParams(location.search), which = params.get('case') ?? 'together';
// ?renderer=webgpu: the guard's WebGPU pass, and the check that real-webgpu.mjs runs on a real device
const gpu = params.get('renderer') === 'webgpu';
await import('threedog/tsl');   // every game runs on WebGPURenderer (WebGL2 fallback): TSL is always needed
const engine = createEngine({ canvas: document.getElementById('c'), lights: false, ...(gpu && { renderer: 'webgpu' }) });
window.engine = engine;
window.clash = clash;
window.fogModule = fog;
window.parts = { GradientSky, rain, sea, sky };
window.PICTURE_SLOTS = PICTURE_SLOTS;
window.THREE = THREE;
// the state half of weather only: the signals, not the engine's drops. This game's rain draws itself
engine.use(calendar({ time: '12:00' }), weather({ types: { clear: {}, rain: { rain: 1, cloud: 0.8 } } })[0]);
if (which === 'together') engine.use(new GradientSky(), rain(), sea());
if (which === 'plain') engine.use(sky(), clash.haze());
// ?case=fogmod: the engine's own fog holds the fog slot, so a game's write to scene.fog or scene.fogNode is a stray
if (which === 'fogmod') engine.use(sky(), fog({ density: 0.02 }));
// a plain line of the game, outside any part
window.strayWrite = () => { engine.scene.fog.near = 3; };
window.strayFog = () => { engine.scene.fog = new THREE.Fog(0x808080, 5, 50); };
window.strayFogNode = () => { engine.scene.fogNode = null; };
await engine.start();
