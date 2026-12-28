// The screenshot wall of one project: <project>/.threedog/wall/ holds the pictures and index.json, the manifest the hub page reads.
// Why the newest N per point: the wall is a history to see what a change did, not an archive; older pictures are deleted so it never grows.
// Why a failed point keeps its old pictures: an AI half-way through an edit breaks a point for a minute; the last good picture is still the useful one.
import { readFileSync, mkdirSync, lstatSync, unlinkSync } from 'node:fs';
import { join, basename } from 'node:path';
import { writeAtomic } from '../lib/atomic.mjs';
import { pointFile } from './points.mjs';

// The project itself may be linked. Its cache directories must stay local, including on a reshoot.
const stat = path => lstatSync(path, { throwIfNoEntry: false });
export function wallDir(dir) {
  const home = join(dir, '.threedog'), wall = join(home, 'wall');
  for (const folder of [home, wall]) {
    const entry = stat(folder);
    if (entry && !entry.isDirectory()) throw new Error(`Expected a local folder at ${folder}`);
  }
  return wall;
}
const emptyWall = () => ({ runAt: null, error: null, points: Object.create(null) });
const shotName = (name, at) => `${pointFile(name)}-${at}.png`;
const fileKey = path => process.platform === 'win32' ? path.toLowerCase() : path;

/** @returns {{ runAt: number|null, error: string|null, points: Record<string, { shots: { file: string, at: number }[], error: string|null }> }} files are absolute, newest first */
export function readWall(dir) {
  try {
    const root = wallDir(dir), index = join(root, 'index.json');
    if (!stat(index)?.isFile()) return emptyWall();
    const m = JSON.parse(readFileSync(index, 'utf8')), points = Object.create(null);
    for (const [name, p] of Object.entries(m.points ?? {})) {
      // The manifest is a record of our names, never a list of arbitrary paths to serve or remove.
      const shots = (p.shots ?? []).filter(s => Number.isSafeInteger(s?.at) && s.file === shotName(name, s.at))
        .map(s => ({ file: join(root, s.file), at: s.at }));
      points[name] = { error: p.error ?? null, shots };
    }
    return { runAt: m.runAt ?? null, error: m.error ?? null, points };
  } catch { return emptyWall(); }   // missing or half-written manifest: an empty wall, the next run rebuilds it
}

export function newShotPath(dir, name, at) {
  const file = join(wallDir(dir), shotName(name, at));
  if (stat(file)) throw new Error(`Screenshot already exists: ${file}`);
  return file;
}

/**
 * Store one run. results: one entry per point shot ({ file } on success, { error } on failure). A project-level error (shots.json broken, build failed)
 * comes with no results and keeps every point as it was.
 * @returns the wall as now stored
 */
export function recordRun(dir, { at, error = null, results = [], keep = 10 }) {
  const root = wallDir(dir), wall = readWall(dir), expired = new Set(), gone = f => expired.add(f);
  if (!error) for (const name of Object.keys(wall.points)) if (!results.some(r => r.name === name)) { wall.points[name].shots.forEach(s => gone(s.file)); delete wall.points[name]; }
  // a name can come twice in one run (shots.json used it twice: one error, one shot): the shot must not clear that error, or the wall hides it
  const failed = new Map(results.filter(r => !r.file).map(r => [r.name, r.error ?? 'failed']));
  for (const r of results) {
    const p = wall.points[r.name] ??= { shots: [], error: null };
    if (r.file) {
      if (!Number.isSafeInteger(at) || r.file !== join(root, shotName(r.name, at))) throw new Error(`Unexpected screenshot for ${r.name}`);
      p.shots.unshift({ file: r.file, at });
    }
    p.error = failed.get(r.name) ?? null;
    p.shots.splice(keep).forEach(s => gone(s.file));
  }
  Object.assign(wall, { runAt: at, error });
  mkdirSync(root, { recursive: true });
  const slim = { runAt: wall.runAt, error: wall.error, points: Object.fromEntries(Object.entries(wall.points).map(([n, p]) => [n, { error: p.error, shots: p.shots.map(s => ({ file: basename(s.file), at: s.at })) }])) };
  writeAtomic(join(root, 'index.json'), JSON.stringify(slim, null, 1) + '\n');
  if (expired.size) {
    const kept = new Set(Object.values(wall.points).flatMap(p => p.shots.map(s => fileKey(s.file))));
    for (const file of expired) if (!kept.has(fileKey(file))) {
      try { if (stat(file)?.isFile()) unlinkSync(file); }
      catch (e) { if (e.code !== 'ENOENT') console.warn(`Could not remove expired screenshot ${file}: ${e.message}`); }
    }
  }
  return wall;
}
