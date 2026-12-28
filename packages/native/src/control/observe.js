// One bounded script, one file, no recorder running in normal games.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { observedSources } from './devSources.js';
import { frameMeta } from './index.js';
import { pixel, measureExposure } from './pixel.js';

const cleanZero = v => (v === 0 ? 0 : v);

/** Compute a deterministic content fingerprint of a save directory before startup (never embeds temp paths). */
export function fingerprintSaveDir(dir) {
  if (!dir || !existsSync(dir)) return 'empty';
  const files = [];
  const walk = cur => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  if (statSync(dir).isDirectory()) walk(dir);
  if (!files.length) return 'empty';
  files.sort((a, b) => relative(dir, a).localeCompare(relative(dir, b)));
  const hash = createHash('sha256');
  for (const full of files) {
    const rel = relative(dir, full).split(sep).join('/');
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(full));
    hash.update('\0');
  }
  return 'sha256:' + hash.digest('hex');
}

/** Capture the pre-frame-0 camera state in plain JSON form. */
export function snapshotCamera(camera) {
  if (!camera) return null;
  const arr = v => (v ? v.toArray().map(cleanZero) : null);
  return {
    type: camera.type ?? null,
    position: arr(camera.position),
    quaternion: arr(camera.quaternion),
    fov: Number.isFinite(camera.fov) ? cleanZero(camera.fov) : null,
    zoom: Number.isFinite(camera.zoom) ? cleanZero(camera.zoom) : null,
  };
}

export function beginObservation(engine, surface) {
  if (!engine.events.traceSize) engine.events.traceSize = 256;
  if (surface) {
    if (!engine.quality) throw Error('--surface requires a Quality-managed frame');
    const needsBuffers = ['normal','diffuse','metalRough'];
    engine.gfx.post.add({ name: 'inspectSurface', slot: 'hdr', needsBuffers,
      node(input, { buffer }) {
        for (const name of needsBuffers) buffer(name);
        return input;
      } });
  }
  // Remember engine registrations before project setup. No second list of built-in sections.
  const extras = engine.describe._extras, builtins = new Set(extras.keys());
  return (requested, pixel) => {
    const watch = requested === undefined
      ? [...(engine.vars ? ['vars'] : []), ...[...extras.keys()].filter(k => !builtins.has(k))]
      : requested.split(',').map(k => k.trim());
    // A pixel already supplies evidence. Include its camera for reproducibility
    // without inventing a gameplay state in projects that only draw.
    if (!watch.length && pixel) watch.push('camera');
    if (!watch.length || watch.some(k => !k)) throw Error(
      "No observation sections. Use --watch time,camera for engine data or register engine.describe.add('round', () => ({ score })) in setup for gameplay. Use --shot for an image only.");
    if (pixel && engine._lastScreen) engine._lastScreen.observe = true;
    return [...new Set(watch)];
  };
}

function serializeObservation(record) {
  return JSON.stringify(record, (key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw Error('Nonfinite observation field: ' + key);
    return value;
  }, 2);
}

/** Collect an immediately deep-cloned, self-contained v1 observation snapshot without writing to disk. */
export async function collectObservation(engine, { watch, point = null, conditions = {}, revision = null }) {
  const meta = frameMeta(engine);
  const sample = point ? pixel(engine, point) : null;
  if (sample) {
    if (sample.alias !== 'off' && engine.quality) throw Error('Start the diagnostic process with THREEDOG_NATIVE_ALIAS=off');
    if (conditions.surface && ['view_normal','diffuse','metallic','roughness'].some(k => !sample.scene[k]))
      throw Error('Requested surface buffers unavailable: ' + JSON.stringify(sample.missing));
    await measureExposure(engine, sample);
  }
  const state = engine.describe(watch);
  for (const key of watch) if (!Object.hasOwn(state, key) || state[key] === undefined) throw Error('Unavailable --watch section: ' + key);
  if (engine.renderCount !== meta.frame || engine.time.tick !== meta.simTick) throw Error('Frame advanced during observation');
  const ops = engine.ops?.recent() ?? [], trace = engine.events.trace();
  const { revision: _stripRev, ...safeConditions } = conditions ?? {};
  const record = {
    version: 1,
    revision,
    conditions: {
      ...safeConditions,
      runtime: process.version,
      randomSeed: process.execArgv.find(v => v.startsWith('--random-seed=')) ?? null,
      watch: [...watch],
      width: engine.width,
      height: engine.height,
      simTick: meta.simTick,
      point,
      projection: engine.camera.type,
    },
    meta,
    state,
    pixel: sample,
    recent: {
      scope: 'Last 64 retained operations and trace entries. Writes can be rolled back. A trace parent records synchronous nesting. Missing evidence is unknown.',
      ops: ops.slice(-64).map(({ name, actor, seq, tick, source, ok, code, count, args }) =>
        ({ key: 'op:' + name, actor, seq, tick, source, ok, code, count, id: args?.id })),
      trace: trace.slice(-64).map(({ id, name, parent, chain, tick, code }) => ({
        id, key: (name.startsWith('var:') && ['set','change'].includes(code)) || (name.startsWith('op:') && code) ? name : 'event:' + name,
        tick, code, parent, chain })),
      retained: { ops: ops.length, trace: trace.length },
    },
  };
  // Deep-clone immediately via JSON round-trip so later frame mutations cannot alias earlier snapshots.
  return JSON.parse(serializeObservation(record));
}

/** Atomically publish an observation document (v1 or v2) without overwriting an existing file. */
export function publishObservation(file, record) {
  const json = serializeObservation({ ...record, sourceFiles: observedSources() });
  writeFileSync(file, json + '\n', { flag: 'wx' });
}

export async function observe(engine, opts) {
  const record = await collectObservation(engine, opts);
  publishObservation(opts.file, record);
  return record;
}
