// Engine entry ('threedog'): L1 execution core + L2 general-purpose primitives only.
//
// Core (always present): rendering, main loop, events, input, assets, audio, saves, UI base, loading screen, ground API.
// L2 Modules (opt-in via engine.use): world, grids, colliders, rigid, nav, level, particles, decals, swarm, gen, hlod, lightPool, music, net, cameras, flow, timeline.
// Optional L3 gameplay and open-world kits live in '@threedog/kits/*' (rpg, open-world, photo, presets) and are physically excluded from this entry.
import * as THREE from 'three/webgpu';
import { Engine } from './core/engine/Engine.js';
import { browserHost } from './core/engine/browserHost.js';
import { browserServices } from './core/engine/browserServices.js';
Object.assign(browserHost, { services: browserServices });
Engine.defaultHost = browserHost;
import { CAP_CONTRACTS } from './core/engine/moduleSlots.js';
import { colliders } from './modules/collision/Collision.js';
import { rigid } from './modules/rigid/RigidBodies.js';
import { level } from './modules/level/index.js';
import { particles } from './modules/particles/Particles.js';
import { decals } from './modules/decals/index.js';
import { swarm } from './modules/swarm/Swarm.js';
import { music } from './modules/music/index.js';
import { followRig, firstPersonRig, fixedRig, topDownRig, shotRig } from './modules/camera/index.js';
import { timeline } from './modules/timeline/Timeline.js';
import { nav } from './modules/nav/index.js';
import { hlod } from './modules/hlod/index.js';
import { gen } from './modules/gen/index.js';
import { lightPool } from './modules/lights/index.js';
import { flow } from './modules/flow/index.js';
import { world } from './modules/world/index.js';
import { grids } from './modules/grid/index.js';
import collidersContract from './modules/collision/contract.js';
import flowContract from './modules/flow/contract.js';
import levelContract from './modules/level/contract.js';
import navContract from './modules/nav/contract.js';
import particlesContract from './modules/particles/contract.js';
import { checkOptions } from './core/base/validate.js';
import { readParams } from './core/base/params.js';

// Register L2 capability contracts so a provider is checked where it binds even when the engine's own module of that name was never installed.
// L3 contracts register in kits-rpg-internal.js and kits-open-world-internal.js when those kits are imported.
const CORE_CONTRACTS = [collidersContract, flowContract, levelContract, navContract, particlesContract];
function ensureCoreContracts() {
  if (CAP_CONTRACTS.has('colliders')) return;
  for (const c of CORE_CONTRACTS) CAP_CONTRACTS.set(c.name, c);
}
ensureCoreContracts();

// Engine and Animator are exported for types and instanceof; make them with createEngine / engine.assets.animate (AI.md entry-point table)
export { THREE, Engine };
export { Animator } from './core/assets/Animator.js';
// Meshes / exposure from the TSL side, not Fn: they live here and not in 'threedog/tsl' (the Fn library)
export { lightShaft } from './render/fx/lightShaft.tsl.js';
export { autoExposure } from './render/fx/autoExposure.tsl.js';
export { ao } from './render/fx/ao.tsl.js';
export { colliders, rigid, followRig, firstPersonRig, fixedRig, topDownRig, shotRig, level, particles, decals, swarm, music, timeline, nav, hlod, gen, lightPool, flow, world, grids };
export { net, fakeNetwork, webSocket } from './modules/net/index.js';
export { screenToGround } from './core/scene/screenToGround.js';
export { ease } from './core/base/easing.js';
export { sampleGrid } from './core/scene/grid.js';   // a grid of numbers (height, moisture, density, walkable) as a function (x, z) -> value; assets.gridFromImage reads one from an image. 'threedog/grid' is the same file without three.js (workers, tests)
export { checkOptions };   // only for extensible data (game-defined fields); an options bag goes through readParams
export { threePatches } from './core/scene/threePatches.js';   // the engine's page-wide changes to three.js classes: list(), off(id) (THREE.md "Global changes")
export { readParams };   // params schema for game-made modules (recipes/29): validated, defaults filled, shown by engine.dev.catalog()
export { compositeGround } from './core/scene/compositeGround.js';   // several ground providers (terrain({ part: true }), level({ part: true })) answering by region; holds the 'ground' slot
export { terrainMaterial, mergeColored, applyEffects } from './render/materials.js';
export { drawOnly, isDrawOnly } from './core/scene/drawOnly.js';
export { skyRadianceColor, skyRadianceScale } from './render/skyRadiance.js';
export { bakeVertexAO, loft } from './render/modeling.js';   // procedural-modeling gaps three.js lacks (THREE.md lists what three already has)
export { materialPatches, cloneMaterial } from './render/patches.js';
export { toast, uiFocus, toggleOnKey } from './ui/UI.js';
export { createWindow, fadeScreen } from './ui/browserUI.js';
export { parseClock, formatClock, inRange } from './core/time/dayTime.js';
export { pickTarget, switchTarget } from './core/scene/targeting.js';
export { PICTURE_SLOTS } from './core/scene/pictureSlots.js';

/** Browser URL query before engine creation. */
export function pageParams() { return Engine._entryParams ? Engine._entryParams() : browserHost.params(); }
/** Create an engine (core only). For the options see core/engine/Engine.js */
export function createEngine(opts) {
  ensureCoreContracts();
  return Engine._entryFactory ? Engine._entryFactory(opts) : new Engine(opts);
}
