import { lit, visibleMaterials } from '../../../engine/render/lit.js';
// Quality local-lighting road, GI pass selection/reset, and six-state GI diagnostics (split from quality.js).
import { Vector3 } from 'three/src/math/Vector3.js';
import { getRTUniforms } from '../rtNodes.js';
import { NativeLighting } from '../lighting.js';
import { createGiPass, getGiPass, hasGiPass } from '../gi/registry.js';
import '../gi/ddgiPass.js';
import { lightStoreOf, LIGHT_JUMP } from '../lightStore.js';
import { warnOnce } from '../../../engine/core/base/validate.js';
import { coded, codedError } from '../../../engine/core/base/errorHints.js';
import { LIGHTS, LIGHT_JUMP_COS } from './resolve.js';
import { skyInputs } from '../sky.js';

export function setupQualityLighting(q, scene) {
    // compile-time decisions use the allocation of the card's ceiling: ReSTIR starts from its slots, the clustered road is mounted when the lowest level (the least slots a
    // level can use) has fewer analytic slots than the scene has local lights (the live count is a runtime lever: _apply)
    const k = q._maxLevers.lights, kMin = LIGHTS.low;
    let local = 0;
    const pool = scene.userData.lightPool;
    scene.traverse(o => { if ((o.isPointLight || o.isSpotLight) && !o.userData.lightPoolReal) local++; });   // pool sources count as lights, its few real lights do not
    if (pool) local += pool.count;
    // ReSTIR: compile-time structure like the ray code, so decided once. It needs Ray Reconstruction (the denoiser), ray hardware, and a registered 'restir' pass.
    const restirRegistered = hasGiPass('restir');
    const can = q.caps.path === 'rays' && restirRegistered;
    const want = q.restirOpt === 'auto' ? local > k : q.restirOpt !== 'off';
    if (want && !can && q.restirOpt !== 'auto') {
      const reason = !restirRegistered ? "the 'restir' GI pass is not registered" : `the ray path (ray hardware with DLSS Ray Reconstruction; ${q.caps.why})`;
      throw codedError('native-quality-unsupported', `quality: restir '${q.restirOpt}' needs ${reason}`);
    }
    const out = { lighting: false, restirMissed: false };
    if (q.prepared) {
      out.restirMissed = want && can && !q.restirOn;
      if (out.restirMissed) q.restirWhy = `off: ${local} local lights (analytic slots ${k}) appeared after the pipeline was prepared; ReSTIR is mounted only by prepare()`;
    } else {
      q.restirOn = want && can;
      q.restirWhy = q.restirOn ? `on: ${local} local lights (analytic slots ${k}), up to ${q.caps.ceiling}` : want ? (restirRegistered ? 'off: needs the ray path (Ray Reconstruction)' : "off: 'restir' GI pass is not registered") : q.restirOpt === 'off' ? 'off: disabled by the caller' : `off: ${local} local lights <= ${k} analytic slots`;
    }
    if (q.lighting || (local <= kMin && !q.restirOn)) return out;   // few enough for three's plain per-light shading
    const focus = new Vector3();
    q.lighting = new NativeLighting({ analyticSlots: q.levers.lights, maxSlots: q._maxLevers.lights, focus });
    q.lighting.restirCompiled = q.restirOn;   // the ReSTIR switch is in the shaders from the start (level changes then never recompile); _apply flips it
    q._focus = focus;
    q.renderer.lighting = q.lighting;
    out.lighting = true;
    return out;
}

const fillField = () => ({ mean: new Vector3(), r: new Vector3(), g: new Vector3(), b: new Vector3() });
const up = new Vector3();

// Three's hemisphere irradiance is linear in the surface normal. Sum the constant and
// directional RGB terms so reordering lights or moving an ambient light is a no-op.
function readFill(lights, areas, field) {
    field.mean.setScalar(0); field.r.setScalar(0); field.g.setScalar(0); field.b.setScalar(0);
    let present = false;
    lights: for (const l of lights) {
      if (!l.isHemisphereLight && !l.isAmbientLight) continue;
      for (let p = l; p; p = p.parent) if (!p.visible) continue lights;
      const i = areas?.worldIntensity?.(l) ?? l.intensity;
      const a = l.color, b = l.isHemisphereLight ? l.groundColor : a;
      present ||= !!l.isHemisphereLight || i * (a.r + a.g + a.b) > 0;
      field.mean.x += (a.r + b.r) * .5 * i;
      field.mean.y += (a.g + b.g) * .5 * i;
      field.mean.z += (a.b + b.b) * .5 * i;
      if (l.isHemisphereLight) {
        up.setFromMatrixPosition(l.matrixWorld).normalize();
        field.r.addScaledVector(up, (a.r - b.r) * .5 * i);
        field.g.addScaledVector(up, (a.g - b.g) * .5 * i);
        field.b.addScaledVector(up, (a.b - b.b) * .5 * i);
      }
    }
    return present;
}

