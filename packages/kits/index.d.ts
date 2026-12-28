// Type declarations for '@threedog/kits'.
export interface KitCatalogEntry {
  readonly entry: string;
  readonly description: string;
  readonly exports: readonly string[];
  readonly modules: readonly string[];
}

export const KIT_CATALOG: Readonly<{
  readonly rpg: KitCatalogEntry;
  readonly 'open-world': KitCatalogEntry;
  readonly photo: KitCatalogEntry;
  readonly presets: KitCatalogEntry;
}>;

export * from './rpg.js';
export * from './open-world.js';
export * from './photo.js';
export * from './presets.js';
