// @ts-check
// __NAME__ sky: background color, dome atmosphere defaults, and horizon-matched aerial fog when sky() is installed.
import { THREE } from 'threedog';
import { palette } from './palette.js';

/** @param {any} engine @param {any} ctx the picture module's ctx: what is added here leaves with it */
export function createSky(engine, ctx) {
  const { r, g, b } = new THREE.Color(palette.background);
  ctx.borrow(engine.scene.background, { r, g, b });
  if (!engine.sky) return { update() {} };
  const before = engine.sky.keyframes();
  engine.sky.keyframes(palette.sky);
  ctx.track({ remove() { engine.sky.keyframes(before); } });
  const D = palette.dome, U = engine.uniforms;
  if (U.uSunGlow) ctx.borrow(U.uSunGlow, { value: D.sunGlow });
  if (U.uSunSize) ctx.borrow(U.uSunSize, { value: D.sunSize });
  if (U.uSunBrightness) ctx.borrow(U.uSunBrightness, { value: D.sunBrightness });
  if (U.uSkyCurve) ctx.borrow(U.uSkyCurve, { value: D.skyCurve });
  if (U.uCloudCover) ctx.borrow(U.uCloudCover, { value: D.cloudCover });
  if (U.uCloudShadow) ctx.borrow(U.uCloudShadow, { value: D.cloudShadow });
  if (U.uCloudColor?.value) { const c = new THREE.Color(D.cloudColor); ctx.borrow(U.uCloudColor.value, { r: c.r, g: c.g, b: c.b }); }
  if (U.uCloudShade?.value) { const c = new THREE.Color(D.cloudShade); ctx.borrow(U.uCloudShade.value, { r: c.r, g: c.g, b: c.b }); }

  const F = palette.fog, fog = new THREE.Fog(0xffffff, 1, 2), camDir = new THREE.Vector3();
  ctx.borrow(engine.scene, { fog });
  return {
    fog,
    /** @param {any} signals engine.uniforms */
    update(signals) {
      const far = signals.uViewDistance.value * F.far / signals.uWeatherFog.value;
      fog.color.copy(signals.uSkyHorizon.value);
      if (F.sunScatter && engine.camera?.getWorldDirection) {
        engine.camera.getWorldDirection(camDir);
        const align = Math.max(0, camDir.dot(signals.uSunDir.value));
        const mie = align * align * align * F.sunScatter * signals.uDaylight.value;
        if (mie > 0.001) fog.color.lerp(signals.uSunColor.value, mie);
      }
      fog.near = far * F.near / F.far; fog.far = far;
    },
  };
}
