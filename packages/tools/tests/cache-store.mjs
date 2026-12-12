// dev 缓存目录的内存索引：超过 maxBytes 按最近使用淘汰（读也算使用）；一次写入不扫目录。
import { mkdtempSync, rmSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCacheStore } from '../vite/cache-store.js';

export const name = 'dev cache store: byte limit evicts least recently used (reads count), a write never scans the directory, index survives restart';

export async function run({ check }) {
  const dir = mkdtempSync(join(tmpdir(), 'tdcache-'));
  const k = n => n.toString(16).padStart(16, '0');
  const buf = n => Buffer.alloc(n, 1);
  try {
    let now = 1000;
    const s = createCacheStore({ dir, maxBytes: 1000, now: () => ++now });
    for (let i = 1; i <= 5; i++) s.write(k(i), 'glb', buf(200));   // 1000 bytes: exactly full
    s.read(k(1));                                                   // the oldest entry is read: it is now the newest
    s.write(k(6), 'glb', buf(200));
    check('over the limit: total bytes on disk <= maxBytes', s.totalBytes() <= 1000 && diskBytes(dir) <= 1000, `${s.totalBytes()} / ${diskBytes(dir)}`);
    check('the recently read entry stays, the least recently used one goes', s.has(k(1)) && !s.has(k(2)), `has1=${s.has(k(1))} has2=${s.has(k(2))}`);
    check('the entry just written stays', s.has(k(6)));

    const before = s.scans;
    for (let i = 10; i < 30; i++) s.write(k(i), 'glb', buf(50));
    check('a PUT does not scan the directory (scan count unchanged after 20 writes)', s.scans === before, `${before} -> ${s.scans}`);

    check('hit is not tied to .glb (a .bin entry counts)', (s.write(k(99), 'bin', buf(10)), s.has(k(99)) && s.read(k(99))?.length === 10));
    s.flush();
    const s2 = createCacheStore({ dir, maxBytes: 1000 });
    check('restart: one scan, index remembers entries and their order', s2.scans === 1 && s2.has(k(29)) && s2.totalBytes() === s.totalBytes(), `scans=${s2.scans} ${s2.totalBytes()} vs ${s.totalBytes()}`);
    writeFileSync(join(dir, k(500) + '.glb'), buf(300));            // a file the index does not know (written by an older plugin)
    const s3 = createCacheStore({ dir, maxBytes: 1000 });
    check('files unknown to the index are picked up at startup and still bound by the limit', s3.has(k(500)) && s3.totalBytes() <= 1000, `${s3.totalBytes()}`);

    // the generation action table (core/gen/store.js): memory, saved with the index, back after a restart; blobs lists the .bin files held
    s3.record({ [k(1)]: [k(2), 100, 3.5], [k(3)]: [k(2), 100, 0.2] });
    s3.write(k(2), 'bin', buf(40));
    s3.flush();
    const s4 = createCacheStore({ dir, maxBytes: 1000 }), t = s4.actions();
    check('the action table survives a restart (key -> [outHash, bytes, ms])', t.actions[k(1)]?.join() === [k(2), 100, 3.5].join() && Object.keys(t.actions).length === 2, JSON.stringify(t.actions));
    check('blobs lists the outHash of every .bin file the content table holds', t.blobs.includes(k(2)) && t.blobs.includes(k(99)) && !t.blobs.includes(k(500)), JSON.stringify(t.blobs));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function diskBytes(dir) { return readdirSync(dir).filter(f => f !== 'index.json').reduce((a, f) => a + statSync(join(dir, f)).size, 0); }
