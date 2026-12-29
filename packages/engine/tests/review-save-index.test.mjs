import test from 'node:test';
import assert from 'node:assert/strict';
import { Saves } from '../core/saves/Saves.js';
import { SaveStore } from '../core/saves/SaveStore.js';
import { readSave } from '../core/saves/saveVersions.js';

const noop = () => {};
const row = n => ({ slot: 'a', rev: 'other:' + n, savedAt: n, json: JSON.stringify({ parts: { score: n } }) });
const backup = fields => new Blob([JSON.stringify({ threedog: 'save', data: { parts: { score: 10 } }, ...fields })]);

async function index(overrides = {}) {
  const engine = { phase: 'running', _runtime: { sync: noop }, session: { _late: noop }, i18n: { set: noop, t: k => k }, events: { emit: noop }, ui: { get: noop } };
  const store = {
    open: async () => true, slots: async () => [row(1)], blobs: async () => [],
    getSlot: async () => row(1), putSlot: noop, putSummary: noop, close: noop, ...overrides,
  };
  const s = new Saves(engine, { store });
  await s.whenReady;
  return s;
}

test('a missing slot catches up even without a broadcast and may be recreated', async () => {
  let expected;
  const s = await index({ getSlot: async () => null, putSlot: (slot, at, text, rev, expect) => { expected = expect; } });
  assert.equal(await s.check('a'), 'missing');
  assert.deepEqual(s.list(), []);
  assert.equal(await s._put('a', row(2).json, 2), true);
  assert.equal(expected, null);
});

test('a check in flight cannot hide the newest record returned by a later refused write', async () => {
  const s = await index({
    getSlot: async () => row(2),
    putSlot: async () => { throw Object.assign(new Error('changed'), { stale: row(3) }); },
  });
  const check = s.check('a');
  const write = s._put('a', row(4).json, 4);
  assert.deepEqual(await Promise.all([check, write]), [null, false]);
  assert.equal(s.list()[0].savedAt, 3);
});

test('missing data in an otherwise current summary is rebuilt from the save body', async () => {
  let repaired;
  const s = await index({
    slots: async () => [{ ...row(1), summary: { v: { score: 1 } } }],
    putSummary: (slot, rev, sum) => { repaired = sum; },
  });
  s.define('score', { summary: true, save: () => 1, load: noop });
  assert.deepEqual(s.list()[0].summary, {});
  await s.summariesReady();
  assert.deepEqual(repaired, { v: { score: 1 }, parts: { score: 1 } });
  assert.deepEqual(s.list()[0].summary, { score: 1 });
});

test('WebGPU localStorage enumeration tolerates a disappearing key and a missing value', async t => {
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => { if (old) Object.defineProperty(globalThis, 'localStorage', old); else delete globalThis.localStorage; });
  const storage = {
    length: 3, key: i => [null, 'p-gone', 'p-ok'][i],
    getItem: k => k === 'p-ok' ? '{"savedAt":12,"parts":{}}' : null,
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  const store = new SaveStore('test', 'p-');
  store.mode = 'localStorage';
  assert.deepEqual(await store.slots(), [{ slot: 'ok', savedAt: 12, rev: '', summary: null }]);
});

test('damaged typed arrays and invalid envelope tables are refused, valid arrays round trip', () => {
  const read = data => readSave(data, new Map(), 'a');
  const bytes = new Uint8Array([1, 2]);
  const invalid = [
    { parts: bytes }, { parts: {}, versions: bytes }, { parts: { samples: { $typed: 'Uint32Array', b64: 'AQID' } } },
  ];
  assert.deepEqual(invalid.map(data => read(data).reason), invalid.map(() => 'corrupt'));
  for (const samples of [new Uint32Array([0, 123]), new BigInt64Array([23n]), new Uint16Array(0)]) {
    assert.deepEqual(read({ parts: { samples } }).data.parts.samples, samples);
  }
});

test('only built-in typed array names can be revived', t => {
  globalThis.CustomSaveSamples = class extends Uint8Array {};
  t.after(() => { delete globalThis.CustomSaveSamples; });
  const samples = { $typed: 'CustomSaveSamples', b64: 'AA==' };
  const read = readSave({ parts: { samples } }, new Map(), 'a');
  assert.deepEqual(read.data.parts.samples, samples);
});

test('broken file wrappers leave the previous slot alone, legacy wrappers still import', async () => {
  let writes = 0;
  const s = await index({ putSlot: () => { writes++; } });
  const invalid = [{ files: {} }, { files: null }, { format: 0 }, { format: null }, { format: '1' }, { format: 1.1 }];
  const results = [];
  for (const fields of invalid) results.push(await s.importFile(backup(fields), 'a'));
  assert.deepEqual(results, invalid.map(() => null));
  assert.equal(writes, 0);
  assert.equal(s.list()[0].savedAt, 1);
  assert.equal(await s.importFile(backup({})), 'imported');
  assert.equal(await s.importFile(backup({ format: 1, files: [] }), 'a'), 'a');
  assert.equal(writes, 2);
});

test('part keys must be strings to round trip through JSON object keys', async () => {
  const s = await index();
  assert.throws(() => s.define(1, { save: () => 1, load: noop }), /string/);
});

test('invalid identifiers cannot create unreachable slots', async () => {
  const s = await index({ deleteSlot: async () => {} });
  for (const slot of ['', null, 0]) {
    assert.throws(() => s.importFile(backup({}), slot), /slot name/);
    assert.throws(() => s.import('e30=', slot), /slot name/);
    assert.throws(() => s.erase(slot), /slot name/);
  }
});
