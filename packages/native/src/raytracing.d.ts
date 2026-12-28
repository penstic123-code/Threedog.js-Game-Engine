import type { RayMaterialSyncOptions } from './index.js';
export declare function syncRayMaterial<T extends object>(mat: T, opts?: RayMaterialSyncOptions): T;
export declare function describeRayDiagnostics(backend: any): Record<string, any> | null;

