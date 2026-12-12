// The data world's gpu target with 40 components (the 31st and later in mask word 1): window.dataWordsCheck() runs the shared scenario
// (tests/fixtures/dataWords.mjs) on js and on the gpu and compares column by column (tests/specs/data-words.mjs). The suite runs it on the WebGL2 backend;
// on real WebGPU: node packages/tools/real-webgpu.mjs --urls=/tests/data-words/index.html --eval=<file holding: window.dataWordsCheck()>
import * as TSL from 'three/tsl';
import { createEngine } from '../../index.js';
import { createWorld } from '../../core/data/world.js';
import { compileSystem } from '../../core/data/compile.js';
import { runWords, expectedWords, compareWords } from '../fixtures/dataWords.mjs';

const canvas = document.createElement('canvas');
document.body.appendChild(canvas);
const engine = window.engine = createEngine({ canvas, renderer: 'webgpu', pixelRatio: 1, adaptiveResolution: false, ui: { loading: false }, urlState: false, saveKey: 'test-data-words' });
await engine.start();

const mk = (opts) => createWorld({ compile: compileSystem, ...opts });
const attempt = (fn) => { try { return fn(); } catch (e) { return e.message; } };

window.dataWordsCheck = async () => {
  const js = await runWords(mk, 'js');
  const gpu = await runWords(mk, 'gpu', { renderer: engine.renderer, tsl: TSL });
  return {
    renderer: engine.describe().renderer ?? null,
    hand: attempt(() => compareWords(expectedWords(), js, 'hand vs js')),
    gpu: attempt(() => compareWords(js, gpu, 'js vs gpu')),
  };
};
