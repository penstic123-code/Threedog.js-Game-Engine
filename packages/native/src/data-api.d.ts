export type ColumnTarget = 'auto' | 'js' | 'native' | 'gpu';
export interface DataWorld {
  readonly capacity: number;
  readonly count: number;
  readonly highWater: number;
  readonly evaluating: boolean;
  readonly columns: Record<string, Record<string, Float32Array | Float64Array | Int32Array | Uint32Array | Uint8Array>>;
  define: { component(name: string, fields: Record<string, string>): unknown };
  spawn(values: Record<string, Record<string, number>>): number;
  despawn(id: number): void;
  system(name: string, options: { reads?: string[]; writes?: string[]; rows?: boolean; target?: ColumnTarget; [key: string]: unknown }, fn: (...args: any[]) => void): { name: string; ready: Promise<void>; params: Record<string, number>; remove(): void };
  step(dt: number): void | Promise<void>;
  sync(...components: string[]): Promise<void>;
  hasGpuColumns(): boolean;
  snapshot(): object;
  restore(state: object, options?: { strict?: boolean }): void;
  reset(): void;
  describe(): { entities: number; [key: string]: unknown };
  dispose(): void;
}
