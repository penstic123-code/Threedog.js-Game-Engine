import type * as THREE from 'three/webgpu';

export type WfcDirection = 'px' | 'nx' | 'py' | 'ny' | 'pz' | 'nz';

export type WfcSockets =
  | [string, string, string, string, string, string]
  | Record<WfcDirection, string>;

export interface WfcTileDef {
  id: string;
  sockets: WfcSockets;
  weight?: number;
  rotations?: boolean | 'auto' | 'none' | number[];
  meta?: unknown;
}

export interface WfcState {
  index: number;
  id: string;
  rotation: number;
  weight: number;
  sockets: [string, string, string, string, string, string];
  meta: unknown;
}

export interface WfcTilesetOptions {
  compatible?: Array<[string, string]> | ((a: string, b: string, dir: number) => boolean);
}

export interface WfcTileset {
  readonly states: WfcState[];
  readonly stateCount: number;
  readonly words: number;
  readonly compat: Uint32Array;
  readonly weights: Float64Array;
  readonly weightLogWeights: Float64Array;
  socketsMatch(a: string, b: string, dir: number): boolean;
}

export interface WfcPin {
  x: number;
  y: number;
  z: number;
  id?: string;
  state?: number;
  rotation?: number;
}

export interface SolveWfc3DOptions {
  nx: number;
  ny: number;
  nz: number;
  seed?: number | string;
  maxBacktracks?: number;
  maxRetries?: number;
  boundary?: Partial<Record<WfcDirection, string | string[]>>;
  pin?: WfcPin[];
}

export interface WfcSolveResult {
  ok: boolean;
  nx: number;
  ny: number;
  nz: number;
  cells: Int32Array;
  states: WfcState[];
  backtracks: number;
  retries: number;
  reason?: string;
}

export interface WfcCellContext {
  x: number;
  y: number;
  z: number;
  index: number;
  cellSize: number;
  cellHeight: number;
}

export type WfcMeshFactory =
  | ((state: WfcState, cell: WfcCellContext) => THREE.Object3D | null | undefined)
  | Record<string, (state: WfcState, cell: WfcCellContext) => THREE.Object3D | null | undefined>;

export interface BuildWfcSceneOptions {
  cellSize?: number;
  cellHeight?: number;
  origin?: [number, number, number];
  center?: boolean;
  ground?: boolean;
}

export function createWfcTileset(tileDefs: WfcTileDef[], opts?: WfcTilesetOptions): WfcTileset;
export function solveWfc3D(tileset: WfcTileset, opts: SolveWfc3DOptions): WfcSolveResult;
export function buildWfcScene(result: WfcSolveResult, meshFactory: WfcMeshFactory, opts?: BuildWfcSceneOptions): THREE.Group;
