// dev 缓存目录（.threedog/cache）的内存索引与按字节淘汰。
// 为什么要索引：格子数据可能有上万个文件，旧做法每次 PUT 都 readdirSync + 逐个 statSync，一次加载写几十格就是平方级。
// 现在启动时扫一次建索引 { key → { ext, bytes, lastUsed } }，之后读写、命中判断、淘汰都只动内存；索引落盘成 index.json 供下次启动对账。
// lastUsed 自己记（读也更新）：Windows 上文件 atime 常年不更新，不能靠文件时间。
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';

const INDEX = 'index.json', ACTIONS = 'actions.json';
/** 动作表条数上限（每条几十字节）：超过按写入先后丢最旧的，丢了只意味着下次要重算那个节点一次 */
const MAX_ACTIONS = 200000;
const FILE_RE = /^([0-9a-f]{16})\.([a-z0-9]{1,8})$/;
/** 淘汰时一次降到上限的这个比例：不然每次写都刚好在线上、每次都要排序淘汰 */
const LOW_WATER = 0.9;

/** @param {{ dir: string, maxBytes?: number, now?: () => number }} o */
export function createCacheStore({ dir, maxBytes = 2 * 1024 ** 3, now = Date.now }) {
  const entries = new Map();   // key → { ext, bytes, lastUsed }
  // 动作表（程序生成的 key → [outHash, bytes, ms]，core/gen/store.js 读写）：整张放内存、整张落盘成 actions.json；内容表就是上面的 entries（outHash 当 key，.bin）
  const actions = new Map();
  let total = 0, dirty = false, actionsDirty = false, timer = null;
  const file = (k, e) => resolve(dir, `${k}.${e.ext}`);

  // 启动对账：以磁盘为准（文件没了就丢条目，索引不认识的文件补进来），lastUsed 沿用索引里的，没有就取文件 mtime
  const scan = () => {
    store.scans++;
    let saved = {};
    try { saved = JSON.parse(readFileSync(resolve(dir, INDEX), 'utf8')); } catch { /* 没有或坏了：全按文件时间重建 */ }
    try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(resolve(dir, ACTIONS), 'utf8')))) actions.set(k, v); } catch { /* 没有或坏了：动作表从空开始，内容表不受影响 */ }
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir)) {
      const m = FILE_RE.exec(f);
      if (!m) continue;
      const bytes = statSync(resolve(dir, f)).size, was = saved[m[1]];
      entries.set(m[1], { ext: m[2], bytes, lastUsed: was?.ext === m[2] ? was.lastUsed : statSync(resolve(dir, f)).mtimeMs });
      total += bytes;
    }
    evict();
  };

  const evict = () => {
    if (total <= maxBytes) return;
    const target = maxBytes * LOW_WATER;
    for (const [k, e] of [...entries].sort((a, b) => a[1].lastUsed - b[1].lastUsed)) {
      if (total <= target) break;
      try { unlinkSync(file(k, e)); } catch { /* 已被外面删掉：条目照样去掉 */ }
      entries.delete(k); total -= e.bytes;
    }
    dirty = true;
  };

  const touch = () => {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => { timer = null; store.flush(); }, 2000);
    timer.unref?.();   // 不拦着进程退出
  };

  const store = {
    /** 启动扫描次数（测试用：写入不应让它增加） */
    scans: 0,
    has: key => entries.has(key),
    totalBytes: () => total,
    /** 读一份；命中会刷新 lastUsed。没有返回 null */
    read(key) {
      const e = entries.get(key);
      if (!e) return null;
      try { const b = readFileSync(file(key, e)); e.lastUsed = now(); touch(); return b; }
      catch { entries.delete(key); total -= e.bytes; return null; }   // 文件被外面删了
    },
    ext: key => entries.get(key)?.ext ?? null,
    write(key, ext, bytes) {
      mkdirSync(dir, { recursive: true });
      const old = entries.get(key);
      if (old) { total -= old.bytes; if (old.ext !== ext) try { unlinkSync(file(key, old)); } catch { /* 无所谓 */ } }
      writeFileSync(resolve(dir, `${key}.${ext}`), bytes);
      entries.set(key, { ext, bytes: bytes.length, lastUsed: now() });
      total += bytes.length;
      evict(); touch();
    },
    /** 动作表整张 + 内容表里有哪些 outHash（.bin）：生成端启动时取一次，之后动作查询全在内存 */
    actions: () => ({ actions: Object.fromEntries(actions), blobs: [...entries].filter(([, e]) => e.ext === 'bin').map(([k]) => k) }),
    /** 合并一批动作 { key: [outHash, bytes, ms, uses?] }（uses：输出用到的零件模型，远景替身算 key 用） */
    record(batch) {
      for (const [k, v] of Object.entries(batch)) { actions.delete(k); actions.set(k, v); }
      while (actions.size > MAX_ACTIONS) actions.delete(actions.keys().next().value);
      actionsDirty = true; touch();
    },
    /** 索引和动作表立即落盘 */
    flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!dirty && !actionsDirty) return;
      mkdirSync(dir, { recursive: true });
      if (dirty) { dirty = false; writeFileSync(resolve(dir, INDEX), JSON.stringify(Object.fromEntries(entries))); }
      if (actionsDirty) { actionsDirty = false; writeFileSync(resolve(dir, ACTIONS), JSON.stringify(Object.fromEntries(actions))); }
    },
  };
  scan();
  return store;
}

/** 文件名 → { key, ext }；不合规返回 null */
export function parseCacheName(name) { const m = FILE_RE.exec(name); return m ? { key: m[1], ext: m[2] } : null; }
