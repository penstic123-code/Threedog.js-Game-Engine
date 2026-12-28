// 存档检查：native 的 engine.saves 是 3.x Saves + FsSaveStore，通过 createEngine + nativeHost 装上。
// 三项硬检查：1 写一半崩溃旧档不坏；2 旧版本的档经 migrate 读出；3 重复 define 报错。另有 12：只差大小写的槽名在 Windows 上各是各的文件，旧文件名迁移不丢档。
// 另外四条锁住 3.x 行为：define 参数校验（readParams）、读档后才 define 的部分拿到数据、remove 后数据留作无主部分照写、写盘失败报 save-write。
import '../src/register.js';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { isolateTestSession } from './fixtures/tempProject.mjs';
isolateTestSession();
const { createEngine } = await import('../src/engine.js');

// Never switch to another save location after a permissions failure.
{
  const { FsSaveStore } = await import('../src/saveStoreFs.js');
  for (const code of ['EPERM', 'EACCES', 'EROFS', 'EIO']) {
    const fault = Object.assign(new Error('mkdir'), { code });
    const store = new FsSaveStore('probe', { dir: 'requested', fs: { promises: { async mkdir() { throw fault; } } } });
    await assert.rejects(store.open(), e => e === fault && e.message.includes('saveDir') === (code !== 'EIO'));
    assert.equal(store.dir, 'requested');
  }
}

const dir = mkdtempSync(join(tmpdir(), 'native-saves-'));
const engines = [];
async function makeSaves(storeOpts = {}, { start = true } = {}) {
  const engine = createEngine({ state: { files: true, restart: !start }, tools: !start, headless: true, warp: true, width: 64, height: 64, draw: () => {}, devRoot: dir, saveDir: dir, storeOpts });
  engines.push(engine);
  if (start) await engine.start();
  else await engine.saves.whenReady;
  return engine.saves;
}
/** 跑 fn，收下这期间的控制台警告和错误（检查要看错误码） */
async function said(fn) {
  const out = [], e = console.error, w = console.warn;
  console.error = console.warn = (...a) => out.push(a.map(String).join(' '));
  try { return { value: await fn(), text: out.join('\n') }; } finally { console.error = e; console.warn = w; }
}
const read = slot => JSON.parse(readFileSync(join(dir, `${slot}.json`), 'utf8'));

