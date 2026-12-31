// The sky as an environment map (mixed into Sky.prototype): engine.gfx.sky.addEnvironment({ into?, interval? }) renders the dome into a PMREM target, only once the
// game calls it. Nothing is written anywhere without `into`; asset maps, intensity and rotation are plain three.js (recipes/23).
//
// What three 0.187 does with scene.environment on a MeshLambertMaterial (read from the source, not assumed):
//   - WebGLPrograms.getParameters hands scene.environment to Standard, Lambert and Phong materials (usePMREM is true for Lambert without its own envMap).
//   - lights_fragment_maps adds getIBLIrradiance(normal) = PI * (the PMREM's blurriest mip in the world normal's direction) * envMapIntensity
//     to the diffuse light, so a Lambert surface gets soft, direction-dependent ambient light that is coloured by the environment.
//   - There is no specular term for Lambert with a PMREM map: the cube reflection mix in envmap_fragment only runs for ENVMAP_TYPE_CUBE.
//   - envMapIntensity comes from scene.environmentIntensity and the lookup direction is turned by scene.environmentRotation.
//   - Adding or removing scene.environment changes the program key of every Lambert material: one recompile at the switch, none after.
//   - The hemisphere light adds on top of it.
import * as THREE from 'three/webgpu';
import { codedError } from '../../core/base/errorHints.js';
import { reportError } from '../../core/base/errors.js';
import { engineOwned } from '../../core/scene/things.js';

const DEFAULT_INTERVAL = 1;   // seconds between rebuilds (only when the sky actually changed)
// by default 'gfx.environment' low / medium (its auto step sky.env too) rebuild this many times less often (an interval the game gives stands)
const SLOWER = { low: 4, medium: 2, high: 1 };
// px of a cube face per level: precision only (the same prefilter). 256 is PMREMGenerator's floor, so low and medium share it and differ in how often the map is rebuilt (SLOWER); on high the sharper map shows in smooth reflections
const FACE = { low: 256, medium: 256, high: 512 };

const _H = new Int32Array(2);
function hashInt(v) {
  const n = v | 0;
  _H[0] = Math.imul(_H[0] ^ n, 0x01000193);
  _H[1] = Math.imul(_H[1] ^ (n + 0x9e3779b9), 0x85ebca6b);
}
function hashStr(s) {
  hashInt(s.length);
  for (let i = 0; i < s.length; i++) hashInt(s.charCodeAt(i));
}

// Everything that decides how the procedural sky looks right now: when it stays put the environment is not rebuilt. It walks the dome's own uniforms
// (sun, moon, cloud colour / cover / speed and a game's layer uniforms are all in there, so a new one needs no edit here) and the dome material's
// shader revision (a changed clouds() / layer() hook). Drift alone never rebuilds the PMREM. The small native ray cube tracks moving clouds at 4 Hz.
// uFogColor is left out while the fog band is off (uFogBand 0): the shader mixes it in by that weight, so it draws nothing, and a colour that moves (the fog
// module writes it every frame, fog/index.js) would rebuild a map that looks the same
/** @internal Numeric key for the sky dome as light. The ray cube has a fixed resolution and a quarter-degree sun step. */
export function skyKey(sky, rays = false) {
  const m = sky.dome.material, U = sky.uniforms;
  _H[0] = 0x811c9dc5 | 0; _H[1] = 0x9e3779b9 | 0;
  hashStr(m.uuid); hashInt(m.version);
  if (rays) {
    hashInt(sky.light.version);
    const speed = U.uSkyCloudSpeed.value;
    if (U.uCloudCover.value * U.uWeatherCloud.value > 0.01 && (speed.x || speed.y)) hashInt(Math.floor(U.uTime.value * 4));
  } else hashStr(sky.engine.mod.get('gfx.environment').value());   // a level change rebuilds at the level's face size (FACE)
  const q = rays ? 200 : 400;
  for (const k in U) {
    if (k === 'uTime' || k === 'uSkyCloudPhase' || (k === 'uFogColor' && !U.uFogBand?.value)) continue;
    if (rays && (k === 'uSunDisc' || k === 'uSunRadiance')) continue;   // the captured dome omits the disc
    const v = U[k].value;
    if (rays && k === 'uSunDir') {
      hashInt(Math.round(Math.asin(Math.max(-1, Math.min(1, v.y))) * 720 / Math.PI));
      hashInt(Math.round(Math.atan2(v.x, v.z) * 720 / Math.PI));
    } else if (typeof v === 'number') hashInt(Math.round(v * q));
    else if (v?.isColor) { hashInt(Math.round(v.r * q)); hashInt(Math.round(v.g * q)); hashInt(Math.round(v.b * q)); }
    else if (v?.isVector2) { hashInt(Math.round(v.x * q)); hashInt(Math.round(v.y * q)); }
    else if (v?.isVector3) { hashInt(Math.round(v.x * q)); hashInt(Math.round(v.y * q)); hashInt(Math.round(v.z * q)); }
    else if (v?.isVector4) { hashInt(Math.round(v.x * q)); hashInt(Math.round(v.y * q)); hashInt(Math.round(v.z * q)); hashInt(Math.round(v.w * q)); }
    else if (v?.isTexture) { hashStr(v.uuid); hashInt(v.version); }
  }
  return (_H[0] >>> 0) * 0x200000 + (_H[1] >>> 11);
}

