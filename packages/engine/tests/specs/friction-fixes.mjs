// External-game friction fixes: inventory pauseGame, atomic trade + undo, pickup failure reason through interaction.use, teleport-then-lookAt, static model without Animator warnings.

export const specs = [
  {
    name: 'Friction: inventory pauseGame freezes while open; trade is all-or-nothing and undoable',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const I = engine.inventory;
        I.define('key1', { name: 'rusty key', stack: 1 }); I.define('key2', { name: 'gold key', stack: 1 }); I.define('gem', { name: 'gem', stack: 1 });
        const out = {};
        I.pauseGame = true; engine.ui.open('inventory'); out.frozenOpen = engine.time.frozen; engine.ui.close('inventory'); out.frozenClosed = engine.time.frozen;
        I.pauseGame = false; engine.ui.open('inventory'); out.frozenOff = engine.time.frozen; engine.ui.close('inventory');
        const bag = I.of(), cap0 = bag.capacity; bag.capacity = bag.slotsUsed + 2;   // the bag may already hold starting items
        engine.ops.allow(() => { I.of().change('key1', 1, { silent: true, data: { rust: 3 } }); I.of().change('gem', 1, { silent: true }); });
        out.fullAdd = I.of().change('key2', 1, { silent: true });   // bag full: a plain add fails
        const args = { take: 'key1', give: 'key2' };
        out.can = engine.ops.can('inventory.trade', args);
        const t = engine.ops.run('inventory.trade', args);
        out.trade = { ok: t.ok, key1: I.of().count('key1'), key2: I.of().count('key2'), gem: I.of().count('gem') };
        out.badReason = engine.ops.run('inventory.trade', { take: 'key1', give: 'gem' }).code;   // key1 is gone now
        const u = engine.ops.undo('inventory.trade', args, t.value);
        out.undo = { ok: u.ok, key1: I.of().count('key1'), key2: I.of().count('key2'), data: I.of().list().find(x => x.id === 'key1')?.data };
        const full = engine.ops.run('inventory.trade', { take: 'gem', give: 'key2', giveN: 2 });   // two keys cannot fit after removing one gem
        out.fullReason = full.code; out.afterFull = { key1: I.of().count('key1'), gem: I.of().count('gem'), key2: I.of().count('key2') };
        bag.capacity = cap0;
        const actor = 'trade-guard', opts = { actor }, shop = I.of(actor, { capacity: 2 });
        const trade = { take: 'key1', takeN: 2, give: 'key2' };
        const change = (id, n, data) => engine.ops.allow(() => shop.change(id, n, { silent: true, data }));
        change('key1', 1, { rust: 1 }); change('key1', 1, { rust: 2 });
        const keys = shop.list().map(x => x.key);
        const receipt = structuredClone(engine.ops.run('inventory.trade', trade, opts).value);
        const undo = () => engine.ops.undo('inventory.trade', trade, receipt, opts);
        change('gem', 1);
        const rev = engine.ops.revision, removed = [];
        const watch = shop.on('remove', x => { if (x.id === 'key2') removed.push(shop.count('key1')); });
        out.refused = undo().code === 'full' && engine.ops.revision === rev && !removed.length && shop.count('key2') === 1 && !shop.count('key1');
        change('gem', -1);
        out.retry = undo().ok && keys.every((k, i) => shop.get(k)?.data.rust === i + 1) && removed.join() === '2';
        receipt.took[0].data.rust = 7;
        out.isolated = shop.get(keys[0])?.data.rust === 1 && Object.isFrozen(shop.get(keys[0]).data);
        watch.remove();
        const again = engine.ops.run('inventory.trade', trade, opts).value;
        change('key2', -1); change('key2', 1, { rare: true });
        out.missing = engine.ops.undo('inventory.trade', trade, again, opts).code === 'notEnough' && shop.count('key2') === 1 && !shop.count('key1');
        return out;
      });
      check('pauseGame: true freezes while open and unfreezes on close; false does not freeze', r.frozenOpen === true && r.frozenClosed === false && r.frozenOff === false, JSON.stringify(r));
      check('trade works in a full bag, and fails with notEnough when A is missing', r.fullAdd?.ok === false && r.fullAdd.code === 'full' && r.can.ok && r.trade.ok && r.trade.key1 === 0 && r.trade.key2 === 1 && r.trade.gem === 1 && r.badReason === 'notEnough', JSON.stringify(r));
      check('undo with no space keeps payment, events and revision unchanged', r.refused, JSON.stringify(r));
      check('retry restores both entry keys before observers run', r.retry, JSON.stringify(r));
      check('restored data is frozen and independent of a cloned receipt', r.isolated, JSON.stringify(r));
      check('another entry of the payment kind cannot fund undo', r.missing, JSON.stringify(r));
      check('trade undo gives A back with its data and takes B away', r.undo.ok && r.undo.key1 === 1 && r.undo.key2 === 0 && r.undo.data?.rust === 3, JSON.stringify(r.undo));
      check('failed trade (does not fit) changes nothing and says full', r.fullReason === 'full' && r.afterFull.gem === 1 && r.afterFull.key1 === 1 && r.afterFull.key2 === 0, JSON.stringify(r.afterFull));
    },
  },
  {
    name: 'Friction: pickup in a full bag fails interaction.use with code full (one failure shape; reason throws)',
    url: '/?cutscene=skip',
    async run({ check, ev, frames }) {
      await ev(() => {
        const I = engine.inventory; I.define('gem', { name: 'gem', stack: 1 }); I.define('ring', { name: 'ring', stack: 1 });
        engine.ops.allow(() => I.of().change('gem', 1, { silent: true })); I.of().capacity = 1;
        const p = engine.control.position();
        engine.world.add({ kind: 'pickup', position: [p.x + 0.3, p.y ?? 0, p.z], id: 'p-full', pickup: { give: 'ring' } });
      });
      await frames(10);
      const r = await ev(() => {
        // a failed result has code, never a reason field
        const hasReason = o => 'reason' in o;
        const res = engine.ops.run('interaction.use', { id: 'p-full' }); const trap = hasReason(res);
        const t = engine.ops.allow(() => engine.inventory.of().trade('ring', 'gem')); const trap2 = hasReason(t);
        return { res, trap, trade: { ok: t.ok, code: t.code }, trap2, still: !!engine.world.get('p-full') };
      });
      check('full bag: interaction.use fails with code full (no reason field), and the pickup stays on the ground', !r.res.ok && r.res.code === 'full' && r.trap === false && r.still, JSON.stringify(r));
      check('direct container.trade refusal is failure(): code notEnough (no reason field)', r.trade.ok === false && r.trade.code === 'notEnough' && r.trap2 === false, JSON.stringify(r));
    },
  },
  {
    name: 'Friction: first person teleport then lookAt uses the new position; a clip-less model gets no Animator warning',
    url: '/tests/cameras/index.html?cam=follow',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const fp = engine.cameras.add(rigs.firstPersonRig({ height: 1.6 }), { priority: 10, blend: 0 });
        engine.dev.step(0.1);
        const P = engine.players.local.character; P.placeAt([60, 0, 80]);
        const eyeY = P.root.position.y + 1.6;
        fp.rig.lookAt([60, eyeY, 70]);   // 10 m straight ahead (-z), level with the new eye
        const out = { yaw: fp.rig.yaw, pitch: fp.rig.pitch };
        const warns = [], w = console.warn; console.warn = (...a) => { warns.push(String(a[0])); w(...a); };
        const g = new THREE.Group(), a = engine.assets.animate(g, { states: { idle: { clip: 'Idle' } } });
        out.got = a.go('idle'); a.action('wave'); a.dispose();
        console.warn = w;
        out.warns = warns.filter(x => /idle|Idle|clip|animState/.test(x)); out.has = a.hasClips;
        return out;
      });
      check('lookAt right after placeAt aims from the new eye (yaw 0, level)', Math.abs(r.yaw) < 0.01 && Math.abs(r.pitch) < 0.01, JSON.stringify(r));
      check('animate() on a model without clips: no warning, go() returns null', r.got === null && r.warns.length === 0 && r.has === false, JSON.stringify(r));
    },
  },
];
