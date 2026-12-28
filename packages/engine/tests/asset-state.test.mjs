import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import { Animator } from '../core/assets/Animator.js';
import { reportGltf } from '../core/assets/assetReport.js';
import { generated } from '../core/assets/assetLoad.js';
import { registerManifest } from '../core/assets/assetManifest.js';

function fixture() {
  const root = new T.Group(), bone = new T.Bone();
  bone.name = 'Spine';
  root.add(bone);
  root.animations = ['Idle', 'Attack', 'Run'].map(name => new T.AnimationClip('Rig|' + name, 1,
    [new T.NumberKeyframeTrack('Spine.position[x]', [0, 1], [0, 1])]));
  return root;
}
const states = { idle: { clip: 'Idle' }, attack: { clip: 'Attack', loop: false, lock: true } };
function animator() {
  return new Animator({ _onAnimate: () => ({ remove() {} }) }, fixture(), { states });
}

for (const masked of [false, true]) test('failed sync preserves release on ' + (masked ? 'mask' : 'base'), () => {
  const anim = animator(), layer = masked ? anim.addLayer({ mask: 'Spine', states }) : anim;
  const action = layer.sync('attack', 0.2);
  assert.equal(layer.sync('missing', 0.3), null);
  assert.equal(action.paused, true);
  layer.sync(null);
  assert.equal(action.paused, false);
  layer.go('idle');
  assert.equal(layer.describe().state, 'idle');
  anim.dispose();
});

test('layer fade changes apply to the next transition', () => {
  const anim = animator(), layer = anim.addLayer({ mask: 'Spine', states, fade: 0.25 });
  layer.go('idle');
  anim.update(1);
  layer.set({ fade: 1 });
  const action = layer.go('attack');
  anim.update(0.25);
  assert.equal(action.getEffectiveWeight(), 0.25);
  anim.dispose();
});

test('report resolves short names and blend references while retaining missing warnings', () => {
  const scene = fixture();
  const mapping = { idle: states.idle, move: { blend: [{ clip: 'Attack' }] }, turn: { blend2d: [{ clip: 'Run' }, { clip: 'Missing' }] } };
  const report = reportGltf({ scene, animations: scene.animations }, { opts: { animation: { states: mapping } } });
  const issues = report.issues.filter(i => i.code.startsWith('clip-'));
  assert.deepEqual(issues.map(i => i.code), ['clip-unmapped']);
  assert.match(JSON.stringify(issues), /Missing/);
});

test('cache opt-out bypasses prior dev hits', async () => {
  const root = fixture(), assets = { palette: {}, _baked: {}, entries: new Map(), store: {
    dev: true, assetKey: async () => ({ info: { hit: true } }), url() { assert.fail('read disabled cache'); },
  } };
  const pack = { models: { hero: { build: () => root, cache: false } } };
  registerManifest(assets, pack);
  assert.equal((await generated(assets, 'hero', pack.models.hero.build, null, { signal: new AbortController().signal })).scene, root);
});

test('hot reload invalidates changed cache policy once', () => {
  const assets = { entries: new Map(), _retire() {} }, hot = { changed: [] };
  const hero = { build: fixture };
  registerManifest(assets, { models: { hero } });
  const pack = { models: { hero: { ...hero, cache: false } } };
  registerManifest(assets, pack, hot);
  registerManifest(assets, pack, hot);
  assert.equal(hot.changed.length, 1);
});

function registry() {
  const retired = [];
  return { retired, entries: new Map(), _retire(e) { retired.push(e.url); } };
}

test('optimized pack overlays are compared only after composition', () => {
  const a = registry(), hot = { changed: [] };
  const packs = [{ models: { oak: 'oak.glb' } }, { name: 'optimized', models: { oak: 'small.glb' } }];
  registerManifest(a, packs);
  a.retired.length = 0;
  registerManifest(a, packs, hot);
  assert.equal(a.retired.length, 0);
  packs[1].models.oak = 'smaller.glb';
  registerManifest(a, packs, hot);
  assert.deepEqual(a.retired, ['small.glb']);
  assert.equal(hot.changed.length, 1);
});

test('texture edit refreshes inherited options while retaining variant overrides', () => {
  const a = registry(), hot = { changed: [] };
  registerManifest(a, { textures: { floor: 'a.png' } });
  const variant = { type: 'texture', variantOf: 'floor', url: 'a.png', opts: { url: 'a.png', color: false }, overrides: { color: false } };
  a.entries.set('floor#custom', variant);
  const pack = { textures: { floor: { url: 'a.png', repeat: [2, 3] } } };
  registerManifest(a, pack, hot);
  registerManifest(a, pack, hot);
  assert.deepEqual(variant.opts.repeat, [2, 3]);
  assert.equal(variant.opts.color, false);
  assert.deepEqual(hot.changed.map(c => c.name), ['floor', 'floor']);
  assert.equal(hot.changed[0].key, 'floor#custom');
});

test('schema removal drops stale tuning only', () => {
  const a = registry(), params = { width: { type: 'number', default: 2 }, height: { type: 'number', default: 3 } };
  registerManifest(a, { models: { oak: { build: fixture, params } } });
  const oak = a.entries.get('oak');
  oak.tuned = { width: 3, height: 5 };
  registerManifest(a, { models: { oak: { build: fixture, params: { height: params.height } } } }, { changed: [] });
  assert.deepEqual(oak.tuned, { height: 5 });
});

test('invalid hot pack reports the original type without retiring prior entries', () => {
  const a = registry();
  registerManifest(a, { models: { oak: 'oak.glb' } });
  assert.throws(() => registerManifest(a, [{ models: { oak: 'new.glb' } }, { textures: { oak: 'oak.png' } }], { changed: [] }), /already registered as a model/);
  assert.equal(a.entries.get('oak').url, 'oak.glb');
});
