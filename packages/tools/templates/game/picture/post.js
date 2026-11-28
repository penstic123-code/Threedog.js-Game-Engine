// @ts-check
// __NAME__ post: tone curve, smooth eye-adaptation exposure, sunbeams, ambient occlusion, bloom, and fused warm grade + vignette (@threedog/post-effects).
// Each effect is one line: delete it to drop the effect, or turn it off live with engine.post.get('ao').enabled = false.
import { THREE } from 'threedog';
import { sunbeams, ao, bloom, lut, vignette } from '@threedog/post-effects';
import { palette } from './palette.js';

/** @param {any} engine @param {any} ctx the picture module's ctx: what is added here leaves with it */
export function createPost(engine, ctx) {
  ctx.borrow(engine.renderer, { toneMapping: palette.toneMapping, toneMappingExposure: palette.exposure });
  // Sunbeams, AO and bloom cost a few milliseconds a frame (npx threedog perf shows it). skipOnLowTier holds them while engine.tier is 'low': the tier is measured at start()
  // and can change later (settings, the adaptive quality ladder), so a declaration follows it where reading engine.tier here would not
  const P = palette.post, A = palette.exposureAdapt;
  ctx.track(engine.post.add({ ...sunbeams(P.sunbeams), skipOnLowTier: true }));   // order 8: screen-space sunbeams + Mie haze, keeps depth for AO
  ctx.track(engine.post.add({ ...ao(P.ao), skipOnLowTier: true }));               // half-resolution AO: order 20, so bloom sees grounded corners
  ctx.track(engine.post.add({ ...bloom(P.bloom), skipOnLowTier: true }));
  ctx.track(engine.post.add(lut(P.grade)));                                       // ldr slot: lut and vignette fuse into one single fullscreen pass
  ctx.track(engine.post.add(vignette(P.vignette)));

  const viewDir = new THREE.Vector3(), sunDir = new THREE.Vector3();
  let current = palette.exposure, shaded = 0, probeWait = 0;
  return {
    /** @param {any} signals @param {number} [dt] */
    update(signals, dt = 0.016) {
      if (!A || !signals?.uSunDir) return;
      const day = (signals.uDaylight?.value ?? 1) * (signals.uWeatherLight?.value ?? 1);
      sunDir.copy(signals.uSunDir.value).normalize();
      probeWait -= dt;
      if (probeWait <= 0 && typeof engine.raycast === 'function' && sunDir.y > 0.05) {
        probeWait = 0.16;
        shaded = engine.raycast(engine.camera.position, sunDir, { far: 28 }) ? 1 : 0;
      }
      engine.camera.getWorldDirection(viewDir);
      const intoSun = Math.max(0, viewDir.dot(sunDir)) * day * (1 - shaded);
      const shadeLift = Math.max(shaded * day, (1 - day) * 0.45);
      const target = palette.exposure + (A.shade - palette.exposure) * shadeLift + (A.sun - palette.exposure) * intoSun;
      const step = Math.min(1, Math.max(0, dt) * A.speed);
      current += (target - current) * (step || 1);
      engine.renderer.toneMappingExposure = current;
    },
  };
}
