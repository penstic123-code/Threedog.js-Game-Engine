import type * as THREE from 'three/webgpu';
import type { ArchAOOptions, ArchBounds3D, ArchColliderBox } from './building.js';

export interface DungeonOptions {
  seed?: number | string;
  width?: number;
  depth?: number;
  floors?: number;
  roomCount?: number;
  minRoomSize?: number;
  maxRoomSize?: number;
  corridorWidth?: number;
  floorHeight?: number;
  loopChance?: number;
}

export interface DungeonRoom {
  id: string;
  floor: number;
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  size: [number, number, number];
  neighbors: string[];
}

export interface DungeonCorridorSegment {
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  size: [number, number, number];
}

export interface DungeonCorridor {
  id: string;
  floor: number;
  fromRoom: string;
  toRoom: string;
  segments: DungeonCorridorSegment[];
}

export interface DungeonStair {
  id: string;
  fromFloor: number;
  toFloor: number;
  fromRoom: string;
  toRoom: string;
  position: [number, number, number];
  topPosition: [number, number, number];
  width: number;
  depth: number;
  height: number;
}

export interface DungeonGraphEdge {
  from: string;
  to: string;
  floor: number;
  length: number;
  isStair?: boolean;
}

export interface DungeonBuildMeshOptions {
  /** Borrowed by mesh name. The project owns materials and textures. */
  materials?: Partial<Record<'dungeon-floors' | 'dungeon-walls' | 'dungeon-stairs' | 'dungeon-markers', THREE.Material>>;
  floorColor?: THREE.ColorRepresentation;
  wallColor?: THREE.ColorRepresentation;
  stairColor?: THREE.ColorRepresentation;
  accentColor?: THREE.ColorRepresentation;
  ao?: boolean | ArchAOOptions;
}

export interface DungeonResult {
  rooms: DungeonRoom[];
  corridors: DungeonCorridor[];
  stairs: DungeonStair[];
  edges: DungeonGraphEdge[];
  mstEdges: DungeonGraphEdge[];
  bounds: ArchBounds3D;
  spawn: [number, number, number];
  goal: [number, number, number];
  colliders: ArchColliderBox[];
  buildMesh(opts?: DungeonBuildMeshOptions): THREE.Group;
}

export function generateDungeon(opts?: DungeonOptions): DungeonResult;
