// Exercise mixed model attributes, scoped operation history and output ownership together.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine, THREE as T, runFrames } from 'threedog-native/core';
const { fromModel, modelHeight } = await import('../../engine/modules/vegetation/modelGeometry.js');
const failures = [];
function check(condition, label) { if (!condition) failures.push(label); }
const group = new T.Group();
for (const size of [3, 4, 0]) {
  const g = new T.PlaneGeometry();
  if (size) g.setAttribute('color', new T.Uint8BufferAttribute(new Array(4 * size).fill(128), size, true));
  else g.deleteAttribute('uv');
  group.add(new T.Mesh(g, new T.MeshBasicMaterial({ vertexColors: !!size })));
}
const { geometry, materials } = fromModel(group, 'mixed');
const { uv, color } = geometry.attributes;
check(uv?.count === 12 && uv.getY(0) === 1 && uv.getY(8) === 0, 'uv');
check(color?.itemSize === 4 && color.getW(0) === 1 && Math.abs(color.getW(4) - 128 / 255) < 1e-6 && color.getX(8) === 1, 'rgba');
assert.equal(geometry.groups.length, 3);
assert.equal(group.children[0].geometry.attributes.color.itemSize, 3);
assert.equal(group.children[2].geometry.attributes.uv, undefined);
geometry.dispose();
for (const mat of materials) mat.dispose();
for (const indexed of [true, false]) {
  const root = new T.Group(), part = new T.Group(), plane = new T.PlaneGeometry();
  plane.computeTangents();
  const leaf = new T.Mesh(indexed ? plane : plane.toNonIndexed());
  root.scale.setScalar(0); // hidden parent, still a valid local model
  part.scale.x = -1; leaf.position.y = 2; root.add(part); part.add(leaf);
  assert.equal(modelHeight(root, 'leaf'), 2.5);
  const merged = fromModel(root, 'leaf');
  const g = merged.geometry, p = g.attributes.position;
  const [a, b, c] = [0, 1, 2].map(i => new T.Vector3().fromBufferAttribute(p, g.index?.getX(i) ?? i));
  assert.ok(b.sub(a).cross(c.sub(a)).z > 0);
  assert.equal(g.attributes.tangent.getW(0), -leaf.geometry.attributes.tangent.getW(0));
  assert.equal(!!leaf.geometry.index, indexed);
  assert.equal(leaf.matrixWorld.elements[13], 0);
  g.dispose(); merged.materials[0].dispose(); leaf.material.dispose(); leaf.geometry.dispose();
  if (!indexed) plane.dispose();
}
const saveDir = mkdtempSync(join(tmpdir(), 'native-contracts-'));
function ops(e) {
  const key = 'gate.open';
  e.ops.define(key, { args: { id: 'string' }, can: () => 'locked', run() {} });
  const refuse = (actor, id, source = 'game') => e.ops.noteRefusal(key, { id }, { actor, source, reason: 'locked' });
  refuse('p1', 'north'); refuse('p1', 'north'); refuse('p1', 'south'); refuse('p1', 'south', 'net');
  refuse('p2', 'north');
  const history = e.ops.recent(key);
  console.log('history', history.map(h => [h.actor, h.args.id, h.source, h.count]));
  check(history.length === 4 && history[0].count === 2, 'distinct targets and sources');
  const query = actor => e.explain({ op: key, actor, args: { id: 'north' } });
  const first = query('p1'), absent = query('other');
  check(first.recent.length === 1 && first.recent[0].actor === 'p1' && first.recent[0].count === 2, 'own history');
  check(absent.recent.length === 0 && !absent.detail.includes('never run'), 'history bounds');
}
const template = { exposure: 'fixed', toneMapping: 'neutral', antialias: true };
for (const [label, opts, mode] of [
  ['bare', {}, 'off'], ['ev', {}, 'fixed'], ['template', { renderProfile: template }, 'off'],
  ['explicit', { renderProfile: template, autoExposure: true }, 'auto'],
  ['ungraded', { picture: false }, 'off'], ['forced', { picture: false, autoExposure: true }, 'auto'],
  ['flat', { renderProfile: 'unlit-flat' }, 'off'], ['custom', {}, 'game'],
]) {
  const e = createEngine({ gameplay: true, headless: true, saveDir, width: 96, height: 64, ...opts,
    ...(label === 'custom' && { draw: (s, c) => e.renderer.render(s, c) }),
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false,
      ...(label === 'ev' && { exposure: { ev100: 2 } }) } });
  try {
    e.scene.add(new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ color: 0x668844 })));
    e.camera.position.set(0, 0, 3); e.camera.lookAt(0, 0, 0);
    await e.start(); await runFrames(e, 3);
    if (label === 'bare') ops(e);
    const { exposure, toneMapping } = e.describe('render').render;
    const output = e.inspectLighting();
    const hash = createHash('sha256').update(e.renderer.readPixels()).digest('hex');
    console.log(JSON.stringify({ label, hash, writer: e._renderProfile.exposureWriter, mode: output.exposure?.mode,
      tone: toneMapping.value, trim: exposure.value, effective: exposure.effective }));
    check(exposure.effective?.mode === mode, label);
    const { exposurePriority: priority, attribution } = output;
    check(priority.controller === attribution.exposure.controller, 'same exposure owner: ' + label);
    check(priority.effective.mode === (mode === 'off' ? 'off (exposure 1)' : mode), 'same effective mode: ' + label);
    check(toneMapping.writer !== 'three default', 'engine-selected output: ' + label);
    if (label === 'template') check(priority.controller === 'renderProfile:custom', 'fixed custom profile');
    if (label === 'ungraded') check(priority.controller === 'picture:false', 'picture switch');
    if (label === 'forced') check(priority.controller === 'autoExposure:true' &&
      priority.order.indexOf('autoExposure') < priority.order.indexOf('picture:false') &&
      priority.conflicts[0]?.winner === priority.controller, 'explicit auto over picture');
    if (label === 'custom') check(priority.controller === 'game-draw', 'custom output owner');
    if (label === 'ev') check(exposure.effective?.ev100 === 2 && exposure.effective?.value === output.exposure.value && !exposure.auto, 'physical EV');
    if (label === 'bare') check(exposure.requestedBy === 'createEngine', 'profile source');
    if (label === 'explicit') check(exposure.requestedBy === 'createEngine', 'explicit source');
  } finally { await e.dispose(); }
}
assert.deepEqual(failures, []);
