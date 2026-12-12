// @ts-check
// ?env=1: soft light from the sky. A gradient of the sky's two colors over the ground color, turned into an environment map by three's PMREMGenerator;
// it darkens by itself at night because the colors do. Only built when asked for: every lit material recompiles the moment scene.environment appears.
import { THREE } from '../../../index.js';
import { MeshBasicNodeMaterial, PMREMGenerator } from 'three/webgpu';
import { mix, normalize, positionLocal, select, smoothstep, uniform } from 'three/tsl';
import { ENV } from './palette.js';

/** @param {any} engine @param {THREE.Light[]} ambients the lights the environment takes over part of */
export function createEnv(engine, ambients) {
  const { renderer, scene } = engine;
  /** @type {PMREMGenerator | null} */
  let pmrem = null;
  const top = new THREE.Color(), horizon = new THREE.Color(), ground = new THREE.Color(ENV.ground);
  const d = normalize(positionLocal);
  const mat = new MeshBasicNodeMaterial({ side: THREE.BackSide });
  mat.colorNode = select(d.y.lessThan(0), uniform(ground).rgb, mix(uniform(horizon).rgb, uniform(top).rgb, smoothstep(0, 0.5, d.y)));
  const room = new THREE.Scene();
  room.add(new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), mat));
  scene.environmentIntensity = ENV.intensity;
  let target = /** @type {THREE.RenderTarget | null} */ (null), built = '', last = -Infinity;
  return {
    /** Runs after the picture under test wrote this frame's sky and lights @param {any} s engine.gfx.uniforms */
    update(s) {
      for (const light of ambients) light.intensity *= ENV.hemi;
      const now = engine.time.now('real');
      if (now - last < (engine.gfx.quality.get('environment') === 'low' ? ENV.lowInterval : ENV.interval)) return;   // read each frame: a settings preset changes the level while running
      last = now;
      const key = s.uSkyTop.value.getHexString() + s.uSkyHorizon.value.getHexString();
      if (key === built) return;   // a fixed sky costs one build, however long the page runs
      built = key;
      top.copy(s.uSkyTop.value); horizon.copy(s.uSkyHorizon.value);
      pmrem ??= new PMREMGenerator(renderer);
      const old = target;
      target = pmrem.fromScene(room);
      scene.environment = target.texture;
      old?.dispose();
    },
  };
}
