// The dome's game entries (helper of Sky.js): the backdrop, the cloud function, the dome layers, and handing the dome over to the game's own sky.
// A hook change rebuilds the dome shader text and recompiles that one material (a hitch, so do it at a scene change, not every frame).
// A hook is a tsl function ((ctx) => vec4 node, render/fx/sky.tsl.js); a missing one throws by name.
import { engineOwned } from '../../core/scene/things.js';
import * as THREE from 'three/webgpu';
import { resolveClouds } from './clouds.js';
import { resolveDomeLayers } from './domeLayers.js';
import { setHooks } from '../../render/fx/sky.tsl.js';
import { codedError } from '../../core/base/errorHints.js';
import { fogLook } from '../../render/fogLook.js';

const isColorLike = v => typeof v === 'number' || typeof v === 'string' || !!v?.isColor;

/** The fog band's uniforms for a new Sky: the extra dome parts ({ uniforms, layers }); it starts with no layers, engine.gfx.sky.layer adds them */
export function prepareDome(sky, st) {
  sky._backdrop = resolveBackdrop(st);
  // the fog object belongs to the game and may be replaced: read its color at draw time (fog.js fogBand turns the band on)
  const uniforms = { uFogBand: { value: 0 }, uFogColor: { get value() { return fogLook(sky.engine.scene)?.color ?? sky.uniforms.uHorizon.value; } } };
  return { uniforms, layers: [] };
}

// backdrop: one flat color instead of the dome: no gradient, horizon, sun / moon disk, stars or clouds. The color goes straight to scene.background
// (no tone mapping), so what is written is what shows, and uSkyHorizon reports it so a game's fog can fade far things into it.
function resolveBackdrop(st) {
  const v = st.backdrop;
  if (v == null) return null;
  if (!isColorLike(v)) throw codedError('sky-option', `sky backdrop must be a color (0xefebe4, '#efebe4'); got ${typeof v === 'function' ? 'a function' : JSON.stringify(v)}. A color that changes: engine.gfx.sky.backdrop.set(...) each frame`);
  return { color: new THREE.Color(v) };
}

/**
 * engine.gfx.sky.clouds / layer / replace and the backdrop's hand-over, closed over one sky's state.
 * @param {any} sky @param {object} st the sky({ ... }) options
 */
