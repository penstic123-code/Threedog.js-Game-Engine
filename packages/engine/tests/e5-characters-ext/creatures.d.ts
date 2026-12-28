import type * as THREE from 'three/webgpu';

export type HumanoidProportions = 'heroic' | 'chibi' | 'tall';
export type QuadrupedStyle = 'wolf' | 'deer' | 'boar' | 'cat';

export interface CharacterAoOptions {
  samples?: number;
  radius?: number;
  strength?: number;
}

export interface StylizedHumanoidColors {
  skin?: THREE.ColorRepresentation;
  body?: THREE.ColorRepresentation;
  limbs?: THREE.ColorRepresentation;
  accent?: THREE.ColorRepresentation;
  hair?: THREE.ColorRepresentation;
  head?: THREE.ColorRepresentation;
  eyes?: THREE.ColorRepresentation;
}

export interface StylizedHumanoidOptions {
  proportions?: HumanoidProportions;
  height?: number;
  seed?: number;
  colors?: StylizedHumanoidColors;
  ao?: boolean | CharacterAoOptions;
}

export interface StylizedQuadrupedColors {
  body?: THREE.ColorRepresentation;
  limbs?: THREE.ColorRepresentation;
  head?: THREE.ColorRepresentation;
  accent?: THREE.ColorRepresentation;
  tail?: THREE.ColorRepresentation;
  skin?: THREE.ColorRepresentation;
}

export interface StylizedQuadrupedOptions {
  style?: QuadrupedStyle;
  length?: number;
  height?: number;
  seed?: number;
  colors?: StylizedQuadrupedColors;
  ao?: boolean | CharacterAoOptions;
}

export declare function createStylizedHumanoid(opts?: StylizedHumanoidOptions | null): THREE.Group;
export declare function createStylizedQuadruped(opts?: StylizedQuadrupedOptions | null): THREE.Group;
export declare function disposeCharacterAsset(obj: any): void;
