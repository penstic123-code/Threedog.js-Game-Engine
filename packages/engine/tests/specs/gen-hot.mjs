// engine.gen dev hot swap over the procedural town (the town's kinds from virtual:threedog-gen, part models from examples/procedural-town/models.js).
// Guards: changing the buildings generator re-runs only the loaded buildings cells (terrain / district / townLayout run 0 times) and swaps their meshes whole; a change that leaves the output
// bytes the same stops at the changed kind (what reads it is not run, nothing is rebuilt); changing a part model's generator runs no cell and swaps the windows in place (assetHot).
// The test replaces kinds with module objects (what the vite plugin's message ends in: Gen.add of the rebuilt modules); the plugin half is tools/tests/gen-hot.mjs.
// Also prints the two times the design asks for (a building generator swap over the loaded cells, a part generator swap). Run: npm test -- "gen hot"
const url = '/tests/gen-town/';

export const specs = [
  {
    name: 'gen hot: a changed buildings generator runs only the loaded buildings cells and swaps their meshes whole; terrain, district and townLayout run 0 times',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, frames, gens } = threedogGenTown, E = make({ threads: false, saveKey: 'gen-hot-code' });
        await E.start();
        E.view.focus.set(0, 0, 0);
        const G = E.gen, T = () => G._tables.get('buildings');
        await __t.until(() => G.readyAt({ x: 0, z: 0 }) && T().stats.queued === 0 && T().stats.loaded >= 9, 60000);
        await frames(E, 20);
        const runs = () => Object.fromEntries(Object.entries(G.describe().byKind).map(([k, v]) => [k, v.runs]));
        const groupsOf = () => { const l = []; E.scene.traverse(o => { if (o.name?.startsWith('gen:buildings:')) l.push(o); }); return l; };
        const before = { runs: runs(), groups: groupsOf(), loaded: T().stats.loaded, shells: [...T().chunks.values()].filter(c => c.shell).length, hash: [...T().chunks.values()].map(c => c.outHash) };
        // "one constant changed": every wall is one metre taller
        const orig = gens.buildings.run;
        const taller = { ...gens.buildings, run: function* (ctx) { const r = orig(ctx), out = r && typeof r.next === 'function' ? yield* r : r; if (out.shell?.position) out.shell.position = out.shell.position.map((v, i) => i % 3 === 1 && v > 0 ? v + 1 : v); return out; } };
        const t0 = performance.now(), swap = await G.add(taller).swap, ms = performance.now() - t0;
        await frames(E, 5);
        const after = runs(), groups = groupsOf();
        const delta = k => (after[k] ?? 0) - (before.runs[k] ?? 0);
        const out = { ms, swap, loaded: T().stats.loaded, delta: { buildings: delta('buildings'), terrain: delta('terrain'), district: delta('district'), townLayout: delta('townLayout') },
          groupsBefore: before.groups.length, groupsAfter: groups.length, oldGone: before.groups.every(g => !groups.includes(g) && !g.parent), shells: before.shells,
          changedHashes: [...T().chunks.values()].filter((c, i) => c.outHash !== before.hash[i]).length, ready: [...T().chunks.values()].every(c => c.state === 'ready'), last: G.describe().lastSwap?.kinds };
        E.dispose();
        return out;
      });
      check('the loaded buildings cells were run again, one run each', r.delta.buildings === r.loaded && r.loaded >= 9, JSON.stringify(r));
      check('terrain / district / townLayout ran 0 times (their keys did not change: action-table hits)', r.delta.terrain === 0 && r.delta.district === 0 && r.delta.townLayout === 0, JSON.stringify(r.delta));
      check('every cell with a changed output got a new group and the old group left the scene in the same swap (nothing doubled)', r.changedHashes >= r.shells && r.groupsAfter === r.groupsBefore && r.oldGone && r.ready, JSON.stringify(r));
      check('describe().gen.lastSwap names the kind and the cells', r.last?.[0] === 'buildings' && r.swap.chunks.buildings.swapped >= r.shells, JSON.stringify(r.swap));
      check(`swap of ${r.loaded} loaded cells took ${r.ms.toFixed(0)} ms (main-thread generation; the design target is for the worker lane over 49 cells)`, r.ms > 0, '');
    },
  },
  {
    name: 'gen hot: code changed but output bytes the same: the changed kind runs, what reads it is not run (early cutoff) and no mesh is rebuilt',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, frames, fullKinds: gens } = threedogGenTown, E = make({ threads: false, saveKey: 'gen-hot-cutoff', kinds: null });
        // buildings -> tally (a visible kind that reads buildings): the tally's output is the number of parts
        E.gen.add(gens);
        const tally = radius => ({ params: { radius }, name: 'tally', cell: 64, show: { distance: 100 }, inputs: { b: { from: 'buildings' } }, run: ctx => ({ shell: null, parts: [], colliders: Float32Array.of(ctx.cell.x0, ctx.cell.z0, ctx.params.radius), n: Uint32Array.of(ctx.in.b.map(c => c.out.parts?.length ?? 0).reduce((a, b) => a + b, 0)) }) });
        E.gen.add(tally(1));
        await E.start();
        E.view.focus.set(0, 0, 0);
        const G = E.gen, B = () => G._tables.get('buildings'), Y = () => G._tables.get('tally');
        await __t.until(() => G.readyAt({ x: 0, z: 0 }) && B().stats.queued === 0 && Y().stats.queued === 0 && B().stats.loaded >= 9, 60000);
        const runs = () => Object.fromEntries(Object.entries(G.describe().byKind).map(([k, v]) => [k, v.runs]));
        const before = runs(), groups = [...B().chunks.values()].map(c => c.group);
        // the same function with a comment more: a new code hash, the same bytes out
        const orig = gens.buildings.run;
        const same = { ...gens.buildings, run: function* (ctx) { /* refactored, same result */ const r = orig(ctx); return r && typeof r.next === 'function' ? yield* r : r; } };
        const swap = await G.add(same).swap;
        const after = runs();
        const out = { swap, buildings: after.buildings - before.buildings, tally: (after.tally ?? 0) - (before.tally ?? 0), loaded: B().stats.loaded, same: [...B().chunks.values()].every((c, i) => c.group === groups[i]) };
        const radii = () => [...Y().chunks.values()].every(c => !c.group && c.colliders.circles[2] === 2);
        const changed = await G.add(tally(2)).swap;
        out.colliders = !!changed && radii() && G.add(tally(2)).swap === null;
        try { G.add({ ...tally(3), inputs: { b: { from: 'buildings', reach: Infinity } } }); }
        catch (err) { out.refused = err.code === 'gen-kind' && radii(); }
        out.restored = !!(await G.add(tally(1)).swap) && [...Y().chunks.values()].every(c => c.colliders.circles[2] === 1);
        E.dispose();
        return out;
      });
      check('the changed kind ran again in every loaded cell', r.buildings === r.loaded, JSON.stringify(r));
      check('the kind that reads it ran 0 times: its inputs came out the same, so its key is the one it had (early cutoff)', r.tally === 0 && r.swap.cutoff > 0 && r.swap.cutoff === r.swap.chunks.tally.same, JSON.stringify(r));
      check('no chunk was rebuilt: every cell keeps its group', r.same && r.swap.chunks.buildings.swapped === 0 && r.swap.chunks.tally.swapped === 0, JSON.stringify(r.swap));
      check('a parameter edit refreshes colliders without a mesh and a repeated save is a no-op', r.colliders, JSON.stringify(r));
      check('infinite input reach is refused before replacement and a valid update restores the original radii', r.refused && r.restored, JSON.stringify(r));
    },
  },
  {
    name: 'gen hot: a part model generator (the window) changes with no cell run at all, and every window is swapped in place by assetHot',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, frames, packs, THREE } = threedogGenTown, E = make({ threads: false, saveKey: 'gen-hot-part' });
        await E.start();
        E.view.focus.set(0, 0, 0);
        const G = E.gen, T = () => G._tables.get('buildings');
        await __t.until(() => G.readyAt({ x: 0, z: 0 }) && T().stats.queued === 0 && T().stats.loaded >= 9, 60000);
        await frames(E, 20);
        const windows = () => { const l = []; E.scene.traverse(o => { if ((o.isMesh || o.isInstancedMesh) && o.geometry?.boundingBox !== undefined) l.push(o); }); return l; };
        /* parts only: the shells are tens of metres wide */ const widest = () => { let w = 0; for (const m of windows()) { m.geometry.computeBoundingBox(); const x = m.geometry.boundingBox.max.x - m.geometry.boundingBox.min.x; if (x < 5) w = Math.max(w, x); } return w; };
        const runs0 = G.describe().runs, widthBefore = widest();
        // the same pack with the window generator one metre wider
        const wide = { ...packs[0].models, townWindow: function () { const g = packs[0].models.townWindow(); g.scale(2, 1, 1); return g; } };
        const t0 = performance.now(), rep = await E.dev.reloadAssets({ name: 'procedural-town', models: wide }), ms = performance.now() - t0;
        await frames(E, 5);
        const out = { ms, runs: G.describe().runs - runs0, widthBefore, widthAfter: widest(), names: rep.names, instanced: windows().filter(m => m.isInstancedMesh).length };
        E.dispose();
        return out;
      });
      check('no generator instance ran', r.runs === 0, JSON.stringify(r));
      check('the window generator was rebuilt and its copies changed in place', (r.names ?? []).includes('townWindow') && r.widthAfter > r.widthBefore, JSON.stringify(r));
      check(`the part swap took ${r.ms.toFixed(0)} ms over the loaded cells`, r.ms >= 0, '');
    },
  },
];
