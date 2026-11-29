// Screen-space radial crepuscular sunbeams + per-pixel directional Mie sun scatter (hdr slot, needsDepth, both WebGL and WebGPU).
// Reads scene depth directly instead of a single shadow map, so it works out of the box alongside cascaded shadows (CSM) with no extra scene render.
// On WebGL it writes scene depth through to its output (gl_FragDepth + keepsDepth), so depth readers ordered after it (outline, ao) keep working.
import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { FULLSCREEN_VERT, DEPTH_GLSL, depthUniforms, writeDepthUniforms, depthNodes } from './depth.js';
import { declared } from './about.js';
/** @import { PostEffect } from 'threedog' */

const _dir = new THREE.Vector3(), _view = new THREE.Vector3(), _pt = new THREE.Vector3(), _col = new THREE.Color();

/**
 * Resolve sun direction, linear color, view-space vector, projected UV, and visibility weights once per render.
 * @param {any} engine @param {any} scene @param {any} camera @param {boolean} flipY
 * @param {THREE.Vector2} sunUv @param {THREE.Vector3} sunView @param {THREE.Color} sunColor @param {THREE.Vector2} projScale @param {THREE.Vector2} gates
 */
function writeSunState(engine, scene, camera, flipY, sunUv, sunView, sunColor, projScale, gates) {
  const U = engine?.uniforms;
  let weight = 0;
  if (engine?.sky && U?.uSunDir && U?.uSunColor) {
    _dir.copy(U.uSunDir.value).normalize();
    sunColor.copy(U.uSunColor.value);
    weight = (U.uDaylight?.value ?? 1) * (U.uWeatherLight?.value ?? 1);
  } else {
    const sun = scene?.getObjectByName?.('sun') ?? scene?.children?.find?.(o => o.isDirectionalLight && o.visible);
    if (sun?.isDirectionalLight) {
      _dir.copy(sun.position);
      if (sun.target) _dir.sub(_pt.setFromMatrixPosition(sun.target.matrixWorld));
      if (_dir.lengthSq() > 1e-8) _dir.normalize(); else _dir.set(0.5, 0.8, 0.3).normalize();
      sunColor.copy(sun.color);
      weight = Math.min(1.35, Math.max(0, sun.intensity / 3.2));
    } else if (U?.uSunDir && U?.uSunColor) {
      _dir.copy(U.uSunDir.value).normalize();
      sunColor.copy(U.uSunColor.value);
      weight = (U.uDaylight?.value ?? 1) * (U.uWeatherLight?.value ?? 1);
    } else {
      gates.set(0, 0);
      return;
    }
  }
  const horizon = THREE.MathUtils.smoothstep(_dir.y, -0.02, 0.10);
  const sunWeight = weight * horizon;
  if (sunWeight <= 1e-4) { gates.set(0, 0); return; }

  camera.updateMatrixWorld();
  _view.copy(_dir).transformDirection(camera.matrixWorldInverse).normalize();
  sunView.copy(_view);

  const e = camera.projectionMatrix.elements;
  // an orthographic camera looks every pixel along -z: scale 0 makes both shaders build the straight ray (a perspective fan would vary the glow across the screen)
  if (camera.isOrthographicCamera) projScale.set(0, 0);
  else projScale.set(1 / Math.max(Math.abs(e[0]), 1e-4), 1 / Math.max(Math.abs(e[5]), 1e-4));

  const facing = THREE.MathUtils.smoothstep(-_view.z, 0.02, 0.34);
  if (facing <= 1e-4) { gates.set(sunWeight, 0); return; }

  _pt.setFromMatrixPosition(camera.matrixWorld).addScaledVector(_dir, 500).project(camera);
  sunUv.set(_pt.x * 0.5 + 0.5, flipY ? 0.5 - _pt.y * 0.5 : _pt.y * 0.5 + 0.5);
  const offX = Math.max(0, Math.abs(_pt.x) - 1), offY = Math.max(0, Math.abs(_pt.y) - 1);
  const edgeFade = Math.max(0, 1 - Math.hypot(offX, offY) * 0.72);
  gates.set(sunWeight, sunWeight * facing * edgeFade);
}

