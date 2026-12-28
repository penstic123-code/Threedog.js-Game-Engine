import assert from 'node:assert/strict';
import { createEngine, runFrames } from 'threedog-native/core';

const e = createEngine({ headless: true, warp: process.argv.includes('--warp'), width: 96, height: 64,
  saveDir: './out/scripted-ownership', quality: { rt: false, upscaler: 'off' } });
const input = e.input, key = 'KeyN';
input.bind({ probe: [key] });
const read = () => [input.down('probe'), input.pressed('probe'), input.released('probe')];
const step = async () => {
  let state;
  await runFrames(e, 1, { update() { state = read(); } });
  return state;
};
try {
  await e.start();
  input._keyDown(key, 'keyboard');
  await runFrames(e, 1, { press: key });
  const held = await step();
  input._keyUp(key);
  await step();

  input._keyDown(key, 'keyboard');
  const dialog = input.push('dialog');
  await step();
  dialog.remove();
  await step();
  assert.ok(input._muted.has(key));
  await runFrames(e, 1, { press: key });
  input._keyDown(key, 'keyboard');
  const muted = await step();
  input._keyUp(key);
  await step();

  await assert.rejects(runFrames(e, 1, { press: key, sample() { throw Error('abort'); } }), /abort/);
  const aborted = await step();
  await runFrames(e, 1, { press: key, sample() {
    input._keyUp(key);
    input._keyDown(key, 'keyboard');
  } });
  const replaced = await step();
  input._keyUp(key);
  await step();
  await runFrames(e, 1, { press: key, sample() { input._keyDown(key, 'keyboard'); } });
  const overlap = await step();
  input._keyUp(key);
  await step();
  console.log({ held, muted, aborted, replaced, overlap });
  assert.deepEqual(overlap, [true, false, false]);
  assert.deepEqual(held, [true, false, false]);
  assert.deepEqual(muted, [false, false, false]);
  assert.deepEqual(aborted, [false, false, false]);
  assert.deepEqual(replaced, [true, false, false]);
  input.lastDevice = 'pad';
  const poll = e.host.poll;
  try {
    e.host.poll = () => { throw Error('poll failed'); };
    await assert.rejects(runFrames(e, 1, { press: key }), /poll failed/);
  } finally { e.host.poll = poll; }
  const device = input.lastDevice;
  const afterPoll = await step();
  console.log({ afterPoll, device });
  assert.deepEqual(afterPoll, [false, false, false]);
  assert.equal(device, 'pad');
  input._keyDown(key, 'keyboard');
  const combined = [];
  await runFrames(e, 4, { press: 'KeyN:0-2', sample(frame) { if (frame === 0) input._keyUp(key); },
    update() { combined.push(input.down('probe')); } });
  console.log({ combined });
  assert.deepEqual(combined, [false, true, true, false]);
  const edges = [];
  await runFrames(e, 5, { press: 'KeyN:0,KeyN:2-3', update() { edges.push(read()); } });
  assert.deepEqual(edges, [[true,true,false], [false,false,true], [true,true,false], [true,false,false], [false,false,true]]);
  console.log('PASS actual input ownership, context mute, pre-step abort and retry');
} finally { await e.dispose(); }

