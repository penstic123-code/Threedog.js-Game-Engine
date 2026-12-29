// threedog/tsl: the engine's shader functions as TSL Fn for NodeMaterials (WebGPURenderer). The engine's own effects read the same
// uniforms, so a value tuned on engine.gfx.uniforms moves them and your node materials alike (engine.gfx.uniforms.uWind is itself a TSL node).
// Each Fn reads the engine uniforms of the engine that owns the renderer compiling it (fails with [tsl-misuse] when there is none).

/** A TSL node (three/tsl); kept loose so this file does not pin three's own node typings */
type Node = any;

/**
 * vec3 threedogWind(vec3 position, vec3 origin, float amplitude): object-space sway offset, higher vertices sway more.
 * position: object space before the instance transform (positionGeometry); origin: the object's world origin (objectOrigin());
 * amplitude: metres per metre of height. Reads uWindPhase (advanced from uTime, uWind, uWindFreq), uWind.
 * Optional geometry attribute windWeight replaces local Y with effective bend length in local units.
 * Set one float per vertex before first draw (e.g. y - rootY for merged grass, 0 at a flagpole).
 * Nonpositive values stay pinned. The same attribute works with applyEffects(mat, { wind: amplitude }).
 * @example
 * mat.positionNode = positionLocal.add(wind(positionGeometry, objectOrigin(), float(0.3)));   // plain Mesh (InstancedMesh: wrap the offset in instanceOffset())
 * @experimental
 */
export function wind(position: Node, origin: Node, amplitude: Node | number): Node;
/**
 * float threedogCloudShadow(vec3 worldPos): light factor 0-1 under the drifting clouds (1 = no shadow). Reads uCloudShadowPhase, uWeatherCloud, uCloudShadow*.
 * @example
 * mat.colorNode = color(0x88aa66).mul(cloudShadow(positionWorld));
 * @experimental
 */
export function cloudShadow(worldPos: Node): Node;
/**
 * vec3 threedogSeason(vec3 color, int kind): kind 0 foliage, 1 ground; tints by uFoliageTint / uGroundTint (mix mode when uFoliageMix / uGroundMix > 0).
 * A vec4 color is read as its rgb.
 * @example
 * mat.colorNode = season(texture(map), 0);
 * @experimental
 */
export function season(color: Node, kind: Node | 0 | 1): Node;
/**
 * World position of the drawn object's origin (an InstancedMesh: of each instance), vec3. Works for any Mesh / InstancedMesh sharing the material;
 * BatchedMesh throws [tsl-misuse].
 * @experimental
 */
export function objectOrigin(): Node;
/**
 * An object-space offset carried through the drawn instance's rotation and scale (a plain Mesh: the offset as it is). A positionNode runs after the instance transform, so an
 * offset meant for before it, like wind()'s, goes through this. BatchedMesh throws [tsl-misuse].
 * @example
 * mat.positionNode = positionLocal.add(instanceOffset(wind(positionGeometry, objectOrigin(), float(0.3))));
 * @experimental
 */
export function instanceOffset(offset: Node): Node;
/**
 * vec4 threedogDetailNoise(vec2 p, int kind, float octaves): kind 0 grain, 1 paper, 2 stroke, 3 dabs; returns (gray rgb, height 0-1).
 * No uniforms: p is any 2D pattern position you choose (world xz times a scale, a uv...). octaves: up to 4 (dabs: 3).
 * @example
 * mat.colorNode = color(0xb09070).mul(detailNoise(positionWorld.xz.mul(4), 1, 2).rgb.mul(2));
 * @experimental
 */
export function detailNoise(p: Node, kind: Node | 0 | 1 | 2 | 3, octaves: Node | number): Node;
/**
 * vec3 threedogDetailBump(vec3 surfPos, vec3 surfNorm, float h, float k, float faceDir): screen-space bump from a height h, strength k.
 * View space; the result is a normal for material.normalNode.
 * @example
 * mat.normalNode = detailBump(positionView, normalView, detailNoise(positionWorld.xz.mul(4), 0, 2).a, 1, faceDirection);
 * @experimental
 */
