// @ts-check
// __NAME__ picture: neutral studio-daylight baseline in one plain three.js module; restyle or split into files as DESIGN.md grows (recipes 21, 26).
// Physical anchors (recipes/26-judge-picture.md): Khronos PBR Neutral tone curve at exposure 1.0; CIE D65 white sun (0xffffff) to the engine's neutral sky-ground
// ambient map at 3.2 : 0.75 on an upward surface (~4.27 : 1, Filament clear-day 105,000 : 25,000 lx); neutral overcast-to-horizon gradient (0xb8c2cc -> 0xe2e6ea);
// 18% middle-gray dielectric (0x777777, linear ~0.184, physicallybased.info gray card) and 50% neutral clay character (0xbbbbbb, linear ~0.49, roughness 0.6).
import { THREE } from 'threedog';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { bloom } from '@threedog/post-effects';

const SHADOW_BOX = 28, SHADOW_SNAP = 0.5, SUN_LUX = 3.2;   // SUN_LUX: the studio sun's strength in scene units (the physical noon sun is about 110)
// FILL: scene.environmentIntensity at noon; the engine's ambient map gives 0.95 on an upward surface at 1, so 0.79 is the studio bounce of 0.75
const FILL = 0.79;
const SUN_DIR = new THREE.Vector3(0.58, 0.86, 0.42).normalize();
const SKY_KEYS = [
  [0.00, 0x12161c, 0x202630, 0xb8c4d4, 0.25],
  [0.25, 0x5c6874, 0xc8ced4, 0xf2f4f7, 0.80],
  [0.50, 0x9aa6b2, 0xe2e6ea, 0xffffff, 1.00],
  [0.75, 0x5c6874, 0xc8ced4, 0xf2f4f7, 0.80],
  [1.00, 0x12161c, 0x202630, 0xb8c4d4, 0.25],
];

