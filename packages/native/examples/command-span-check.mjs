// JS wire format and ownership at the DRAW_LIST / DRAW_SPAN boundary. No addon.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandStream } from '../src/CommandStream.js';

const scene = () => ({ db: { handle: {} } });
const record = i => ({
  modelSlot: i,
  ro: { object: { matrixWorld: { elements: new Float64Array(16) } } },
  packet: { draw: Uint32Array.of(5, 0, 55, 3, 1, 0, 0, 0, 0, 0, 1, 20 + i),
    ids: Uint32Array.of(20 + i), cls: { patches: Int32Array.of(0, 1, 0) }, templateEpoch: -1 },
});

function fixture(options = {}, previousFor = null) {
  const bank = [], view = scene(), records = [record(2), record(3)], ids = Uint32Array.of(10);
  let output;
  function sink(words, n, suffix, used, owner, base, handle) {
    assert.equal(owner, bank);
    assert.equal(handle, view.db.handle);
    if (base === 0) bank.length = 0;
    assert.equal(base, bank.length);
    if (suffix) bank.push(...suffix.subarray(0, used - base));
    assert.equal(bank.length, used);
    output = [...words.subarray(0, n)];
  }
  const stream = new CommandStream({ drawStoreCreate: () => bank, residentDrawSpans: true,
    executeStream: sink, endPass: sink, ...options }, 4);
  const submit = () => stream.submitSpan(records, records.length, ids, view, previousFor);
  const frame = () => { stream.beginFrame(); assert.equal(submit(), true); stream.flush(); return output; };
  return { bank, stream, view, records, ids, submit, frame };
}

function rejected({ stream, submit }) {
  const snapshot = () => [stream.pos, stream.pendingScene, stream.pendingGpu, stream.templateWords,
    stream.frameWords, { ...stream.batchStats }, ...stream.u32.subarray(0, stream.pos)];
  const before = snapshot();
  assert.equal(submit(), false);
  assert.deepEqual(snapshot(), before);
  assert.equal(stream.pendingScene, before[1]);
}

test('interleaved sources check every representative, even after in-place handle replacement', () => {
  const f = fixture(), { stream, records, view, bank } = f;
  const a = { ids: Uint32Array.of(15) }, b = { ids: Uint32Array.of(17) };
  records.push(record(4), record(5));
  records.forEach((rec,i) => { rec.slot = i % 2 ? b : a; });
  const draw = () => {
    stream.beginFrame();
    assert.equal(stream.submitSpan(records, records.length, null, view), true);
    const words = [...stream.u32.subarray(0, stream.pos)];
    stream.flush();
    return words;
  };
  const list = () => [10, records.length, ...records.flatMap(rec =>
    [rec.packet.template, 0, 1, 0x101, ...rec.slot.ids, rec.modelSlot])];
  for (const next of [17, 25]) {
    b.ids[0] = next;
    assert.deepEqual(draw(), list());
    assert.deepEqual(draw(), list());
    const span = draw();
    assert.equal(span[0], 11);
    assert.deepEqual(bank.slice(span[2], span[2] + span[3]), list().slice(2));
  }
});

test('moving members keep the previous transform and their own source across a mixed span', () => {
  const previous = new Float64Array(16);
  const f = fixture({ residentVelocitySpans: true });
  const { stream, records, view } = f;
  records.push(record(4));
  for (const rec of records) {
    rec.packet.cls.patches = Int32Array.of(0, 1, 0, 0, 4, 64);
    rec.slot = { ids: Uint32Array.of(rec.modelSlot + 50) };
  }
  assert.ok(stream.submitSpan(records, records.length, null, view, rec => {
    previous[12] = rec.modelSlot === 3 ? 5 : 0;
    return previous;
  }));
  previous[12] = 5;
  assert.deepEqual([...stream.u32.subarray(0, stream.pos)], [10, 3,
    records[0].packet.template, 0, 1, 0x302, 52, 2,
    records[1].packet.template, 0, 1, 0x102, 53, 3, ...new Uint32Array(previous.buffer),
    records[2].packet.template, 0, 1, 0x302, 54, 4]);
});

