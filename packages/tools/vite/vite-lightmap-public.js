import { cpSync, existsSync, readdirSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE, within } from '../paths.mjs';

// Vite copies publicDir wholesale before emitting the bundle. Take over that
// copy only for builds with a baked lightmap. Never prune an existing output.
export default function lightmapPublic() {
  // A plugin instance can serve several concurrent environments. A watch
  // rebuild reuses its environment, but must rediscover the current manifests.
  const copies = new WeakMap();
  return {
    name: 'threedog-lightmap-public',
    apply: 'build',
    async buildStart() {
      const { publicDir, build } = this.environment.config;
      if (copies.delete(this.environment)) build.copyPublicDir = true;
      if (!build.copyPublicDir) return;
      if (!publicDir || !build.write || !existsSync(publicDir)) return;
      const filters = new Map();
      for (const entry of readdirSync(publicDir, { recursive: true, withFileTypes: true })) {
        if (entry.name !== 'manifest.json' || !entry.isFile()) continue;
        const { lightmapFiles } = await import(pathToFileURL(resolve(ENGINE, 'bin/lightmapPack.mjs')).href);
        const include = lightmapFiles(entry.parentPath);
        if (include) filters.set(entry.parentPath, include);
      }
      if (!filters.size) return;
      copies.set(this.environment, path => {
        const dir = dirname(path), name = basename(path);
        const include = filters.get(dir);
        if (include) return include(name);
        const parent = basename(dir) === 'uv1' && filters.get(dirname(dir));
        return !parent || parent('uv1/' + name);
      });
      build.copyPublicDir = false;
    },
    generateBundle(output, bundle, write) {
      const copy = copies.get(this.environment);
      if (!copy || !write) return;
      const { root, build, publicDir: source } = this.environment.config;
      const dest = resolve(root, output.dir || build.outDir);
      if (within(dest, source) || within(source, dest)) throw new Error('Lightmap build needs separate public and output directories');
      cpSync(source, dest, { recursive: true, dereference: true, filter: copy });
    },
  };
}
