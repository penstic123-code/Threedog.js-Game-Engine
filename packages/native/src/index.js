// Register first: static imports of three from a standalone Node project can resolve a second copy.
import './register.js';
export { runGame } from './launch.js';
const [engine, scripted, three, tsl, reflection] = await Promise.all([
  import('./engine.js'), import('./scripted.js'), import('three/webgpu'), import('three/tsl'), import('./scene/reflection.js'),
]);
export const { createEngine } = engine;
export const { runFrames, untilDisposed } = scripted;
export const THREE = three;
export const TSL = tsl;
export const { setReflectionView } = reflection;