test('reordering draws uses the live source and version only for a proven compact projection', () => {
  for (const supported of [true, false]) {
    const { stream, view, records, ids, bank } = fixture({ projectedDrawSpans: supported });
    for (let i = 4; i < 22; ++i) records.push(record(i));
    view.lastCount = records.length;
    view.slots = Uint32Array.from(records, r => r.modelSlot);
    const frame = (version, mismatch = false) => {
      stream.beginFrame();
      view.orderVersion = version;
      view.outIdx = Int32Array.from(records, rec => view.slots.indexOf(rec.modelSlot));
      if (mismatch) view.outIdx[1] = view.outIdx[0];
      assert.ok(stream.submitSpan(records, records.length, ids, view, null, null, 0));
      const words = [...stream.u32.subarray(0, stream.pos)];
      stream.flush();
      return words;
    };
    assert.equal(frame(0)[0], 10);
    records.reverse();
    assert.equal(frame(0)[0], 10);
    records.reverse();
    const command = frame(8);
    if (!supported) { assert.equal(command[0], 10); continue; }
    const offset = command[4];
    assert.deepEqual(command, [12, 20, 8, 0, offset, 0x101, 1, 10]);
    assert.deepEqual(bank.slice(offset), [2, 20, ...records.map(r => r.packet.template + 1)]);
    ids[0] = 97;
    records.reverse();
    assert.deepEqual(frame(9), [12, 20, 9, 0, offset, 0x101, 1, 97]);
    assert.equal(frame(10, true)[0], 10, 'a custom filter changed the view order');
    records.reverse();
    records[4].packet.templateEpoch = -1;
    assert.equal(frame(11)[0], 10, 'no stale template may enter a new table');
    records[4].modelSlot = view.slots[4] = 800000;
    records.reverse();
    assert.equal(frame(12)[0], 10, 'sparse slots avoid a large allocation');
    assert.ok(bank.length < 2048);
  }
});

test('a rotating projection uses current representatives for interleaved materials', () => {
  const { stream, view, records, bank } = fixture({ projectedDrawSpans: true });
  for (let i = 4; i < 22; i++) records.push(record(i));
  const slots = [14, 17, 23].map(id => ({ ids: Uint32Array.of(id) }));
  for (const rec of records) rec.slot = slots[rec.modelSlot % slots.length];
  view.lastCount = records.length;
  view.slots = Uint32Array.from(records, r => r.modelSlot);
  function frame(version) {
    stream.beginFrame();
    records.unshift(records.pop());
    view.orderVersion = version;
    view.outIdx = Int32Array.from(records, rec => view.slots.indexOf(rec.modelSlot));
    assert.ok(stream.submitSpan(records, records.length, null, view, null, null, 0));
    const words = [...stream.u32.subarray(0, stream.pos)];
    stream.flush();
    return words;
  }
  assert.equal(frame(0)[0], 10);
  assert.equal(frame(0)[0], 10);
  const command = frame(1), offset = command[4];
  assert.equal(command[0], 12);
  const length = bank.length;
  for (let i = 2; i < 9; i++) {
    slots[1].ids[0]++;
    slots[2].ids = Uint32Array.of(i + 20);
    const live = frame(i);
    assert.deepEqual(live.slice(0, 7), [12, 20, i, 0, offset, 0x101, 0x20001]);
    assert.equal(bank.length, length);
    for (const rec of records) {
      const index = offset + 2 + (rec.modelSlot - bank[offset]) * 2;
      assert.equal(bank[index] - 1, rec.packet.template);
      assert.equal(live[7 + bank[index + 1]], rec.slot.ids[0]);
    }
  }
  records[6].slot = { ids: Uint32Array.of(123) };
  assert.equal(frame(10)[0], 10, 'a split column must be re-learned');
});

