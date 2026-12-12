// The virtual module the Vite plugin makes (packages/tools/vite/vite-threedog-cache.js threedogGen): every generator kind module in picture/gen/*.js, by kind name.
// A script file (no import / export at top level), so the declaration is global; index.d.ts pulls it in with a reference.
declare module 'virtual:threedog-gen' {
  /** A generator kind module as engine.gen.add takes it (see recipes/16-world.md §7) */
  interface GenKindModule { name: string; run(ctx: any): any; cell?: number; inputs?: Record<string, string | { from: string; reach?: number; lod?: number } | { file: string } | { model: string | any[] }>; params?: Record<string, any>; show?: { distance?: number } }
  const kinds: Record<string, GenKindModule>;
  export default kinds;
}
