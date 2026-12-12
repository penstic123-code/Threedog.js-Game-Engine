// A small static scene for `threedog bake lightmap` and its --check (examples/lightmap-stream-check.mjs, lightmap-day-check.mjs): LM_VARIANT picks the variant scene.mjs builds
// ('day' runs a clock and moves the sun with it, so the bake takes time keys; LM_TIME and LM_DAY start that clock elsewhere: a one-key bake there is a reference for the blend).
import { createEngine } from '../../../engine/index.js';
import { buildScene } from './scene.mjs';

const engine = createEngine({ title: 'lightmap-game', name: 'lightmap-game', width: 64, height: 64, picture: false });
buildScene(engine, process.env.LM_VARIANT ?? '');
if (process.env.LM_VARIANT === 'day') { const { useDay } = await import('./scene.mjs'); await useDay(engine, { time: process.env.LM_TIME ? +process.env.LM_TIME : undefined, day: process.env.LM_DAY ? +process.env.LM_DAY : undefined }); }
await engine.start();
