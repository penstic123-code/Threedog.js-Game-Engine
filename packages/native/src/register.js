// import this first: it installs the resolve hook of three-src-hooks.mjs, then Node polyfills for GLTFLoader.
// The polyfills load after register(): their own imports (threedog/grid) then resolve through the hook like the game's do, not by Node alone,
// which finds no node_modules/threedog in a packed game.
import { register } from 'node:module';
register('./three-src-hooks.mjs', import.meta.url);
const { installNodePolyfills } = await import('./nodePolyfills.js');
installNodePolyfills();
