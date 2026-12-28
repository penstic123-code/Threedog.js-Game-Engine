// Type declarations for '@threedog/shaders/textures'.
import type {
  ColorRepresentation,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  Side,
} from 'three/webgpu';

export interface ProceduralTextureFn {
  (params?: Record<string, any>): any;
  readonly defaults?: Record<string, any>;
  readonly normal?: (params?: Record<string, any>) => any;
  readonly roughness?: (params?: Record<string, any>) => any;
  readonly opacity?: (params?: Record<string, any>) => any;
}

export type ProceduralTextureKind = 'all' | 'color' | 'normal' | 'position';

export interface ProceduralMaterialOptions {
  params?: Record<string, any>;
  type?: 'standard' | 'basic';
  unlit?: boolean;
  baseColor?: ColorRepresentation;
  roughness?: number;
  metalness?: number;
  side?: Side;
  transparent?: boolean;
  depthWrite?: boolean;
  wireframe?: boolean;
  useNormal?: boolean;
  useRoughness?: boolean;
  useOpacity?: boolean;
  /** Enable automatic pure-TSL micro-normal (`bumpScale: 0.35`) and luminance roughness (`roughnessRange: [0.55, 0.92]`) when the texture has no built-in normal/roughness channel. */
  pbr?: boolean;
  /** Pure-TSL screen-space luminance bump strength (`bumpMap`) when no explicit `fn.normal` is bound. */
  bumpScale?: number;
  /** Pure-TSL `[min, max]` roughness range mapped from texture luminance when no explicit `fn.roughness` is bound. */
  roughnessRange?: [number, number];
  material?: Record<string, any>;
  [param: string]: any;
}

export const tslTextures: Readonly<Record<string, ProceduralTextureFn>>;
export const tslTextureHelpers: Readonly<Record<string, (...args: any[]) => any>>;

export function listProceduralTextures(kind?: ProceduralTextureKind): string[];

export function createProceduralMaterial(
  textureFn: ProceduralTextureFn | string,
  opts?: ProceduralMaterialOptions & { unlit: true },
): MeshBasicNodeMaterial;
export function createProceduralMaterial(
  textureFn: ProceduralTextureFn | string,
  opts?: ProceduralMaterialOptions & { type: 'basic' },
): MeshBasicNodeMaterial;
export function createProceduralMaterial(
  textureFn: ProceduralTextureFn | string,
  opts?: ProceduralMaterialOptions,
): MeshStandardNodeMaterial | MeshBasicNodeMaterial;