export function domeEntries(sky, st) {
  const e = sky.engine, scene = e.scene, U = sky.uniforms;
  // clone: the panorama copy replace() makes of a game's plain Texture; the sky made it, so the sky frees it on the next replace and on dispose (the game's texture stays)
  let cloudOwner = null, cloudsHook = null, radianceHook = null, added = null, addedHere = false, clone = null, pending = null;
  // detached before it is freed: a skybox asset still loading leaves the background as it was until it arrives, and a frame drawn meanwhile would upload
  // the freed copy again, which nobody frees afterwards. The base background shows during that wait
  const dropClone = () => {
    if (!clone) return;
    if (scene.background === clone) scene.background = e.baseBackground;
    if (sky.skybox === clone) sky.skybox = null;
    clone.dispose(); clone = null;
  };
  // Direct and asset textures share one ownership path. Never remap a texture used by a mesh.
  const showTexture = texture => {
    const tex = texture.isCubeTexture || texture.mapping !== THREE.UVMapping ? texture
      : (clone = Object.assign(texture.clone(), { mapping: THREE.EquirectangularReflectionMapping }));
    scene.background = tex; sky.skybox = tex;
  };
  const layers = new Map(), ownKeys = new Set();
  // a skybox dims with the hour through scene.backgroundIntensity: it comes off with the skybox, or whatever shows next stays dimmed
  const undim = () => { if (sky.skybox && scene.background === sky.skybox) scene.backgroundIntensity = 1; };

  // The dome shader from a clouds function and layers; throws (changing nothing) when a hook is not valid for its contract
  const rebuild = (hook, map) => {
    const cl = resolveClouds(st.clouds, hook);
    const l = resolveDomeLayers([...map.values()], { names: [...map.keys()], uniforms: cl.uniforms });
    return { nodes: { kind: cl.kind, clouds: hook ?? null, layers: l.layers, radiance: radianceHook }, uniforms: l.uniforms };
  };
  // given: the uniforms of the hook being set. Its start values replace the old ones under those names (in place: a game's handle stays live);
  // every other hook's uniforms keep what was written since
  const apply = (r, given, view = U.uSkyView) => {
    // Validate the exact next set, including removals. Existing handles stay live after a type change.
    const next = { ...r.uniforms, ...U, uSkyView: view }, initial = {}, keys = Object.keys(r.uniforms);
    for (const k of ownKeys) if (!(k in r.uniforms)) delete next[k];
    for (const k of keys) {
      if (k in U && !ownKeys.has(k)) throw codedError('sky-option', `Sky uniform '${k}' is reserved. Use a different name.`);
      if (given && Object.hasOwn(given, k)) initial[k] = r.uniforms[k];
    }
    setHooks(sky.dome.material, next, r.nodes.kind, r.nodes, initial);
    for (const k of ownKeys) if (!(k in next)) { delete U[k]; ownKeys.delete(k); }
    for (const k of keys) {
      if (!ownKeys.has(k)) { U[k] = next[k]; ownKeys.add(k); }
      else if (initial[k]) U[k].value = initial[k].value;
    }
  };

  return {
    // the dome's own radiance function (an override of the sky, light.js): the same recompile as a hook; the model's table again with null
    radiance(fn, view = U.uSkyView.value) {
      // The TSL texture node captures its texture at build time. A first physical table replaces the analytic sky's dummy.
      if (fn === radianceHook && view === U.uSkyView.value) return;
      const next = rebuild(cloudsHook, layers);
      next.nodes.radiance = fn;
      apply(next, null, { value: view });
      radianceHook = fn;
    },
    clouds(spec) {
      const previous = cloudsHook, owner = cloudOwner;
      const held = Object.entries(previous?.uniforms ?? {}).map(([k]) => [k, U[k], U[k].value]);
      apply(rebuild(spec, layers), spec?.uniforms);
      cloudsHook = spec ?? null;
      const token = cloudOwner = Symbol();
      return { remove() {
        if (cloudOwner !== token) return false;
        const next = rebuild(previous, layers);
        for (const [k, holder, value] of held) {
          if (U[k] === holder) next.uniforms[k] = { value };
          else next.uniforms[k] = holder;
        }
        apply(next, previous?.uniforms);
        cloudsHook = previous;
        cloudOwner = owner;
        return true;
      } };
    },
    layer(name, spec) {
      if (typeof name !== 'string' || !name) throw codedError('sky-option', `engine.gfx.sky.layer(name, spec): name is a non-empty string such as 'aurora'; got ${JSON.stringify(name)}`);
      const next = new Map(layers);
      if (spec == null) next.delete(name); else next.set(name, spec);
      apply(rebuild(cloudsHook, next), spec?.uniforms);   // throws before anything changes when the layer's tsl is not valid
      layers.clear(); for (const [k, v] of next) layers.set(k, v);
    },
    backdrop(v) {
      if (v == null) { sky._backdrop = null; sky.dome.visible = !sky.skybox && !added && !sky._noSky; scene.background = sky.skybox ?? (sky._noSky ? e.baseBackground : null); sky._oBg.mark(); return; }
      if (sky._backdrop && isColorLike(v)) { sky._backdrop.color.set(v); return; }
      sky._backdrop = resolveBackdrop({ backdrop: v });   // the sky writes scene.background and hides the dome each frame (frame.js)
    },
    // The game's own sky (three/addons Sky, a ShaderMaterial dome, a skybox texture) is never written: the engine only hides its dome, adds the
    // object to the scene when it has no parent yet (and takes it out again on hand-back only then), and keeps feeding time / weather / season
    // through engine.gfx.uniforms (uSunDir, uDaylight, uTimeOfDay, uWind, uWeatherCloud ...) and the day / season / weather events. A plain Texture gets its
    // panorama mapping on a clone, so the game's texture object stays as it was.
    replace(impl) {
      if (impl !== false && impl != null && typeof impl !== 'string' && !impl.isTexture && !impl.isObject3D) throw codedError('sky-option', 'engine.gfx.sky.replace(sky): sky is a skybox asset name, a THREE.Texture or a THREE.Object3D; null gives the dome back, false draws no sky');
      if (added) { if (addedHere) scene.remove(added); added = null; addedHere = false; }
      undim();
      sky._ownSky = null; sky._noSky = impl === false; pending = null;
      dropClone();   // every branch below replaces the background the copy was on
      // false: no drawn sky. The signals keep running and the scene shows its base background (a game's palette color lives there)
      if (impl === false) { sky.skybox = null; sky._backdrop = null; sky.dome.visible = false; scene.background = e.baseBackground; sky._oBg.manual(false); sky._oBg.mark(); return; }
      if (impl == null) { sky.skybox = null; scene.background = sky._backdrop?.color ?? null; sky.dome.visible = !sky._backdrop; sky._oBg.manual(false); sky._oBg.mark(); return; }
      sky.dome.visible = false; sky._backdrop = null;   // a backdrop left on would be written over this sky every frame
      if (typeof impl === 'string') {
        const request = pending = { background: scene.background };
        e.assets.useTexture(impl, texture => {
          if (pending !== request || scene.background !== request.background) return;
          pending = null;
          showTexture(texture); sky._oBg.mark();
        }, { where: 'sky skybox', instead: 'no panorama shows (the gradient dome stays hidden)' });
      } else if (impl.isTexture) showTexture(impl);
      else if (impl.isObject3D) {
        addedHere = !impl.parent; if (addedHere) scene.add(engineOwned('sky', impl));
        added = impl; sky._ownSky = impl; scene.background = null; sky.skybox = null;
      }
      sky._oBg.mark();
    },
    /** the module goes: the game's own sky added here and a background the sky wrote go with it; a background the game wrote stays */
    dispose() {
      pending = null;
      if (added && addedHere) scene.remove(added);
      undim();
      if (scene.background && (scene.background === sky.skybox || scene.background === sky._backdrop?.color)) scene.background = e.baseBackground;
      dropClone();
    },
  };
}
