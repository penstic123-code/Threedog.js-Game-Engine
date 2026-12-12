// Virtual replacement for 'three/webgpu' and 'three' inside scoreboard native runs.
// Re-exports all of three's src WebGPU module with WebGPURenderer swapped for ScoreboardWebGPURenderer.
export * from 'three/src/Three.WebGPU.js';
export { ScoreboardWebGPURenderer as WebGPURenderer } from './scoreboard-renderer.mjs';
