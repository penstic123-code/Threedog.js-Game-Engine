// @ts-check
// __NAME__ lights: key sun following uSunDir / uDaylight, warm ground-bounce hemisphere fill, cascaded shadows on terrain, and environment IBL.
import { THREE } from 'threedog';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
__PMREM_IMPORT__
import { palette } from './palette.js';

const SHADOW_BOX = 28, SHADOW_SNAP = 0.5;

/** @param {any} engine @param {any} ctx the picture module's ctx: what is added here leaves with it */
export function createLights(engine, ctx) {
  const { sun: S, bounce: B } = palette, noSky = new THREE.Vector3(...S.direction).normalize();
  const sun = new THREE.DirectionalLight(S.color, S.noon);
  sun.name = 'sun';   // the 'sun' slot finds the main light by this name
  sun.castShadow = true;
  const hemi = new THREE.HemisphereLight(B.sky, B.ground, B.day);
  hemi.name = 'bounce';
  const budget = engine.shadows.budget?.(sun, { every: engine.tier === 'low' ? 2 : 1 });
  if (budget) ctx.track(budget);
  const fit = () => {
    engine.shadows.mapSize(sun, S.shadowMap[engine.tier]);
    budget?.set({ every: engine.tier === 'low' ? 2 : 1 });
  };
  fit(); ctx.track(engine.events.on('tier:change', fit));
  Object.assign(sun.shadow.camera, { left: -SHADOW_BOX, right: SHADOW_BOX, bottom: -SHADOW_BOX, top: SHADOW_BOX, near: 0.5, far: 220 });
  sun.shadow.bias = -0.0001; sun.shadow.normalBias = 0.012; sun.shadow.radius = S.shadowRadius;
  engine.scene.add(sun, sun.target, hemi);
  ctx.borrow(engine.scene, { environmentIntensity: palette.environment[engine.sky ? 'sky' : 'room'] });
  ctx.track({ remove() { engine.scene.remove(sun, sun.target, hemi); sun.dispose(); hemi.dispose(); } });

  const hasCascades = () => !!(engine.terrain && engine.shadows?.csm);
  return {
    sun, hemi,
    /** @param {any} signals engine.uniforms */
    update(signals) {
      if (!hasCascades()) {
        sun.target.position.copy(engine.focus).divideScalar(SHADOW_SNAP).round().multiplyScalar(SHADOW_SNAP);
        sun.position.copy(engine.sky ? signals.uSunDir.value : noSky).multiplyScalar(100).add(sun.target.position);
      } else {
        sun.position.copy(engine.sky ? signals.uSunDir.value : noSky).multiplyScalar(100);
      }
      if (engine.sky) sun.color.copy(signals.uSunColor.value);
      const day = signals.uDaylight.value, w = signals.uWeatherLight.value;
      sun.intensity = S.noon * day * w;
      hemi.intensity = (B.night + (B.day - B.night) * day) * (0.65 + 0.35 * w);
    },
  };
}

/** @param {any} engine @param {any} ctx @param {any} sun */
export function createFill(engine, ctx, sun) {
  if (engine.terrain && sun && engine.shadows?.cascades) {
    const S = palette.sun;
    const csm = engine.shadows.cascades(sun, { count: S.cascades.high, maxFar: S.maxFar[engine.tier], low: { count: S.cascades.low } });
    ctx.track(csm);
    ctx.track(engine.events.on('tier:change', () => csm.set({ maxFar: S.maxFar[engine.tier] })));
  }
  if (engine.sky) { ctx.track(engine.sky.environment({ into: engine.scene })); return; }
  const pmrem = new __PMREM__(engine.renderer), room = new RoomEnvironment();
  const map = pmrem.fromScene(room, 0.04);
  room.dispose(); pmrem.dispose();
  ctx.borrow(engine.scene, { environment: map.texture });
  ctx.track({ remove() { map.dispose(); } });
}
