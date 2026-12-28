import type * as THREE from 'three/webgpu';
import type { ArchBounds3D } from './building.js';

export type LotFacing = 'px' | 'nx' | 'pz' | 'nz';

export interface RoadNetworkOptions {
  seed?: number | string;
  width?: number;
  depth?: number;
  blockSize?: number;
  jitter?: number;
  arterialCount?: number;
  roadWidth?: number;
  sidewalkWidth?: number;
  lotMinSize?: number;
  lotMaxSize?: number;
}

export interface RoadNode {
  id: string;
  gx: number;
  gz: number;
  x: number;
  z: number;
  isArterial: boolean;
  degree: number;
}

export interface RoadEdge {
  id: string;
  from: string;
  to: string;
  a: [number, number];
  b: [number, number];
  length: number;
  width: number;
  sidewalkWidth: number;
  kind: 'arterial' | 'local';
}

export interface CityBlock {
  id: string;
  col: number;
  row: number;
  corners: Array<[number, number]>;
  min: [number, number];
  max: [number, number];
  width: number;
  depth: number;
  area: number;
}

export interface BuildableLot {
  id: string;
  blockId: string;
  x: number;
  z: number;
  width: number;
  depth: number;
  min: [number, number];
  max: [number, number];
  facing: LotFacing;
}

export interface RoadBuildMeshOptions {
  /** Borrowed by mesh name. The project owns materials and textures. */
  materials?: Partial<Record<'road-asphalt' | 'road-markings' | 'road-sidewalks' | 'road-lots', THREE.Material>>;
  asphaltColor?: THREE.ColorRepresentation;
  sidewalkColor?: THREE.ColorRepresentation;
  lotColor?: THREE.ColorRepresentation;
  markingColor?: THREE.ColorRepresentation;
  roadThickness?: number;
  sidewalkHeight?: number;
}

export interface RoadNetworkResult {
  nodes: RoadNode[];
  edges: RoadEdge[];
  blocks: CityBlock[];
  lots: BuildableLot[];
  bounds: ArchBounds3D;
  buildMesh(opts?: RoadBuildMeshOptions): THREE.Group;
}

export function generateRoadNetwork(opts?: RoadNetworkOptions): RoadNetworkResult;
