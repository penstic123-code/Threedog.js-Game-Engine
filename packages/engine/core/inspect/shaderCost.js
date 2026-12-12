// Approximate shader cost per compiled program, for engine.dev.viewMode('shaderCost') and engine.dev.inspect.perf().
// Reads the code WebGPURenderer generated from nodes (render/backend.js nodeProgram). Cost = code lines of the final fragment shader
// plus SAMPLER_WEIGHT per active sampler. A ranking aid, not a GPU timing.
import { nodeProgram } from '../../render/backend.js';

const SAMPLER_WEIGHT = 25;

/** Code lines of a shader source: no blank lines, comments or preprocessor lines @param {string} src */
function codeLines(src) {
  let n = 0;
  for (const l of src.split('\n')) { const t = l.trim(); if (t && !t.startsWith('//') && !t.startsWith('#')) n++; }
  return n;
}

/**
 * Cost of the program a material uses now (null until it was drawn once): the count on the code three generated from
 * nodes (render/backend.js nodeProgram; WGSL, or GLSL on the WebGL2 backend of WebGPURenderer), so the ranking holds within one scene, not across backends.
 * @param {any} renderer @param {any} material
 */
export function materialCost(renderer, material) {
  const p = nodeProgram(material);
  if (!p) return null;
  const fragmentLines = codeLines(p.fragmentShader), vertexLines = codeLines(p.vertexShader);
  return { name: material.name || material.type, fragmentLines, vertexLines, samplers: p.samplers, score: fragmentLines + SAMPLER_WEIGHT * p.samplers };
}

/**
 * Every compiled program's cost, costliest first (inspect.perf's list): walks the scene's materials and reads each one's generated node program.
 * @param {any} renderer @param {any} scene
 * @returns {{ name: string, fragmentLines: number, vertexLines: number, samplers: number, score: number }[]}
 */
export function programCosts(renderer, scene) {
  const seen = new Set(), list = [];
  scene?.traverse(o => { for (const m of [].concat(o.material || [])) if (m && !seen.has(m)) { seen.add(m); list.push(materialCost(renderer, m)); } });
  return list.filter(Boolean).sort((a, b) => b.score - a.score);
}
