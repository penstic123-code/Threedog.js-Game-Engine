// Native lighting model hooks and ray-shadow/DDGI/GTAO material integration (split from raytracing.js).
import DirectionalLightNode from 'three/src/nodes/lighting/DirectionalLightNode.js';
import PointLightNode from 'three/src/nodes/lighting/PointLightNode.js';
import SpotLightNode from 'three/src/nodes/lighting/SpotLightNode.js';
import MeshStandardNodeMaterial from 'three/src/materials/nodes/MeshStandardNodeMaterial.js';
import MeshPhysicalNodeMaterial from 'three/src/materials/nodes/MeshPhysicalNodeMaterial.js';
import MeshLambertNodeMaterial from 'three/src/materials/nodes/MeshLambertNodeMaterial.js';
import MeshPhongNodeMaterial from 'three/src/materials/nodes/MeshPhongNodeMaterial.js';
import MeshToonNodeMaterial from 'three/src/materials/nodes/MeshToonNodeMaterial.js';
import PhysicalLightingModel from 'three/src/nodes/functions/PhysicalLightingModel.js';
import PhongLightingModel from 'three/src/nodes/functions/PhongLightingModel.js';
import ToonLightingModel from 'three/src/nodes/functions/ToonLightingModel.js';
import { lightPosition, lightTargetPosition } from 'three/src/nodes/accessors/Lights.js';
import { positionWorld, positionViewDirection } from 'three/src/nodes/accessors/Position.js';
import { normalWorld, normalView, clearcoatNormalView } from 'three/src/nodes/accessors/Normal.js';
import { cameraPosition, cameraViewMatrix } from 'three/src/nodes/accessors/Camera.js';
import { diffuseColor, transmission, roughness, metalness, specularColor, specularColorBlended, specularF90, ambientOcclusion, retroreflectivity, clearcoatRoughness } from 'three/src/nodes/core/PropertyNode.js';
import F_Schlick from 'three/src/nodes/functions/BSDF/F_Schlick.js';
import { If } from 'three/src/nodes/tsl/TSLBase.js';
import { normalize, mix, transformNormalByInverseViewMatrix } from 'three/src/nodes/math/MathNode.js';
import { vec3, float } from 'three/src/nodes/tsl/TSLCore.js';
import { rtShadow, rtSegmentShadow, rtSpecular, getRTUniforms } from '../rtNodes.js';
import { pmremTexture, reference } from 'three/tsl';
import { thinSheet } from '../lighting.js';

export function hasCustomShadow(light) {
  const node = light.shadow?.shadowNode;
  return node != null && !node.isFadeShadowNode && !node.isEngineCascade;
}


// A light's shadow comes from rays when the materials compile ray code (renderer.raytracing.shadows: the ray path, every tier), from three's shadow map otherwise.
// The master switch (renderer.shadowMap.enabled) stops both. Never both: on the ray path no shadow node is set up, so three neither draws nor reads a shadow map there.
// An exact-shading slot (lighting.js) that holds no light (slotOn 0) traces nothing.
function setupRayShadow(node, builder, visibility) {
  if (builder.renderer.shadowMap.enabled === false) return;   // the master switch (engine.gfx.shadows.enabled): no shadow of either kind, like three's own setupShadow
  // the light node outlives a build: three's setup() starts the next one from baseColorNode, so the unshadowed colour is kept here (three's own setupShadow does the same), or a later build
  // without shadows (the master switch off, a slot gone) would start from the shadowed colour of the last one
  node.baseColorNode ??= node.colorNode;
  const slotOn = node.light.userData.slotOn;
  if (!slotOn) { node.colorNode = node.colorNode.mul(visibility()); return; }
  // the variable is named per light: one shader declares it once per light, and three renames a repeated name with a warning
  const lit = vec3(0).toVar(`rtShadowLit_${node.light.id}`);
  const color = node.colorNode;
  If(slotOn.equal(1), () => { lit.assign(color.mul(visibility())); });   // a branch, so an empty slot traces no ray
  node.colorNode = lit;
}