export function syncQualityLightingHistory(q) {
    const u = getRTUniforms(), sun = u.sunColor.value, dir = u.sunDir.value, n = u.lightTotal.value, steps = lightStoreOf(q.scene).steps;
    const last = q._giLit ??= { sun: sun.clone(), dir: dir.clone(), n, steps, first: true,
      inputs: {}, fill: fillField(), next: fillField() };
    const scale = Math.max(sun.length(), last.sun.length());
    // Compare authored radiance before view-dependent area scaling (F-044).
    const areas = q._owner?.gfx?.areas, was = last.fill, now = last.next;
    const field = readFill(q._sceneLights, areas, now);
    const { raySky, env, bg } = skyInputs(q.scene, field, last.inputs);
    const source = raySky ?? env ?? (bg?.isColor ? null : bg);
    const version = source?.version ?? null;
    const intensity = env ? areas?.worldIntensity?.(q.scene) ?? q.scene.environmentIntensity ?? 1
      : bg?.isTexture ? q.scene.backgroundIntensity ?? 1 : 1;
    // Uniform sky radiance contributes PI times that colour in irradiance.
    if (bg?.isColor) now.mean.set(bg.r, bg.g, bg.b).multiplyScalar(Math.PI);
    const limit = LIGHT_JUMP ** 2 * Math.max(now.mean.lengthSq(), was.mean.lengthSq());
    const local = !last.first && (n !== last.n || steps !== last.steps);
    const globalChange = !last.first && (
      source !== last.source || version !== last.version ||
      Math.abs(intensity - last.intensity) > LIGHT_JUMP * Math.max(intensity, last.intensity) ||
      (!raySky && (now.mean.distanceToSquared(was.mean) > limit ||
        now.r.distanceToSquared(was.r) + now.g.distanceToSquared(was.g) + now.b.distanceToSquared(was.b) > limit)) ||
      (scale > 0 && (sun.distanceTo(last.sun) > LIGHT_JUMP * scale || (sun.lengthSq() > 0 && last.sun.lengthSq() > 0 && dir.dot(last.dir) < LIGHT_JUMP_COS)))
    );
    last.source = source; last.version = version; last.intensity = intensity;
    last.fill = now; last.next = was;
    last.sun.copy(sun); last.dir.copy(dir); last.n = n; last.steps = steps; last.first = false;
    if (globalChange || local) onQualityLightingJump(q, globalChange);
}

// Own only the pass we created. A project can replace the renderer slot at any time.
export function releaseQualityGI(q) {
    const owned = q._ownedGI;
    if (!owned) return;
    q._ownedGI = null;
    q._customGIScene = null;
    if (q.renderer.engineGI === owned) q.renderer.engineGI = q._was.engineGI;
    try { (owned.perPixel ?? owned.ddgi ?? owned.custom)?.dispose?.(); }
    catch (error) { warnOnce(coded('module-dispose', 'Quality GI cleanup failed: ' + String(error)), 'quality-gi-dispose'); }
}

export function receivesProbes(mesh, scene) {
  for (let p = mesh; p; p = p.parent) if (!p.visible) return false;
  for (const material of visibleMaterials(mesh, scene.overrideMaterial)) {
    if (lit(material) && !material.lightMap) return true;
  }
  return false;
}

