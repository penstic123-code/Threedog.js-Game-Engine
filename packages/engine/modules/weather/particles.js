// Weather particle systems (recipes/18). Built-in rain and snow are two specs of one falling-particle system; a game draws a field of its
// own table (ash, petals, sparks) with engine.gfx.weather.defineField(field, spec), and the same call replaces rain or snow. The amount each frame is
// weather.current[field], so the table's smooth blending drives particles too.
//
// spec (weather({ rain, snow }), or defineField): shape 'line' (streaks that slant with the wind) | 'round' | 'soft' | 'square' (point sprites
// that drift), texture (asset name, sprites only), color, opacity, size / maxSize (sprite size and pixel cap), length (line meters),
// speed (fall m/s), slant (line lean per unit of wind), sway (sprite drift meters), count, density (amount 0..1 -> share of particles drawn),
// uniforms (read by the particle material's patches).
// A system of the game's own (an InstancedMesh, a node material) is not made here: the game adds its Object3D and reads weather.current[field].
import { engineOwned } from '../../core/scene/things.js';
import * as THREE from 'three/webgpu';
import { closest, needMaterial } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { wrapAdd } from '../../render/effects.js';
import { uniformValues } from '../../render/uniformValues.js';
import { codedError } from '../../core/base/errorHints.js';
import * as gpu from '../../render/fx/particles.tsl.js';

const SPEC_KEYS = ['shape', 'texture', 'color', 'opacity', 'size', 'maxSize', 'length', 'speed', 'slant', 'sway', 'count', 'density', 'uniforms'];
const SHAPE_LIST = ['line', 'round', 'soft', 'square'];
/** Initial particle positions: presentation only, no effect on gameplay */
const scatter = (n, size) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = Math.random() * size; return a; };   // presentation
// The built-in pictures (weather({ rain, snow }) fills in over them); a defined field starts from DRIFT
export const RAIN = { shape: 'line', color: 0xc8c8c8, opacity: 0.55, length: 0.7, speed: 22, slant: 1, size: 14, maxSize: 8, sway: 1.5, density: a => Math.min(1, a * 1.2) };
export const SNOW = { shape: 'round', color: 0xffffff, opacity: 0.9, size: 20, maxSize: 5, speed: 1.6, sway: 1.5, density: () => 1 };
const DRIFT = { ...SNOW, opacity: 1 };

/**
 * Build one particle system for a weather field and add it to the scene (hidden until its amount rises)
 * @internal
 * @param {any} engine
 * @param {string} field
 * @param {Record<string, any>} spec the given keys (checked here) over the defaults
 * @param {{ area: number, count: number, base?: Record<string, any>, over?: { node: (xz: any) => any } }} ctx over: the overhead map (overhead.js) the
 *   particles stop at (none falls through a roof); without one nothing is culled
 */
