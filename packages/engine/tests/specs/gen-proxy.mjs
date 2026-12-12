// The far stand-in of a generated cell (an `engine: 'proxy'` kind: modules/gen/genProxy.js, drawn by modules/hlod through engine.stream.standIns).
// Guards: a second start of the same world merges nothing (neither gen nor hlod); the key of a stand-in has the keys of the part models it merged (a changed window generator makes the
// stand-in again and not the houses); driving into the town there is never a frame with neither the stand-in nor the full cell; the stand-in is KB-level and a small share of the full cell.
// Prints the measured sizes in the check labels (npm test -- --verbose). Run: npm test -- "gen proxy"
const url = '/tests/gen-town/';

export const specs = [
  {
    name: 'gen proxy: the second start of the town merges nothing (gen runs 0 proxies, hlod 0 merges) and draws the same stand-ins; the stand-in is KB-level and a small share of the full cell',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, fakeCache } = threedogGenTown, server = { files: new Map(), actions: {} };
        const session = async (tag, measure) => {
          const E = make({ threads: false, saveKey: 'gen-proxy-' + tag, far: true });
          fakeCache(E, server);
          E.stream.standIns.near = 60;
          await E.start();
          E.view.focus.set(0, 0, 0);
          const G = E.gen, P = () => G._tables.get('cellProxy'), B = () => G._tables.get('buildings'), S = () => E.gfx.hlod.stand.stats();
          await __t.until(() => G.readyAt({ x: 0, z: 0 }) && B().stats.queued === 0 && P().stats.queued === 0 && P().stats.loaded >= 9 && S().merging === 0 && S().merged >= 1, 90000);
          const d = G.describe(), out = { proxyRuns: d.byKind.cellProxy?.runs ?? 0, proxyHits: d.byKind.cellProxy?.hits ?? 0, genMerges: d.proxyMerges, hlodMerges: S().mergeCalls, merged: S().merged, bytes: S().bytes, triangles: S().triangles };
          if (measure) {   // the full cells' triangles: the shell and every copy of every part
            const tri = g => (g.index?.count ?? g.attributes.position.count) / 3;
            let full = 0, houses = 0;
            for (const c of B().chunks.values()) { if (!c.group) continue; houses++; c.group.traverse(o => { if (o.isMesh) full += tri(o.geometry); }); }
            Object.assign(out, { fullTriangles: full, cellsWithHouses: houses, proxyBytesPerCell: P().stats.bytes / Math.max(1, houses), proxyTrianglesGen: P().stats.triangles });
          }
          E.assets.store.flush();
          E.dispose();
          return out;
        };
        const first = await session('1', true), second = await session('2', false);
        return { first, second };
      });
      const { first: a, second: b } = r;
      check('the first start merged the stand-ins (gen made proxies, hlod took them as they were)', a.proxyRuns >= 9 && a.genMerges >= 9 && a.hlodMerges === 0 && a.merged >= 1, JSON.stringify(a));
      check('the second start: gen ran 0 proxies and made 0 merges, hlod merged 0 (mergeCommon calls), the stand-ins are drawn all the same', b.proxyRuns === 0 && b.proxyHits >= 9 && b.genMerges === 0 && b.hlodMerges === 0 && b.merged === a.merged, JSON.stringify(b));
      const share = a.proxyTrianglesGen / a.fullTriangles;
      check(`triangles of the stand-ins are ${(share * 100).toFixed(1)}% of the full cells' (limit 15%; ${a.proxyTrianglesGen} of ${a.fullTriangles})`, a.fullTriangles > 0 && share <= 0.15, JSON.stringify(a));
      check(`a stand-in is ${(a.proxyBytesPerCell / 1024).toFixed(1)} KB per cell with houses (limit 64 KB)`, a.proxyBytesPerCell > 0 && a.proxyBytesPerCell <= 64 * 1024, JSON.stringify(a));
    },
  },
  {
    name: 'gen proxy: a changed part generator (the window) runs no houses but makes the stand-ins again, and the far view has the new window',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, packs, THREE } = threedogGenTown, E = make({ threads: false, saveKey: 'gen-proxy-part', kinds: null, far: true });
        const put = (cx, cz) => Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, cx * 64 + 32, 5, cz * 64 + 32, 1);
        // one little hall per cell with a window on it: the part model is in the houses' output at every level of detail
        E.gen.add([{ name: 'shop', cell: 64, show: { distance: 200 }, run: ctx => {
          const x = ctx.cell.x0, z = ctx.cell.z0, o = 10;
          return { shell: { position: Float32Array.of(x + o, 0, z + o, x + o + 12, 0, z + o, x + o + 12, 6, z + o, x + o, 6, z + o), color: Float32Array.of(1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0), index: Uint32Array.of(0, 1, 2, 0, 2, 3) },
            parts: [{ model: 'townWindow', m: Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x + o + 6, 3, z + o + 0.1, 1) }], colliders: new Float32Array(0) };
        } }][0]);
        E.gen.add({ name: 'shopProxy', cell: 64, inputs: { s: { from: 'shop', lod: 2 } }, engine: 'proxy', show: { far: true } });
        E.stream.standIns.near = 60;
        await E.start();
        E.view.focus.set(32, 0, 32);
        const G = E.gen, P = () => G._tables.get('shopProxy'), S = () => E.gfx.hlod.stand;
        await __t.until(() => P()?.stats.loaded >= 4 && P().stats.queued === 0 && S().stats().merging === 0 && S().stats().merged >= 1, 60000);
        const runs = () => Object.fromEntries(Object.entries(G.describe().byKind).map(([k, v]) => [k, v.runs]));
        // the width of the window in a stand-in: the part's own entry of the output, and the mesh the table draws
        const width = () => { let w = 0; for (const c of P().chunks.values()) for (const m of c.out?.meshes ?? []) if (m.model) { let lo = Infinity, hi = -Infinity; for (let i = 0; i < m.position.length; i += 3) { lo = Math.min(lo, m.position[i]); hi = Math.max(hi, m.position[i]); } w = Math.max(w, hi - lo); } return w; };
        const drawn = () => { let w = 0; for (const s of S().cells.values()) for (const p of s.proxy) { const b = new THREE.Box3().setFromBufferAttribute(p.geometry.attributes.position); if (b.max.x - b.min.x < 5) w = Math.max(w, b.max.x - b.min.x); } return w; };
        const before = { runs: runs(), width: width(), drawn: drawn(), loaded: P().stats.loaded };
        const wide = { ...packs[0].models, townWindow: function () { const g = packs[0].models.townWindow(); g.scale(2, 1, 1); return g; } };
        await E.dev.reloadAssets({ name: 'procedural-town', models: wide });
        await __t.until(() => drawn() > before.drawn * 1.5, 30000).catch(() => {});
        const after = { runs: runs(), width: width(), drawn: drawn() };
        E.dispose();
        return { before, after };
      });
      const { before: a, after: b } = r, d = k => (b.runs[k] ?? 0) - (a.runs[k] ?? 0);
      check('the houses ran 0 times (their keys did not change)', d('shop') === 0, JSON.stringify(r));
      check('every loaded stand-in was made again (the key has the key of the window model)', d('shopProxy') === a.loaded && a.loaded >= 4, JSON.stringify(r));
      check('the stand-in output has the new window (2x as wide)', Math.abs(b.width / a.width - 2) < 0.01, JSON.stringify(r));
      check('the far view draws the new window', b.drawn > a.drawn * 1.5, JSON.stringify(r));
    },
  },
  {
    name: 'gen proxy: the stand-in of a cell stays while its full cell is not ready, even with the camera inside the switch distance, and goes when the full cell is there',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make } = threedogGenTown, E = make({ threads: false, saveKey: 'gen-proxy-gate', far: true });
        E.stream.standIns.near = 60;
        await E.start();
        const G = E.gen, P = () => G._tables.get('cellProxy'), B = () => G._tables.get('buildings'), S = () => E.gfx.hlod.stand, K = '0,0';
        const at = x => { E.camera.position.set(x, 14, 20); E.camera.lookAt(x + 40, 4, 20); E.camera.updateMatrixWorld(); E.view.focus.set(x, 0, 20); };
        at(-400);
        await __t.until(() => B() && P() && !B().chunks.has(K) && !P().chunks.has(K), 30000);   // the start was at the origin: K is let go first
        // the full cell of K is held back (its houses are slow to come, as on a slow machine); everything else loads as usual
        let release; const gate = new Promise(res => { release = res; });
        const make0 = B()._generate.bind(B());
        B()._generate = async (c, ...a) => { if (c.key === K) await gate; return make0(c, ...a); };
        at(-100);
        const shown = () => { const s = S().cells.get(K); return !!s && s.proxy.some(p => p.visible && p.parent); };
        await __t.until(shown, 60000);
        const far = S().cells.get(K).far;
        at(20);   // inside the switch distance: the cell looks near, but its houses are not there
        for (let i = 0; i < 20; i++) await new Promise(res => { const h = E.onFrame(() => { h.remove(); res(); }); });
        const during = { shown: shown(), full: B().chunks.get(K)?.state, far: S().cells.get(K)?.far };
        release();
        await __t.until(() => B().chunks.get(K)?.state === 'ready' && S().cells.get(K)?.far === false, 60000);
        await new Promise(res => { const h = E.onFrame(() => { h.remove(); res(); }); });
        const full = B().chunks.get(K), after = { shown: shown(), far: S().cells.get(K).far, groupVisible: !full.group || full.group.visible };
        E.dispose();
        return { farFirst: far, during, after };
      });
      check('the stand-in showed first (the full cell was not there)', r.farFirst === true, JSON.stringify(r));
      check('inside the switch distance with the full cell not ready the stand-in is still drawn', r.during.shown && r.during.full !== 'ready' && r.during.far === true, JSON.stringify(r));
      check('when the full cell is ready the stand-in goes and the cell is drawn', !r.after.shown && r.after.far === false && r.after.groupVisible, JSON.stringify(r));
    },
  },
  {
    name: 'gen proxy: driving into the town there is no frame with neither the stand-in nor the full cell on a cell that showed its stand-in',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        // no worker and a fast car: the full cells are still being made when the camera is already inside the switch distance
        const { make, THREE } = threedogGenTown, E = make({ threads: false, saveKey: 'gen-proxy-drive', far: true });
        E.stream.standIns.near = 100;
        await E.start();
        const G = E.gen, P = () => G._tables.get('cellProxy'), B = () => G._tables.get('buildings'), S = () => E.gfx.hlod.stand;
        const at = x => { E.camera.position.set(x, 14, 20); E.camera.lookAt(x + 40, 4, 20); E.camera.updateMatrixWorld(); E.view.focus.set(x, 0, 20); };
        at(-300);
        await __t.until(() => P()?.stats.loaded >= 4 && P().stats.queued === 0, 60000);
        const seen = new Set(), fr = new THREE.Frustum(), pm = new THREE.Matrix4();
        let bad = 0, frames = 0, handedOver = 0, worst = null, farNow = 0;
        const check1 = () => {
          frames++;
          E.camera.updateMatrixWorld(); fr.setFromProjectionMatrix(pm.multiplyMatrices(E.camera.projectionMatrix, E.camera.matrixWorldInverse));
          for (const [key, c] of P().chunks) {
            if (c.state !== 'ready' || !c.sphere || !fr.intersectsSphere(c.sphere)) continue;
            // a cell past the stand-in table's range (1.25 x the view range from every source) is let go on purpose: it is judged again when it comes back
            if (E.stream.standIns.cells.get(key)?.state !== 'view') { seen.delete(key); continue; }
            const s = S().cells.get(key), f = B().chunks.get(key);
            const proxy = !!s && s.proxy.some(p => p.visible && p.parent), full = !!f && f.state === 'ready' && !!s && !s.far && (!f.group || f.group.visible);
            if (proxy) { seen.add(key); farNow++; }
            if (seen.has(key) && !proxy && !full) { bad++; worst ??= { key, x: E.camera.position.x, far: s?.far, fullState: f?.state, hasProxy: s?.proxy.length }; }
            if (seen.has(key) && !proxy && full) handedOver++;
          }
        };
        const h = E.onFrame(check1);
        for (let x = -300; x <= 40; x += 6) { at(x); await new Promise(res => { const hh = E.onFrame(() => { hh.remove(); res(); }); }); }
        h.remove();
        E.dispose();
        return { bad, frames, handedOver, seen: seen.size, worst, farNow };
      });
      check('the drive showed stand-ins and handed some over to the full cell (not a vacuous run)', r.seen >= 3 && r.handedOver >= 3, JSON.stringify(r));
      check('no frame had neither (checked on every cell in view that had shown its stand-in)', r.bad === 0, JSON.stringify(r));
    },
  },
];
