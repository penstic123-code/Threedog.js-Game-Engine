// Browser side: inventory ops and the 'inventory' UI part. Everything a player decides to do with items (move, use, drop) is an op, so the default window,
// a game's own window, dialogue, the dev bridge and tests all run the same can / run (recipes/03-shared-ops.md).
// The window is a UI part (recipes/11-ui.md): the engine owns opening / closing (key, Esc, input lock), the part only draws.
//   engine.ui.set('inventory', false)                     no inventory window at all (no DOM is ever built)
//   engine.ui.set('inventory', { drop: true })            default window with a Drop button per row
//   engine.ui.set('inventory', (engine) => ({ show: d => …, update: d => …, hide: () => …, dispose: () => … }))   your own
import { esc, iconHTML as icon, injectUICSS } from '../../ui/browserUI.js';
import { isThenable, syncOnly } from '../../core/base/validate.js';
import { reportError } from '../../core/base/errors.js';
import { isRunFailure } from '../../core/ops/opsFail.js';
import { copyData } from './Container.js';
import { canUndoTrade, placeIn, publishChanges, sameStock } from './boxOps.js';
import { placeY } from '../../core/scene/ground.js';

/** Texts of the inventory window, the got / full toasts and the ops (zh-CN and en) @internal */
export const INVENTORY_STRINGS = {
  'zh-CN': { 'module.inventory': '背包', 'inventory.title': '背包', 'inventory.action': '背包', 'inventory.empty': '背包是空的。', 'inventory.full': '背包满了',
    'inventory.got': '获得 {icon} {name} ×{n}', 'inventory.use': '使用', 'inventory.drop': '丢下' },
  en: { 'module.inventory': 'inventory', 'inventory.title': 'Inventory', 'inventory.action': 'Inventory', 'inventory.empty': 'Your bag is empty.', 'inventory.full': 'Inventory full',
    'inventory.got': 'Got {icon} {name} ×{n}', 'inventory.use': 'Use', 'inventory.drop': 'Drop' },
};

/** Data the 'inventory' part receives in show / update @internal */
export function windowData(inv) {
  const e = inv.engine, bag = inv.of();
  return {
    title: e.i18n.t('inventory.title'),
    hint: e.input.label(inv.action),
    // strip non-cloneable item callbacks so remote hosts can structured-clone the row data
    items: bag.list().map(it => ({ ...it, def: { ...it.def, usable: typeof it.def.use === 'function', use: undefined, canUse: undefined } })),
    capacity: bag.capacity, used: bag.slotsUsed, weight: bag.weight, maxWeight: bag.maxWeight,
    close: () => e.ui.close('inventory'),
    runOp: (op, item) => e.ops.run(op, { item }),
  };
}

/**
 * Default 'inventory' part: the list window. Rows of items with a use function get a Use button; options.drop adds a Drop button. Buttons run ops.
 * The game can replace the body with ui.templates.inventory(data, { esc, t, icon }).
 * @internal
 */