export function makeSystem(engine, field, spec, { area, count, base = DRIFT, over }) {
  const where = `weather particles '${field}'`;
  readParams(where, keysSchema(SPEC_KEYS), spec);
  const s = { ...base, ...spec, shape: spec.shape ?? (spec.texture ? 'round' : base.shape) };
  const n = Math.max(1, Math.round(spec.count || count));
  if (!SHAPE_LIST.includes(s.shape)) throw codedError('weather-option', `${where}: shape '${s.shape}' must be ${SHAPE_LIST.map(k => `'${k}'`).join(' | ')}` + (closest(s.shape, SHAPE_LIST) ? ` (did you mean '${closest(s.shape, SHAPE_LIST)}'?)` : ''));
  if (typeof s.density !== 'function') throw codedError('weather-option', `${where}: density must be a function amount (0..1) => share of particles drawn (0..1), e.g. density: a => a * a`);
  const line = s.shape === 'line', top = over ? over.node : null, custom = uniformValues(`${where}.uniforms`, s.uniforms);
  const u = { uCam: { value: new THREE.Vector3() }, uSize: { value: area }, uFallOff: { value: 0 }, uOpacity: { value: 0 }, uColor: { value: new THREE.Color(s.color) }, ...custom };
  const geo = new THREE.BufferGeometry(), p3 = scatter(n * 3, area);
  if (line) {
    // each streak is two vertices at the same point; aEnd marks the tail the shader pulls back along the fall
    const rp = new Float32Array(n * 6), re = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) { rp.set(p3.subarray(i * 3, i * 3 + 3), i * 6); rp.set(p3.subarray(i * 3, i * 3 + 3), i * 6 + 3); re[i * 2 + 1] = 1; }
    geo.setAttribute('position', new THREE.BufferAttribute(rp, 3)); geo.setAttribute('aEnd', new THREE.BufferAttribute(re, 1));
    Object.assign(u, { uWindDir: { value: new THREE.Vector2(1, 0.3) }, uLen: { value: s.length } });
  } else {
    geo.setAttribute('position', new THREE.BufferAttribute(p3, 3));
    Object.assign(u, { uPx: { value: s.size }, uMaxPx: { value: s.maxSize }, uSway: { value: 0 }, uSwayAmp: { value: s.sway }, uMap: { value: null }, uUseMap: { value: 0 } });
  }
  const sys = finish(engine, field, { field, object: line ? new THREE.LineSegments(geo, gpu.weatherLines(u, top)) : gpu.weatherPoints(u, geo, s.shape, top), uniforms: u, spec: s, count: n, line });
  if (!line && s.texture) engine.assets.useTexture(s.texture, t => {
    if (sys.disposed) return;
    u.uMap.value = t; u.uUseMap.value = 1;
  }, { where: 'weather particles', instead: 'plain streaks show instead' });
  return sys;
}

function finish(engine, field, sys) {
  const o = sys.object, mine = o.material;
  o.frustumCulled = false; o.visible = false; o.userData.budgetTag = 'weather'; o.name ||= 'weather-' + field;
  engine.scene.add(engineOwned('weather', o));
  sys.given = null;   // the game's material while one is set
  sys.engineMaterial = mine;
  Object.defineProperty(sys, 'material', { enumerable: true, get: () => o.material ?? null, set(m) {
    if (m != null) needMaterial('weather-option', `weather particles '${field}': material`, m, " (null gives the engine's back)");
    sys.given = m || null;
    o.material = m ?? mine;
  } });
  return sys;
}

/**
 * Per frame: amount = weather.current[field]; falling particles follow the camera, fall and drift with phases advanced by the frame's dt (see shaders.js)
 * @internal
 */
export function updateSystem(sys, amount, camera, dt, wind, share = 1, direction = null) {
  sys.object.visible = amount > 0.02;
  const u = sys.uniforms, s = sys.spec;
  u.uFallOff.value = wrapAdd(u.uFallOff.value, dt * s.speed, u.uSize.value);   // accumulated: speed x elapsed time would jump when the speed changes
  camera.getWorldPosition(u.uCam.value);
  u.uOpacity.value = amount * s.opacity;
  const drawn = Math.floor(sys.count * share * Math.min(1, Math.max(0, s.density(amount))));   // share: the level's part of the buffer (weatherDraw.js _share)
  if (sys.object.isSprite) sys.object.count = drawn;   // WebGPU snow: one sprite instance per flake
  else sys.object.geometry.setDrawRange(0, drawn * (sys.line ? 2 : 1));
  if (sys.line) {
    const drift = u.uWindDir.value;
    if (direction) drift.copy(direction).normalize().multiplyScalar(wind * s.slant);
    else drift.set(wind * s.slant, wind * s.slant * 0.3);
  }
  else u.uSway.value = wrapAdd(u.uSway.value, dt, 20 * Math.PI);
}

/** Remove a system's object and free its GPU data @internal */
export function dropSystem(engine, sys) {
  sys.disposed = true;
  engine.scene.remove(sys.object);
  sys.object.geometry.dispose(); sys.engineMaterial.dispose();   // a material the game set stays the game's
}
