// Same picture and one draw per step. Time the whole interval including work performed by the game.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setImmediate as yieldFrame } from 'node:timers/promises';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
import { decodeImage } from '../../tools/lib/image.mjs';

const dir = resolve('out/R13/photos');
mkdirSync(dir, { recursive: true });
const width = 1600, height = 900;
const e = createEngine({ headless:true, width, height, renderProfile:'unlit-flat',
  quality: { preset:'low', rt:false, ddgi:false, upscaler:'off', log:false } });
const file = name => resolve(dir, name + '.png');
const ms = value => Math.round(value * 1000) / 1000;

async function measure(mode) {
  const times = [];
  const base = e.renderCount;
  let photo, asyncTime;
  const start = performance.now();
  for (let i = 0; i < 40; i++) {
    const a = performance.now();
    if (i === 0 && mode.startsWith('async')) {
      photo = e.capturePng(file(mode)).then(meta => {
        asyncTime = performance.now() - start;
        assert.equal(meta.frame, base + 1);
      });
    }
    await runFrames(e, 1);
    if (i === 0 && mode === 'sync') e.writePng(file(mode));
    await yieldFrame();
    times.push(ms(performance.now() - a));
  }
  const total = ms(performance.now() - start);
  assert.equal(e.renderCount - base, times.length);
  await photo;
  const sorted = times.slice().sort((a,b) => a-b);
  return { mode, firstMs: times[0], p95Ms: sorted[Math.ceil(0.95 * times.length)-1], maxMs: sorted.at(-1),
    doneMs: mode === 'sync' ? times[0] : asyncTime && ms(asyncTime), totalMs: total, times };
}
try {
  e.scene.background = new T.Color(0x15385a);
  const cards = new T.InstancedMesh(new T.BoxGeometry(0.91,0.91,0.36), new T.MeshBasicMaterial(), 64*36);
  const m = new T.Matrix4(), c = new T.Color();
  for (let i = 0; i < cards.count; i++) {
    cards.setMatrixAt(i, m.makeRotationZ(i * 0.1).setPosition((i%64)-31.5,Math.floor(i/64)-17.5,Math.sin(i)));
    cards.setColorAt(i, c.setHSL((i * 0.618) % 1, 0.6, 0.48));
  }
  e.scene.add(cards);
  e.camera.position.set(0, 0, 19/Math.tan(T.MathUtils.degToRad(e.camera.fov/2)));
  e.camera.lookAt(0,0,0);
  await e.start();
  await runFrames(e, 24);
  const results = [];
  for (const mode of ['no-photo','sync','async-cold','async-warm']) results.push(await measure(mode));
  const pixels = async name => Buffer.from((await decodeImage(readFileSync(file(name)))).data);
  const reference = await pixels('sync');
  for (const mode of ['async-cold','async-warm']) assert((await pixels(mode)).equals(reference));
  writeFileSync(resolve(dir, 'bench.json'), JSON.stringify({ width, height, adapter:e.renderer.backend.adapter, results }, null, 2));
  console.table(results.map(({times, ...metrics})=>metrics));
} finally { await e.dispose(); }