// The engine's indirect light, one owner for every lit material family (Standard / Physical below, Lambert / Phong / Toon through withEngineIndirect): calls apply(E)
// where the engine has GI and returns true; returns false (apply not called, three's own sum stays) where it has none. The engine has GI on the ray path only
// (renderer.engineGI = { set: 'rays', perPixel }, Quality._setupGI): there the per-pixel rtGI irradiance E (wheels/rtGI.js) replaces three's unoccluded stand-ins
// (scene.environment's diffuse part, hemisphere / ambient lights) at every point: its rays reach every visible point and see the sky through openings with occlusion,
// so a stand-in on top would count the sky twice. Without ray hardware engineGI is null and three's plain lighting runs (environment, sun shadow map, GTAO): no engine grid.
// gateGI 0 (a measuring switch, rtNodes.js) leaves E (and the specular ray's radiance, NativePhysicalLightingModel) at 0, the picture without indirect light.
function engineIndirect(builder, apply) {
  const gi = builder.renderer.engineGI?.perPixel;
  if (!gi) return false;
  // declared outside the If: a toVar first built inside a branch would be re-initialised after it
  const E = vec3(0).toVar('giIrradiance');
  If(getRTUniforms().gateGI.greaterThan(0.5), () => { E.assign(gi.irradiance(positionWorld, normalWorld)); });
  apply(E);
  return true;
}

// aoMap rule (owner 12-09): the material's own AO (aoMap / aoNode) multiplies only the coarse indirect light (environment, volumes: what three's own lighting reads), never
// per-pixel traced light, whose rays already met the occluders the map was baked from (villa ceilings at half the path tracer's light when both applied). Where the engine
// has per-pixel GI all the indirect light is traced, so the material AO is left out of three's ambientOcclusion; the screen-space AO (GTAO through builtinAOContext) stays
// in it as before. Without per-pixel GI (including RayQuery probe DDGI) three's own path runs (aoMap multiplies the environment and GTAO, which is the rule).
function setupEngineAO(builder) {
  const screen = builder.material.transparent ? null : builder.context.ao ?? null;
  if (screen !== null) { ambientOcclusion.assign(screen); builder.context.ambientOcclusion = ambientOcclusion; }
}

// Lambert / Phong / Toon read only ctx.irradiance for their indirect diffuse (three never feeds them scene.environment); the engine's E takes its place before their own indirect()
// runs, so the colour, AO and BRDF stay three's. Their models have no indirect specular term (Phong's highlight is direct-only), so there is none to hook.
// shortcut: no glossy GI reflection on Phong, upgrade by giving its model an indirect specular from the grid radiance when a game needs it
/**
 * @template {new (...args: any[]) => import('three/src/nodes/core/LightingModel.js').default} ModelType
 * @param {ModelType} Model
 */
const withEngineIndirect = Model => class extends Model {
  indirect(builder) {
    if (!engineIndirect(builder, E => builder.context.irradiance.assign(E))) {
      const scene = builder.scene, material = builder.material;
      // Three's diffuse-only families don't consume scene.environment. Feed only
      // our own fallback, before DDGI replaces it according to probe confidence.
      if (scene?.environment?.userData?.managedDaylight && !scene.environmentNode && !material.lightMap && !material.envMap && !material.envNode) {
        const sky = pmremTexture(scene.environment, normalWorld, float(1));
        builder.context.irradiance.addAssign(sky.rgb.mul(Math.PI).mul(reference('environmentIntensity', 'float', scene)));
      }
      const ddgi = builder.renderer.engineGI?.ddgi;
      if (ddgi && !builder.material?.lightMap) {
        ddgi.applyDiffuse(builder.context, positionWorld, normalWorld, normalize(cameraPosition.sub(positionWorld)));
      }
    }
    super.indirect(builder);
  }
};
const NativePhongLightingModel = withEngineIndirect(PhongLightingModel);
const NativeToonLightingModel = withEngineIndirect(ToonLightingModel);

class NativePhysicalLightingModel extends PhysicalLightingModel {
  start(builder) {
    if (!this.transmission || !thinSheet(builder.material, builder.renderer.getMRT())) return super.start(builder);
    this.transmission = false;
    try { super.start(builder); } finally { this.transmission = true; }
    // The specular lobe already includes Fresnel. Attenuate only the destination, once.
    const F = F_Schlick({ f0: specularColorBlended, f90: specularF90, dotVH: positionViewDirection.dot(normalView).abs().clamp() });
    const peak = diffuseColor.r.max(diffuseColor.g).max(diffuseColor.b);
    diffuseColor.a.assign(float(1).sub(peak.mul(F.oneMinus().dot(vec3(0.2126, 0.7152, 0.0722))).clamp().mul(transmission)));
    builder.context.backdrop = vec3(0);
    builder.context.backdropAlpha = transmission;
  }

