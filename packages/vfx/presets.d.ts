import type * as THREE from 'three/webgpu';
import type { Vec3Like } from './cloth.js';

export interface FireEffectOptions {
  position?: Vec3Like;
  scale?: number;
  intensity?: number;
  smoke?: boolean;
  autoUpdate?: boolean;
  coreColor?: number;
  outerColor?: number;
}

export interface FireEffectHandle {
  group: THREE.Group;
  update(dt: number): void;
  setIntensity(v: number): void;
  remove(): void;
  dispose(): void;
}

export interface ExplosionEffectOptions {
  position?: Vec3Like;
  scale?: number;
  seed?: number;
  streakCount?: number;
  autoUpdate?: boolean;
  color?: number;
  smokeColor?: number;
}

export interface ExplosionEffectHandle {
  group: THREE.Group;
  trigger(pos?: Vec3Like): void;
  update(dt: number): void;
  remove(): void;
  dispose(): void;
}

export interface LightningChainOptions {
  start?: Vec3Like;
  end?: Vec3Like;
  segments?: number;
  width?: number;
  jitter?: number;
  seed?: number;
  flickerRate?: number;
  color?: number;
  coreColor?: number;
  autoUpdate?: boolean;
}

export interface LightningChainHandle {
  group: THREE.Group;
  mesh: THREE.Mesh;
  setEndpoints(a?: Vec3Like, b?: Vec3Like): void;
  pulse(strength?: number): void;
  update(dt: number): void;
  remove(): void;
  dispose(): void;
}

export interface MagicCircleOptions {
  position?: Vec3Like;
  radius?: number;
  color?: number;
  accentColor?: number;
  speed?: number;
  intensity?: number;
  motes?: boolean;
  autoUpdate?: boolean;
}

export interface MagicCircleHandle {
  group: THREE.Group;
  mesh: THREE.Mesh;
  update(dt: number): void;
  setRadius(r: number): void;
  setColor(hex: number | string): void;
  setIntensity(v: number): void;
  remove(): void;
  dispose(): void;
}

export interface ShieldImpactOptions {
  position?: Vec3Like;
  radius?: number;
  color?: number;
  hitColor?: number;
  rimPower?: number;
  baseOpacity?: number;
  autoUpdate?: boolean;
}

export interface ShieldImpactHandle {
  group: THREE.Group;
  mesh: THREE.Mesh;
  triggerHit(localDir?: Vec3Like, strength?: number): void;
  update(dt: number): void;
  remove(): void;
  dispose(): void;
}

export function createFireEffect(engine: any, opts?: FireEffectOptions): FireEffectHandle;
export function createExplosionEffect(engine: any, opts?: ExplosionEffectOptions): ExplosionEffectHandle;
export function createLightningChain(engine: any, opts?: LightningChainOptions): LightningChainHandle;
export function createMagicCircle(engine: any, opts?: MagicCircleOptions): MagicCircleHandle;
export function createShieldImpact(engine: any, opts?: ShieldImpactOptions): ShieldImpactHandle;
