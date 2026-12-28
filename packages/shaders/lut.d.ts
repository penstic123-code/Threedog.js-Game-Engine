// Type declarations for '@threedog/shaders/lut'.
import type { Data3DTexture } from 'three/webgpu';

export interface ParsedCubeLut {
  readonly title: string;
  readonly size: number;
  readonly domainMin: readonly [number, number, number];
  readonly domainMax: readonly [number, number, number];
  readonly data: Float32Array;
}

export interface Lut3DTextureOptions {
  filter?: 'linear' | 'nearest';
}

export function parseCubeLut(text: string): ParsedCubeLut;
export function createLut3DTexture(
  parsed: ParsedCubeLut | string,
  opts?: Lut3DTextureOptions,
): Data3DTexture;
export function lut3d(colorNode: any, lutTexture: Data3DTexture, intensity?: any): any;
