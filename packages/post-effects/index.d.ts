// Types of @threedog/post-effects for code that imports it from the published package
// (TypeScript does not read JS inside node_modules, so without this the import would be untyped).
import type { PostEffect, ColorLike } from 'threedog';
import type { Data3DTexture } from 'three';
import type Node from 'three/src/nodes/core/Node.js';

// These factories install a color node. Only outline may request a normal buffer.
// Limit its context to what the implementation reads on either host.
type Context = Parameters<NonNullable<PostEffect['node']>>[1];
type ColorEffect<S extends 'hdr' | 'ldr', K extends keyof Context = never, Extra = unknown> =
  Omit<PostEffect, 'slot' | 'node' | 'needsBuffers'> & {
    slot: S;
    node: (color: Node<'vec4'>, ctx: Pick<Context, 'tsl' | 'p' | K> & Extra) => Node<'vec4'>;
  };
type OutlineEffect = ColorEffect<'hdr', 'display' | 'scenePass' | 'camera' | 'scene' | 'params' | 'time' | 'borrowRenderer',
  { buffer(name: 'normal'): import('three/webgpu').TextureNode }> & {
    needsBuffers(params: Context['params']): ['normal'] | undefined;
  };

/** Color grading (ldr, fused): contrast / saturation 1 = unchanged, temperature -1 cool .. 1 warm, optional 3D LUT (e.g. LUTCubeLoader's texture3D). On when added (enabled: false adds it off) */
export function lut(o?: { lut?: Data3DTexture | null; amount?: number; contrast?: number; saturation?: number; temperature?: number; enabled?: boolean; order?: number }): ColorEffect<'ldr', 'params'>;
/** A 3D LUT that snaps every color to the nearest of `colors` (display sRGB, nearest filter), for lut({ lut }). colors: at least 2; size: cells per side (default 32). */
export function paletteLut(colors: ColorLike[], size?: number): Data3DTexture;
/** Film grain (ldr, fused); size in device pixels, animated = new noise 24 times a second. On when added (enabled: false adds it off) */
export function grain(o?: { amount?: number; size?: number; animated?: boolean; enabled?: boolean; order?: number }): ColorEffect<'ldr', 'time'>;
/** Darker corners (ldr, fused); start: 0 center .. 1 corner. On when added (enabled: false adds it off) */
export function vignette(o?: { strength?: number; start?: number; enabled?: boolean; order?: number }): ColorEffect<'ldr'>;
/** Depth of field (hdr, heavy on weak devices, reads scene depth; passes it on, so it can be on with outline when its order is lower, lines then stay sharp); meters / device pixels. On when added (enabled: false adds it off) */
export function dof(o?: { focus?: number; range?: number; falloff?: number; maxBlur?: number; enabled?: boolean; order?: number }): ColorEffect<'hdr', 'display' | 'scenePass' | 'camera'>;

/** Bloom (glow around bright pixels; hdr, heavy on weak devices). On when added (enabled: false adds it off) */
export function bloom(o?: { strength?: number; radius?: number; threshold?: number; enabled?: boolean; order?: number }): ColorEffect<'hdr', 'display'>;
/** Outline (hdr, reads scene depth). On when added (enabled: false adds it off). mode 'depth' (default) = silhouettes, 'normal' = creases (an extra scene render on WebGL; MRT on WebGPU), 'both'; fadeNear / fadeFar = distance fade range in meters (default 40..90% of camera.far); wobble = line jitter in pixels; offLayer = rigid objects with that three.js layer enabled get no lines (use OUTLINE_OFF_LAYER) */
export function outline(o?: { color?: ColorLike; thickness?: number; strength?: number; mode?: 'depth' | 'normal' | 'both'; fadeWithDistance?: boolean; fadeNear?: number; fadeFar?: number; wobble?: number; offLayer?: number | null; enabled?: boolean; order?: number }): OutlineEffect;
/** Layer number (29) for outline({ offLayer }): mesh.layers.enable(OUTLINE_OFF_LAYER) exempts that object from the lines */
export const OUTLINE_OFF_LAYER: number;

/** Opaque metallic reflections through Three SSRNode and history reprojection. Adds one guide pass. Low tier reduces resolution and quality. setup receives the SSRNode. @experimental */
export function reflections(o?: { intensity?: number; maxDistance?: number; thickness?: number; quality?: number; resolutionScale?: number; blurQuality?: number; binaryRefine?: boolean; setup?: (ssr: any) => void; enabled?: boolean; order?: number; name?: string }): PostEffect;
/** Temporal antialiasing (three's TRAANode; last in hdr): clears the dots of stochastic effects before it and replaces MSAA while on. WebGPURenderer only @experimental */
export function temporalAA(o?: { enabled?: boolean; order?: number; name?: string }): PostEffect;
/** Optional velocity-based motion blur (three's MotionBlur node; hdr): disabled by default so it allocates no velocity buffer until enabled. WebGPURenderer only @experimental */
export function motionBlur(o?: { intensity?: number; samples?: number; maxBlur?: number; enabled?: boolean; order?: number; name?: string }): PostEffect;
