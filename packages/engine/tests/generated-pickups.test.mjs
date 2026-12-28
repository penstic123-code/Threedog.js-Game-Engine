import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { pickups } from '../modules/gameplay/pickups.js';
import { reloadAssets } from '../core/assets/assetHot.js';
import { fixture, firstMesh, tick } from './generated-fixture.mjs';

async function pickupFixture(bare, setup) {
  const { e, a, pack, handle } = fixture(bare);
  let present, holder;
  const rec = { id: 'p1', kind: 'pickup', model: 'block', pickup: {} }, handles = [];
  e.world = {
    define(_, def) { present = def.present; }, definePart() {},
    query: () => [rec], view: () => holder,
  };
  e.events = { on() {} };
  e.i18n = { set() {} };
  e.remove = o => o.removeFromParent();
  const mod = pickups({ color: 0xff0000 });
  const pk = mod.install(e, { track(h) { if (h) handles.push(h); }, ops: { define() {} } });
  if (setup) a.onModel(setup);
  holder = present.build(rec);
  e.scene.add(holder);
  await tick(); await tick();
  const close = async () => {
    present.dispose(rec, holder);
    for (const h of handles) h.remove?.();
    handle.remove(); await tick(); a.dispose();
    assert.equal(a._parts.activeOwnerCount(), 0);
  };
  return { pk, holder, edit: fn => reloadAssets(e, pack(fn)), close };
}

test('pickup switches between authored and pickup paint in both directions', async () => {
  const { pk, holder, edit, close } = await pickupFixture(false);
  await edit(() => new T.BoxGeometry());
  assert.equal(firstMesh(holder).material === pk.material, true);
  const authored = new T.MeshBasicMaterial();
  await edit(() => new T.Mesh(new T.BoxGeometry(), authored));
  assert.equal(firstMesh(holder).material === authored, true);
  const replacement = new T.MeshBasicMaterial();
  pk.material = replacement;
  assert.equal(firstMesh(holder).material === authored, true);
  await close(); replacement.dispose();
});

test('pickup material selection follows geometry vertex colors and setup overrides', async () => {
  const { pk, holder, edit, close } = await pickupFixture(true);
  const mesh = firstMesh(holder);
  assert.equal(mesh.material === pk.material, true);
  await edit(() => {
    const g = new T.BoxGeometry();
    g.setAttribute('color', new T.Float32BufferAttribute(new Float32Array(g.attributes.position.count * 3), 3));
    return g;
  });
  assert.equal(firstMesh(holder).material.vertexColors, true);
  await edit(() => new T.BoxGeometry());
  assert.equal(firstMesh(holder).material === pk.material, true);
  await close();
});

test('changing pickup material respects a project override', async () => {
  const paint = new T.MeshBasicMaterial();
  const { pk, holder, close } = await pickupFixture(true, root => { firstMesh(root).material = paint; });
  const replacement = new T.MeshBasicMaterial();
  pk.material = replacement;
  assert.equal(firstMesh(holder).material === paint, true);
  await close(); paint.dispose(); replacement.dispose();
});

test('structural pickup edits apply paint before model setup', async () => {
  let seen;
  const { pk, holder, edit, close } = await pickupFixture(true, root => { seen = firstMesh(root).material; });
  await edit(() => new T.Group().add(new T.Mesh(), new T.Mesh()));
  const attachment = new T.Group();
  holder.children[0].add(attachment);
  await edit(() => new T.BoxGeometry());
  assert.equal(seen === pk.material, true);
  assert.equal(firstMesh(holder).material === pk.material, true);
  assert.equal(attachment.parent === holder.children[0], true);
  await close();
});

test('returning to an old project paint does not renew module ownership', async () => {
  const { pk, holder, close } = await pickupFixture(true);
  const a = new T.MeshBasicMaterial(), b = a.clone(), c = a.clone(), d = a.clone();
  const mesh = firstMesh(holder);
  pk.material = a;
  mesh.material = b;
  pk.material = c;
  mesh.material = a;
  pk.material = d;
  assert.equal(mesh.material === a, true);
  await close();
  for (const m of [a, b, c, d]) m.dispose();
});

test('a model setup pivot keeps the drawable linked to pickup paint', async () => {
  const { holder, edit, close } = await pickupFixture(true, root => {
    const pivot = new T.Group();
    pivot.add(firstMesh(root)); root.add(pivot);
  });
  const authored = new T.MeshBasicMaterial();
  await edit(() => new T.Mesh(new T.BoxGeometry(), authored));
  assert.equal(firstMesh(holder).material === authored, true);
  await close();
});

test('model setup can replace the pickup geometry without losing its own paint on reload', async () => {
  const local = new T.BoxGeometry();
  local.setAttribute('color', new T.Float32BufferAttribute(new Float32Array(local.attributes.position.count * 3), 3));
  const { holder, edit, close } = await pickupFixture(true, root => { firstMesh(root).geometry = local; });
  const mesh = firstMesh(holder), paint = mesh.material;
  await edit(() => new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial()));
  assert.equal(mesh.geometry === local, true);
  assert.equal(mesh.material === paint, true);
  assert.equal(paint.vertexColors, true);
  await close(); local.dispose();
});