function gradientBackground(topHex, horizonHex) {
  const H = 256, data = new Uint8Array(2 * H * 4);
  const sTop = new THREE.Color(), sHor = new THREE.Color();
  new THREE.Color(topHex).getRGB(sTop, THREE.SRGBColorSpace);
  new THREE.Color(horizonHex).getRGB(sHor, THREE.SRGBColorSpace);
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    const r = Math.round((sHor.r + (sTop.r - sHor.r) * t) * 255);
    const g = Math.round((sHor.g + (sTop.g - sHor.g) * t) * 255);
    const b = Math.round((sHor.b + (sTop.b - sHor.b) * t) * 255);
    for (let x = 0; x < 2; x++) {
      const o = (y * 2 + x) * 4;
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, 2, H, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** The studio's two materials (18% gray dielectric, 50% clay character), freed with the module @param {any} ctx */
function studioMaterials(ctx) {
  const materials = {
    default: new MeshStandardNodeMaterial({ color: 0x777777, roughness: 0.8 }),
    character: new MeshStandardNodeMaterial({ color: 0xbbbbbb, roughness: 0.6 }),
  };
  ctx.track({ remove() { for (const m of Object.values(materials)) m.dispose(); } });
  return materials;
}

/** @returns {import('threedog').ModuleDef} */
export function createPicture() {
  return {
    name: 'picture', type: 'picture', provides: ['picture', 'tone', 'sun', 'background'],
    /** @param {any} engine @param {any} ctx */
    install(engine, ctx) {
      ctx.borrow(engine.renderer, { toneMapping: THREE.NeutralToneMapping, toneMappingExposure: 1.0 });

      const hasSky = engine.has('sky');
      if (hasSky) {
        // the sky writes the sun (direction, colour, shadow box) and its environment map is the ambient light: the neutral studio colours and sun strength go over the physical
        // model as one override, so nothing else writes a light; deleting this module gives the physical sky back
        ctx.track(engine.gfx.sky.override({
          name: 'studio', keyframes: SKY_KEYS,
          sun: { illuminance: ({ elevation }) => SUN_LUX * Math.max(0, Math.sin(elevation)) * (engine.gfx.uniforms.uWeatherLight?.value ?? 1) },
        }));
        return { lights: { sun: engine.gfx.lights.sun }, materials: studioMaterials(ctx) };
      }

      // no sky module: the studio sun is this module's, the engine's placeholder sun hides while it is on (deleting createPicture() brings it back); the fill is the
      // engine's ambient map on scene.environment, dimmed with the day below, so diffuse fill and reflections come from one source
      if (engine.gfx.lights?.sun) ctx.borrow(engine.gfx.lights.sun, { visible: false });
      const sun = new THREE.DirectionalLight(0xffffff, SUN_LUX);
      sun.name = 'sun';
      sun.castShadow = true;
      const low = () => engine.gfx.quality.running('gfx.shadows') === 'low';
      const budget = engine.gfx.shadows.add({ kind: 'budget', light: sun, every: low() ? 2 : 1 });
      if (budget) ctx.track(budget);
      const fit = () => {
        engine.gfx.shadows.setMapSize(sun, engine.gfx.shadows.mapSizeForLevel());
        budget?.set({ every: low() ? 2 : 1 });
      };
      fit(); ctx.track(engine.gfx.quality.watchRunning('gfx.shadows', fit));
      Object.assign(sun.shadow.camera, { left: -SHADOW_BOX, right: SHADOW_BOX, bottom: -SHADOW_BOX, top: SHADOW_BOX, near: 0.5, far: 220 });
      sun.shadow.bias = -0.0001; sun.shadow.normalBias = 0.012; sun.shadow.radius = 2.0;
      engine.scene.add(sun, sun.target);
      ctx.track({ remove() { engine.scene.remove(sun, sun.target); sun.dispose(); } });
      const tex = gradientBackground(0xb8c2cc, 0xe2e6ea);
      ctx.borrow(engine.scene, { background: tex, environmentIntensity: FILL });
      ctx.track({ remove() { tex.dispose(); } });

      if (engine.gfx.post?.add) {
        // the engine's own ao (on by default): this picture's radius, the default given back when the picture is replaced
        const ao = engine.gfx.post.get('ao'), aoRadius = ao?.params.radius;
        if (ao) { ao.set({ radius: 0.65 }); ctx.track({ remove() { ao.set({ radius: aoRadius }); } }); }
        ctx.track(engine.gfx.post.add(bloom({ strength: 0.2, radius: 0.4, threshold: 1.2 })));
      }

      ctx.track(engine.onRender(() => {
        const focus = engine.view?.focus ?? sun.target.position;
        if (!(engine.terrain && engine.gfx.shadows?.csm)) {
          sun.target.position.copy(focus).divideScalar(SHADOW_SNAP).round().multiplyScalar(SHADOW_SNAP);
          sun.position.copy(SUN_DIR).multiplyScalar(100).add(sun.target.position);
        } else {
          sun.position.copy(SUN_DIR).multiplyScalar(100);
        }
        const day = engine.gfx.uniforms.uDaylight?.value ?? 1, w = engine.gfx.uniforms.uWeatherLight?.value ?? 1;
        sun.intensity = SUN_LUX * day * w;
        engine.scene.environmentIntensity = FILL * (0.16 + 0.84 * day) * (0.65 + 0.35 * w);
      }));
      return { lights: { sun }, materials: studioMaterials(ctx) };
    },
    /** @param {any} engine @param {any} ctx */
    init(engine, ctx) {
      const sun = engine.picture?.lights?.sun;
      if (engine.terrain && sun && engine.gfx.shadows?.cascades) {
        const maxFar = () => engine.gfx.quality.running('gfx.shadows') === 'low' ? 90 : 180;
        const csm = engine.gfx.shadows.add({ kind: 'cascades', light: sun, count: 3, maxFar: maxFar() });   // the 'gfx.shadows' level caps the count (low 2, medium 3)
        ctx.track(csm);
        ctx.track(engine.gfx.quality.watchRunning('gfx.shadows', () => csm.set({ maxFar: maxFar() })));
      }
      if (engine.characters) ctx.borrow(engine.characters, { material: engine.picture.materials.character });
    },
  };
}
