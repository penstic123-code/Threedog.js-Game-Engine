import type * as THREE from 'three/webgpu';

export type BuildingShape = 'rect' | 'L';
export type BuildingRoofType = 'flat' | 'gable' | 'hip' | 'none';

export interface ArchAOOptions {
  samples?: number;
  radius?: number;
  strength?: number;
  bias?: number;
  occluders?: THREE.BufferGeometry[];
  seed?: number;
}

export interface ModularBuildingOptions {
  /** Borrowed by mesh name. The project owns materials and textures. */
  materials?: Partial<Record<'walls' | 'roof' | 'glass' | 'trim' | 'floors', THREE.Material>>;
  seed?: number | string;
  shape?: BuildingShape;
  width?: number;
  depth?: number;
  wingWidth?: number;
  wingDepth?: number;
  floors?: number;
  floorHeight?: number;
  wallThickness?: number;
  /** Use 'none' for a custom silhouette. No roof geometry, trim, gable or roof collider. */
  roof?: BuildingRoofType;
  interior?: boolean;
  doorWidth?: number;
  doorHeight?: number;
  windowCount?: number;
  wallColor?: THREE.ColorRepresentation;
  roofColor?: THREE.ColorRepresentation;
  trimColor?: THREE.ColorRepresentation;
  floorColor?: THREE.ColorRepresentation;
  glassColor?: THREE.ColorRepresentation;
  ao?: boolean | ArchAOOptions;
}

export interface ArchColliderBox {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  size: [number, number, number];
  kind: 'wall' | 'floor' | 'roof';
  floor?: number;
}

export interface BuildingDoorway {
  id: string;
  floor: number;
  exterior: boolean;
  position: [number, number, number];
  normal: [number, number, number];
  width: number;
  height: number;
  rooms: [string, string | null];
}

export interface BuildingRoom {
  id: string;
  floor: number;
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  size: [number, number, number];
  neighbors: string[];
  hasExteriorDoor: boolean;
  hasStairs: boolean;
}

export interface ArchBounds3D {
  min: [number, number, number];
  max: [number, number, number];
  size: [number, number, number];
}

export interface ModularBuildingResult {
  group: THREE.Group;
  colliders: ArchColliderBox[];
  doorways: BuildingDoorway[];
  rooms: BuildingRoom[];
  bounds: ArchBounds3D;
  dispose(): void;
}

export function createModularBuilding(opts?: ModularBuildingOptions): ModularBuildingResult;
