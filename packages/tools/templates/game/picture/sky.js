// @ts-check
// __NAME__ sky: a gradient background without a sky(); with one, dome atmosphere defaults and horizon-matched aerial fog.
import { THREE } from 'threedog';
import { palette } from './palette.js';

/** A vertical gradient as a screen background (a plain Texture fills the view): top color at the top of the screen, horizon at the bottom */
function gradientBackground({ top, horizon }) {
  const c = document.createElement('canvas'); c.width = 2; c.height = 256;
  const g = c.getContext('2d'), grad = g.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, '#' + new THREE.Color(top).getHexString()); grad.addColorStop(1, '#' + new THREE.Color(horizon).getHexString());
  g.fillStyle = grad; g.fillRect(0, 0, 2, 256);
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** @param {any} engine @param {any} ctx the picture module's ctx: what is added here leaves with it */
export function createSky(engine, ctx) {
  if (!engine.sky) {
    const tex = gradientBackground(palette.background);
    ctx.borrow(engine.scene, { background: tex });
    ctx.track({ remove() { tex.dispose(); } });
    return { update() {} };
  }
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
