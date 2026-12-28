// What `threedog bake --gen` does with the records the game page collected (engine.gen.packRecords): decide what ships, simplify the far stand-ins that ship, write the region files
// and the index. Pure over its arguments (no browser, no vite), so a test can drive it with made-up records. The file format and the `auto` rule are the engine's (core/gen/pack.js).
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
import { simplifyWithAttributes, compactMesh } from './simplify.mjs';
import { packKind, autoShip, fingerprint } from 'threedog/gen-pack';
import { hashValue } from 'threedog/hash';
import { encodeBin, decodeBin } from 'threedog/gen-store';

/** Triangles a shipped stand-in keeps, as a fraction, and the largest shape error as a fraction of the mesh size: the far version is seen from hundreds of metres */
export const PROXY_KEEP = 0.25, PROXY_ERROR = 0.02;

/**
 * A far stand-in's output ({ meshes: [{ position, normal?, color?, uv?, index }] }) with every mesh simplified and its unused vertices dropped, and the output hash of the new bytes.
 * The runtime never does this: it reads what the bake wrote.
 * @param {any} S meshoptimizer's MeshoptSimplifier (ready) @param {{ meshes: any[] }} out
 */
export function simplifyProxyOut(S, out) {
  const meshes = out.meshes.map(m => {
    if (!m.index?.length || !m.position?.length) return m;
    const indices = m.index instanceof Uint32Array ? m.index : Uint32Array.from(m.index);
    const [kept] = simplifyWithAttributes(S, { indices, positions: m.position, uv: m.uv ?? null }, indices.length * PROXY_KEEP, PROXY_ERROR);
    const { index, ...arrays } = compactMesh({ ...pick(m, ['position', 'normal', 'color', 'uv']), index: kept });
    const { position, normal, color, uv, index: _i, ...rest } = m;
    return { ...rest, ...arrays, index };
  });
  const next = { ...out, meshes };
  return { out: next, outHash: hashValue(next) };
}
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k]).map(k => [k, o[k]]));

/**
 * The pack of a bake. `records` are what the page collected: { kind, cell, key, outHash, bytes, ms, uses?, target, data? } (target: an instance the bake asked for itself, data: its
 * encoded output), `kinds`: { name: { ship, global, proxy } } as declared. Returns the files of every kind that has records plus the index; `old` (the index of the last bake) lets a kind
 * whose fingerprint did not move keep its files (`write` lists only the files to write, `keep` the kinds not touched).
 * @param {{ records: any[], kinds: Record<string, { ship: string, global: boolean, proxy: boolean }>, S?: any, old?: any }} a
 */
export function buildPack({ records, kinds, S, old = null }) {
  const by = new Map();
  for (const r of records) (by.get(r.kind) ?? by.set(r.kind, []).get(r.kind)).push(r);
  const index = { v: 1, kinds: {} }, write = new Map(), keep = [], notes = [];
  for (const [kind, list] of by) {
    const decl = kinds[kind] ?? { ship: 'auto' }, targets = list.filter(r => r.target);
    const ship = decl.ship === 'auto' ? autoShip({ global: !!decl.global, count: targets.length, bytes: targets.reduce((s, r) => s + r.bytes, 0), ms: targets.reduce((s, r) => s + r.ms, 0) }) : decl.ship;
    const simplify = ship === 'pack' && decl.proxy;
    const prints = hashValue([fingerprint(list), ship, ...(simplify ? [PROXY_KEEP, PROXY_ERROR] : [])]), before = old?.kinds?.[kind];
    if (before?.prints === prints) { index.kinds[kind] = before; keep.push(kind); continue; }
    let rows = list.map(r => ({ ...r, data: ship === 'pack' && r.target ? r.data : null }));
    if (simplify) {
      if (!S) throw new Error(`gen pack: '${kind}' is a stand-in shipped as 'pack' and needs the meshoptimizer simplifier`);
      rows = rows.map(r => {
        if (!r.data) return r;
        const s = simplifyProxyOut(S, decodeBin(r.data)), data = encodeBin(s.out);
        return { ...r, outHash: s.outHash, bytes: data.byteLength, data };
      });
    }
    const { files, regions } = packKind(kind, rows);
    for (const [n, b] of files) write.set(n, b);
    index.kinds[kind] = { ship, prints, regions };
    notes.push(`${kind}: ${ship}, ${rows.length} instance(s) in ${files.size} file(s), ${Math.round([...files.values()].reduce((s, b) => s + b.length, 0) / 1024)} KB`);
  }
  return { index, write, keep, notes };
}

const fromB64 = s => { const b = Buffer.from(s, 'base64'); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };

/**
 * Run the pack bake in a page that has an engine with gen and write the result.
 * @param {import('playwright').Page} page the game page, open @param {string} dir where gen/pack goes (its index.json is read as the last bake) @param {{ root: string, prepare?: (page: any) => Promise<void> }} o
 * @returns {Promise<{ notes: string[], written: string[], kept: string[], index: any }>}
 */
export async function bakeGenPack(page, dir, { root, prepare } = {}) {
  if (prepare) await prepare(page);
  await page.waitForFunction(() => [...(globalThis[Symbol.for('threedog.gens')] ?? [])].some(g => g.describe().kinds.length), null, { timeout: 60000 });
  const got = await page.evaluate(async () => { try { return await [...globalThis[Symbol.for('threedog.gens')]].find(g => g.describe().kinds.length).packRecords(); } catch (e) { return { error: e.stack }; } });
  if (got.error) throw new Error('gen pack: the game page failed: ' + got.error);
  for (const r of got.records) if (r.data) r.data = fromB64(r.data);
  const { MeshoptSimplifier: S } = createRequire(resolve(root, 'package.json'))('meshoptimizer');
  await S.ready;
  const indexFile = join(dir, 'index.json'), old = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, 'utf8')) : null;
  const { index, write, keep, notes } = buildPack({ records: got.records, kinds: got.kinds, S, old });
  mkdirSync(dir, { recursive: true });
  for (const [name, bytes] of write) writeFileSync(join(dir, name), bytes);
  // the files nothing in the new index names are from kinds that changed, left out or were removed
  const named = new Set(Object.values(index.kinds).flatMap(k => Object.values(k.regions).map(r => r[0])));
  for (const f of readdirSync(dir)) if (f.endsWith('.pack') && !named.has(f)) rmSync(join(dir, f));
  writeFileSync(indexFile, JSON.stringify(index));
  return { notes, written: [...write.keys()], kept: keep, index };
}