try {
  // 1. rename 之前中断：save 返回 false 并报 save-write，旧档内容原样，新开的实例从盘上读回旧档
  let gold = 5;
  const a = await makeSaves();
  a.define('bag', { save: () => ({ gold }), load: d => { gold = d.gold; } });
  assert.equal(await a.save('s1'), true);
  const crash = await makeSaves({ fs: { promises: { ...fs.promises, rename: async () => { throw new Error('simulated crash before rename'); } } } });
  crash.define('bag', { save: () => ({ gold: 999 }), load() {} });
  const r1 = await said(() => crash.save('s1'));
  assert.equal(r1.value, false);
  assert.match(r1.text, /save-write/, '写盘失败要走 save-write 错误码');
  gold = 0;
  const a2 = await makeSaves();
  a2.define('bag', { save: () => ({ gold }), load: d => { gold = d.gold; } });
  assert.equal(await a2.load('s1'), true);
  assert.equal(gold, 5, '旧档应原样保留');
  assert.ok(!readdirSync(dir).some(f => f.endsWith('.tmp')), 'a failed rename cleans up its temporary files');
  writeFileSync(join(dir, 's1.json.interrupted.tmp'), 'incomplete');
  assert.deepEqual((await a2.store.slots()).map(x => x.slot), ['s1'], 'temporary files are never offered as saves');
  assert.deepEqual(a2.list().map(s => s.slot), ['s1']);

  // 2. 旧版本（version 1，无 versions 表的旧信封）经 migrate 读出
  writeFileSync(join(dir, 'old.json'), JSON.stringify({ savedAt: 1, parts: { bag: { gold: 7 } } }));
  writeFileSync(join(dir, 'new.json'), JSON.stringify({ format: 1, savedAt: 1, versions: { bag: 9 }, parts: { bag: {} } }));
  let got = null;
  const b = await makeSaves();
  b.define('bag', { version: 3, migrate: { 1: d => ({ coins: d.gold }), 2: d => ({ ...d, bank: 0 }) }, save: () => ({}), load: d => { got = d; } });
  assert.equal(await b.load('old'), true);
  assert.deepEqual(got, { coins: 7, bank: 0 });
  // 比本版本新的档被整体拒绝，档保留
  got = null;
  assert.equal(await b.check('new'), 'tooNew');
  assert.equal((await said(() => b.load('new'))).value, false);
  assert.equal(got, null);
  assert.ok(existsSync(join(dir, 'new.json')));

  // 3. 同一个 key 重复 define 抛带 code 的错；remove 后可再 define
  const h = b.define('x', { save: () => 1, load() {} });
  assert.throws(() => b.define('x', { save: () => 1, load() {} }), e => e.code === 'save-key-taken');
  h.remove(); b.define('x', { save: () => 1, load() {} });

  // 4. define 的参数按 3.x 的 PROVIDER 表校验（readParams）：类型不对抛 module-params
  assert.throws(() => b.define('typo', { save: () => 1, load() {}, summary: 'yes' }), e => e.code === 'module-params');

  // 5. 读档时还没人认领的部分（后装的模块），之后 define 时拿到它的数据
  writeFileSync(join(dir, 'late.json'), JSON.stringify({ format: 1, savedAt: 2, versions: { bag: 1, pet: 2 }, parts: { bag: { gold: 1 }, pet: { name: 'mo' } } }));
  const c = await makeSaves();
  c.define('bag', { save: () => ({ gold: 1 }), load() {} });
  assert.equal(await c.load('late'), true);
  let pet = null;
  c.define('pet', { version: 2, save: () => pet, load: d => { pet = d; } });
  await c.engine.loading.wait();   // 3.x 的等法：后装部分取回数据（排在读档这一轮之后）
  assert.deepEqual(pet, { name: 'mo' }, '读档后才 define 的部分应拿到存档里的数据');

  // 6. remove 一个部分：它的数据留作无主部分，之后的存档照写，不丢
  const ph = c.define('map', { save: () => ({ seen: [3] }), load() {} });
  ph.remove();
  assert.equal(await c.save('kept'), true);
  assert.deepEqual(read('kept').parts.map, { seen: [3] }, 'remove 后的数据应随存档写回');

  // 7. 新游戏基线抓过之后 session.playing 为 true，autosave 每隔 every 秒写 'auto'；没抓之前不写
  const d = await makeSaves({}, { start: false });
  d.define('bag', { save: () => ({ gold: 1 }), load() {} });
  const eng = d.engine;
  assert.equal(eng.session.playing, false, '没抓基线时不算在玩');
  d.autosave(1 / 60);   // 1 秒
  await eng.dev.step(2, { render: false });
  await new Promise(r => setTimeout(r, 150));
  assert.equal(existsSync(join(dir, 'auto.json')), false, '没抓基线不写 autosave');
  await eng.start();
  assert.equal(eng.session.playing, true);
  await eng.dev.step(0.5, { render: false }); await new Promise(r => setTimeout(r, 150));
  assert.equal(existsSync(join(dir, 'auto.json')), false, '没到时间不写');
  await eng.dev.step(0.6, { render: false });
  for (let i = 0; i < 100 && !existsSync(join(dir, 'auto.json')); i++) await new Promise(r => setTimeout(r, 20));   // autosave 不等写盘
  assert.deepEqual(read('auto').parts.bag, { gold: 1 }, '到时间写 auto');
  assert.equal(await eng.session.newGame(), true);

  // 8. 事件监听器抛错走 3.x 的报告（engine.dev.error + engine:error），不抛进 emit，其它监听器照跑
  const reported = [];
  eng.events.on('engine:error', info => reported.push(info));
  let after = 0;
  eng.events.on('boom', () => { throw new Error('listener broke'); });
  eng.events.on('boom', () => { after++; });
  const r8 = await said(() => { eng.events.emit('boom'); });
  assert.equal(after, 1);
  assert.match(eng.dev.error.where, /boom/);
  assert.equal(eng.dev.error.message, 'listener broke');
  assert.equal(reported.length, 1);
  eng.dev.error = null;   // 3.x 是 ??=：清空后下一个错误还能记

  // 9. 同一进程两个 FsSaveStore 指向同一目录、同时写同一槽：临时文件各用各的名字，不会交错写出半截文件；rename 原子，盘上是两份之一的完整文本
  {
    const { FsSaveStore } = await import('../src/saveStoreFs.js');
    const s1 = new FsSaveStore('x', { dir }), s2 = new FsSaveStore('x', { dir });
    const long = JSON.stringify({ savedAt: 1, pad: 'a'.repeat(4e6) }), short = JSON.stringify({ savedAt: 2 });
    const res = await Promise.allSettled([s1.putSlot('race', 1, long), s2.putSlot('race', 2, short)]);
    assert.deepEqual(res.map(r => r.status), ['fulfilled', 'fulfilled'], String(res.find(r => r.status === 'rejected')?.reason));
    const text = readFileSync(join(dir, 'race.json'), 'utf8');
    assert.ok(text === long || text === short, `race.json is a stitched file of ${text.length} chars`);
    assert.deepEqual(readdirSync(dir).filter(f => f.startsWith('race') && f.endsWith('.tmp')), []);
  }

  // 10. 旁文件：slots() 只读 <slot>.meta（存档时间和摘要），不读存档全文；旁文件缺了或坏了读一次全文重建；删档连旁文件一起删
  {
    const { FsSaveStore } = await import('../src/saveStoreFs.js');
    const meta = readdirSync(dir).filter(f => f.endsWith('.meta'));
    const st = new FsSaveStore('x', { dir });
    await st.putSlot('side', 5, JSON.stringify({ savedAt: 5, parts: {} }), 'r', undefined, { v: { hero: 1 }, parts: { hero: { gold: 3 } } });
    assert.ok(existsSync(join(dir, 'side.meta')), 'putSlot 写旁文件');
    assert.ok(!meta.includes('side.meta'));
    // 旁文件在，正文指纹发生变化且内容损坏时仍保留上次的摘要，允许修复。
    writeFileSync(join(dir, 'side.json'), '{broken');
    let row = (await st.slots()).find(r => r.slot === 'side');
    assert.equal(row.savedAt, 5); assert.deepEqual(row.summary, { v: { hero: 1 }, parts: { hero: { gold: 3 } } });
    assert.ok(!('json' in row), 'slots() 不带全文');
    // 旁文件损坏：读全文重建，摘要为 null；重建后的旁文件下次直接读
    writeFileSync(join(dir, 'side.json'), JSON.stringify({ savedAt: 9, parts: {} }));
    writeFileSync(join(dir, 'side.meta'), 'oops');
    row = (await st.slots()).find(r => r.slot === 'side');
    assert.equal(row.savedAt, 9); assert.equal(row.summary, null);
    assert.equal(JSON.parse(readFileSync(join(dir, 'side.meta'), 'utf8')).savedAt, 9);
    assert.notEqual(row.rev, 'r');
    await st.putSummary('side', 'r', { v: {}, parts: {} });
    assert.equal((await st.slots()).find(r => r.slot === 'side').summary, null);
    await st.putSummary('side', row.rev, { v: {}, parts: {} });
    assert.deepEqual((await st.slots()).find(r => r.slot === 'side').summary, { v: {}, parts: {} });
    await st.deleteSlot('side');
    assert.ok(!existsSync(join(dir, 'side.meta')) && !existsSync(join(dir, 'side.json')));
  }

  // 11. 编号旁文件：两个进程共用一个存档目录时，后写的不悄悄盖掉先写的（stale，什么都没写）；带对编号才写；旧档（没有 .rev）编号是 ''
  {
    const { FsSaveStore } = await import('../src/saveStoreFs.js');
    const a = new FsSaveStore('x', { dir }), b = new FsSaveStore('x', { dir });
    const doc = n => JSON.stringify({ savedAt: n });
    await a.putSlot('rev', 1, doc(1), 'a:1', null);
    const clash = await b.putSlot('rev', 2, doc(2), 'b:1', null).then(() => null, e => e);
    assert.ok(clash && clash.stale, 'a second writer that did not see the first is refused');
    assert.equal(clash.stale.rev, 'a:1'); assert.equal(clash.stale.json, doc(1));
    assert.equal(readFileSync(join(dir, 'rev.json'), 'utf8'), doc(1), 'nothing written on a conflict');
    assert.equal((await b.slots()).find(r => r.slot === 'rev').rev, 'a:1');
    await b.putSlot('rev', 2, doc(2), 'b:1', 'a:1');
    assert.equal(readFileSync(join(dir, 'rev.json'), 'utf8'), doc(2)); assert.equal((await a.getSlot('rev')).rev, 'b:1');
    const kept = await a.deleteSlot('rev', 'a:1').then(() => null, e => e);
    assert.ok(kept?.stale && existsSync(join(dir, 'rev.json')), 'a delete of a save that moved on is refused');
    await a.deleteSlot('rev', 'b:1');
    assert.ok(!existsSync(join(dir, 'rev.json')) && !existsSync(join(dir, 'rev.rev')) && !existsSync(join(dir, 'rev.meta')));
    writeFileSync(join(dir, 'old.json'), doc(3));   // written before revs existed
    await a.putSlot('old', 4, doc(4), 'a:2', '');
    assert.equal(readFileSync(join(dir, 'old.json'), 'utf8'), doc(4));
    assert.deepEqual(readdirSync(dir).filter(f => /^(rev|old)\b/.test(f) && f.endsWith('.tmp')), []);   // s1 的崩溃现场 .tmp 是第 1 项留下的
  }

  // 12. 槽名到文件名：NTFS 不分大小写，'Hero' 和 'hero' 在浏览器里是两个槽，在盘上也得是两份文件；宿主的 _storage.json 不在槽名空间里；
  //     旧编码（保留大小写）写下的档在第一次打开时改成新文件名，编号和旁文件跟着走，档不丢
  {
    const { FsSaveStore } = await import('../src/saveStoreFs.js');
    const own = mkdtempSync(join(tmpdir(), 'native-saves-case-'));
    try {
      const doc = (n, tag) => JSON.stringify({ savedAt: n, tag });
      // 旧编码的现场：大写字母、下划线、~ 原样或照旧转义出现在文件名里，宿主的 localStorage 替身也在同一目录
      writeFileSync(join(own, 'Knight.json'), doc(1, 'knight')); writeFileSync(join(own, 'Knight.rev'), 'old:1');
      writeFileSync(join(own, 'Knight.meta'), JSON.stringify({ savedAt: 1, summary: { v: {}, parts: {} }, rev: 'old:1' }));
      writeFileSync(join(own, 'a_b.json'), doc(2, 'ab'));
      writeFileSync(join(own, 'plain.json'), doc(3, 'plain'));
      writeFileSync(join(own, '_storage.json'), JSON.stringify({ volume: '0.5' }));
      const st = new FsSaveStore('x', { dir: own });
      await st.open();
      const rows = Object.fromEntries((await st.slots()).map(r => [r.slot, r]));
      assert.deepEqual(Object.keys(rows).sort(), ['Knight', 'a_b', 'plain'], '旧档按原槽名列出，宿主文件不算槽');
      assert.equal(rows.Knight.rev, 'old:1', '编号随档迁移'); assert.deepEqual(rows.Knight.summary, { v: {}, parts: {} }, '旁文件随档迁移');
      assert.equal(JSON.parse((await st.getSlot('Knight')).json).tag, 'knight');
      assert.equal(JSON.parse((await st.getSlot('a_b')).json).tag, 'ab');
      assert.equal(readFileSync(join(own, '_storage.json'), 'utf8'), JSON.stringify({ volume: '0.5' }), '宿主文件原样');
      assert.ok(!readdirSync(own).some(f => /^(Knight|a_b)\./.test(f)), '旧文件名都已改掉');
      // 只差大小写的两个槽各存各的
      await st.putSlot('Hero', 1, doc(1, 'upper'), 'h:1', null);
      await st.putSlot('hero', 2, doc(2, 'lower'), 'h:2', null);
      assert.equal(JSON.parse((await st.getSlot('Hero')).json).tag, 'upper', "'hero' 不能盖掉 'Hero'");
      assert.equal(JSON.parse((await st.getSlot('hero')).json).tag, 'lower');
      assert.deepEqual((await st.slots()).map(r => r.slot).filter(s => /^hero$/i.test(s)).sort(), ['Hero', 'hero']);
      // 名叫 _storage 的槽不碰宿主文件
      await st.putSlot('_storage', 4, doc(4, 'slot'), 's:1', null);
      assert.equal(readFileSync(join(own, '_storage.json'), 'utf8'), JSON.stringify({ volume: '0.5' }));
      await st.deleteSlot('hero', 'h:2');
      assert.equal(JSON.parse((await st.getSlot('Hero')).json).tag, 'upper', "删 'hero' 不删 'Hero'");
      // 第二次打开：已是新文件名，什么都不动
      const names = readdirSync(own).sort();
      await new FsSaveStore('x', { dir: own }).open();
      assert.deepEqual(readdirSync(own).sort(), names);
    } finally { rmSync(own, { recursive: true, force: true }); }
    // 引擎层：浏览器里不同的两个槽，native 上也各读各的
    const e1 = await makeSaves();
    let hp = 0;
    e1.define('hp', { save: () => ({ hp }), load: d => { hp = d.hp; } });
    hp = 1; assert.equal(await e1.save('Slot'), true);
    hp = 2; assert.equal(await e1.save('slot'), true);
    const e2 = await makeSaves();
    e2.define('hp', { save: () => ({ hp }), load: d => { hp = d.hp; } });
    assert.equal(await e2.load('Slot'), true); assert.equal(hp, 1);
    assert.equal(await e2.load('slot'), true); assert.equal(hp, 2);
  }

  console.log('[saves-check] ok');
} finally {
  for (const eng of engines) await eng.dispose();
  rmSync(dir, { recursive: true, force: true });
}
