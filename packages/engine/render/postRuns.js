// Where a post effect definition can run: one rule for the chain (PostFX _held, postWebGPU when it refuses one) and the picture
// menu (core/inspect/pictureMenu.js), so the menu's "runs here" never disagrees with what the chain does. Its own file: postWebGPU.tsl.js
// and core/inspect read it without importing the whole chain.
import { backendName } from './backend.js';

/** The warning for a pass or node that converts to display colour itself while the engine's output stage does it too (PostFX.add, postWebGPU build). @param {string} what */
export const OUTPUT_TWICE = what => `post effect '${what}' converts to display colour itself (gamma / renderOutput), and the engine's output stage (tone mapping + output color space) runs too, so the picture is converted twice. ` +
  "If it is meant to BE the output stage, add it with { slot: 'tone' } (it replaces the engine's); otherwise remove the conversion from it";

/**
 * Whether an effect definition can run on this engine's renderer now: null = yes, { held: true, why } = the device holds it (the game's
 * value stays). A weaker device runs an effect at a lower level (its levels), never without it.
 * @param {{ backend?: string }} d @param {any} e @returns {{ held: true, why: string } | null}
 */
export function runsHere(d, e) {
  const r = e.renderer;
  if (d.backend === 'webgpu' && backendName(r) !== 'webgpu') return { held: true, why: r.backend?.parameters?.forceWebGL
    ? "needs three's WebGPU backend; the game chose WebGL2 (forceWebGL: true)"
    : "needs three's WebGPU backend; this device has none, so WebGPURenderer runs on its WebGL2 fallback" };
  return null;
}
