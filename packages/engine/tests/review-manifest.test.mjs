import test from 'node:test';
import assert from 'node:assert/strict';
import { registerManifest } from '../core/assets/assetManifest.js';
import { registerDefaultSfx } from '../../synth/sfx.js';

function fixture() {
  const retired = [];
  const assets = { entries: new Map(), _retire(entry) { retired.push(entry.name); },
    manifest(pack) { return registerManifest(this, pack); } };
  return { assets, audio: {}, retired };
}

test('later SFX name conflict preserves the pre-existing loaded sound and its users', () => {
  const engine = fixture(), { assets, retired } = engine;
  assets.manifest({ models: { hit: 'hit.glb' }, sounds: { jump: 'old.wav' } });
  const old = assets.entries.get('jump'), opts = old.opts, value = {};
  Object.assign(old, { value, users: 1 });
  assert.throws(() => registerDefaultSfx(engine, ['jump', 'hit']), /already registered as a model/);
  assert.equal(assets.entries.get('jump'), old);
  assert.equal(old.opts, opts);
  assert.equal(old.value, value);
  assert.equal(old.users, 1);
  assert.deepEqual(retired, []);
});

test('a nested invalid pack cannot publish a prefix or consume an anonymous manifest number', () => {
  const { assets } = fixture();
  assert.throws(() => assets.manifest([{ sounds: { a: 'a.wav' } }, [{ models: { a: 'a.glb' } }]]), /already registered as a sound/);
  assert.equal(assets.entries.size, 0);
  assets.manifest({ sounds: { a: 'a.wav' } });
  assert.equal(assets.entries.get('a').manifest, 'manifest#1');
});

test('SFX cleanup releases its own registrations and preserves later replacements', () => {
  const engine = fixture(), { assets } = engine;
  const h = registerDefaultSfx(engine, ['jump', 'hit']);
  assets.manifest({ name: 'mod', sounds: { jump: 'new.wav' } });
  h.dispose();
  h.dispose();
  assert.equal(assets.entries.get('jump').url, 'new.wav');
  assert.ok(!assets.entries.has('hit'));
});