  // Direct lights on the ray path: three's direct() with one change, the diffuse layer's share. three weighs it per light by 1 - F( V.H ) (glTF fresnel_mix) but its
  // own indirect diffuse by 1 - the specular layer's directional albedo at the view angle (singleScattering + multiScattering); the ray hits and the reference path
  // tracer use the albedo form for every light (rtNodes.js _rtDiffuseWeight: what Cycles' Principled BSDF does, and what keeps a white rough dielectric at albedo 1).
  // So on the ray path the per-light diffuse is rescaled from three's ( 1 - F ) to that one weight; F is rebuilt exactly as three's direct() builds it (retroreflection
  // included). Where 1 - F is 0 the light is behind the surface (V.H = 0 needs N.L = -N.V), so the guard only keeps the division finite.
  // The raster path (no engine GI) keeps three's direct() unchanged, as in the browser.
  direct(input, builder) {
    if (!builder.renderer.engineGI?.perPixel) return super.direct(input, builder);
    const own = vec3(0).toVar();
    super.direct({ ...input, reflectedLight: { directDiffuse: own, directSpecular: input.reflectedLight.directSpecular } }, builder);
    const halfDir = input.lightDirection.add(positionViewDirection).normalize();
    let F = F_Schlick({ f0: specularColor, f90: specularF90, dotVH: positionViewDirection.dot(halfDir).clamp() });
    if (this.retroreflection === true) {
      const retroView = positionViewDirection.negate().reflect(normalView);
      const retroF = F_Schlick({ f0: specularColor, f90: specularF90, dotVH: retroView.dot(input.lightDirection.add(retroView).normalize()).clamp() });
      F = mix(F, retroF, retroreflectivity.clamp());
    }
    const weight = this.totalScatteringDielectric.oneMinus();
    input.reflectedLight.directDiffuse.addAssign(own.mul(weight).div(F.oneMinus().max(1e-4)));
  }

  // Indirect light on the ray path (engineIndirect): the per-pixel GI is the whole indirect light. three's unoccluded stand-ins for the same light (scene.environment's
  // diffuse part, hemisphere / ambient lights) would count it twice: they are dropped, and E takes the environment's place, so three's own diffuse / specular energy
  // split still applies. A game's own LightProbe / LightProbeGrid keeps three's plain sum where the engine has no GI, as in Chrome.
  // The indirect specular's radiance, every roughness, is the specular ray (rtNodes.js tsl_rtSpecular: one GGX visible-normal ray per pixel, its hit shaded with
  // the radiance cache behind it), on whenever ray code is compiled for GI or reflections; three's indirectSpecular then applies its own F0 * A + F90 * B, the
  // multiple-scattering term and the specular occlusion to it, so the ray replaces scene.environment's prefiltered radiance and nothing is added on top.
  // A clearcoat is a second specular lobe with its own radiance (three fills clearcoatRadiance from scene.environment, the unoccluded sky): it gets its own ray the same
  // way, along the coat's normal at the coat's roughness, F0 0.04 and F90 1 (three's clearcoatF0 / clearcoatF90). Left on the environment, a varnished counter indoors
  // reflected the open sky from every face (the showcase inn's bar, white where the path tracer has it dark; examples/ray-surface-light-check.mjs).
  indirectDiffuse(builder) {
    const ctx = builder.context;
    const perPixelUsed = engineIndirect(builder, E => { ctx.irradiance.assign(E); });
    const rt = builder.renderer.raytracing;
    if (builder.renderer.engineGI?.perPixel || rt?.reflections) {
      const viewDir = normalize(cameraPosition.sub(positionWorld));
      ctx.radiance.assign(vec3(0));   // gateGI 0 (the measuring switch): no indirect light at all, specular included
      if (this.clearcoat) this.clearcoatRadiance.assign(vec3(0));
      If(getRTUniforms().gateGI.greaterThan(0.5), () => {
        const cutoff = getRTUniforms().specRoughCutoff;
        if (perPixelUsed) {
          // Ultra-rough non-metals (e.g. grass, foliage, dirt, bark) already traced per-pixel cosine GI into irradiance:
          // when Quality enables specRoughCutoff (>0), reuse irradiance / PI instead of shooting an extra GGX specular ray + bounce.
          If(cutoff.greaterThan(0).and(roughness.greaterThanEqual(cutoff)).and(metalness.lessThan(0.05)), () => {
            ctx.radiance.assign(ctx.irradiance.mul(1 / Math.PI));
          }).Else(() => {
            ctx.radiance.assign(rtSpecular(positionWorld, normalWorld, viewDir, roughness, specularColorBlended, specularF90));
          });
        } else {
          ctx.radiance.assign(rtSpecular(positionWorld, normalWorld, viewDir, roughness, specularColorBlended, specularF90));
        }
        if (this.clearcoat) this.clearcoatRadiance.assign(rtSpecular(positionWorld, transformNormalByInverseViewMatrix(clearcoatNormalView, cameraViewMatrix), viewDir, clearcoatRoughness, vec3(0.04), float(1)));
      });
    } else if (!perPixelUsed && builder.renderer.engineGI?.ddgi && !builder.material?.lightMap) {
      const viewDir = normalize(cameraPosition.sub(positionWorld));
      builder.renderer.engineGI.ddgi.apply(builder, ctx, positionWorld, normalWorld, viewDir, this.clearcoat ? this.clearcoatRadiance : null);
    }
    super.indirectDiffuse(builder);
  }

