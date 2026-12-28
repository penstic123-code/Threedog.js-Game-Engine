// import this first: it installs the synchronous resolve hook of three-src-hooks.mjs, then Node polyfills for GLTFLoader.
// Synchronous registerHooks({ resolve }) runs on the main thread with zero worker-thread IPC overhead, covers createRequire(),
// and avoids Node 22's mid-process load-hook module-status bug (virtual:threedog-gen lazily registers its load hook on demand).
import { registerHooks } from 'node:module';
import { resolveSync } from './three-src-hooks.mjs';
registerHooks({ resolve: resolveSync });
const { installNodePolyfills } = await import('./nodePolyfills.js');
installNodePolyfills();
// The replay child's entry and its dynamic imports must be observed before evaluation.
if (process.env.THREEDOG_OBSERVE_REVISION && process.argv[1]) {
  const { trackSources } = await import('./control/devSources.js');
  trackSources(process.argv[1]);
}