export function detailBump(surfPos: Node, surfNorm: Node, h: Node, k: Node | number, faceDir: Node | number): Node;
/**
 * 1-line Mikkelsen screen-space derivative bump for any procedural scalar height/noise/luminance node.
 * Returns a view-space normal ready to assign directly to `material.normalNode`.
 * @example mat.normalNode = bumpNormal(luminance(colorNode), 0.4);
 * @experimental
 */
export function bumpNormal(heightNode: Node, strength?: Node | number, normalNode?: Node): Node;
/** Reversed-depth-safe linear depth [0, 1] (near to far) of the opaque scene behind this pixel @experimental */
export const sceneLinearDepth: Node;
/** Reversed-depth-safe distance in meters between this transparent surface and the opaque background behind it, clamped to `[0, maxDistance]` @experimental */
export function sceneDepthGap(maxDistance?: Node | number): Node;
/** Screen-space background refraction via `viewportSharedTexture` with foreground depth-bleed rejection @experimental */
export function screenRefract(offsetOrNormalView: Node, strength?: Node | number): Node;
/**
 * vec3 threedogWrapDiffuse(float nl, float wrap, vec3 lightColor, float shadow, vec3 albedo): the half-lambert light beyond plain Lambert,
 * to add to directDiffuse. nl = dot(normal, sunDir). Call it from your LightingModel's direct() (lightColor there already carries the shadow: pass shadow 1).
 * @experimental
 */
export function wrapDiffuse(nl: Node, wrap: Node | number, lightColor: Node, shadow: Node | number, albedo: Node): Node;
/**
 * vec3 threedogShadowTint(vec3 ambient, vec3 tint, float strength, float soft, float nl, float shadow): the ambient with the shaded side's hue moved
 * toward tint (brightness kept). shadow: 1 lit / 0 shadowed (the sun's lightNode.shadowNode); soft: terminator width in n.l.
 * @experimental
 */
export function shadowTint(ambient: Node, tint: Node, strength: Node | number, soft: Node | number, nl: Node, shadow: Node | number): Node;
/**
 * vec3 threedogRim(vec3 normal, vec3 viewDir, vec3 color, float strength, float power, float shadowSide, float nl): edge light to add
 * (viewDir from the surface to the eye, e.g. normalView and positionViewDirection); shadowSide 1 = only on the side facing away from the sun.
 * @experimental
 */
export function rim(normal: Node, viewDir: Node, color: Node, strength: Node | number, power: Node | number, shadowSide: Node | number, nl: Node): Node;
/**
 * vec3 threedogTranslucency(vec3 normal, vec3 viewDir, vec3 sunDir, vec3 lightColor, float shadow, vec3 albedo, vec3 tint, float strength, float power):
 * forward-scattered sun transmission when looking toward the sun through leaves or translucent surfaces (viewDir from the surface to the eye).
 * Call it from your LightingModel's direct() (lightColor there already carries the shadow: pass shadow 1).
 * @experimental
 */
export function translucency(normal: Node, viewDir: Node, sunDir: Node, lightColor: Node, shadow: Node | number, albedo: Node, tint: Node, strength: Node | number, power: Node | number): Node;
/**
 * A shadow filter for a DirectionalLight whose edge softens with the distance from caster to receiver (PCSS). The game assigns it before the first frame; it reaches the engine's cascades too.
 * lightSize: edge width per world unit of that distance; samples: filter taps; maxDistance: where the edge stops growing. A spot or point light throws by name.
 * @example
 * sun.shadow.filterNode = pcss({ lightSize: 0.04, samples: 16 });
 * @experimental
 */
export function pcss(o?: { lightSize?: number; samples?: number; maxDistance?: number }): any;

/**
 * float threedogWaterWave(vec3 p, float t): the built-in wave sum (height before waveHeight). p = world position * waveScale, t = time * waveSpeed.
 * @example
 * const h = waterWave(modelWorldMatrix.mul(vec4(positionGeometry, 1)).xyz, engine.gfx.uniforms.uWavePhase).toVarying();
 * mat.positionNode = positionLocal.add(vec3(0, h, 0));
 * @experimental
 */
