import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forcedPreset, GfxQuality, levelIn, mergePresets, PRESETS } from '../render/graphics.js';
import { Settings } from '../modules/settings/Settings.js';
import { playerValues, omittedRows } from '../modules/settings/stored.js';

test('only a named preset can override the device, even from a URL or old preferences', t => {
  t.mock.method(console, 'warn', () => {});
  assert.equal(forcedPreset('?threedog-preset=low'), 'low');
  for (const quality of ['constructor', 'toString', '__proto__', ['high']]) {
    if (typeof quality === 'string') assert.equal(forcedPreset('?threedog-preset=' + quality), null);
    assert.deepEqual(playerValues({ v: 2, values: { quality, density: 0.5 } }, {}, PRESETS, 1), { density: 0.5 });
    assert.throws(() => Settings.prototype.applyPreset.call({ presets: PRESETS }, quality), { code: 'settings-row' });
  }
});

test('custom quality rows only inherit specified values', () => {
  const table = mergePresets(JSON.parse('{"__proto__":{"shadows":"low"},"constructor":{"ao":"high"}}'));
  assert.equal(Object.hasOwn(table, '__proto__'), true);
  assert.equal(table.shadows, undefined);
  assert.equal(table.constructor.ao, 'high');
  assert.equal(levelIn(PRESETS.low, 'constructor', ['low', 'high']), 'high');
});

test('fallback quality breaks ties toward the lower preset regardless of table order', () => {
  const q = new GfxQuality({ mod: { list: () => [], has: () => false } }, { preset: 'high' });
  q.rebase({ table: { ultra: {}, medium: {} } });
  assert.equal(q.preset, 'medium');
});

test('invalid omitted settings rows report the supported shape', () => {
  assert.throws(() => omittedRows([{ id: 'graphics', omit: 'shadows' }]), { code: 'settings-tab' });
  assert.equal(omittedRows([{ id: 'graphics', omit: ['shadows'] }]).has('shadows'), true);
});
