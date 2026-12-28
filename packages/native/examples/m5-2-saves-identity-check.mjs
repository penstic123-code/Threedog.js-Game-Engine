// M5-2 saves, timers, jobs, players, and §2.9 #02 stable identity verification (Native headless)
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateTestSession } from './fixtures/tempProject.mjs';
isolateTestSession();
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');

const unhandled = [];
process.on('unhandledRejection', err => unhandled.push(err));

const dir = mkdtempSync(join(tmpdir(), '3dog-m5-2-'));
const engines = [];
async function makeEngine(opts = {}) {
  const e = createEngine({
    gameplay: true,
    state: { files: true, restart: true },
    actions: true,
    threads: 0,
    tools: true,
    headless: true,
    warp: true,
    width: 64,
    height: 64,
    draw: () => {},
    saveDir: dir,
    ...opts,
  });
  engines.push(e);
  return e;
}

try {
  // 1. StateReplace._readJob with whole: true throwing/rejecting causes zero unhandledRejection
  {
    const e = await makeEngine();
    await e.start();
    const q = e.saves._replace;
    await assert.rejects(
      q.read(() => Promise.reject(new Error('read-whole-boom')), { whole: true }),
      /read-whole-boom/,
    );
    await assert.rejects(
      q.read(() => { throw new Error('read-whole-sync-boom'); }, { whole: true }),
      /read-whole-sync-boom/,
    );
    // Queue must still drain cleanly afterwards
    assert.equal(await q.read(() => 123, { whole: true }), 123);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled[0]}`);
    console.log('ok   stateReplace._readJob(whole: true) rejects cleanly with 0 unhandledRejection');
  }

  // 2. Jobs deferred during saves.replacing do NOT execute while !still(), and resume if rolled back or cancel if committed
  {
    const e = await makeEngine();
    await e.start();
    let steps = 0;
    const oldEpoch = e._commits.epoch;
    const p = e.jobs.add(function* () {
      steps++;
      yield;
      steps++;
      return 'done';
    }, { valid: () => e._commits.epoch === oldEpoch, cost: Infinity });
    // Run 1 step while valid
    e.jobs.run({ deterministic: false });
    assert.equal(steps, 1);
    // Simulate in-flight load: epoch bumped + replacing=true
    const undoEpoch = e._commits.invalidate();
    e.saves._replace.replacing = true;
    e.jobs.run({ deterministic: true });
    assert.equal(steps, 1, 'invalidated job must NOT step while saves.replacing is true');
    // Rollback restores epoch + replacing=false -> job resumes and completes
    undoEpoch();
    e.saves._replace.replacing = false;
    e.jobs.run({ deterministic: true });
    assert.equal(await p, 'done');
    assert.equal(steps, 2, 'job must resume and finish after load rollback');
    console.log('ok   Jobs defers !still() jobs during saves.replacing and resumes on rollback');
  }

  // 3. Session rollback rebases real timers so they keep exact remaining time (never fire prematurely)
  {
    const e = await makeEngine();
    let failLoad = false;
    e.saves.define('fragile', {
      save: () => ({ v: 1 }),
      load: () => { if (failLoad) throw new Error('load-failed-for-rollback'); },
    });
    await e.start();
    await e.dev.step(5, { render: false }); // advance real clock to 5s
    let fired = 0;
    e.events.on('ping:real', () => { fired++; });
    e.time.after(3, 'ping:real', { channel: 'real' }); // due at real = 8s (3s remaining)
    assert.equal(await e.saves.save('bad-slot'), true);
    failLoad = true;
    const ok = await e.session.load('bad-slot');
    assert.equal(ok, false, 'failed session.load must roll back and return false');
    assert.equal(fired, 0, 'real timer must NOT fire immediately on rollback');
    await e.dev.step(2, { render: false }); // real = 7s -> still 1s left
    assert.equal(fired, 0, 'real timer must still have 1s remaining after rollback');
    await e.dev.step(1.2, { render: false }); // real = 8.2s -> fires once
    assert.equal(fired, 1, 'real timer must fire once at its original remaining delay');
    console.log('ok   session rollback rebases real timers (exact remaining time, fires once)');
  }

  // 4. Saves.js held foreign part does NOT leak across playthroughs (newGame / load generation)
  {
    const e = await makeEngine();
    writeFileSync(join(dir, 'with-pet.json'), JSON.stringify({
      format: 1, savedAt: 10, versions: { pet: 1 }, parts: { pet: { name: 'old-cat' } },
    }));
    await e.start();
    assert.equal(await e.saves.load('with-pet'), true);
    let pet = null;
    const h = e.saves.define('pet', { initial: { name: 'none' }, save: () => pet, load: d => { pet = d; } });
    await e.loading.wait();
    assert.deepEqual(pet, { name: 'old-cat' });
    // New game resets generation & clears foreign parts
    assert.equal(await e.session.newGame(), true);
    assert.deepEqual(pet, { name: 'none' });
    // Remove pet with keep: false -> must NOT re-inject old-cat from Playthrough 1
    h.remove({ keep: false });
    assert.equal(await e.saves.save('after-new'), true);
    const snap = e.saves.collect();
    assert.equal(Object.hasOwn(snap.parts, 'pet'), false, 'stale Playthrough 1 foreign part must not leak after newGame');
    console.log('ok   Saves.define remove({ keep: false }) does not leak stale foreign part across playthroughs');
  }

  // 5. SaveSlots._remote late notification must not clobber a newer queued _put, and Blob payload must not crash _put/_show
  {
    const e = await makeEngine();
    await e.start();
    const s = e.saves;
    const blob = new Blob([JSON.stringify({ format: 1, savedAt: 1, versions: {}, parts: {} })]);
    assert.equal(await s._put('blob-slot', blob, 1234), true);
    assert.equal(s._meta.get('blob-slot'), 1234);
    // Simulate a late _remote that started before a newer _put
    s._bc = { postMessage() {} };
    let enteredGet;
    const getEntered = new Promise(r => { enteredGet = r; });
    let releaseGet;
    const getGate = new Promise(r => { releaseGet = r; });
    const origGet = s.store.getSlot.bind(s.store);
    s.store.getSlot = async slot => {
      if (slot === 'blob-slot') { enteredGet(); await getGate; }
      return origGet(slot);
    };
    s._remote('blob-slot');
    await getEntered;
    // Newer save queued while _remote getSlot is pending
    const pNew = s._put('blob-slot', JSON.stringify({ format: 1, savedAt: 9999, versions: {}, parts: {} }), 9999);
    releaseGet();
    await pNew;
    s.store.getSlot = origGet;
    assert.equal(s._meta.get('blob-slot'), 9999, 'late _remote must not overwrite newer _put metadata');
    s._bc = null;
    console.log('ok   SaveSlots handles Blob payload and guards _remote against overwriting newer _put');
  }

  // 6. Players: possess(body) from null restores null on remove(); load re-binds same body id & handles missing body
  {
    const e = await makeEngine();
    await e.start();
    const records = new Set(['boat_1']);
    const srcHandle = e._things.addSource({
      has: id => records.has(id),
      get: id => ({ id }),
      ids: () => [...records],
      idOf: () => null,
      view: () => null,
    });
    const p = e.players.add({ id: 'p1', body: null });
    assert.equal(p.body, null);
    const h = p.possess('boat_1');
    assert.equal(p.body, 'boat_1');
    h.remove();
    assert.equal(p.body, null, 'possess from null must restore null on remove()');
    const h2 = p.possess('boat_1');
    assert.equal(await e.saves.save('p-boat'), true);
    h2.remove();
    assert.equal(p.body, null);
    // Load with boat_1 still present -> switches back to boat_1
    assert.equal(await e.saves.load('p-boat'), true);
    assert.equal(p.body, 'boat_1');
    // Remove boat_1 record then reload -> missing body falls back safely to home (null)
    records.delete('boat_1');
    assert.equal(await e.saves.load('p-boat'), true);
    assert.equal(p.body, null, 'missing saved body must fall back safely to home');
    p.remove();
    srcHandle.remove();
    assert.equal(e.players.list().length, 0);
    console.log('ok   Players possess(from null), post-start initial save part, load fallback on missing body, and cleanup');
  }

  // 7. §2.9 #02 Stable identity under rename, reparent, reverse creation order, save/load, duplicate ID, delete+recreate, temp objects
  {
    const e1 = await makeEngine();
    await e1.start();
    const g1 = new THREE.Group();
    const g2 = new THREE.Group();
    e1.scene.add(g1, g2);

    const a = new THREE.Object3D(); a.name = 'SameName'; a.position.set(1, 0, 1);
    const b = new THREE.Object3D(); b.name = 'SameName'; b.position.set(2, 0, 2);
    e1._things.setup = true;
    e1.add(a, { id: 'stable-a' });
    e1.add(b, { id: 'stable-b' });
    e1._things.setup = false;

    // Duplicate ID must throw thing-id (never silently overwrite)
    assert.throws(() => e1.add(new THREE.Object3D(), { id: 'stable-a' }), err => err.code === 'thing-id');

    // Rename & reparent both objects: stable ID still tracks exact object
    a.name = 'RenamedA';
    b.name = 'RenamedB';
    g1.add(a);
    g2.add(b);
    assert.equal(e1.thing(a).id, 'stable-a');
    assert.equal(e1.thing(b).id, 'stable-b');

    // Move via thing.set
    e1.ops.run('thing.set', { id: 'stable-a', position: [10, 0, 20] });
    e1.ops.run('thing.set', { id: 'stable-b', position: [-5, 0, 15] });

    // Temporary unnamed object gets obj#n session tier and never collides with stable IDs
    const temp = new THREE.Object3D(); temp.name = 'TempProp';
    e1.add(temp);
    assert.match(e1.thing(temp).id, /^obj#\d+$/);
    assert.equal(e1.thing(temp).saved, 'session');

    assert.equal(await e1.saves.save('id-reorg'), true);

    // Delete + recreate with same stable ID cleanly rebinds
    e1.remove(a);
    assert.throws(() => e1.thing('stable-a'), /nothing has this id/);
    const aNew = new THREE.Object3D();
    e1._things.setup = true;
    e1.add(aNew, { id: 'stable-a' });
    e1._things.setup = false;
    assert.equal(e1.thing('stable-a').object, aNew);

    // Fresh engine: load save BEFORE recreating objects in REVERSE creation order & under different parents
    const e2 = await makeEngine();
    await e2.start();
    assert.equal(await e2.saves.load('id-reorg'), true);
    const parentX = new THREE.Group();
    e2.scene.add(parentX);
    const b2 = new THREE.Object3D(); b2.name = 'SwappedOrder1';
    const a2 = new THREE.Object3D(); a2.name = 'SwappedOrder2';
    e2._things.setup = true;
    // Reverse order: b first, then a
    e2.add(b2, { id: 'stable-b' });
    e2.add(a2, { id: 'stable-a' });
    e2._things.setup = false;
    parentX.add(a2);
    assert.deepEqual(a2.position.toArray(), [10, 0, 20], 'stable-a must receive its own saved position despite reverse creation order and reparent');
    assert.deepEqual(b2.position.toArray(), [-5, 0, 15], 'stable-b must receive its own saved position despite reverse creation order');
    assert.equal(e2.describe().scene.orphans.length, 0);
    console.log('ok   §2.9 #02 stable identity holds across rename, reparent, reverse order, duplicate-ID guard, delete+recreate, temp objects, and save/load');
  }

  console.log('PASS m5-2-saves-identity-check');
} finally {
  for (const e of engines) { try { await e.dispose(); } catch {} }
  rmSync(dir, { recursive: true, force: true });
}