export function setupQualityGI(q, scene) {
    if (q.caps.path !== 'rays' && !q.ddgiOn && !q.giPassOpt) return 'none';
    let anyMesh = false;
    scene.traverseVisible(o => { anyMesh ||= !!o.isMesh && (!q._autoProbes || receivesProbes(o, scene)); });
    q._probeDemand = anyMesh;
    const r = q.renderer;
    // Custom factories receive a scene at creation. They cannot retarget
    // through update(renderer, camera). Built-in passes reuse their buffers.
    if (q._ownedGI && (q._ownedGI !== r.engineGI || (q._customGIScene && q._customGIScene !== scene))) releaseQualityGI(q);
    if (!anyMesh) {
      if (!q._ownedGI) return 'none';
      releaseQualityGI(q);
      return 'dropped';
    }
    if (r.engineGI) return 'kept';
    const rays = q.caps.path === 'rays';
    const id = q.giPassOpt ?? (rays ? 'rtgi' : 'ddgi');
    const spec = getGiPass(id);
    if (!spec && !q.giPassOpt) return 'none';
    if (!spec) throw codedError('native-quality-option', `GI pass '${id}' is not registered`);
    if (spec.requiresRayHardware && !q.caps.rayHardware) {
      throw codedError('native-quality-option', `GI pass '${id}' requires ray hardware`);
    }
    if (spec.stage === 'custom') {
      r.engineGI = { set: id, custom: createGiPass(id, { renderer: r, scene }) };
      q._customGIScene = scene;
    } else if (spec.stage === 'per-pixel' && rays) {
      r.engineGI = { set: q.giPassOpt ?? 'rays', perPixel: createGiPass(id) };
    } else if (spec.stage === 'probe' && q.ddgiOn) {
      r.engineGI = { set: id, ddgi: createGiPass(id) };
    } else {
      throw codedError('native-quality-option', `GI pass '${id}' (${spec.stage}) is incompatible with ${q.caps.path} GI`);
    }
    q._ownedGI = r.engineGI;
    return 'built';
}

export function onQualityLightingJump(q, globalChange = true) {
    q.restir?.reset();
    q._upscale?.resetHistory();
    q.renderer.engineGI?.perPixel?.cache?.clear();
    // A local switch invalidates radiance history, not the room's coverage.
    const probes = q.renderer.engineGI?.ddgi;
    if (globalChange) probes?.clear();
    else probes?.relight?.();
    q.renderer.engineGI?.custom?.clear?.();
}

// The scene stores the public light pool, whose current mode is in describe().
export function syncRestirPool(q, pool, on) {
    const prior = q._written.pool;
    if (prior && prior.pool !== pool) {
        prior.pool.setRestir(prior.was);
        q._written.pool = null;
    }
    if (!pool) return;
    if (!q._written.pool) q._written.pool = { pool, was: pool.describe().mode === 'restir' };
    pool.setRestir(on);
}

export function applyQualityRestir(q, t) {
    if (!q.restirOn) return;
    const on = !!t.restir && q._restirFits;   // outside the buffers made at prepare the passes cannot run: the lights go clustered (describe().restir.fits says so)
    const was = q.restirActive;
    q.restirActive = on;
    if (q.lighting) q.lighting.restir = on;
    syncRestirPool(q, q.scene.userData.lightPool, on);
    q.renderer.frame.gate(q.restir.node, on, { why: `restir off (${q._restirFits ? 'not wanted' : 'render size outgrew its buffers'}: local lights go clustered)`, standIn: 'zero', outputs: [q.restir.radiance] });
    if (on && was === false) q.restir.reset();
}

export function describeGiState(q) {
    const perPixel = !!q.renderer.engineGI?.perPixel;
    const ddgi = !!q.renderer.engineGI?.ddgi;
    const light = q._giPoolLight();
    // Preserve compatibility with bare { isGIPool: true } stand-ins (quality-content-check.mjs) that lack giStatus().
    const pool = light?.giStatus?.() ?? (light ? { mounted: true, enabled: true, autoOn: false, autoLive: false, volumes: 0, bricks: null, baked: null, coveredProbes: null, contributing: true } : null);
    const hardware = !!q.caps.rayHardware;
    const requested = q._rtRequested ? 'rays' : q.ddgiOpt ? 'ddgi' : (pool?.autoOn || pool?.volumes > 0 || light ? 'volumes' : 'none');
    const actualPath = q.caps.path;
    const mounted = perPixel || ddgi || !!pool?.mounted;
    const enabled = (perPixel || ddgi) ? true : !!pool?.enabled;
    const updated = ddgi
      ? (q.renderer.engineGI.ddgi.describe?.().frames ?? 0) > 0
      : perPixel
        ? (q.renderer.engineGI.perPixel.cache?.describe?.()?.frames ?? 0) > 0
        : !!(pool && (pool.baked === null || pool.baked > 0));
    const bricks = (perPixel || ddgi) ? null : (pool ? pool.bricks : 0);
    const baked = (perPixel || ddgi) ? null : (pool ? pool.baked : 0);
    const coveredProbes = (perPixel || ddgi) ? null : (pool ? pool.coveredProbes : 0);
    // Without pixel readback proof, GPU-only DDGI/perPixel contribution stays 'unknown' (false if not mounted or not yet updated).
    const contributing = (perPixel || ddgi) ? (updated ? 'unknown' : false) : !!pool?.contributing;
    const state = perPixel ? 'per-pixel'
      : ddgi ? 'ddgi'
      : !pool ? 'none'
      : !enabled ? 'disabled'
      : baked === 0 ? 'cold'
      : 'volumes';
    return { state, hardware, requested, actualPath, ddgiRequested: q.ddgiOpt, ddgiSource: q.ddgiSource,
      mounted, enabled, updated, bricks, baked, coveredProbes, contributing };
}