export function waterWave(p: Node, t: Node | number): Node;
/** Concentric expanding wave-packet sum over the water ripple slots (0 when count <= 0.5) @experimental */
export function waterRipple(xz: Node, count: Node | number, slots: Node[]): Node;
/**
 * The built-in water surface as TSL: returns a function with the signature (base, wave, facing, worldPos, time) -> vec4 (rgb, opacity).
 * Only the parts given exist (depth: shallow / deep by viewing angle, wave height, or a normalized scene depthFactor; foam on crests); values are numbers / colors or nodes.
 * wave is waterWave's height, facing = 1 looking straight down.
 * @experimental
 */
export function waterSurface(spec?: { depth?: { shallow?: any, deep?: any, curve?: any, by?: 'view' | 'wave' | 'scene', depthFactor?: any }, foam?: { color?: any, start?: any, end?: any, opacity?: any }, waveMax?: number }):
  (base: Node, wave: Node, facing: Node, worldPos: Node, time: Node) => Node;
/** The water's fresnel blend: color mixed toward `towards` (the engine uses the fog color) by pow(1 - |viewDir . normal|, 3) * strength, view space @experimental */
export function waterFresnel(color: Node, normal: Node, viewDir: Node, strength: Node | number, towards: Node): Node;
/**
 * float threedogToonBand(float value, float steps, float softness): quantizes a 0-1 scalar into `steps` cel-shading bands.
 * softness (0-0.49) smooths transitions between steps; steps <= 1 returns 0 safely without division by zero.
 * @example
 * mat.colorNode = color(0xd07050).mul(toonBand(uv().x, 3, 0.05));
 * @experimental
 */
export function toonBand(value: Node, steps: Node | number, softness: Node | number): Node;
/**
 * float threedogOrderedDither(vec2 pixelCoord): 4x4 Bayer ordered dither offset in [-0.46875, +0.46875] with zero mean.
 * Pure arithmetic (no texture or uniform); pass screenCoordinate.xy and feed into quantizeColor().
 * @example
 * mat.colorNode = quantizeColor(vec3(uv().x), 4, orderedDither(screenCoordinate.xy));
 * @experimental
 */
export function orderedDither(pixelCoord: Node): Node;
/**
 * vec3 threedogQuantizeColor(vec3 col, float levels, float dither): quantizes each RGB channel to `levels` discrete steps in 0-1.
 * Pass 0 for crisp posterized steps or orderedDither(screenCoordinate.xy) for Bayer-dithered palette reduction.
 * @example
 * mat.colorNode = quantizeColor(color(0x90b0c8), 4, orderedDither(screenCoordinate.xy));
 * @experimental
 */
export function quantizeColor(col: Node, levels: Node | number, dither: Node | number): Node;
/**
 * vec3 threedogPaperGrain(vec3 col, vec2 p, float strength, float scale): modulates a color with procedural paper grain from detailNoise.
 * No uniforms: p is any 2D coordinate (e.g. uv() or screenUV); strength 0 returns col unchanged.
 * @example
 * mat.colorNode = paperGrain(color(0xc8b496), uv(), 0.4, 8);
 * @experimental
 */
export function paperGrain(col: Node, p: Node, strength: Node | number, scale: Node | number): Node;
/**
 * GPU frustum culling and indirect draw for an InstancedMesh (WebGPU backend only; update() throws [gpu-cull-webgpu] on WebGL2).
 * Use one non-wireframe material and static instance matrices. Change mesh.count or mesh.geometry.drawRange before update().
 * Call update(renderer) once per frame before rendering. A castShadow mesh needs `shadowLights` (the lights whose shadow passes draw it;
 * [] when none, else [gpu-cull-shadow-lights]): instances whose shadow can fall into the view are kept too, so off-screen casters still cast.
 * It replaces instanceMatrix with a GPU buffer, so a CPU Raycaster cannot pick them.
 * @experimental
 */
export function gpuCull(instancedMesh: import('three').InstancedMesh, camera: import('three').Camera, options?: {
  shadowLights?: Array<import('three').DirectionalLight | import('three').PointLight | import('three').SpotLight>;
}): {
  update(renderer: any): void;
  /** How many instances the last update() kept (a GPU read-back: for tests and tools, not every frame) */
  readVisibleCount(renderer: any): Promise<number>;
  dispose(): void;
};
