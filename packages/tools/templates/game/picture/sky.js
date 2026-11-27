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
  if (U.uCloudCover) ctx.borrow(U.uCloudCover, { value: D.cloudCover });

  const F = palette.fog, fog = new THREE.Fog(0xffffff, 1, 2);
  ctx.borrow(engine.scene, { fog });
  return {
    fog,
    /** @param {any} signals engine.uniforms */
    update(signals) {
      const far = signals.uViewDistance.value * F.far / signals.uWeatherFog.value;
      fog.color.copy(signals.uSkyHorizon.value);
      fog.near = far * F.near / F.far; fog.far = far;
    },
  };
}