test('after a view shrinks the old palette must not cost more than individual list entries', () => {
  const { stream, view, records } = fixture({ projectedDrawSpans: true });
  const sources = Array.from({ length: 256 }, (_, i) => ({ ids: Uint32Array.of(i + 200) }));
  records.length = 0;
  for (let i = 0; i < 1024; i++) records.push({ ...record(i), slot: sources[i % sources.length] });
  view.slots = Uint32Array.from(records, rec => rec.modelSlot);
  function frame(version, visible) {
    stream.beginFrame();
    view.lastCount = visible.length;
    view.orderVersion = version;
    view.outIdx = Int32Array.from(visible, rec => rec.modelSlot);
    const before = stream.batchStats.spanWords;
    assert.ok(stream.submitSpan(visible, visible.length, null, view, null, null, 0));
    const first = stream.u32[0];
    assert.ok(stream.pos <= 2 + visible.length * 6, 'never send a large empty palette');
    assert.ok(stream.batchStats.spanWords >= before);
    stream.flush();
    return first;
  }
  assert.equal(frame(0, records), 10);
  assert.equal(frame(0, records.reverse()), 10);
  assert.equal(frame(1, records.reverse()), 12);
  const near = records.filter(r => r.modelSlot % 256 < 4);
  assert.equal(frame(2, near), 10);
  assert.equal(frame(3, near), 10);
  assert.equal(frame(4, near), 11);
});

test('old plugins, absent stores and single stepping leave the ordinary path intact', () => {
  rejected(fixture({ residentDrawSpans: undefined }));
  rejected(fixture({ drawStoreCreate: undefined }));
  const f = fixture();
  f.stream.step = true;
  rejected(f);
  f.stream.step = false;
  f.view.db.handle = null;
  rejected(f);
});

test('velocity history stays untouched until every stream precondition passes', () => {
  const fail = () => assert.fail('speculative velocity update');
  rejected(fixture({}, fail));
  const f = fixture({ residentVelocitySpans: true }, fail);
  f.stream.step = true;
  rejected(f);
  f.stream.step = false;
  f.stream.pendingScene = scene().db.handle;
  rejected(f);
});

test('only bit-identical velocity is stored, each history update is consumed once in order', () => {
  const visits = [], scratch = new Float64Array(16);
  let mover = -1;
  const f = fixture({ residentVelocitySpans: true }, rec => {
    visits.push(rec.modelSlot);
    scratch.fill(0);
    if (mover === rec.modelSlot) scratch[12] = -0;
    return scratch;
  });
  const { records, stream, bank, ids } = f;
  records.push(record(4));
  for (const rec of records) rec.packet.cls.patches = Int32Array.of(0, 1, 0, 0, 4, 64);
  function frame() {
    visits.length = 0;
    const output = f.frame();
    assert.deepEqual(visits, [2, 3, 4]);
    return output;
  }
  function list() {
    const prior = new Float64Array(16);
    prior[12] = -0;
    return [10, records.length, ...records.flatMap(rec => {
      const moved = mover === rec.modelSlot;
      return [rec.packet.template, 0, 1, moved ? 0x102 : 0x302, ...ids, rec.modelSlot,
        ...(moved ? new Uint32Array(prior.buffer) : [])];
    })];
  }
  mover = 3;
  const cold = frame();
  assert.deepEqual(cold, list());
  mover = -1;
  const offset = bank.length;
  assert.deepEqual(frame(), list());
  assert.equal(bank.length, offset);
  assert.deepEqual(frame(), list());
  assert.deepEqual(bank.slice(offset), list().slice(2));
  const replay = [11, 3, offset, list().length - 2];
  const still = stream.batchStats.still;
  assert.deepEqual(frame(), replay);
  assert.equal(stream.batchStats.still, still + 3);
  for (mover of [2, 3, 4]) assert.deepEqual(frame(), list());
  mover = -1;
  assert.deepEqual(frame(), replay);
  assert.ok(stream.submitSpan(records, 3, ids, f.view));
  assert.equal(stream.u32[0], 10, 'plain draws never reuse a temporal layout');
});

