#!/usr/bin/env node
// The same sound scenario on both runtimes (docs/plans/native/2026-12-09-native-audio-design.md, step 5): packages/engine/tests/audio/parity-scenario.js
// plays on native (node-web-audio-api behind host.audioContext(), none sink) in this process and in headless Chrome (the engine's tests/audio page), and
// only the steady segments are compared: RMS < 1.5 dB apart, spectral centroid < 10% apart (a low-pass in between moves the centroid, so both the
// plain and the filtered signal are compared). Real time on both ends, a few seconds each.
//   node examples/audio-parity-check.mjs
process.env.THREEDOG_TEST = '1';   // the engine's vite config adds the tests/<name>/ pages only then (the same switch tools/run.mjs sets)
import { writeFileSync } from 'node:fs';
import { tempProject } from './fixtures/tempProject.mjs';
import { join } from 'node:path';
import { withBrowser, buildAndPreview, newGamePage } from '../../tools/browser.mjs';
import { ENGINE } from '../../tools/paths.mjs';

await import('../src/register.js');
const { createEngine } = await import('../src/engine.js');
const { runParityScenario, parityChecks } = await import('../../engine/tests/audio/parity-scenario.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- native: a headless engine; the first load makes the context (a context is made by the first sound, as in a game) ----
const dir = tempProject('audio-parity-');
const wavFile = join(dir, 'init.wav');
{ const b = Buffer.alloc(46); b.write('RIFF', 0); b.writeUInt32LE(38, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(2, 40); writeFileSync(wavFile, b); }
const engine = createEngine({ tools: true, audio: {}, title: 'audio-parity', name: 'audio-parity', width: 64, height: 64, headless: true, warp: true, quality: 'low', saveDir: dir });
let nat;
try {
  await engine.start();
  await engine.audio.load(wavFile);
  if (!engine.audio.running) throw new Error('the native audio context is not running');
  // the headless loop may run faster than real time: the wait is wall clock, with frames stepping the way a game does
  nat = await runParityScenario(engine, async ms => { const end = Date.now() + ms; while (Date.now() < end) { await engine.dev.step(1 / 60); await sleep(8); } });
} finally { await engine.dispose(); }

// ---- browser: the engine's audio test page; a click unlocks the context (the browser's autoplay rule) ----
const web = await withBrowser(async ({ base, launch }) => {
  const page = await newGamePage(await launch());
  await page.goto(`${base}/tests/audio/index.html`);
  await page.waitForFunction(() => window.engine?.dev.state.applied, null, { timeout: 60000 });
  await page.mouse.click(640, 360);
  await page.waitForFunction(() => window.engine.audio.ctx?.state === 'running', null, { timeout: 5000 });
  return page.evaluate(() => window.runParity(window.engine, ms => new Promise(r => setTimeout(r, ms))));
}, { server: () => buildAndPreview(ENGINE) });

let failed = false;
for (const [what, ok] of parityChecks(web, nat)) { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; }
console.log(`info sample rate: browser ${web.sampleRate}, native ${nat.sampleRate}`);
process.exit(failed ? 1 : 0);
