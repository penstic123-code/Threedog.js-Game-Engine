// Read only level files the game references. Unrelated props cannot supply level markers.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { assetFiles } from '../lib/asset-url.mjs';
import { hasReader, readModel } from '../assets-check/read.mjs';
import { levelManifest, checkAgainstContent } from '../assets-check/level.mjs';

export async function glbLevels(dir, content, urls, winners) {
  const out = { places: {}, tags: new Set(), errors: [], incomplete: false };
  const files = new Set();
  for (const name of urls) {
    const pack = winners.get(`models/${name}`);
    const url = pack ? (typeof pack.entry === 'string' ? pack.entry : pack.entry?.url) : name;
    const file = assetFiles(dir, url, pack?.base);
    if (!file || !/\.glb$/i.test(file.path) || !hasReader()) { out.incomplete = true; continue; }
    const source = join(dir, 'art', file.path);
    if (existsSync(source)) files.add(source);
    else if (existsSync(file.served)) files.add(file.served);
    else out.incomplete = true;
  }
  for (const f of files) {
    let m;
    try { m = checkAgainstContent(levelManifest((await readModel(f)).doc, f), content); }
    catch (e) { out.incomplete = true; out.errors.push(`${f}: the model cannot be read (${e.message})`); continue; }
    for (const list of [m.spawns, m.npcs, m.markers, m.triggers]) for (const p of list) out.places[p.name] = { x: p.position[0], z: p.position[2] };
    for (const t of m.triggers) out.tags.add(t.tag);
    for (const i of m.issues) if (i.severity === 'error') out.errors.push(`${f}: ${i.msg}`);
  }
  return out;
}
