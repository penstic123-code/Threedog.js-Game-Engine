import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { reloadAssets } from '../core/assets/assetHot.js';
import { fixture } from './generated-fixture.mjs';

test('a hot edit leaves an unrelated game material array in place', async () => {
  const { e, a, pack, handle } = fixture(false);
  const materials = [new T.MeshBasicMaterial(), new T.MeshBasicMaterial()];
  const mesh = new T.Mesh(new T.BoxGeometry(), materials);
  e.scene.add(mesh);
  try {
    await reloadAssets(e, pack(() => new T.ConeGeometry()));
    assert.equal(mesh.material, materials);
  } finally { handle.remove(); a.dispose(); }
});

test('a throwing game accessor cannot permanently turn off batching during hot reload', async () => {
  const { e, a, pack, handle } = fixture(false);
  e.gfx.batching = { enabled: true };
  const mesh = new T.Mesh();
  e.scene.add(mesh);
  Object.defineProperty(mesh, 'material', { get() { throw Error('unavailable paint'); } });
  try {
    await assert.rejects(reloadAssets(e, pack(() => new T.ConeGeometry())), /unavailable paint/);
    assert.equal(e.gfx.batching.enabled, true);
  } finally { mesh.removeFromParent(); handle.remove(); a.dispose(); }
});

test('metadata edits refresh animation and sound defaults without building another model', async () => {
  const { e, a, handle } = fixture(false);
  const build = () => new T.Mesh(), tone = () => {};
  const pack = (clip, bus) => ({
    models: { hero: { build, animation: { states: { walk: clip } } } },
    sounds: { hit: { build: tone, bus } },
  });
  a.manifest(pack('Walk1', 'sfx'));
  const root = await a.model('hero');
  try {
    const load = a.entries.get('hero').load;
    await reloadAssets(e, pack('Walk2', 'music'));
    assert.equal(a.mapping(root).states.walk, 'Walk2');
    assert.equal(a.entries.get('hit').opts.bus, 'music');
    assert.equal(a.entries.get('hero').load, load);
  } finally { a.dropCopy(root); handle.remove(); a.dispose(); }
});