class SunbeamsPass extends Pass {
  constructor(engine, scene, camera, steps) {
    super();
    this.engine = engine; this.scene = scene; this.camera = camera;
    this.keepsDepth = true;
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null }, tDepth: { value: null }, uResolution: { value: new THREE.Vector2(1, 1) }, ...depthUniforms(),
        uSunUv: { value: new THREE.Vector2(0.5, 0.8) }, uSunView: { value: new THREE.Vector3(0, 0, -1) },
        uSunColor: { value: new THREE.Color(1, 1, 1) }, uProjScale: { value: new THREE.Vector2(1, 1) },
        uGates: { value: new THREE.Vector2(0, 0) }, uIntensity: { value: 0.28 }, uMie: { value: 0.20 }, uDecay: { value: 0.92 }, uSamples: { value: steps },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: `uniform sampler2D tDiffuse; uniform sampler2D tDepth; uniform vec2 uResolution;
        uniform vec2 uSunUv; uniform vec3 uSunView; uniform vec3 uSunColor; uniform vec2 uProjScale; uniform vec2 uGates;
        uniform float uIntensity; uniform float uMie; uniform float uDecay; uniform int uSamples;
        varying vec2 vUv;
        ${DEPTH_GLSL}
        #include <threedog_noise>
        void main(){
          gl_FragDepth = texture2D(tDepth, vUv).x;
          vec4 base = texture2D(tDiffuse, vUv);
          if (uGates.x <= 0.0005) { gl_FragColor = base; return; }
          float d = lin(tDepth, vUv);
          float skyCut = uFar * 0.99;
          float selfSky = step(skyCut, d);
          vec2 ndc = vUv * 2.0 - 1.0;
          vec3 rayView = normalize(vec3(ndc * uProjScale, -1.0));
          float cosT = max(dot(rayView, uSunView), 0.0);

          float phase = 0.65 * pow(cosT, 6.0) + 0.35 * pow(cosT, 2.0);
          float air = mix(1.0 - exp(-d * 0.016), 0.18, selfSky);
          vec3 addLight = uSunColor * (phase * air * uMie * uGates.x);

          if (uGates.y > 0.0005 && uIntensity > 0.0005) {
            vec2 span = uSunUv - vUv;
            span *= min(1.0, 0.75 / max(length(span), 0.001));
            float jitter = threedogHash(floor(vUv * uResolution));
            float occ = 0.0, wSum = 0.0, w = 1.0;
            for (int i = 0; i < 32; i++) {
              if (i >= uSamples) break;
              float t = (float(i) + jitter) / float(uSamples);
              vec2 q = vUv + span * t;
              float inside = step(0.0, q.x) * step(q.x, 1.0) * step(0.0, q.y) * step(q.y, 1.0);
              occ += step(skyCut, lin(tDepth, q)) * inside * w;
              wSum += w;
              w *= uDecay;
            }
            float radial = pow(cosT, 2.4);
            addLight += uSunColor * ((occ / max(wSum, 0.001)) * radial * mix(1.0, 0.32, selfSky) * uIntensity * uGates.y);
          }
          gl_FragColor = vec4(base.rgb + addLight, base.a);
        }`,
    });
    this.material.depthTest = true; this.material.depthWrite = true; this.material.depthFunc = THREE.AlwaysDepth;
    this.quad = new FullScreenQuad(this.material);
  }
  render(renderer, writeBuffer, readBuffer) {
    const u = this.material.uniforms;
    u.tDiffuse.value = readBuffer.texture; u.tDepth.value = readBuffer.depthTexture;
    u.uResolution.value.set(readBuffer.width, readBuffer.height);
    writeDepthUniforms(u, this.camera);
    writeSunState(this.engine, this.scene, this.camera, false, u.uSunUv.value, u.uSunView.value, u.uSunColor.value, u.uProjScale.value, u.uGates.value);
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.quad.render(renderer);
  }
  dispose() { this.material.dispose(); this.quad.dispose(); }
}

/**
 * Screen-space crepuscular sunbeams and per-pixel directional Mie scatter (hdr slot, needsDepth, runs alongside cascaded shadows on both WebGL and WebGPU).
 * Marches scene depth toward the sun's projected position so sky openings between columns, arches, and foliage stream warm shafts across shaded air,
 * paired with a smooth forward-scattering Mie glow when looking toward the sun. Keeps scene depth on WebGL so outline and ao after it continue to work.
 * @example engine.post.add({ ...sunbeams({ intensity: 0.28, mie: 0.20 }), skipOnLowTier: true })
 * @param {{ intensity?: number, mie?: number, decay?: number, samples?: number, enabled?: boolean, order?: number }} [o]
 * @returns {PostEffect}
 */
