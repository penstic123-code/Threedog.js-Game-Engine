import type { Object3D } from 'three';

export interface LayoutSite {
  id: string;
  layer: string;
  /** Horizontal center. Y is the bottom of the footprint for ground contact. */
  position: readonly [number, number, number] | { x: number; z: number; y?: number } | Object3D;
  /** Size and radius are mutually exclusive. Omit both for a point. */
  size?: readonly [number, number] | readonly [number, number, number];
  radius?: number;
  /** Radians about +Y. */
  yaw?: number;
}

export interface LayoutRoad {
  id: string;
  /** Defaults to road. */
  layer?: string;
  a: readonly [number, number];
  b: readonly [number, number];
  width: number;
  sidewalkWidth?: number;
  /** Give both endpoint IDs for route checks. */
  from?: string;
  to?: string;
}

export interface LayoutRule {
  /** The entire footprint must be inside one footprint from these layers. */
  inside?: readonly string[];
  /** Contact counts as overlap. Gap is extra edge-to-edge clearance. */
  avoid?: readonly string[];
  gap?: number;
  /** Count other footprints within this edge distance. Minimum defaults to 1, maximum is unlimited. */
  near?: readonly { layer: string; within: number; min?: number; max?: number }[];
  /** Maximum sampled slope angle in degrees, 0..90. */
  maxSlope?: number;
  /** Maximum absolute distance from the base Y to sampled ground. */
  groundTolerance?: number;
}

export interface LayoutRoute {
  id: string;
  from: string;
  to: string;
  /** Blocking site layers. Follows road centerlines, two-way, using the actor radius. */
  avoid?: readonly string[];
  radius?: number;
}

export interface LayoutInput {
  sites?: readonly LayoutSite[];
  /** Accepts generateRoadNetwork().edges directly. */
  roads?: readonly LayoutRoad[];
  rules?: Record<string, LayoutRule>;
  routes?: readonly LayoutRoute[];
  height?: (x: number, z: number) => number;
}

export type LayoutIssue =
  | { code: 'overlap' | 'clearance'; id: string; other: string; value: number; limit: number }
  | { code: 'outside'; id: string; layers: string[] }
  | { code: 'density'; id: string; layer: string; count: number; within: number; min: number; max: number }
  | { code: 'floating' | 'buried' | 'slope'; id: string; value: number; limit: number }
  | { code: 'unreachable'; id: string; from: string; to: string };

export interface LayoutReport {
  ok: boolean;
  issues: LayoutIssue[];
  /** via gives one connecting edge sequence. blocked lists all impassable roads for this agent profile. */
  routes: { id: string; reachable: boolean; via: string[]; blocked: { road: string; by: string[]; tooNarrow?: boolean }[] }[];
  /** Same framing across layer filters. Colors use #rrggbb. Positive Z points down. */
  svg(options?: { width?: number; height?: number; layers?: readonly string[]; labels?: boolean; colors?: Record<string, string> }): string;
}

/**
 * Inspect a snapshot of XZ zoning, setbacks, sampled terrain and road connectivity.
 * Re-run after a placement or terrain edit. Use live navigation for unrestricted movement.
 * @example inspectLayout({ sites, roads: town.edges, rules: { field: { avoid: ['road'], gap: 1 } } })
 */
export function inspectLayout(input: LayoutInput): LayoutReport;
