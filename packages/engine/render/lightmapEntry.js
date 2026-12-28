// engine.gfx.lightmap, the part every game carries: the handle with load() and the automatic read at start. The mounting code itself (render/lightmap.js and what it
// reads: lightmapFormat, lightmapSign, lightmapComposite) is a lazy chunk fetched by the first load, so a game with no bake never downloads it.
import { LIGHTMAP_BAKED } from '../core/base/validate.js';

/** The scene a bake writes when none is named (public/light/<scene>/) and the directory the engine mounts by itself: light/main/, what public/light/main/ is served as */
export const DEFAULT_SCENE = 'main', DEFAULT_DIR = `light/${DEFAULT_SCENE}/`;
const lib = () => import('./lightmap.js');

/**
 * engine.gfx.lightmap: `load(dir)` mounts a directory baked by `threedog bake lightmap` and returns its handle (`remove()` takes it off; `ready` resolves when its pages
 * are in). Without a call the engine reads `light/main/` (createEngine({ lightmap }) names another directory, false turns it off) before the first draw, when that directory exists.
 * Call load after the level is built and before the first frame, so batching groups the final geometry once.
 * @param {any} e the engine
 */
export function createLightmap(e) {
  let called = false;   // set at the call, so a load still in flight also keeps the automatic read away
  /** The precision point 'gfx.lightmap' (pool texels and slots, LIGHTMAP_LEVELS), defined at the first load: a game without a bake has no such setting. It has no switch of its own:
   *  createEngine({ lightmap: false }) and handle.remove() are the off. It stays for the engine's life, as a directory loaded again reads the same setting @type {any} */
  let level = null;
  const levelPoint = () => (level ??= e.mod.define('gfx.lightmap', { levels: ['low', 'high'], switch: null }));
  // Reserve ownership before the lazy import. Reads can finish in either order.
  let generation = 0;
  const mount = async (dir, opts) => {
    const id = ++generation;
    const assertCurrent = () => {
      if (e.phase === 'disposed' || id !== generation) throw new DOMException('Lightmap load cancelled', 'AbortError');
    };
    try {
      const module = await lib();
      assertCurrent();
      return await module.load(e, dir, opts, levelPoint(), assertCurrent);
    } catch (err) {
      assertCurrent();   // a rejected read can also arrive after another load or disposal
      throw err;
    }
  };
  return {
    /** @param {string} dir directory with manifest.json @param {{ owner?: string, slots?: number }} [opts] @returns {Promise<import('../types/core').Lightmap>} */
    load: (dir, opts) => { called = true; return mount(dir, opts); },
    /** @internal start(): read the directory createEngine({ lightmap }) names. Left alone when the game already called load (its set is the game's choice); the default
     * directory is read only when its manifest is there, so a game without a bake asks for nothing. One question, two ways to answer it: in the browser the build looked
     * (THREEDOG_LIGHTMAP, set by gameConfig from public/light/main/manifest.json), where the host can see the game's files it looks itself (host.hasFile, native) */
    async _auto() {
      const want = e._createParams.lightmap;
      if (want === false || called) return;
      // the build answers in the browser (vite sets THREEDOG_LIGHTMAP); with no build flag (native) the host looks for the folder
      if (want === undefined && !(LIGHTMAP_BAKED ?? e.host.hasFile?.(DEFAULT_DIR + 'manifest.json'))) return;
      try { await mount(want ?? DEFAULT_DIR, undefined); }
      catch (err) {
        // An explicit load takes precedence over the automatic directory during startup.
        if (!called || e.phase === 'disposed' || /** @type {any} */ (err)?.name !== 'AbortError') throw err;
      }
    },
  };
}
