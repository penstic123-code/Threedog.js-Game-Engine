// Placeholder light (engine.gfx.lights): a white directional "sun", static, and, when lights !== false and no sky is installed, one neutral sky-ground
// environment map on scene.environment as the only ambient light (diffuse and reflections from the same source, as under a sky). They exist so a game with
// no picture code yet shows neutral gray instead of black (P5). Nothing moves them with the time of day: the sky only gives signals. A game lights its own
// world with createEngine({ lights: false }) and its own three.js lights, before engine.start(): a light count that changes during play recompiles shaders
// (recipes/23-lighting.md §2: ClusteredLighting for many plain lights, lightPool() for shadow slots and scored sources).
import { engineOwned } from '../core/scene/things.js';
import * as THREE from 'three/webgpu';
import { mix, smoothstep, positionWorldDirection, vec3 } from 'three/tsl';
import { markEngineMade } from './patches.js';
import { placeholderLights } from '../core/engine/engineParams.js';
import { SUN_MAP, followLevelMap } from './shadows.js';
import { writeBias } from './shadowBias.js';

// The default ambient: a white sky over a gray ground, total irradiance AMBIENT on an upward surface (three light units; picked, not measured).
// Radiance L(w) = AMBIENT / PI * mix(GROUND, SKY, smoothstep(-0.1, 0.1, w.y)) in linear RGB: two uniform hemispheres joined by a narrow soft horizon. Its cosine
// integral is E(n) = AMBIENT * (GROUND + (SKY - GROUND) * (1 + n.y) / 2) for every normal (exact for a sharp horizon, and the soft band is antisymmetric about
// the horizon, so a side normal is exact too): 0.95 up, 0.531 side, 0.111 down. A plain linear gradient would lose a third of that contrast under the cosine.
// Measured through three's PMREM: 0.941 / 0.530 / 0.119 (its roughest level spreads a little light across the horizon; tests/specs/lighting-defaults.mjs).
const SKY = new THREE.Color(0xffffff), GROUND = new THREE.Color(0x606060), AMBIENT = 0.95;

/** @param {any} engine @returns {{ sun: THREE.DirectionalLight }} */
export function createDefaultLights(engine, { add = true } = {}) {
  const sun = new THREE.DirectionalLight(0xffffff, 1.85);
  sun.position.set(45, 75, 35);   // above and to the side, balanced so neutral surfaces read with crisp form without blowing highlights out
  sun.castShadow = true;          // the engine's light casts; whether anything draws shadows is engine.gfx.shadows.enabled (render/shadows.js)
  // the one place these defaults live: nothing writes them later, a sky included, so what a game writes on engine.gfx.lights.sun stays.
  // the sun's shadow is the engine's cascades (render/shadows.js sunPolicy, mounted before the first compile); here only each map's size, blur and bias.
  // Map size is the 'gfx.shadows' level's (SUN_MAP: 1024 on low, 2048 on medium / high, 4096 on ultra). The bias is half a shadow texel in meters and the blur 9 cm
  // (render/shadowBias.js holdShadow, written each frame by the shadow handle that holds the sun, so both follow the map size and the box)
  const map = SUN_MAP[engine.gfx.quality.running('gfx.shadows')];
  sun.shadow.mapSize.set(map, map);
  writeBias(sun.shadow);
  // add: false (createEngine({ lights: false })): the sun still exists so engine.gfx.lights.sun and the sky module never hit undefined, but it
  // is not in the scene, so nothing is lit by it and it costs no shader light slot; the game brings all its own lights
  // the size is a level default: it follows 'gfx.shadows' (a stored preset arrives after this runs, settings installs last) unless the game wrote another size
  // on the sun, which stays (followLevelMap in render/shadows.js; engine.gfx.shadows.setMapSize is the one resize path); the engine lives as long as this listener
  followLevelMap(engine, sun, map);
  engineOwned('lights', sun, sun.target);   // the module's, not the game's, when the scene adopts what is added (core/scene/things.js)
  if (add) engine.scene.add(sun, sun.target);
  return { sun };
}

/**
 * Bake the default ambient (the sky-ground map above) onto scene.environment when createEngine({ lights: false }) / ({ picture: false }) was NOT passed, no sky
 * module is installed, and the game has not set scene.environment / scene.environmentNode itself. Called in _start() after the renderer and modules initialized,
 * before shader compile, and again when a sky is removed. One bake per engine, the same 256 px faces on every tier (three's PMREM generator clamps smaller sizes up).
 * environmentIntensity is left as it is: the energy is in the map, so areas and the game scale it like any environment.
 * @param {any} e
 */
export function ensureDefaultEnvironment(e) {
  // 'sky.environment' is the owned row Sky registers in install(): asking _owned keeps render/ free of module names
  if (e.phase === 'disposed' || !placeholderLights(e._createParams) || e._owned?.has('sky.environment') || !e.renderer?.isWebGPURenderer || !e.renderer._initialized) return;
  const s = e.scene;
  if (s.environment || s.environmentNode || e._defaultEnv) return;
  const sky = new THREE.Scene();
  sky.backgroundNode = mix(vec3(GROUND.r, GROUND.g, GROUND.b), vec3(SKY.r, SKY.g, SKY.b), smoothstep(-0.1, 0.1, positionWorldDirection.y)).mul(AMBIENT / Math.PI);
  const pmrem = new THREE.PMREMGenerator(e.renderer), target = pmrem.fromScene(sky, 0);
  pmrem.dispose(); sky.backgroundNode.dispose();   // three frees the background mesh it made for this node on the node's dispose event
  markEngineMade(target.texture);
  // the map's mean radiance over all directions: what the fog's in-scatter and the native ray hits without GI take as this map's ambient (x environmentIntensity)
  target.texture.userData.meanRadiance = SKY.clone().add(GROUND).multiplyScalar(0.5 * AMBIENT / Math.PI);
  e._defaultEnv = { target, texture: target.texture };
  const pic = e._picture, prevDraw = pic?.drawing;
  if (pic) pic.drawing = true;
  try { s.environment = target.texture; } finally { if (pic) pic.drawing = prevDraw; }
}

/**
 * Free the default ambient map (on engine.dispose() or when a sky module is installed after start()), taking it off scene.environment only if the game has
 * not replaced it.
 * @internal
 * @param {any} e
 */
export function dropDefaultEnvironment(e) {
  const env = e._defaultEnv;
  if (!env) return;
  e._defaultEnv = null;
  const s = e.scene, pic = e._picture, prevDraw = pic?.drawing;
  if (pic) pic.drawing = true;
  try { if (s.environment === env.texture) s.environment = null; } finally { if (pic) pic.drawing = prevDraw; }
  env.target.dispose();
}
