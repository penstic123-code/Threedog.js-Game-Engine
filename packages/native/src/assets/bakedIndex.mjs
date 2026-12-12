// The baked-cache index, light enough for a shipped game: no bake dependencies (glTF-Transform, sharp, the BC plugin) are imported here.
// bake.mjs (dev, pack) writes <outDir>/index.json; the runtime reads it here. In a packed game the index sits in <game>/baked/ and its entries are looked up by key alone,
// because the source glb is not shipped (so there is no size / mtime to compare, and no tool versions to hash).
import { existsSync, readFileSync } from 'node:fs';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { isAbsolute, relative, resolve } from 'node:path';

const slash = p => p.split('\\').join('/');
export const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };

/** Index key of a source file: its path relative to the game folder, or the absolute path when it lies outside */
export function indexKey(file, root) {
  const r = slash(relative(resolve(root), resolve(file)));
  return r.startsWith('..') || isAbsolute(r) ? slash(resolve(file)) : r;
}

/** True when `<root>/baked/index.json` exists: the game runs as a package (no baking, sources may be missing) */
export const shippedDir = root => existsSync(resolve(root, 'baked', 'index.json')) ? resolve(root, 'baked') : null;

/**
 * The shipped baked folder for `file`, looked up by key only.
 * @returns {{ hash, dir, key, report } | null}  null: the key is not in the index (the game never baked this file)
 * @throws asset-baked-missing: the index lists it but its folder or files are gone (pack was damaged)
 */
export function lookupShipped(file, { outDir, root }) {
  const key = indexKey(file, root), e = readJson(resolve(outDir, 'index.json'), { entries: {} }).entries[key];
  if (!e) return null;
  const dir = resolve(outDir, e.hash);
  if (!existsSync(resolve(dir, 'report.json')) || !existsSync(resolve(dir, 'model.glb'))) throw codedError('asset-baked-missing', `${key} (${dir} is gone; pack the game again)`);
  return { hash: e.hash, dir, key, report: readJson(resolve(dir, 'report.json')) };
}
