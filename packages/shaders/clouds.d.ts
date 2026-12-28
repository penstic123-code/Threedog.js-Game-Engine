// Type declarations for '@threedog/shaders/clouds'.
import type { Engine } from 'threedog';

export interface VolumetricCloudsOptions {
  ctx?: Record<string, any>;
  steps?: number;
  dir?: any;
  sunDir?: any;
  weatherCloud?: any;
  phase?: any;
  lit?: any;
  shade?: any;
  night?: any;
  altitude?: any;
  thickness?: any;
  cloudTop?: any;
  scale?: any;
  coverage?: any;
  density?: any;
  absorption?: any;
  silverLining?: any;
  opacity?: any;
}

export interface BeerCloudShadowOptions {
  shadowSteps?: number;
  sunDir?: any;
  weatherCloud?: any;
  phase?: any;
  altitude?: any;
  thickness?: any;
  cloudTop?: any;
  scale?: any;
  coverage?: any;
  density?: any;
  shadowStrength?: any;
  shadowDensity?: any;
}

export interface AttachVolumetricCloudsOptions {
  steps?: number;
  shadowSteps?: number;
  altitude?: number;
  thickness?: number;
  scale?: number;
  coverage?: number;
  density?: number;
  absorption?: number;
  silverLining?: number;
  opacity?: number;
  shadowStrength?: number;
  shadowDensity?: number;
}

export interface VolumetricCloudsHandle {
  readonly uniforms: Readonly<Record<string, { value: any }>>;
  readonly shadowNode: any;
  shadowAt(worldPos?: any): any;
  remove(): void;
  dispose(): void;
}

export function volumetricCloudsNode(opts?: VolumetricCloudsOptions): any;
export function beerCloudShadowNode(worldPos?: any, opts?: BeerCloudShadowOptions): any;
export function attachVolumetricClouds(
  engine: Engine,
  opts?: AttachVolumetricCloudsOptions,
): VolumetricCloudsHandle;