for (const warm of [1, 2]) test('keep the pending projection during ' + (warm === 1 ? 'learning' : 'replay'), () => {
  const f = fixture(), prior = record(5), other = scene();
  for (let i = 0; i < warm; i++) f.frame();
  f.stream.submit(prior.packet, f.ids, prior.ro.object.matrixWorld.elements, null, 0, 1, null, other, prior.ro.object, 5);
  rejected(f);
  assert.equal(f.stream.pendingScene, other.db.handle);
});

function learn(f) {
  const { bank, records, ids } = f;
  const first = f.frame();
  const items = records.flatMap(r => [r.packet.template, 0, 1, 0x101, ...ids, r.modelSlot]);
  assert.deepEqual(first, [10, records.length, ...items]);
  const offset = bank.length;
  assert.deepEqual(f.frame(), first, 'second observation still emits the ordinary list');
  assert.deepEqual(bank.slice(offset), items, 'only the exact dynamic entries enter the bank');
  const replay = [11, records.length, offset, items.length];
  assert.deepEqual(f.frame(), replay);
  assert.equal(bank.length, offset + items.length, 'warm replay has no new suffix');
  return replay;
}

test('two identical observations are required for every ordered input and packet relocation', () => {
  const f = fixture();
  learn(f);
  const original = f.bank.slice();
  f.ids[0] = 77;
  learn(f);
  f.records.reverse();
  learn(f);
  f.records[0].modelSlot = 9;
  learn(f);
  const packet = f.records[1].packet, old = packet.template;
  packet.draw[2] = 99;
  packet.templateEpoch = -1;
  learn(f);
  assert.notEqual(packet.template, old);
  assert.deepEqual(f.bank.slice(0, original.length), original);
  assert.deepEqual(f.bank.slice(packet.template, packet.template + packet.templateSize),
    [1, 1, ...packet.ids, ...packet.cls.patches, ...packet.draw]);
});

test('a stored slice never absorbs adjacent draws or commands', () => {
  const f = fixture(), { stream, records, bank } = f;
  f.frame();
  const offset = bank.length;
  const direct = () => stream.submit(records[0].packet, null, null, null, 0, 1);
  direct();
  f.submit();
  direct();
  stream.flush(true);
  const items = records.flatMap(r => [r.packet.template, 0, 1, 0x101, ...f.ids, r.modelSlot]);
  assert.deepEqual(bank.slice(offset), items);
  const draw = [10, 1, records[0].packet.template, 0, 1, 0];
  const span = [11, records.length, offset, items.length];
  direct();
  f.submit();
  f.submit();
  direct();
  assert.deepEqual([...stream.u32.subarray(0, stream.pos)], [...draw, ...span, ...span, ...draw]);
  stream.flush();
});

test('a rejected suffix or replay starts a fresh epoch even after the native bank accepted it', () => {
  for (const warm of [1, 2]) {
    const f = fixture(), { stream } = f;
    for (let i = 0; i < warm; ++i) f.frame();
    const epoch = stream.templateEpoch;
    const accept = stream.native.executeStream;
    stream.native.executeStream = (...args) => { accept(...args); throw Error('rejected pass'); };
    assert.throws(f.frame, /rejected pass/);
    assert.equal(stream.templateEpoch, epoch + 1);
    assert.deepEqual([stream.pos, stream.published, stream.templateWords, stream.pendingScene, stream.pendingGpu],
      [0, 0, 0, null, false]);
    stream.native.executeStream = accept;
    f.ids[0]++;
    learn(f);
    assert.equal(f.records[0].packet.template, 0);
  }
});
