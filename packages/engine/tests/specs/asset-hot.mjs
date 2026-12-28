// Asset hot swap (core/assets/assetHot.js): an edited generator / tuned params rebuild every live copy in place (props, templates' parts, vegetation),
// while the clock, the player and world state stay. Open-world example page; the models are registered by the test.
export const specs = [
  {
    // 不许绕开: every engine path that shows a named model (content props, vegetation, assets.model copies) must take part in the swap; a path that
    // keeps its own copy of the old geometry shows up here as an unchanged height
    name: '[guard] asset hot swap: reloadAssets / setParams swap props, multi-part copies and vegetation in place; clock and player untouched',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = __threedogThree, A = engine.assets, W = engine.world, tick = () => new Promise(res => setTimeout(res, 0));
        engine.dev.halt();
        const params = { h: { type: 'number', min: 0.1, max: 9, default: 1 } };
        const box = p => new T.BoxGeometry(1, p.h, 1);
        const group = n => () => { const g = new T.Group(); for (let i = 0; i < n; i++) { const m = new T.Mesh(new T.BoxGeometry(0.5, 0.5, 0.5), new T.MeshStandardMaterial()); m.position.y = i; g.add(m); } return g; };
        A.manifest({ name: 'hs', models: { hsBox: { build: box, params }, hsGroup: group(2) } });
        const p = engine.players.local.character.position, x = p.x + 6, z = p.z + 6;
        engine.content.load({ props: [{ id: 'hs-a', model: 'hsBox', x, z }, { id: 'hs-b', model: 'hsBox', x: x + 3, z }, { id: 'hs-g', model: 'hsGroup', x, z: z + 3 }] });
        const veg = engine.vegetation ? engine.vegetation.define('hsVeg', { model: 'hsBox', positions: [[x + 6, z], [x + 7, z + 1]] }) : null;
        await veg;
        for (let i = 0; i < 60 && !(W.view('hs-a') && W.view('hs-b') && W.view('hs-g')); i++) { engine.dev.step(0.05); await tick(); }
        const height = o => { let h = 0; o?.traverse(m => { if (m.isMesh) { m.geometry.computeBoundingBox(); h = Math.max(h, m.geometry.boundingBox.max.y - m.geometry.boundingBox.min.y); } }); return +h.toFixed(2); };
        const parts = o => { let n = 0; o?.traverse(m => { if (m.isMesh) n++; }); return n; };
        const vegH = () => { const g = (engine.has('vegetationDraw') && engine.gfx.vegetation)?.kind('hsVeg')?.geometry; if (!g) return null; g.computeBoundingBox(); return +(g.boundingBox.max.y - g.boundingBox.min.y).toFixed(2); };
        const now0 = engine.time.now('calendar'), pos0 = p.toArray().join(','), before = { a: height(W.view('hs-a')), b: height(W.view('hs-b')), g: parts(W.view('hs-g')), veg: vegH() };
        const viewA = W.view('hs-a');
        // the edit: new functions under the same names (what the new module of assets.js brings)
        const box2 = q => new T.BoxGeometry(1, q.h * 2, 1);
        const rep = await engine.dev.reloadAssets({ name: 'hs', models: { hsBox: { build: box2, params }, hsGroup: group(3) } });
        const after = { a: height(W.view('hs-a')), b: height(W.view('hs-b')), g: parts(W.view('hs-g')), veg: vegH(), same: W.view('hs-a') === viewA };
        const tuned = await A.setParams('hsBox', { h: 1.5 });
        const after2 = { a: height(W.view('hs-a')), veg: vegH(), values: A.paramsOf('hsBox')?.values };
        let typo = null; try { await A.setParams('hsBox', { hh: 2 }); } catch (err) { typo = String(err.message); }
        const unchanged = await engine.dev.reloadAssets({ name: 'hs', models: { hsBox: { build: box2, params }, hsGroup: A.builder('hsGroup') } });
        const tex0 = new T.Texture(), tex1 = new T.Texture();
        A.manifest({ name: 'hs', textures: { hsTex: tex0 } });
        await A.texture('hsTex');
        const texRep = await engine.dev.reloadAssets({ name: 'hs', textures: { hsTex: tex1 } }), tex = { got: await A.texture('hsTex') === tex1, names: texRep.names };
        const shared = new T.MeshBasicMaterial(), left = new T.MeshBasicMaterial(), right = new T.MeshBasicMaterial(), local = new T.MeshBasicMaterial();
        const buildPair = (a, b) => () => {
          const geo = new T.BoxGeometry();
          return new T.Group().add(new T.Mesh(geo, a), new T.Mesh(geo, b), new T.Mesh(geo, [a, b]));
        };
        const pack = (a, b) => ({ name: 'split', models: { split: { cache: false, build: buildPair(a, b) } } });
        A.manifest(pack(shared, shared));
        const first = await A.model('split', { batch: false }), second = await A.model('split', { batch: false });
        engine.scene.add(first, second);
        second.children[1].material = local;
        second.children[2].material = [local, shared];
        await engine.dev.reloadAssets(pack(left, right));
        const split = [first.children[0].material === left, first.children[1].material === right,
          first.children[2].material[0] === left, first.children[2].material[1] === right,
          second.children[1].material === local, second.children[2].material[0] === local, second.children[2].material[1] === right];
        const tower = material => ({ name: 'lod-swap', models: {
          hotTower: { cache: false, build: () => new T.Group().add(new T.Mesh(new T.BoxGeometry(), material)), lods: ['hotLow'] },
          hotLow: { cache: false, build: group(1) },
        } });
        const oldPaint = new T.MeshStandardMaterial(), nextPaint = new T.MeshStandardMaterial();
        A.manifest(tower(oldPaint));
        const original = await A.lod('hotTower', { distances: [10] });
        const detached = original.clone(), adopted = original.levels[1].object;
        original.removeLevel(10); engine.scene.add(adopted);
        const oldBuild = A.entries.get('hotTower').load;
        A.dropCopy(original);
        await engine.dev.reloadAssets(tower(nextPaint));
        const nextBuild = A.entries.get('hotTower').load;
        const lodSwap = [oldBuild !== nextBuild, oldBuild.users === 1, nextBuild.users === 1,
          adopted.children[0].material === nextPaint, detached.levels[0].object.children[0].material === oldPaint];
        engine.scene.add(detached);
        const thirdPaint = nextPaint.clone();
        await engine.dev.reloadAssets(tower(thirdPaint));
        const thirdBuild = A.entries.get('hotTower').load;
        lodSwap.push(detached.levels[0].object.children[0].material === thirdPaint,
          detached.levels[1].object.children[0].material === thirdPaint, adopted.children[0].material === thirdPaint,
          oldBuild.users === 0, nextBuild.users === 0, thirdBuild.users === 2);
        detached.removeFromParent(); adopted.removeFromParent(); A.dropCopy(adopted); A.dropCopy(detached);
        lodSwap.push(thirdBuild.users === 0);
        lodSwap.push(oldBuild.users === 0, nextBuild.users === 0);
        const coarse = group(3);
        const pairPack = (a, b) => ({ name: 'lod-paint', models: {
          paintFull: { cache: false, build: buildPair(a, b), lods: ['paintLow'] },
          paintLow: { cache: false, build: coarse },
        } });
        const base = new T.MeshStandardMaterial(), red = base.clone(), blue = base.clone();
        A.manifest(pairPack(base, base));
        const wrapper = await A.lod('paintFull', { distances: [10] });
        const live = wrapper.clone(), low = wrapper.levels[1].object;
        wrapper.removeLevel(10); engine.scene.add(low, live);
        A.dropCopy(wrapper);
        const [firstLow, secondLow, arrayLow] = low.children;
        low.remove(firstLow); low.add(firstLow);
        arrayLow.material = [local, base];
        await engine.dev.reloadAssets(pairPack(red, blue));
        const painted = o => o.children[0].material === red && o.children[1].material === blue &&
          o.children[2].material[0] === red && o.children[2].material[1] === blue;
        const paints = [firstLow.material === red, secondLow.material === blue, arrayLow.material[0] === local,
          arrayLow.material[1] === blue, painted(live.levels[0].object), painted(live.levels[1].object)];
        low.removeFromParent(); A.dropCopy(low);
        live.position.set(10000, 0, 10000); live.updateMatrixWorld(true); live.update(engine.camera);
        const wasFar = live.getCurrentLevel() === 1;
        const grow = pairPack(red, blue);
        grow.models.paintFull.build = group(4);
        const seen = [];
        const hook = A.onModel((root, name) => { if (name === 'paintFull') seen.push([root === live, root.levels?.length]); });
        try { await engine.dev.reloadAssets(grow); } finally { hook.remove(); }
        live.update(engine.camera);
        const shape = { seen, wasFar, levels: live.levels.length, parts: live.levels[0].object.children.length,
          active: live.getCurrentLevel(), lowUsers: A.entries.get('paintLow').load?.users ?? 0 };
        live.removeFromParent(); A.dropCopy(live);
        const d = engine.describe().assetSwaps;
        return { paints, shape, lodSwap, split, before, after, after2, rep, tuned, typo, tex, unchanged: unchanged.names, now: engine.time.now('calendar') === now0, pos: p.toArray().join(',') === pos0, d: d?.length ?? 0, hasVeg: !!veg };
      });
      check('a shared paint splitting across meshes and slots follows each full surface on both live and adopted levels', r.paints.every(Boolean), JSON.stringify(r.paints));
      check('onModel sees the rebuilt wrapper once with its final level table', JSON.stringify(r.shape.seen) === '[[true,1]]', JSON.stringify(r.shape));
      check('a changed full model drops incompatible far levels and their leases', r.shape.wasFar && r.shape.levels === 1 && r.shape.parts === 4 && r.shape.active === 0 && !r.shape.lowUsers, JSON.stringify(r.shape));
      check('an adopted low level follows the live material while an off-scene clone holds the old build', r.lodSwap.every(Boolean), JSON.stringify(r.lodSwap));
      check('shared materials split per mesh and slot without replacing local edits', r.split.every(Boolean), JSON.stringify(r.split));
      check('before: props 1 m tall, group of 2 parts', r.before.a === 1 && r.before.b === 1 && r.before.g === 2, JSON.stringify(r.before));
      check('reloadAssets: both prop copies now 2 m, the same objects (swapped in place)', r.after.a === 2 && r.after.b === 2 && r.after.same, JSON.stringify(r.after));
      check('a copy whose model gained a part has 3 parts, reported as partsChanged', r.after.g === 3 && r.rep.partsChanged?.includes('hsGroup'), JSON.stringify(r.rep));
      check('vegetation species from the model swapped too', !r.hasVeg || (r.before.veg === 1 && r.after.veg === 2), JSON.stringify([r.before.veg, r.after.veg]));
      check('setParams rebuilds with the tuned value (copies 3 m, vegetation too), paramsOf shows it', r.after2.a === 3 && (!r.hasVeg || r.after2.veg === 3) && r.after2.values?.h === 1.5, JSON.stringify(r.after2));
      check('a param typo throws naming the key', /hh/.test(r.typo ?? ''), r.typo);
      check('a game texture registered again under its name is swapped too', r.tex.got && r.tex.names.includes('hsTex'), JSON.stringify(r.tex));
      check('registering the same functions again swaps nothing', r.unchanged.length === 0, JSON.stringify(r.unchanged));
      check('clock and player position untouched; describe().assetSwaps lists the swaps', r.now && r.pos && r.d >= 2, JSON.stringify({ now: r.now, pos: r.pos, d: r.d }));
    },
  },
];
