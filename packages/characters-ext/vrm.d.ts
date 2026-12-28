import type * as THREE from 'three/webgpu';
import type { GLTF, GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { VRM, VRMExpressionManager, VRMHumanoid, VRMLookAt, VRMSpringBoneManager } from '@pixiv/three-vrm';

export type Vec3Input = THREE.Vector3 | [number, number, number] | { x: number; y: number; z: number };

export interface VrmNodeMaterialReport {
  ok: boolean;
  totalMaterials: number;
  mtoonNodeCount: number;
  legacyMToonCount: number;
  shaderMaterialCount: number;
  issues: string[];
}

export interface VrmLoaderOptions {
  manager?: THREE.LoadingManager;
  crossOrigin?: string;
  resourcePath?: string;
  renderOrderOffset?: number;
  autoUpdateHumanBones?: boolean;
  migrateV0Surprised?: boolean;
  helperRoot?: THREE.Object3D;
}

export interface VrmAttachOptions {
  parent?: THREE.Object3D;
  position?: Vec3Input;
  lookAt?: THREE.Object3D | Vec3Input | null;
  animation?: Record<string, any>;
  updateMode?: 'fixed' | 'frame' | 'render';
}

export interface LoadVrmOptions extends VrmLoaderOptions, VrmAttachOptions {
  loader?: GLTFLoader;
  engine?: any;
  ground?: boolean;
  rotateVRM0?: boolean;
  castShadow?: boolean;
  receiveShadow?: boolean;
  strictNodeMaterials?: boolean;
  onProgress?: (event: ProgressEvent) => void;
}

export interface VrmHandle {
  readonly vrm: VRM;
  readonly gltf: GLTF;
  readonly scene: THREE.Group;
  readonly animations: THREE.AnimationClip[];
  readonly expressions: VRMExpressionManager | null;
  readonly springBone: VRMSpringBoneManager | null;
  readonly lookAt: VRMLookAt | null;
  readonly humanoid: VRMHumanoid | null;
  readonly animator: any | null;
  readonly disposed: boolean;
  setExpression(name: string, weight: number): boolean;
  getExpression(name: string): number;
  expressionNames(): string[];
  lookAtTarget(target: THREE.Object3D | Vec3Input | null): void;
  bindAnimator(engine: any, animConfig?: Record<string, any>): any;
  update(dt: number): void;
  attachToEngine(engine: any, opts?: VrmAttachOptions | null): { remove(): void };
  remove(): void;
  dispose(): void;
}

export declare function verifyVrmNodeMaterials(vrmOrScene: VRM | VrmHandle | THREE.Object3D | null | undefined): VrmNodeMaterialReport;
export declare function createVrmLoader(opts?: VrmLoaderOptions | null): GLTFLoader;
export declare function loadVrm(source: string | ArrayBuffer | ArrayBufferView, opts?: LoadVrmOptions | null): Promise<VrmHandle>;
