// A whole replacement inventory in ~50 lines, written only against the public core (events, ops, saves): the proof that the inventory contract
// (modules/gameplay/inventory.contract.js) is small enough to meet. The shared contract check runs it exactly like the engine's own inventory.
// Deliberately plain: one bag of counts, no stacks / slots / weight / UI. A game that wants those wraps or replaces methods, not the engine.
export function fakeInventory() {
  const defs = new Map(), bags = new Map([['player', new Map()]]);
  const bag = id => { if (!bags.has(id)) bags.set(id, new Map()); return bags.get(id); };
  let e = null;
  const change = (id, item, n) => {
    const b = bag(id), have = b.get(item) ?? 0, next = have + n;
    if (next < 0) return { ok: false, code: 'not-enough', count: have };
    if (next) b.set(item, next); else b.delete(item);
    e.events.emit(n > 0 ? 'item:add' : 'item:remove', { container: id, actor: e.ops.actor, id: item, count: Math.abs(n), total: next });   // every bag, named
    return { ok: true, count: next };
  };
  class Container {
    constructor(id) { this.id = id; }
    count(item) { return bag(this.id).get(item) ?? 0; }
    has(item, n = 1) { return this.count(item) >= n; }
    change(item, by) { return change(this.id, item, by); }
  }
  const trade = (take, give) => { const b = api.of(); for (const [k, n] of Object.entries(give)) if (!b.has(k, n)) return false; for (const [k, n] of Object.entries(give)) b.change(k, -n); for (const [k, n] of Object.entries(take)) b.change(k, n); return true; };
  const api = {
    define(id, def = {}) { defs.set(id, { name: id, ...def }); return { name: id, remove: () => defs.delete(id) }; },
    item: id => defs.get(id) ?? { name: id },
    // the class of every container: a game's weight rule wraps Container.prototype.change
    Container,
    of: (actor = e.players.localId) => new Container(typeof actor === 'string' ? actor : actor.id),   // an actor's bag is the container with its id
    transfer(from, to, item, n = 1) { if ((bag(from).get(item) ?? 0) < n) return false; change(from, item, -n); return change(to, item, n).ok; },
    removeContainer: id => id !== 'player' && bags.delete(id),
    trackDirty: () => null,
    // net sync: every bag as plain data and back (silent, like a load); a null entry empties that bag, only: true empties the bags not in data
    contents: () => Object.fromEntries([...bags].map(([id, b]) => [id, Object.fromEntries(b)])),
    setContents(data, { only = false } = {}) {
      if (only) for (const id of bags.keys()) if (!(id in data)) bags.set(id, new Map());
      for (const [id, items] of Object.entries(data)) bags.set(id, new Map(Object.entries(items ?? {})));
    },
    // content renames: a bag saved under an old authored id moves to the new one (null drops it)
    renameIds(map) { for (const [a, b] of Object.entries(map)) if (bags.has(a)) { if (b !== null) bags.set(b, bags.get(a)); bags.delete(a); } },
  };
  return {
    name: 'inventory', type: 'rules',
    install(engine) {
      e = engine;
      e.saves.define('inventory', { version: 1, save: () => ({ items: Object.fromEntries(bag('player')) }), load: d => { bags.set('player', new Map(Object.entries(d?.items ?? {}))); } });
      e.saves.define('containers', { version: 2, save: () => ({}), load() {} });   // the contract lists it: the real inventory keeps its boxes here
      e.ops.define('inventory.transfer', { args: { from: 'string', to: 'string', item: 'string', n: 'int?' }, run: (e, a) => api.transfer(a.from, a.to, a.item, a.n) });
      e.ops.define('inventory.trade', { args: { take: 'any', give: 'any' }, run: (e, a) => trade(a.take, a.give) });
      e.ops.define('inventory.use', { args: { item: 'string' }, can: (e, a) => api.of().has(a.item) || 'notEnough', run: (e, a) => { e.events.emit('item:use', { id: a.item }); return api.of().change(a.item, -1); } });
      e.ops.define('inventory.drop', { args: { item: 'string' }, can: (e, a) => api.of().has(a.item) || 'notEnough', run: (e, a) => api.of().change(a.item, -1) });
      return api;
    },
    describe: () => ({ items: Object.fromEntries(bag('player')) }),
  };
}