export function inventoryWindow(e, o = {}) {
  let el = null, cur = null;
  const tools = { esc, t: (k, p) => e.i18n.t(k, p), icon };
  const row = it => {
    const btn = (op, k) => `<button class="threedog-btn" type="button" data-op="${op}" data-key="${esc(it.key)}">${esc(e.i18n.t(k))}</button>`;
    const acts = ((it.def.usable || typeof it.def.use === 'function') ? btn('inventory.use', 'inventory.use') : '') + (o.drop ? btn('inventory.drop', 'inventory.drop') : '');
    return `<div class="threedog-row"><span class="threedog-icon">${icon(it.def)}</span>
      <span class="threedog-row-main"><b>${esc(it.def.name)}</b><div class="threedog-row-sub">${esc(it.def.desc || '')}</div></span>
      <span class="threedog-count">×${it.count}</span>${acts}</div>`;
  };
  const draw = d => {
    const tpl = e.ui.templates.inventory;
    const body = tpl ? tpl(d, tools) : d.items.length ? `<div class="threedog-list">${d.items.map(row).join('')}</div>` : `<p class="threedog-empty">${esc(e.i18n.t('inventory.empty'))}</p>`;
    el.innerHTML = `<div class="threedog-win-head"><span>${esc(d.title)}</span><span><span class="threedog-win-hint">${esc(d.hint)}</span> `
      + `<button class="threedog-btn threedog-close" type="button">${esc(e.i18n.t('common.close'))}</button></span></div>${body}`;
  };
  return {
    show(d) {
      cur = d;
      if (!el) {   // built on first open: a game that never opens it (or turned it off) has no inventory DOM
        injectUICSS();
        el = document.createElement('div'); el.className = 'threedog-ui threedog-win threedog-win-inventory'; e.ui.root.appendChild(el);
        el.addEventListener('click', ev => {
          const b = /** @type {HTMLElement} */ (ev.target).closest?.('button'); if (!b) return;
          if (b.classList.contains('threedog-close')) (cur?.close ? cur.close() : e.ui.close('inventory'));
          else if (b.dataset.op) (cur?.runOp ? cur.runOp(b.dataset.op, b.dataset.key) : e.ops.run(b.dataset.op, { item: b.dataset.key }));
        });
      }
      el.hidden = false; draw(d);
    },
    update(d) { cur = d; if (el && !el.hidden) draw(d); },
    hide() { cur = null; if (el) el.hidden = true; },
    get el() { return el; },   // the UI choice cursor moves over its Use / Drop / Close buttons (gamepad-only play)
    dispose() { cur = null; el?.remove(); el = null; },
  };
}

/** Where an actor stands (engine.liveActorPosition: the player body, a vehicle, a world record) @internal */
const posOf = (e, actor) => e.liveActorPosition(actor);

