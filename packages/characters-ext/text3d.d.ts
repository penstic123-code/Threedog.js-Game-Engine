import type * as THREE from 'three/webgpu';
import type { Vec3Input } from './vrm.d.ts';

export interface Text3DOptions {
  name?: string;
  fontSize?: number;
  fontFamily?: string;
  fontWeight?: string | number;
  color?: string;
  outlineColor?: string;
  outlineWidth?: number;
  backgroundColor?: string | null;
  borderRadius?: number;
  padding?: number;
  maxWidth?: number;
  lineHeight?: number;
  align?: 'left' | 'center' | 'right';
  dpr?: number;
  dpi?: number;
  scale?: number;
  opacity?: number;
  billboard?: boolean;
  depthTest?: boolean;
  depthWrite?: boolean;
  alphaTest?: number;
  side?: THREE.Side;
  renderOrder?: number;
  frustumCulled?: boolean;
  position?: Vec3Input;
}

export interface Text3DHandle {
  readonly mesh: THREE.Mesh;
  readonly texture: THREE.Texture;
  readonly text: string;
  readonly disposed: boolean;
  setText(nextText: string): void;
  setColor(color: string): void;
  setScale(scale: number): void;
  setOpacity(alpha: number): void;
  setBillboard(on: boolean): void;
  update(camera?: THREE.Camera | null): void;
  attachToEngine(engine: any, opts?: { parent?: THREE.Object3D } | null): { remove(): void };
  remove(): void;
  dispose(): void;
}

export interface FloatingTextPoolOptions extends Text3DOptions {
  poolSize?: number;
  duration?: number;
  riseSpeed?: number;
  fadeStart?: number;
  parent?: THREE.Object3D;
  updateMode?: 'render' | 'frame';
}

export interface FloatingTextSpawnOptions {
  color?: string;
  scale?: number;
  duration?: number;
  riseSpeed?: number;
  fadeStart?: number;
}

export interface FloatingTextSlotHandle {
  readonly index: number;
  readonly mesh: THREE.Mesh;
  stop(): void;
}

export interface FloatingTextPoolHandle {
  readonly group: THREE.Group;
  readonly poolSize: number;
  readonly disposed: boolean;
  spawn(text: string, position: Vec3Input, opts?: FloatingTextSpawnOptions | null): FloatingTextSlotHandle | null;
  update(dt: number, camera?: THREE.Camera | null): void;
  activeCount(): number;
  clear(): void;
  attachToEngine(engine: any, opts?: { parent?: THREE.Object3D; updateMode?: 'render' | 'frame' } | null): { remove(): void };
  remove(): void;
  dispose(): void;
}

export interface SpatialPanelButtonConfig {
  id?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  label?: string;
  color?: string;
  hoverColor?: string;
  textColor?: string;
  disabled?: boolean;
  onClick?: (button: SpatialPanelButton, info: { uv: { x: number; y: number } | [number, number]; hit?: THREE.Intersection }) => void;
}

export interface SpatialPanelButton {
  id: string;
  label: string;
  color: string;
  hoverColor: string;
  textColor: string;
  disabled: boolean;
  onClick: ((button: SpatialPanelButton, info: any) => void) | null;
  nx: number;
  ny: number;
  nw: number;
  nh: number;
}

export interface SpatialPanelOptions {
  name?: string;
  width?: number;
  height?: number;
  pixelWidth?: number;
  pixelHeight?: number;
  title?: string;
  titleColor?: string;
  backgroundColor?: string;
  borderColor?: string;
  borderWidth?: number;
  borderRadius?: number;
  fontFamily?: string;
  opacity?: number;
  depthTest?: boolean;
  depthWrite?: boolean;
  alphaTest?: number;
  side?: THREE.Side;
  position?: Vec3Input;
  buttons?: SpatialPanelButtonConfig[];
}

export interface SpatialPanelPickResult {
  hit: THREE.Intersection;
  uv: THREE.Vector2;
  button: SpatialPanelButton | null;
}

export interface SpatialPanelAttachHandle {
  pickScreen(ndcX: number, ndcY: number, opts?: { click?: boolean } | null): SpatialPanelPickResult | null;
  remove(): void;
}

export interface SpatialPanelHandle {
  readonly mesh: THREE.Mesh;
  readonly texture: THREE.Texture;
  readonly buttons: SpatialPanelButton[];
  readonly width: number;
  readonly height: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly disposed: boolean;
  hitTestUv(uv: { x: number; y: number } | [number, number] | null | undefined): SpatialPanelButton | null;
  clickAtUv(uv: { x: number; y: number } | [number, number] | null | undefined): SpatialPanelButton | null;
  pick(raycaster: THREE.Raycaster, opts?: { click?: boolean } | null): SpatialPanelPickResult | null;
  pick(origin: Vec3Input, dir: Vec3Input, opts?: { click?: boolean } | null): SpatialPanelPickResult | null;
  setButtonLabel(id: string, label: string): boolean;
  setTitle(title: string): void;
  setHovered(id: string | null): void;
  redraw(): void;
  attachToEngine(engine: any, opts?: { parent?: THREE.Object3D; registerRay?: boolean; occluder?: boolean } | null): SpatialPanelAttachHandle;
  remove(): void;
  dispose(): void;
}

export declare function createText3D(text: string, opts?: Text3DOptions | null): Text3DHandle;
export declare function createFloatingTextPool(engine?: any, opts?: FloatingTextPoolOptions | null): FloatingTextPoolHandle;
export declare function createSpatialPanel(opts?: SpatialPanelOptions | null): SpatialPanelHandle;
