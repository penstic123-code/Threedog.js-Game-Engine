import test from 'node:test';
import assert from 'node:assert/strict';
import { Inventory } from '../modules/gameplay/Inventory.js';

function setup() {
  const noop = () => {}, parts = {};
  const engine = { events: { on: noop, emit: noop }, i18n: { set: noop }, players: { localId: 'player' },
    ops: { guard: noop, actor: 'player' }, input: { define: noop, keysOf: () => [] }, ui: { isOpen: noop } };
  const inv = new Inventory(engine, { defaultStack: 1 }, { track: noop, ui: { define: noop },
    saves: { define: (id, part) => { parts[id] = part; } } });
  return { inv, parts };
}

for (const n of [42, Number.MAX_SAFE_INTEGER]) test('imported key ' + n + ' keeps new pieces distinct across bags and saves', () => {
  const { inv, parts } = setup();
  inv.setContents({ chest: [{ id: 'axe', key: 'axe#' + n, count: 1, data: { wear: 1 } }] });
  inv.of('bag').change('axe', 2, { data: { wear: 2 } });
  const keys = () => inv.of('bag').list().map(x => x.key);
  assert.equal(new Set(keys()).size, 2);
  if (n === 42) assert.deepEqual(keys(), ['axe#43', 'axe#44']);
  const next = setup();
  next.parts.inventory.load(parts.inventory.save());
  next.parts.containers.load(parts.containers.save());
  const other = next.inv.of('another').change('axe', 1, { data: { wear: 3 } });
  assert.equal(new Set(['axe#' + n, ...keys(), other.key]).size, 4);
  assert.equal(next.parts.inventory.save().seq, n === 42 ? 45 : '9007199254740994');
});

test('an imported overflow key wins precisely while malformed counters are ignored', () => {
  const { inv, parts } = setup();
  for (const seq of [-1, '-9007199254740992', 1e308, 1.5, '1e308', ' +9007199254740992', '0009007199254740992', '42']) {
    parts.inventory.load({ seq, items: [] });
    assert.equal(parts.inventory.save().seq, 0);
  }
  inv.setContents({ chest: [{ id: 'axe', key: 'axe#9007199254740993', count: 1, data: { wear: 1 } }] });
  assert.equal(inv.of('other').change('axe', 1, { data: { wear: 1 } }).key, 'axe#9007199254740994');
});

test('a removed piece stays retired after a save at the sequence limit', () => {
  const { inv, parts } = setup();
  parts.inventory.load({ seq: Number.MAX_SAFE_INTEGER, items: [] });
  const key = inv.of().change('axe', 1, { silent: true, data: { wear: 1 } }).key;
  inv.of().change(key, -1, { silent: true });
  const next = setup();
  next.parts.inventory.load(JSON.parse(JSON.stringify(parts.inventory.save())));
  assert.notEqual(next.inv.of().change('axe', 1, { silent: true, data: { wear: 2 } }).key, key);
});
