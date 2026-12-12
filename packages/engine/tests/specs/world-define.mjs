// world.add handle, world.define (present / simulate / parts) and the part base (world.definePart): handle remove, define unload, part membership.
// On the open-world test page; ops.allow lets the test write records outside a fixed step.
export const specs = [
  {
    name: 'world handle remove: add returns { id, get, set, remove }; set patches, remove deletes the record, get is undefined after',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const W = engine.world, p = engine.players.local.character.position, out = {};
        let h;
        engine.ops.allow(() => { h = W.add({ id: 'wd-a', kind: 'wdbox', position: [p.x + 3, 0, p.z], hp: 5 }); });
        out.keys = Object.keys(h).sort().join();
        out.got = h.get() === W.get('wd-a') && h.id === 'wd-a';
        engine.ops.allow(() => { h.set({ hp: 4 }); });
        out.hp = W.get('wd-a').hp;
        engine.ops.allow(() => h.remove());
        out.gone = h.get() === undefined && !W.records.has('wd-a');
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('the handle has id, get, set, remove', r.keys === 'get,id,remove,set' && r.got, J);
      check('set patches the record, remove deletes it', r.hp === 4 && r.gone, J);
    },
  },
  {
    name: 'define unload: define names present / simulate / parts, a second define replaces only what it names, the handle removes only its own',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const W = engine.world, p = engine.players.local.character.position, out = {};
        let built = 0, nears = 0;
        const hp = W.define('wdk', { present: rec => { built++; return new __threedogThree.Object3D(); } });
        const hs = W.define('wdk', { simulate: { near: () => { nears++; } } });   // names only simulate: the presenter stays
        engine.ops.allow(() => W.add({ id: 'wd-k', kind: 'wdk', position: [p.x + 2, 0, p.z] }));
        W.refresh();
        engine.dev.step?.(3);
        out.built = built; out.view = !!W.view('wd-k'); out.simulated = nears > 0;
        hs.remove();
        const n = nears; engine.dev.step?.(3);
        out.simStopped = nears === n; out.stillView = !!W.view('wd-k');
        hp.remove(); W.refresh();
        out.viewGone = !W.view('wd-k');
        let bad = null; try { W.define('wdk', { presnt: 1 }); } catch (e) { bad = e.code ?? e.message; }
        out.bad = bad;
        engine.ops.allow(() => W.remove('wd-k'));
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('present and simulate defined by two calls both work', r.built >= 1 && r.view && r.simulated, J);
      check('removing the simulate handle stops simulation and leaves the model; removing the present handle drops the model', r.simStopped && r.stillView && r.viewGone, J);
      check('an unknown key in define throws', !!r.bad, J);
    },
  },
  {
    name: 'part membership: the world calls attach / detach as records gain, change, lose the field and go; per-part grid; a load re-attaches; one owner per part',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, p = engine.players.local.character.position, out = {}, log = [];
        const a = W.definePart('wdMember', { attach: (rec, old) => { log.push(`attach ${rec.id} ${old ?? '-'}`); return old ?? `s-${rec.id}`; }, detach: (id, st) => log.push(`detach ${id} ${st}`) });
        W.define('wdp', { parts: { wdMember: { tag: 'kind-def' } } });
        engine.ops.allow(() => {
          W.add({ id: 'wd-near', kind: 'wdp', position: [p.x + 2, 0, p.z], wdMember: { n: 1 } });
          W.add({ id: 'wd-far', kind: 'wdp', position: [p.x + 500, 0, p.z], wdMember: { n: 1 } });
          W.add({ id: 'wd-none', kind: 'wdp', position: [p.x + 3, 0, p.z] });
        });
        out.members = [...W.partItems('wdMember').keys()].sort();
        out.state = W.partState('wdMember', 'wd-near');
        const near = []; W.partNear('wdMember', p, 20, r => near.push(r.id)); out.near = near;
        engine.ops.allow(() => { W.set('wd-near', { wdMember: { n: 2 } }); W.set('wd-far', { wdMember: undefined }); W.remove('wd-none'); });
        out.after = [...W.partItems('wdMember').keys()].sort();
        engine.ops.allow(() => W.move('wd-near', [p.x + 400, 0, p.z]));
        const moved = []; W.partNear('wdMember', p, 20, r => moved.push(r.id)); out.moved = moved;
        log.length = 0;
        await engine.saves.save('wd-part'); await engine.saves.load('wd-part'); await engine.saves.erase('wd-part');
        out.load = [...log];
        let dup = null; try { W.definePart('wdMember', { attach() {} }); } catch (e) { dup = e.code; }
        out.dup = dup;
        let bad = null; try { W.definePart('wdOther', {}); } catch (e) { bad = e.code; }
        out.bad = bad;
        a.remove();
        out.gone = W.partItems('wdMember').size;
        engine.ops.allow(() => { W.remove('wd-near'); });
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('[guard] attach for each record carrying the field, with the kind-defined part ignored for membership', r.members.join() === 'wd-far,wd-near' && r.state === 's-wd-near', J);
      check('the part grid holds only carriers near the point', r.near.join() === 'wd-near', J);
      check('a field set to undefined detaches, a removal detaches, a change attaches again with the old state', r.after.join() === 'wd-near', J);
      check('a move moves the record inside the part grid', r.moved.length === 0, J);
      check('a load detaches every old carrier and attaches the new records', r.load.some(l => l.startsWith('detach wd-near')) && r.load.some(l => l === 'attach wd-near -'), J);
      check('a second owner is refused, a part with neither check nor attach is refused, removing the handle detaches all', r.dup === 'world-part' && r.bad === 'world-part' && r.gone === 0, J);
    },
  },
];