export function sunbeams({ intensity = 0.28, mie = 0.20, decay = 0.92, samples = 16, enabled, order = 8 } = {}) {
  const stepsOf = n => Math.max(4, Math.min(32, Math.round(n)));
  const steps = stepsOf(samples);
  const update = (pass, p) => { const u = pass.material.uniforms; u.uIntensity.value = p.intensity; u.uMie.value = p.mie; u.uDecay.value = p.decay; u.uSamples.value = stepsOf(p.samples); };
  return {
    ...declared(sunbeams), name: 'sunbeams', slot: 'hdr', order, enabled, needsDepth: true,
    params: { intensity, mie, decay, samples: steps },
    cheaper: { samples: Math.max(6, Math.min(8, Math.round(steps * 0.5))) },
    create: ({ engine, scene, camera, params }) => { const pass = new SunbeamsPass(engine, scene, camera, stepsOf(params.samples)); update(pass, params); return pass; },
    update: (pass, p) => { update(pass, p); },
    node(input, { engine, scene, camera, scenePass, tsl: T, fx, params, p }) {
      const steps = stepsOf(params.samples);
      const depth = scenePass.getTextureNode('depth'), uv = T.screenUV;
      const { far, lin } = depthNodes(T, camera);
      const sunUvV = new THREE.Vector2(0.5, 0.2), sunViewV = new THREE.Vector3(0, 0, -1), sunColV = _col.clone();
      const projV = new THREE.Vector2(1, 1), gatesV = new THREE.Vector2(0, 0);
      const uSunUv = T.uniform(sunUvV).onRenderUpdate(() => {
        writeSunState(engine, scene, camera, true, sunUvV, sunViewV, sunColV, projV, gatesV);
      });
      const uSunView = T.uniform(sunViewV), uSunColor = T.uniform(sunColV), uProj = T.uniform(projV), uGates = T.uniform(gatesV);

      return T.Fn(() => {
        const base = input.toVar();
        const out = base.rgb.toVar();
        T.If(uGates.x.greaterThan(0.0005), () => {
          const d = lin(depth, uv).toVar();
          const skyCut = far.mul(0.99);
          const selfSky = T.step(skyCut, d);
          const ndc = T.vec2(uv.x.mul(2).sub(1), T.float(1).sub(uv.y.mul(2)));
          const rayView = T.normalize(T.vec3(ndc.mul(uProj), -1));
          const cosT = T.max(T.dot(rayView, uSunView), 0).toVar();

          const phase = T.pow(cosT, 6).mul(0.65).add(T.pow(cosT, 2).mul(0.35));
          const air = T.mix(T.float(1).sub(T.exp(d.mul(-0.016))), 0.18, selfSky);
          out.addAssign(uSunColor.mul(phase.mul(air).mul(p.mie).mul(uGates.x)));

          T.If(uGates.y.greaterThan(0.0005).and(p.intensity.greaterThan(0.0005)), () => {
            const rawSpan = uSunUv.sub(uv);
            const span = rawSpan.mul(T.min(1, T.float(0.75).div(T.max(rawSpan.length(), 0.001)))).toVar();
            const jitter = fx.hash(T.floor(uv.mul(T.screenSize))).toVar();
            const occ = T.float(0).toVar(), wSum = T.float(0).toVar(), w = T.float(1).toVar();
            const count = T.max(T.float(4), T.min(T.float(steps), p.samples));
            for (let i = 0; i < steps; i++) {
              T.If(T.float(i).lessThan(count), () => {
                const t = T.float(i).add(jitter).div(count);
                const q = uv.add(span.mul(t));
                const inside = T.step(0, q.x).mul(T.step(q.x, 1)).mul(T.step(0, q.y)).mul(T.step(q.y, 1));
                occ.addAssign(T.step(skyCut, lin(depth, q)).mul(inside).mul(w));
                wSum.addAssign(w);
                w.mulAssign(p.decay);
              });
            }
            const radial = T.pow(cosT, 2.4);
            out.addAssign(uSunColor.mul(occ.div(T.max(wSum, 0.001)).mul(radial).mul(T.mix(1, 0.32, selfSky)).mul(p.intensity).mul(uGates.y)));
          });
        });
        return T.vec4(out, base.a);
      })();
    },
  };
}

sunbeams.about = {
  cost: 'medium',
  on: 'engine.post.add(sunbeams())',
  recipe: 'recipes/52-around-the-picture.md "Post effect chain"',
  limits: 'screen space: radial beams fade smoothly when the sun turns out of view; reads sky openings from scene depth',
};
