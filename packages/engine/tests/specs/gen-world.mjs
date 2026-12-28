// Generated gameplay entities as engine.world records (modules/gen/genEntities.js, genChunks._register) and the world half they stand on: release / rebase / orphans.
// Guards: a cell unloaded and loaded again gives the same ids and the saved change is back on its record; an unloaded cell's unchanged records are let go, a changed one is kept;
// a generator that changes a door's type reaches the world on hot swap and play's change survives it; a saved change under a not-yet-loaded cell is no orphan, one whose cell ran
// without making it is (and stays in the save, and is picked up again when the generator makes it again); a designer override recomputes one instance;
// a stream source walking 20 km leaves a bounded number of records, a dev cache within its byte limit and a jobs budget not exceeded.
// Run: npm test -- "gen world"
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCacheStore, parseCacheName } from '@threedog/tools/cache-store';

const url = '/tests/gen-world/';

export const specs = [
  {
    name: 'gen world: a cell unloaded and loaded again has the same entity ids and the saved change is back; unchanged records are released, a changed one is kept',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, frames, yard } = threedogGenWorld, E = make({ kinds: null, saveKey: 'gen-world-reload', view: 100 });
        E.gen.add(yard());
        await E.start();
        const W = E.world, T = () => E.gen._tables.get('yard'), c = k => T().chunks.get(k);
        const idsOf = k => [...c(k).entities].sort();
        E.view.focus.set(32, 0, 32);
        await __t.until(() => c('0,0')?.state === 'ready' && c('0,0').entities.size === 3, 30000);
        const first = idsOf('0,0'), out = { first };
        E.ops.allow(() => W.set('yard:0,0:gate', { open: true }));
        const saved = W.toJSON();
        out.savedChange = saved.changed['yard:0,0:gate'];
        out.savedNothingElse = Object.keys(saved.changed).filter(k => k.startsWith('yard:0,0:')).length;
        E.view.focus.set(6000, 0, 6000);
        await __t.until(() => !c('0,0') && !W.get('yard:0,0:chest'), 30000).catch(() => {});   // the chunk is dropped in the stream's release step, its records a moment later
        out.keptGate = W.get('yard:0,0:gate')?.open === true;
        out.releasedChest = !W.get('yard:0,0:chest') && !W.authored('yard:0,0:chest');
        out.releasedBed = !W.get('yard:0,0:bed') && !W.authored('yard:0,0:bed');
        out.noRemoval = !W._removed.size && !('yard:0,0:chest' in W.toJSON().changed);
        const mid = W.toJSON();
        out.midChange = mid.changed['yard:0,0:gate'];
        E.view.focus.set(32, 0, 32);
        await __t.until(() => c('0,0')?.state === 'ready' && c('0,0').entities.size === 3, 30000);
        out.second = idsOf('0,0');
        out.gate = W.get('yard:0,0:gate')?.open;
        out.chestGold = W.get('yard:0,0:chest')?.gold;
        out.one = W.query({ kind: 'yardGate' }).filter(g => g.id === 'yard:0,0:gate').length;
        E.dispose();
        return out;
      });
      check('the entities have stable ids kind:cell:anchor', JSON.stringify(r.first) === JSON.stringify(['yard:0,0:bed', 'yard:0,0:chest', 'yard:0,0:gate']), JSON.stringify(r.first));
      check('the save has the one change and nothing else of the cell', r.savedChange?.set?.open === true && r.savedNothingElse === 1, JSON.stringify(r));
      check('cell unloaded: the changed gate is kept (with the change), the unchanged chest and bed are let go without a removal', r.keptGate && r.releasedChest && r.releasedBed && r.noRemoval, JSON.stringify(r));
      check('the kept gate is still saved as a change', r.midChange?.set?.open === true, JSON.stringify(r));
      check('loaded again: the same ids, the saved change on the gate, the others as generated, no second record', JSON.stringify(r.second) === JSON.stringify(r.first) && r.gate === true && r.chestGold === 3 && r.one === 1, JSON.stringify(r));
    },
  },
  {
    name: 'gen world: a per-id mod (stacks) on a generated entity survives its cell unloading, a save and a load, and is there when the cell comes back; one on an id the cell no longer makes goes when it runs',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, yard } = threedogGenWorld, E = make({ kinds: null, saveKey: 'gen-world-mod', view: 100 });
        E.gen.add(yard());
        await E.start();
        const W = E.world, T = () => E.gen._tables.get('yard'), id = 'yard:0,0:chest';
        E.mod.define('chestLock', { per: true, min: 0 });
        E.view.focus.set(32, 0, 32);
        await __t.until(() => T().chunks.get('0,0')?.entities.size === 3, 30000);
        E.ops.allow(() => E.mod('chestLock', { owner: 'test', id, mul: 3 }));
        // an id the generator does not make (an older version's entity) under this cell, and one under a cell that has not run
        E.ops.allow(() => { E.mod('chestLock', { owner: 'test', id: 'yard:0,0:oldShed', mul: 2 }); E.mod('chestLock', { owner: 'test', id: 'yard:40,40:far', mul: 2 }); });
        const out = { before: E.mod.get('chestLock').value(id) };
        E.view.focus.set(6000, 0, 6000);
        await __t.until(() => !W.get(id), 30000);   // the unchanged chest record is let go
        out.released = !W.get(id);
        out.afterRelease = E.mod.get('chestLock').value(id);
        const saved = JSON.parse(JSON.stringify(E.saves.collect()));
        await E.saves.apply(saved);
        out.afterLoad = E.mod.get('chestLock').value(id);
        E.view.focus.set(32, 0, 32);
        await __t.until(() => !!W.get(id), 30000);
        out.back = E.mod.get('chestLock').value(id);
        const held = new Set([...E.mod.get('chestLock')._by.keys()]);
        out.unmade = held.has('yard:0,0:oldShed'); out.notRun = held.has('yard:40,40:far');
        out.savedUnmade = JSON.stringify(E.saves.collect()).includes('oldShed');
        E.dispose();
        return out;
      });
      check('the mod is on the entity, which is then released with its cell', r.before === 3 && r.released, JSON.stringify(r));
      check('the mod is still held (and saved) while the record is gone, after a save and load, and when the cell is back', r.afterRelease === 3 && r.afterLoad === 3 && r.back === 3, JSON.stringify(r));
      check('an entry on an id the cell ran without making is dropped (and not saved); one under a cell that has not run stays', !r.unmade && !r.savedUnmade && r.notRun, JSON.stringify(r));
    },
  },
  {
    name: 'gen world: the generator changes the door type: hot swap makes the world record new, the change play made survives',
    url, expectErrors: /an array position must be \[x, y, z\]/,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, yard } = threedogGenWorld, E = make({ kinds: null, saveKey: 'gen-world-swap', view: 100 });
        E.gen.add(yard('wood'));
        const waiting = !E.gen.readyAt({ x: 0, z: 0 });
        await E.start();
        const W = E.world, T = () => E.gen._tables.get('yard');
        E.view.focus.set(32, 0, 32);
        await __t.until(() => T().chunks.get('0,0')?.entities.size === 3, 30000);
        E.ops.allow(() => W.set('yard:0,0:gate', { open: true }));
        const before = W.get('yard:0,0:gate').type, rec = W.get('yard:0,0:gate');
        const swap = E.gen.add(yard('iron', [['lamp', 'yardLamp', {}]])).swap;
        const done = await swap;
        const g = W.get('yard:0,0:gate'), out = { before, type: g.type, open: g.open, same: g === rec, lamp: !!W.get('yard:0,0:lamp'), chest: W.get('yard:0,0:chest')?.gold, chunks: done?.chunks, base: W._base.get('yard:0,0:gate').type };
        // the generator stops making the lamp: unchanged, it is let go; the changed gate stays (it is still made)
        await E.gen.add(yard('iron')).swap;
        out.lampGone = !W.get('yard:0,0:lamp') && !W._base.has('yard:0,0:lamp');
        // A late failure after a jobs yield cannot change earlier records or their baselines.
        const extra = Array.from({ length: 32 }, (_, i) => ['post' + i, 'post', i === 31 ? { position: [1, 2] } : {}]);
        const failed = await E.gen.add(yard('glass', extra)).swap;
        out.waiting = waiting;
        out.rolledBack = failed.chunks.yard.failed > 0 && g.type === 'iron' && g.open && !W._base.has('yard:0,0:post0');
        await E.gen.add(yard('iron')).swap;
        out.reverted = g.type === 'iron' && g.open && !W.get('yard:0,0:post0');
        // and a change the player made to a record the generator then drops stays in the save, as saved changes waiting
        E.ops.allow(() => W.set('yard:0,0:chest', { gold: 99 }));
        await E.gen.add({ ...yard('iron'), run: new Function('return ctx => ({ entities: [{ anchor: "gate", kind: "yardGate", position: [1, 2, 3], type: "iron", open: false }] })')() }).swap;
        out.chestGone = !W.get('yard:0,0:chest');
        out.chestSaved = W.toJSON().changed['yard:0,0:chest']?.set?.gold;
        out.orphan = W.orphans().includes('yard:0,0:chest');
        E.dispose();
        return out;
      });
      check('a visible kind waits for its first table and a failed batch can revert without partial records', r.waiting && r.rolledBack && r.reverted, JSON.stringify(r));
      check('before: wood; after the swap: iron, on the same record, and the baseline is the new one', r.before === 'wood' && r.type === 'iron' && r.same && r.base === 'iron', JSON.stringify(r));
      check('what play changed (open) survives the swap; an unchanged field of another entity stays', r.open === true && r.chest === 3, JSON.stringify(r));
      check('an entity the generator adds shows up on the swap; one it stops making goes', r.lamp && r.lampGone, JSON.stringify(r));
      check('a changed entity the generator stops making leaves the world, stays in the save and is reported as an orphan', r.chestGone && r.chestSaved === 99 && r.orphan, JSON.stringify(r));
    },
  },
  {
    name: 'gen world: orphans are judged per cell: unloaded cells report none, a cell that ran without making the id does, the change stays in the save and reattaches when the generator makes it again',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, yard } = threedogGenWorld, E = make({ kinds: null, saveKey: 'gen-world-orphans', view: 100 });
        E.gen.add(yard());
        await E.start();
        const W = E.world, T = () => E.gen._tables.get('yard');
        const save = { seq: 0, records: {}, changed: { 'yard:7,7:gate': { set: { open: true } }, 'yard:9,9:ghost': { set: { open: true } } }, removed: [] };
        W.fromJSON(save);
        const out = { atLoad: W.orphans() };
        E.view.focus.set(7 * 64 + 32, 0, 7 * 64 + 32);
        await __t.until(() => T().chunks.get('7,7')?.entities.size === 3, 60000);
        out.gate = W.get('yard:7,7:gate')?.open;
        out.afterCell7 = W.orphans();
        E.view.focus.set(9 * 64 + 32, 0, 9 * 64 + 32);
        await __t.until(() => T().chunks.get('9,9')?.entities.size === 3, 60000);
        out.afterCell9 = W.orphans();
        out.inSave = W.toJSON().changed['yard:9,9:ghost']?.set?.open;
        // the generator makes the ghost: the saved change is on it
        await E.gen.add(yard('wood', [['ghost', 'yardGhost', {}]])).swap;
        out.back = W.get('yard:9,9:ghost')?.open;
        out.orphansBack = W.orphans();
        E.dispose();
        return out;
      });
      check('after loading a save with changes in cells that did not run: no orphans', r.atLoad.length === 0, JSON.stringify(r));
      check('the change under a cell that ran and made the id is applied, and is no orphan', r.gate === true && r.afterCell7.length === 0, JSON.stringify(r));
      check('a cell that ran without making the id: orphan, and the change is still in the save', JSON.stringify(r.afterCell9) === JSON.stringify(['yard:9,9:ghost']) && r.inSave === true, JSON.stringify(r));
      check('the generator makes the id again: the saved change reattaches, no orphan', r.back === true && r.orphansBack.length === 0, JSON.stringify(r));
    },
  },
  {
    name: 'gen world: a designer override (content/gen.js) makes exactly one buildings instance again; a removed lot takes its door record with it',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, frames } = threedogGenWorld, E = make({ saveKey: 'gen-world-overlay' });
        await E.start();
        E.view.focus.set(0, 0, 0);
        const G = E.gen, W = E.world, T = () => G._tables.get('buildings');
        await __t.until(() => T().stats.loaded >= 9 && T().stats.queued === 0 && [...T().chunks.values()].every(c => c.state === 'ready'), 60000);
        await frames(E, 10);
        const runs = () => Object.fromEntries(Object.entries(G.describe().byKind).map(([k, v]) => [k, v.runs]));
        const doors = W.query({ kind: 'townDoor' }).map(d => d.id).sort();
        const id = doors[0], [, cell, anchor] = /^buildings:([^:]+):(.+)$/.exec(id).slice(0), lot = 'lot_' + id.slice(id.indexOf(':door_') + 6), prefix = id.slice(0, id.indexOf(':door_') + 1);
        const out = { doors: doors.length, id, lot };
        const floors = () => G._tables.get('buildings').chunks.get(prefix.split(':')[1])?.sphere?.radius;
        const r0 = runs(), h0 = floors();
        // through the content section, as a game's content/gen.js does
        await E.content.load({ gen: [{ id: prefix + lot, set: { floors: 6 } }, { id: prefix + 'door_' + id.slice(id.indexOf(':door_') + 6), set: { type: 'iron' } }] });
        await G.lastSwap && null;
        await __t.until(() => W.get(id)?.type === 'iron', 30000);
        const r1 = runs();
        out.ran = Object.fromEntries(Object.keys(r1).map(k => [k, r1[k] - (r0[k] ?? 0)]));
        out.taller = floors() > h0;
        out.door = W.get(id).type;
        out.others = doors.filter(d => d !== id).every(d => W.get(d)?.type === 'wood');
        // removing the lot: the house and its door record are gone, the saved changes of nobody else move
        await E.content.load({ gen: [{ id: prefix + lot, remove: true }] });
        await __t.until(() => !W.get(id) && !W._base.has(id), 30000);
        out.removedDoor = !W.get(id);
        out.doorsAfter = W.query({ kind: 'townDoor' }).length;
        E.dispose();
        return out;
      });
      check('the cell\'s buildings instance ran once for the override, no other kind and no other cell ran', r.ran.buildings === 1 && r.ran.district === 0 && r.ran.townLayout === 0 && Object.values(r.ran).reduce((a, b) => a + b, 0) === 1, JSON.stringify(r));
      check('the lot is taller; the door record has the overridden type; every other door is as it was', r.taller && r.door === 'iron' && r.others, JSON.stringify(r));
      check('a lot left out by an override is gone with its door record', r.removedDoor && r.doorsAfter === r.doors - 1, JSON.stringify(r));
    },
  },
  {
    serial: true,   // the jobs spend is wall-clock time: other pages beside it stretch the steps
    name: 'gen world: a stream source walking 20 km straight: bounded world records, a dev cache within its byte limit, jobs spend stays inside the budget',
    url,
    timeout: 600000,
    async run({ check, ev }) {
      const LIMIT = 24 * 1024;
      const r = await ev(async () => {
        const { make, yard } = threedogGenWorld, E = make({ kinds: null, saveKey: 'gen-world-walk', headless: true, view: 100 });
        // a dev cache in this page (the protocol of /__threedog/cache/), recording every file it was given
        const files = new Map(), puts = []; let actions = {};
        E.host.fetch = async (u, init = {}) => {
          const name = u.slice('/__threedog/cache/'.length), method = init.method ?? 'GET';
          if (name === 'actions') { if (method === 'POST') { Object.assign(actions, JSON.parse(init.body)); return new Response('ok'); } return new Response(JSON.stringify({ actions, blobs: [] })); }
          if (method === 'PUT') { const b = new Uint8Array(init.body); files.set(name, b); puts.push([name, b.length]); return new Response('ok'); }
          return files.has(name) ? new Response(files.get(name)) : new Response('', { status: 404 });
        };
        E.assets.store.dev = true; E.assets.store.cacheMinMs = 0;
        E.gen.add(yard());
        await E.start();
        let inStep = 0, maxFrame = 0, maxStep = 0, maxRecords = 0, maxBase = 0;
        const step = E.jobs._step.bind(E.jobs);
        E.jobs._step = j => { const t = performance.now(); try { step(j); } finally { const d = performance.now() - t; inStep += d; maxStep = Math.max(maxStep, d); } };
        const T = () => E.gen._tables.get('yard');
        const ready = x => T().chunks.get(Math.floor(x / 64) + ',0')?.state === 'ready';
        for (let x = 0; x <= 20000; x += 32) {
          E.view.focus.set(x, 0, 32);
          for (let i = 0; i < 60 && !ready(x); i++) {
            inStep = 0; E.dev.step(1 / 30); maxFrame = Math.max(maxFrame, inStep);
            await new Promise(res => setTimeout(res, 0));
          }
          maxRecords = Math.max(maxRecords, E.world.records.size); maxBase = Math.max(maxBase, E.world._base.size);
        }
        const out = { maxRecords, maxBase, records: E.world.records.size, base: E.world._base.size, maxFrameMs: maxFrame, maxStepMs: maxStep, budgetMs: E.jobs.frameMs, puts, chunks: T().chunks.size, ran: E.gen.describe().runs, held: E.assets.store.held };
        E.dispose();
        return out;
      });
      const dir = mkdtempSync(join(tmpdir(), 'gen-walk-'));
      let store;
      try {
        store = createCacheStore({ dir, maxBytes: LIMIT });
        for (const [name, bytes] of r.puts) { const p = parseCacheName(name); if (p) store.write(p.key, p.ext, Buffer.alloc(bytes, 1)); }
        const total = store.totalBytes(), sent = r.puts.reduce((a, [, b]) => a + b, 0);
        check(`the walk ran its cells (${r.ran} instances) and the engine wrote ${r.puts.length} files (${sent} bytes) to the dev cache`, r.ran > 300 && r.puts.length > 100 && sent > LIMIT, JSON.stringify({ ran: r.ran, puts: r.puts.length, sent }));
        check(`the dev cache stays within its limit (${total} <= ${LIMIT} bytes after ${sent} bytes were written)`, total <= LIMIT, String(total));
      } finally { rmSync(dir, { recursive: true, force: true }); }
      // the ring is 5 cells wide (view 100 m, 64 m cells), 3 records each (a bit more while one leaves and one arrives); nothing that was generated stays behind
      check(`world records stay bounded over 20 km (most at once ${r.maxRecords}, baselines ${r.maxBase}, at the end ${r.records}; ${r.ran} instances ran)`, r.maxRecords <= 100 && r.maxBase <= 100 && r.records <= r.maxRecords, JSON.stringify({ maxRecords: r.maxRecords, maxBase: r.maxBase, records: r.records, chunks: r.chunks }));
      check(`a step's jobs time stays within the budget plus one step (${r.maxFrameMs.toFixed(1)} ms of ${r.budgetMs.toFixed(1)} ms, longest step ${r.maxStepMs.toFixed(1)} ms)`, r.maxFrameMs <= r.budgetMs + r.maxStepMs + 1, JSON.stringify({ maxFrameMs: r.maxFrameMs, budgetMs: r.budgetMs, maxStepMs: r.maxStepMs }));
    },
  },
];