// Report inputs actually selected by the scene and the same gates that drive the frame.
// Availability of a device feature is independent of the selected render path.
function castsSunShadow(q) {
    if (!q.renderer.shadowMap.enabled || !q._sceneLights) return false;
    for (const light of q._sceneLights) {
      if (!light.isDirectionalLight || !light.castShadow || !light.layers.test(q.camera.layers)) continue;
      let parent = light;
      while (parent && parent.visible) parent = parent.parent;
      if (!parent) return true;
    }
    return false;
}

export function describeRenderPath(q, gs = q._giState()) {
    const rays = q.caps.path === 'rays', l = q.levers;
    // A renderer configuration object can outlive the last receiver. Report the
    // selected path and mounted probe pass separately from hardware and demand.
    const rayUse = rays ? 'per-pixel' : q.renderer.engineGI?.custom ? 'unknown'
      : gs.state === 'ddgi' && q.renderer.raytracing?.probes ? 'ddgi-probes' : 'none';
    const rtSource = q._owner?._attribution?.rtSource ?? 'unknown';
    const sky = q.scene?.environmentNode ? 'scene.environmentNode' : q.scene?.environment ? 'scene.environment' : null;
    const sunShadow = castsSunShadow(q) ? (rays ? 'rays' : 'shadow maps') : 'off';
    const indirect = gs.state === 'per-pixel' ? 'rtGI (per-pixel rays, 1 traced bounce; bounce 2+ from the surface-hashed radiance cache)'
      : gs.state === 'ddgi' ? 'ddgi (3-cascade RayQuery clipmap, 0.75/1.5/4.0 m)'
      : q.renderer.engineGI?.custom ? 'custom GI'
      : rays ? 'none (no mesh yet)'
      : gs.state === 'volumes' ? (gs.baked !== null
        ? `engine GI volumes (probe brick pool, GIPoolLight: ${gs.baked}/${gs.bricks} baked, ${gs.coveredProbes} covered probes)`
        : 'engine GI volumes (probe brick pool, GIPoolLight)')
      : gs.state === 'cold' ? 'engine GI volumes mounted (0 baked bricks, not yet contributing)'
      : gs.state === 'disabled' ? 'engine GI volumes disabled (gi.enabled=false, fallback L0 sky)'
      : 'three (no engine GI)';
    const gi = [indirect, sky, sunShadow !== 'off' && 'sun shadow', l.ao && 'GTAO'].filter(Boolean).join(' + ');
    return { path: q.caps.path, requested: q._rtRequested ? 'rays' : 'raster', rtSource, rayUse, gi, giState: gs, rayHardware: !!q.caps.rayHardware, gtao: l.ao, rtSpecular: rays && l.rtSpecular, rtShadow: rays && l.rtShadow, sunShadow };
}

export function describeGiInfo(q) {
    const egi = q.renderer.engineGI;
    return egi ? {
      set: egi.set,
      perPixel: !!egi.perPixel,
      cache: egi.perPixel?.cache?.describe?.() ?? null,
      ddgi: egi.ddgi?.describe?.() ?? null,
      ...(egi.custom ? { custom: egi.custom.describe?.() ?? true } : {}),
    } : { set: 'none' };
}