  finish(builder) {
    super.finish(builder);
    // Debug view (rtNodes.js debugView, off in every normal frame): the indirect irradiance alone, before the AO, as an albedo-1 diffuse surface would radiate it
    const { outgoingLight: out, irradiance } = builder.context;
    If(getRTUniforms().debugView.greaterThan(0.5), () => { out.assign(irradiance.mul(1 / Math.PI)); });
  }
}

// Use Three's StandardNodeLibrary unchanged for converted and hand-authored materials.
// Wrap each family once. Renderer-local opt-in also covers node materials created before init.
const LIT_MATERIALS = [
  [MeshStandardNodeMaterial, () => new NativePhysicalLightingModel()],
  [MeshPhysicalNodeMaterial, m => new NativePhysicalLightingModel(
    m.useClearcoat, m.useSheen, m.useIridescence, m.useAnisotropy,
    m.useTransmission, m.useDispersion, m.useRetroreflection, m.useDiffuseRoughness,
  )],
  [MeshLambertNodeMaterial, () => new NativePhongLightingModel(false)],
  [MeshPhongNodeMaterial, () => new NativePhongLightingModel()],
  [MeshToonNodeMaterial, () => new NativeToonLightingModel()],
];

const libraries = new WeakSet();
let installed = false;
export function installRaytracingLibrary(library) {
  libraries.add(library);
  if (installed) return;
  installed = true;
  for (const [Stock, create] of LIT_MATERIALS) {
    const diffuseOnly = Stock === MeshLambertNodeMaterial || Stock === MeshPhongNodeMaterial || Stock === MeshToonNodeMaterial;
    const stockModel = Stock.prototype.setupLightingModel;
    const stockAO = Stock.prototype.setupAmbientOcclusion;
    Stock.prototype.setupLightingModel = function (builder) {
      const r = builder?.renderer;
      // Offline irradiance captures also need finish() on raster PBR scenes without a ray or DDGI pass.
      if (libraries.has(r?.library) && ((!diffuseOnly && r.debug?.captureIrradiance) || (diffuseOnly && builder.scene?.environment?.userData?.managedDaylight) || r.engineGI?.ddgi || r.engineGI?.perPixel ||
        r.raytracing?.reflections || (this.useTransmission && thinSheet(this, r.getMRT())))) return create(this);
      return stockModel.call(this, builder);
    };
    Stock.prototype.setupAmbientOcclusion = function (builder) {
      const r = builder.renderer;
      if (libraries.has(r.library) && r.engineGI?.perPixel) return setupEngineAO(builder);
      return stockAO.call(this, builder);
    };
  }
  // Keep Three's light registrations and exact class identities (required for clustering).
  // A project shadow node owns the result even on a renderer with ray shadows.
  for (const LightNode of [DirectionalLightNode, PointLightNode, SpotLightNode]) {
    const mapShadow = LightNode.prototype.setupShadow;
    LightNode.prototype.setupShadow = function (builder) {
      if (!libraries.has(builder.renderer.library) || !builder.renderer.raytracing?.shadows || hasCustomShadow(this.light))
        return mapShadow.call(this, builder);
      setupRayShadow(this, builder, LightNode === DirectionalLightNode
        ? () => rtShadow(positionWorld, lightPosition(this.light).sub(lightTargetPosition(this.light)).normalize())
        : () => rtSegmentShadow(positionWorld, lightPosition(this.light)));
    };
  }
}