/** Define inventory.transfer / inventory.use / inventory.drop @internal */
export function defineInventoryOps(e, ctx, inv) {
  const box = id => inv._containers.map.get(id);
  const own = ctx => inv.of(ctx.actor);   // the bag of whoever runs the op (a net peer, an NPC, the local user), never a fixed 'player'
  // moving items between containers by hand (an inventory / chest window, drag and drop) is a player decision
  ctx.ops.define('inventory.transfer', {
    desc: 'Move items between containers (a bag of an actor has the actor id, the local one is player); item is an item id or an entry key (sword#3)', args: { from: 'string', to: 'string', item: 'string', n: 'int?' },
    net: 'peer',
    can(e, { from, to, item, n = 1 }) {
      if (!(n >= 1)) return 'badCount';
      const a = box(from), b = box(to);
      if (!a || !b) return 'noContainer';
      if (!a.has(item, n)) return 'notEnough';
      if (b._accepts(a, item, n) >= n) return true;
      return sameStock(a, b) ? 'sameContainer' : 'full';
    },
    run: (e, { from, to, item, n = 1 }) => inv.transfer(from, to, item, n),
  });
  // Replace-when-full recipe: one op takes A and gives B, all or nothing. Undo with engine.ops.undo('inventory.trade', args, value).
  //   engine.ops.run('inventory.trade', { take: 'rusty_key', give: 'gold_key' })   // { ok: true, value } or { ok: false, code: 'full' | 'notEnough', facts, nextActions }
  const at = (a, ctx) => a.container != null ? box(a.container) : own(ctx);
  ctx.ops.define('inventory.trade', {
    desc: "Trade in the actor's container: take an item (or entry key) and give another in one all-or-nothing step; works with a full bag when the taken item frees the room",
    args: { take: 'string', give: 'string', takeN: 'int?', giveN: 'int?', container: 'string?' },
    net: 'peer',
    can(e, a, ctx) {
      const tn = a.takeN ?? 1, gn = a.giveN ?? 1;
      if (!(tn >= 1) || !(gn >= 1)) return 'badCount';
      const c = at(a, ctx);
      return c ? c._canTrade(a.take, a.give, tn, gn) : 'noContainer';
    },
    run(e, a, ctx) {
      const result = at(a, ctx).trade(a.take, a.give, { takeN: a.takeN, giveN: a.giveN });
      if (isRunFailure(result)) return result;
      const { took, gave, giveId, giveN } = result;
      return { took, gave, giveId, giveN };
    },
    canUndo(e, a, v, ctx) { return canUndoTrade(box(a.container ?? ctx.actor), v); },
    undo(e, a, v, ctx) {
      const c = at(a, ctx), changes = [];
      // A receipt can come from serialized history. Copy before the first write.
      const data = v.took.map(t => copyData('trade', t.id, t.data));
      c._take(c._find(v.gave), v.giveN, changes);
      v.took.forEach((t, i) => {
        if (t.key) inv._reserveKey(t.key);
        placeIn(c, t.id, t.count, data[i], t.key, true, changes);
      });
      publishChanges(changes);
    },
    reasons: { noContainer: 'No container with that id (container arg; default the actor)', notEnough: 'The container does not hold the item to give up', full: 'The new item does not fit even after the old one is removed' },
  });
  ctx.ops.define('inventory.use', {
    desc: "Use an item from the actor's container: runs the item's use(e, info); consume: true removes one first; a use that answers { ok: false, code } or throws was not used, so all of it goes back, the item too", args: { item: 'string' },
    net: 'peer',
    // consume stays before use, for the room it frees (a potion that leaves a bottle in a full bag), so taking it back is the atomic rollback's job
    atomic: true,
    can(e, { item }, ctx) {
      const en = own(ctx)._of(item)[0];
      if (!en) return 'notEnough';
      const def = inv.item(en.id);
      if (typeof def.use !== 'function') return 'notUsable';
      return def.canUse ? def.canUse(e, { actor: ctx.actor, item: en.id, key: en.key, data: en.data }) : true;
    },
    run(e, { item }, ctx) {
      const c = own(ctx), en = c._of(item)[0], def = inv.item(en.id), info = { actor: ctx.actor, item: en.id, key: en.key, data: en.data };
      if (def.consume) c.change(en.key, -1);
      const r = def.use(e, info);
      if (isThenable(r)) {
        Promise.resolve(r).catch(err => reportError(e, err, 'inventory.use', { soft: true }));
        syncOnly(r, 'inventory.use', true);
      }
      if (isRunFailure(r)) return r;
      e.events.emit('item:use', info);
      return en.key;
    },
    reasons: { notEnough: 'The actor does not have it', notUsable: 'The item has no use function' },
  });
  ctx.ops.define('inventory.drop', {
    desc: "Drop items from the actor's container on the ground as a pickup (keeps their data)", args: { item: 'string', n: 'int?' },
    net: 'peer',
    can(e, { item, n = 1 }, ctx) {
      if (!(n >= 1)) return 'badCount';
      if (!own(ctx).has(item, n)) return 'notEnough';
      if (!e.pickups) return 'noPickups';
      return posOf(e, ctx.actor) ? true : 'noPosition';
    },
    run(e, { item, n = 1 }, ctx) {
      const c = own(ctx), p = posOf(e, ctx.actor);
      let left = n;
      for (const en of c._of(item)) {
        const k = Math.min(left, en.count), { id, data } = en;
        c.change(en.key, -k);
        // y picks the floor the actor stands on (bridge deck, upper storey); the record rests on it and the model floats pickups.lift above
        e.world.add({ kind: 'pickup', position: [p.x, placeY(e, `inventory.drop('${id}')`, p.x, p.z, p.y), p.z], pickup: { give: id, count: k, ...(data && { data }) } });
        if (!(left -= k)) break;
      }
      return n;
    },
    reasons: { notEnough: 'The actor does not have that many', noPickups: 'Dropped items lie on the ground as pickups: install pickups() (after world())', noPosition: 'The actor has no position' },
  });
}
