// Type declarations for '@threedog/shaders/fx'.
import type { ColorRepresentation, Texture } from 'three/webgpu';

export type TextureOrSampler = Texture | { sample(uv: any): any } | ((uv2: any) => any);

export interface DissolveResult {
  readonly color: any;
  readonly alpha: any;
  readonly edge: any;
}

export interface HologramOptions {
  scanlineDensity?: number;
  scanlineSpeed?: number;
  fresnelPower?: number;
  flickerSpeed?: number;
  flickerAmount?: number;
  opacity?: number;
  rimStrength?: number;
}

export interface ForceFieldOptions {
  scale?: number;
  fresnelPower?: number;
  pulseSpeed?: number;
  rimStrength?: number;
  patternStrength?: number;
  opacity?: number;
}

export interface CausticsOptions {
  scale?: number;
  speed?: number;
  intensity?: number;
  sharpness?: number;
}

export interface FbmNoiseOptions {
  octaves?: number;
  lacunarity?: number;
  gain?: number;
  ridged?: boolean;
}

export function voronoiNoise(p: any, jitter?: any): any;
export function voronoiCells(p: any, jitter?: any): any;
export function fbmNoise(p: any, opts?: FbmNoiseOptions): any;
export function domainWarp(p: any, amount?: any, scale?: any): any;
export function curlNoise(p: any, eps?: any): any;
export function triplanarMap(
  texOrFn: TextureOrSampler,
  worldPos?: any,
  worldNormal?: any,
  scale?: any,
  sharpness?: any,
): any;
export function triplanarNormal(
  heightOrNormalFn: TextureOrSampler,
  worldPos?: any,
  worldNormal?: any,
  scale?: any,
  sharpness?: any,
  strength?: any,
): any;
export function dissolve(
  colorNode: any,
  noiseNode: any,
  threshold?: any,
  edgeWidth?: any,
  edgeColor?: ColorRepresentation | [number, number, number] | any,
): DissolveResult;
export function hologram(
  baseColor?: ColorRepresentation | [number, number, number] | any,
  timeNode?: any,
  opts?: HologramOptions,
): any;
export function forceField(
  baseColor?: ColorRepresentation | [number, number, number] | any,
  timeNode?: any,
  opts?: ForceFieldOptions,
): any;
export function caustics(worldPos?: any, timeNode?: any, opts?: CausticsOptions): any;
export function kuwahara(
  texNode: TextureOrSampler,
  uvNode?: any,
  texelSize?: any,
  radius?: number,
): any;
