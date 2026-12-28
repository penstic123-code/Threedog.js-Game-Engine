// Production save failure windows. Only the test's own temporary directory is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FsSaveStore, gameDir, slotStem } from '../src/saveStoreFs.js';
const { mkdtemp, rm, readFile, writeFile, readdir } = fs.promises;
const doc = n => JSON.stringify({ format:1, savedAt:n, parts:{ score:n }, versions:{score:1} });
const store = (dir, overrides = {}) => new FsSaveStore('production-save-check', { dir, fs:{ promises:{ ...fs.promises, ...overrides } } });
if (process.argv[2] === '--child') {
  const [dir, mode] = process.argv.slice(3);
  const override = mode === 'interrupt' ? {
    async rename(from,to) {
      if (to.endsWith('game.json')) process.exit(47);
      return fs.promises.rename(from,to);
    }
  } : {};
  const disk = store(dir, override);
  const n = mode === 'writer1' ? 2 : 3;
  const held = new Promise(r=>process.once('message',r));
  process.send('ready');
  await held;
  try {
    await disk.putSlot('game',n,doc(n),'v'+n,'v1', { score:n });
    process.exit(0);
  } catch (err) {
    if (err.stale) process.exit(11);
    console.error(err); process.exit(2);
  }
}
function child(dir, mode) {
  const c=spawn(process.execPath,[fileURLToPath(import.meta.url),'--child',dir,mode],
    { windowsHide:true,stdio:['ignore','inherit','inherit','ipc'] });
  let resolve;
  const ready = new Promise(r=>{resolve=r;});
  const exit = new Promise((r,j)=>{ c.once('error', j); c.once('exit', code=>{resolve();r(code);}); });
  c.once('message',resolve);
  return {ready,exit,go:()=>c.send('start')};
}
const dir = await mkdtemp(join(tmpdir(),'r13-save-'));
const disk = store(dir);
const path = name=>join(dir,name);
try {
  assert.ok(gameDir('..').endsWith('%2E%2E'));
  assert.ok(gameDir('CoN').endsWith('%43oN'));
  assert.ok(gameDir('my.land').endsWith('my.land'));
  await disk.open();
  await disk.putSlot('game',1,doc(1),'v1',null,{score:1});
  const locked = store(dir, {
    async unlink(f) {
      if (f.endsWith('game.json')) throw Object.assign(Error('sharing violation'),{code:'EPERM'});
      return fs.promises.unlink(f);
    }
  });
  await assert.rejects(locked.deleteSlot('game','v1'), /sharing violation/);
  const kept=await disk.getSlot('game');
  assert.equal(kept.rev,'v1','failed deletion keeps revision');
  assert.equal(kept.json,doc(1));
  assert.equal((await disk.slots())[0].summary.score,1);
  const interrupted = child(dir,'interrupt');
  await interrupted.ready;interrupted.go();
  assert.equal(await interrupted.exit,47);
  const reopened = store(dir);
  await reopened.open();
  assert.equal((await reopened.getSlot('game')).rev,'v1','a crash before the final rename still reads the old revision');
  assert.equal((await reopened.getSlot('game')).json,doc(1));
  assert.equal((await reopened.slots())[0].summary.score,1);
  const writers = [child(dir,'writer1'),child(dir,'writer2')];
  await Promise.all(writers.map(c=>c.ready)); writers.forEach(c=>c.go());
  const results = await Promise.all(writers.map(c=>c.exit));
  assert.deepEqual([...results].sort((a,b)=>a-b),[0,11], 'only one writer may advance the same version');
  const n = results[0]===0?2:3;
  const row=await disk.getSlot('game');
  assert.equal(row.rev,'v'+n);assert.equal(row.json,doc(n));
  assert.equal((await disk.slots())[0].summary.score,n);
  assert.equal(await readFile(path('game.previous'),'utf8'),doc(1));
  await writeFile(path('game.json'),'{bad');
  assert.equal((await disk.getSlot('game')).json,'{bad');
  await disk.putSlot('game',4,doc(4),'v4',row.rev);
  assert.equal(await readFile(path('game.previous'),'utf8'),doc(1),'never promote damaged bytes over a recoverable generation');
  await disk.deleteSlot('game','v4');
  assert.equal((await readdir(dir)).filter(f=>/\.(json|meta|previous|rev)$/.test(f)).length,0);
  await disk.putSlot('game', 8, doc(8), 'v8', null, { score: 8 });
  await writeFile(path('game.json'), doc(202));
  const [imported] = await disk.slots();
  assert.equal(imported.savedAt, 202);
  assert.notEqual(imported.rev, 'v8');
  const stale = e => e.stale.json === doc(202);
  await assert.rejects(disk.putSlot('game', 9, doc(9), 'v9', 'v8'), stale);
  await assert.rejects(disk.deleteSlot('game', 'v8'), stale);
  await disk.putSlot('game', 10, doc(10), 'v10', imported.rev);
  assert.equal(await readFile(path('game.previous'), 'utf8'), doc(202));
  await writeFile(path('Hero.json'), doc(1));
  await writeFile(path('H%65ro.json'), doc(2));  // decodes to Hero but is not a legacy name
  await writeFile(path('Hero.previous'), doc(0));
  const busy = store(dir, { async link(from, to) {
    if (from.endsWith('Hero.json')) throw Object.assign(Error('injected'), { code: 'EBUSY' });
    return fs.promises.link(from, to);
  } });
  await busy.open();
  assert.equal(await disk.getSlot('Hero'), null);
  assert.equal(await readFile(path('Hero.json'), 'utf8'), doc(1));
  assert.equal(await readFile(path(slotStem('Hero') + '.previous'), 'utf8'), doc(0));
  await Promise.all([disk.open(), store(dir).open()]);
  assert.equal((await disk.getSlot('Hero')).json, doc(1));
  assert.equal(await readFile(path(slotStem('Hero') + '.previous'), 'utf8'), doc(0));
  assert.equal(await readFile(path('H%65ro.json'), 'utf8'), doc(2));
  assert.ok(!(await readdir(dir)).includes('Hero.json'));
  console.log('PASS failed delete, interrupted commit, two real processes, import, migration, recovery and deletion');
} finally { await rm(dir,{recursive:true,force:true}); }