export const environmentMethods = {
  // engine.gfx.sky.addEnvironment(): the first build waits for the first frame's colors, later calls build at once
  _envStart({ into = null, interval = null, ...rest } = {}) {
    const bad = Object.keys(rest)[0];
    if (bad) throw codedError('sky-option', `engine.gfx.sky.addEnvironment({ ${bad} }): the options are into and interval. Intensity and rotation are plain three.js: scene.environmentIntensity, scene.environmentRotation`);
    if (into !== null && typeof into !== 'object') throw codedError('sky-option', 'engine.gfx.sky.addEnvironment({ into }): into is the object whose .environment is written, usually engine.scene');
    if (interval !== null && (typeof interval !== 'number' || !(interval >= 0))) throw codedError('sky-option', `engine.gfx.sky.addEnvironment({ interval }): interval is seconds, 0 or more; got ${JSON.stringify(interval)}`);
    this._envOff();   // a second call replaces the first (a new interval, hot reload, another scene); the old handle's remove() then does nothing
    // interval is read at each frame: the default follows the level (a stored preset arrives after this call, and a later level change reaches it with no listener);
    // a number the game gave never changes
    const e = this.engine, env = this._env = { into, automaticInterval: interval === null,
      get interval() { return interval ?? DEFAULT_INTERVAL * SLOWER[e.gfx.quality.running('gfx.environment')]; },
      key: null, since: 0, builds: 0, buildMs: Infinity, target: null, queued: false, granted: false, stale: false, deferred: !this._envFramed, listens: [] };
    try {
      // an explicit call takes the map back from a game write; the warning's way back then names this `into`
      this._oEnv.manual(false); this._oEnv.levels = { ...this._oEnv.levels, back: `engine.gfx.sky.addEnvironment({ into: ${into === e.scene ? 'engine.scene' : 'into'} })` };
      this._oEnv.mark();   // what `into` holds now is the reference: the first build replaces it, only a later write by the game is a takeover
      if (!env.deferred) this._envBuild();   // the dome still holds the colours the last frame was drawn with
    } catch (err) { this._envOff(); throw err; }
    // a lost context takes the map's pixels with it, and the key cannot see that: with the sky standing still (a fixed hour) the map would stay black.
    // A scene state replaced (a load, a scenario such as ?time=23:00 or applyState) moves the sky without the dt the interval counts: the next frame checks it,
    // or a shot right after it draws the night with the map of the hour before (the first build ran during loading, before the state moved the clock).
    // A time skip moves the sky the same way
    const events = this.engine.events;
    env.listens = [events.on('page:contextrestored', () => { env.key = null; env.deferred = true; }), events.on('state:replaced', () => { env.deferred = true; }), events.on('time:skip', () => { env.deferred = true; })];
    const sky = this;
    return { get texture() { return env.target?.texture ?? null; }, remove() { if (sky._env === env) sky._envOff(); } };
  },

  // Each frame (drawn or not) counts toward the interval. The first map is queued from here too, not only from the draw hook: loading frames run frame hooks
  // and jobs but draw nothing, and the sky holds loading until that map exists (_envSettled), so waiting for a draw would never end. That map has the colours
  // of the sky module's own update, not the ones a game writes in its onRender after it (a palette sky): it is marked stale and the first drawn frame builds it again
  _envFrame(dt) {
    this._envFramed = true;
    const e = this._env;
    if (!e) return;
    e.since += dt;
    if (e.deferred && !e.builds && !e.queued && !('error' in e) && this._oEnv.on) {
      e.queued = true;
      const sky = this;
      this.engine.jobs.add(function skyEnvironment() {
        if (sky._env === e && sky._oEnv.on && !e.builds) { sky._envBuild(); e.stale = !!e.builds; }
        e.queued = false;
      }, { valid: () => sky._env === e, priority: 1 }).catch(err => {
        if (sky._env !== e) return;
        e.queued = false; e.error = err;   // isReady rejects startup with this cause. A fresh addEnvironment can retry.
        if (sky.engine.ready) reportError(sky.engine, err, 'sky environment map', { soft: true });
      });
    }
  },

  /** @internal Loading waits for this (skyModule isReady): the first map is built. Without it the first picture (a screenshot, the first frame after the
   *  loading screen) draws every surface with no sky light at all, a near-black room that auto exposure then lifts. True when no map is wanted */
  _envSettled() {
    const e = this._env;
    if (!e || !this._oEnv.on) return true;
    if ('error' in e) throw e.error;
    return e.builds > 0;
  },

  // Right before a drawn frame, after the game's onRender (skyModule.js). The map is only ever captured here, where the dome holds the colours it is drawn with:
  // a game that draws its own sky writes the dome's uniforms in onRender, after the frame hooks, so a capture made in a frame hook (an engine.jobs job) read the
  // sky module's own colours instead. In the open-world example (a palette sky) that map was some 6x the drawn sky and lit every surface 6x the sun's share.
  // When the interval has passed and the sky moved, a job is queued; when engine.jobs runs it (the next frame's budget, next to the sky-view table rows, light.js)
  // it only grants the turn, and the next pass here builds. Budget ownership: engine.jobs owns when (one map per interval, queued behind nothing but the rows
  // by priority) and how much else runs in that frame: the PMREM prefilter (54 draws three's generator cannot pause, 5-8 ms of command encoding at 512 px on real
  // WebGPU) lands later in the frame, so the grant declares the last build's time as its cost and the table rows wait for the next frame instead of stacking on it.
  // Before the first measured build the cost is unknown: Infinity, the rest of the frame
  _envCheck() {
    const e = this._env;
    if (!e || !e.builds || !this._envFramed) return;   // only _envFrame queues the first build
    if (!this._oEnv.on) return;   // the game wrote scene.environment: nothing is rebuilt while the sky has yielded (frame.js watchOwned)
    // the turn a job granted, or the loading map made with the frame hooks' colours: built now, from this frame's final colours
    if (e.granted || e.stale) { e.granted = false; e.stale = false; this._envBuild(); return; }
    if (!e.deferred && e.since < e.interval) return;
    e.since = 0; e.deferred = false;
    if (e.queued || skyKey(this) === e.key) return;
    e.queued = true;
    const sky = this;
    this.engine.jobs.add(function skyEnvironment() { e.queued = false; if (sky._env === e) e.granted = true; }, { valid: () => sky._env === e, priority: 1, cost: () => e.buildMs })   // valid: a save load must not drop it. Priority: the table's rows (light.js) are queued nearly all day, a map behind them would wait for the whole table
      .catch(err => reportError(sky.engine, err, 'sky environment map'));
  },

  // The dome alone in a scene of its own: the one picture of the sky that is read as light, by the environment map below and by a ray tracer's missed rays (raySky
  // in skyModule.js). The dome mesh follows the camera, so a copy sharing its material is what is rendered
  _skyScene() {
    if (!this._envScene) {
      this._envScene = new THREE.Scene();
      const copy = new THREE.Mesh(this.dome.geometry, this.dome.material);
      copy.onBeforeRender = (rr, sc, cam) => { copy.scale.setScalar(cam.far * 0.9); copy.updateMatrixWorld(); };
      copy.frustumCulled = false; copy.renderOrder = -1000;
      this._envScene.add(copy);
    }
    /** @type {any} */ (this._envScene.children[0]).material = this.dome.material;   // a game may have set engine.gfx.sky.dome.material
    return this._envScene;
  },

  /**
   * While on, the dome is drawn without the sun disc: the disc is a picture, the sun is the light, and a map or a ray's sky that carried it would light a surface twice.
   * Whoever draws the sky as light (the environment map, native's ray sky cube) switches it on before the draw and off after it.
   * @internal
   * @param {boolean} on
   */
  rayCapture(on) {
    const disc = this.uniforms.uSunDisc;
    if (on) { this._savedDisc ??= disc.value; disc.value = 0; }
    else if (this._savedDisc != null) { disc.value = this._savedDisc; this._savedDisc = null; }
  },

  // Render the dome alone into a cube and prefilter it (PMREM)
  _envBuild(key = skyKey(this)) {
    const e = this._env, r = this.engine.renderer;
    // a headless engine that has not rendered yet (dev.step with render: false) has no backend to run PMREM on; the build stays due (deferred), so the next frame asks again
    if (r.initialized === false) { e.deferred = true; return; }
    // WebGPURenderer needs three/webgpu's PMREMGenerator (registered by threedog/tsl)
    this._pmrem ??= new THREE.PMREMGenerator(r);
    const skyScene = this._skyScene();
    // WebGPU: the rebuild refills the same target. A new texture there made every material that reads the environment build again: a stall of 100 ms
    // to seconds at each rebuild, measured on the open-world start. three 0.187's WebGL generator has no renderTarget option and returns a new one, which costs nothing there
    // the sun disc is left out of the map: the sun is the light (a ray that misses reads the sky, and the disc counted twice would light a surface by the sun and by the map)
    // the target is refilled while the level's face size stays; a level change allocates a new one (one material rebuild at the switch)
    const size = FACE[this.engine.mod.get('gfx.environment').value()], old = e.target, reuse = old?.width === size ? old : null;
    let next;
    const t0 = performance.now();   // measure: the prefilter's main-thread cost, which the next grant declares to engine.jobs (_envCheck)
    this.rayCapture(true);
    try { next = this._pmrem.fromScene(skyScene, 0, 0.1, 100, { size, renderTarget: reuse }); } finally { this.rayCapture(false); }
    e.buildMs = performance.now() - t0;   // measure
    // a map the game wrote there is the game's: the owned check (frame.js) has yielded, and the sky writes it no more
    if (e.into && this._oEnv.on) {
      try { e.into.environment = next.texture; this._oEnv.mark(); }
      catch (err) { if (next !== old) next.dispose(); throw err; }
    }
    engineOwned('sky', next.texture);   // describe().render.gi names the maker of scene.environment (method 'sky', from the default)
    e.target = next;
    e.builds++; e.key = key;
    if (old !== next) old?.dispose();
  },

  // handle.remove() and module dispose: what the engine wrote comes off, the GPU memory is released
  _envOff() {
    const e = this._env, generator = this._pmrem;
    this._pmrem = null; this._envScene = null;
    this._env = null; this._oEnv?.mark();   // the map it took off is not a write by the game
    try {
      e?.listens.forEach(l => l.remove());
      if (e?.into && e.target && e.into.environment === e.target.texture) e.into.environment = null;
    } finally {
      try { e?.target?.dispose(); } finally { generator?.dispose(); }
    }
  },
};
