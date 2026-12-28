// An item's use answers like an interaction's onUse: a failure, or a throw, means it was not used. The item stays, item:use stays quiet, the failure reaches the caller.
// Consume still removes first, so what a use does with the room it frees keeps working. Run: threedog test "Inventory use"
export const specs = [
  {
    name: '[guard] Inventory use: a use that answers a failure or throws keeps the item and what it wrote; a use that goes through consumes first, as before',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all: T } = window.threedogThreads, quiet = console.error;
        console.error = () => {};
        const E = mk(createEngine, 'inventory-use-' + Math.random());
        E.use(T.world(), T.inventory({ capacity: 2 }));
        await E.start();
        const I = E.inventory, used = [], out = {};
        E.events.on('item:use', x => used.push(x.item));
        let seen = null;
        I.define('refused', { name: 'R', stack: 1, consume: true, use: e => { e.vars.set('half'); return { ok: false, code: 'tooHealthy', facts: { hp: 100 } }; } });
        I.define('broken', { name: 'B', consume: true, use: () => { throw new Error('use broke'); } });
        I.define('potion', { name: 'P', stack: 1, consume: true, use: (e, { key }) => { seen = I.of().count('potion'); I.of().change('bottle', 1); return key; } });
        I.define('filler', { name: 'F', stack: 1 }); I.define('bottle', { name: 'E', stack: 1 });
        E.ops.allow(() => I.of().change('refused', 1, { data: { hp: 3 } }));
        const a = E.ops.run('inventory.use', { item: 'refused' });
        out.refused = { ok: a.ok, code: a.code, facts: a.facts, count: I.of().count('refused'), data: I.of().list()[0]?.data, flag: E.vars.get('half') ?? null, used: used.length };
        E.ops.allow(() => { I.of().change('refused', -1); I.of().change('broken', 1); });
        const b = E.ops.run('inventory.use', { item: 'broken' });
        out.broken = { ok: b.ok, code: b.code, count: I.of().count('broken'), used: used.length };
        E.dev.error = null; E.mod.get('freeze').release('error');
        I.define('async', { stack: 1, consume: true, use: () => Promise.resolve(false) });
        E.ops.allow(() => I.of().change('async', 1));
        const asyncUse = E.ops.run('inventory.use', { item: 'async' });
        out.promise = { ok: asyncUse.ok, count: I.of().count('async'), events: used.length };
        E.dev.error = null; E.mod.get('freeze').release('error');
        if (I.of().count('async')) E.ops.allow(() => I.of().change('async', -1));
        used.length = 0;
        const bag = I.of(), trade = bag.trade;
        bag.trade = () => ({ ok: false, code: 'locked', facts: { n: 2 } });
        const refusal = E.ops.run('inventory.trade', { take: 'broken', give: 'bottle' });
        bag.trade = trade;
        out.trade = [refusal.ok, refusal.code, refusal.facts?.n];
        // a full bag: drinking frees the slot the empty bottle goes in, the reason consume stays first
        E.ops.allow(() => { I.of().change('broken', -1); I.of().change('potion', 1); I.of().change('filler', 1); });
        const c = E.ops.run('inventory.use', { item: 'potion' });
        out.swap = { ok: c.ok, seen, potions: I.of().count('potion'), bottles: I.of().count('bottle'), used: [...used] };
        out.atomic = E.ops.list().find(o => o.name === 'inventory.use').atomic;
        E.dispose(); console.error = quiet;
        return out;
      });
      const J = JSON.stringify;
      check('async use rolls back consumption without item:use', !r.promise.ok && r.promise.count === 1 && r.promise.events === 0, J(r.promise));
      check('a wrapped trade refusal keeps its reason and facts', J(r.trade) === J([false,'locked',2]), J(r.trade));
      check('the failure reaches the caller with its code and facts', r.refused.ok === false && r.refused.code === 'tooHealthy' && r.refused.facts?.hp === 100, J(r.refused));
      check('the item stays, with its data, and no item:use', r.refused.count === 1 && r.refused.data?.hp === 3 && r.refused.used === 0, J(r.refused));
      check('what the use wrote before it said no goes back too', r.refused.flag === null, J(r.refused));
      check('a throw keeps the item, no item:use, and answers error', r.broken.ok === false && r.broken.code === 'error' && r.broken.count === 1 && r.broken.used === 0, J(r.broken));
      check('consume still removes first: the use sees it gone, and the freed slot takes the bottle', r.swap.ok && r.swap.seen === 0 && r.swap.potions === 0 && r.swap.bottles === 1 && r.swap.used.join() === 'potion', J(r.swap));
      check('the op says it rolls back', r.atomic === true);
    },
  },
];
