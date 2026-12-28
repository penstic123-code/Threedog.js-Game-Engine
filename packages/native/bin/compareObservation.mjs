import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { isPlainObject as object } from '../src/control/index.js';

const read = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

export function observed(r) {
  if (r?.version !== 1 || !object(r.conditions) || !object(r.state) || !Array.isArray(r.conditions.watch) ||
      !Number.isSafeInteger(r.meta?.simTick) || !Number.isSafeInteger(r.meta?.frame) ||
      !r.conditions.watch.length || r.conditions.watch.some(k => typeof k !== 'string' || !k.trim() || !Object.hasOwn(r.state, k)) ||
      Object.keys(r.state).some(k => !r.conditions.watch.includes(k)) ||
      !!r.conditions.point !== !!r.pixel || r.conditions.simTick !== r.meta?.simTick)
    throw Error('Invalid or incomplete observation');
  if (!Array.isArray(r.recent?.ops) || !Array.isArray(r.recent.trace) || !object(r.recent.retained))
    throw Error('Missing operation or event evidence');
  const { state, pixel, recent: { ops, trace, retained } } = r;
  const base = { state, ops, trace, retained };
  if (!pixel) return base;
  if (pixel.frame !== r.meta.frame || pixel.simTick !== r.meta.simTick || !Array.isArray(pixel.rgba) ||
      [pixel.drawTick, r.meta.drawTick].some(tick => tick !== undefined && tick !== pixel.simTick) ||
      pixel.rgba.length !== 4 || pixel.x !== r.conditions.point.x || pixel.y !== r.conditions.point.y)
    throw Error('Inconsistent pixel frame or coordinates');
  if (!object(pixel.scene) || !object(pixel.current) || !object(pixel.missing) || pixel.width !== r.conditions.width ||
      pixel.height !== r.conditions.height || r.conditions.surface && ['view_normal', 'diffuse', 'metallic', 'roughness'].some(k => !pixel.scene[k]))
    throw Error('Missing scene evidence');
  return { ...base, rgba: pixel.rgba, controls: pixel.current, missing: pixel.missing,
    scene: Object.fromEntries(Object.entries(pixel.scene).map(([k, s]) => [k, s.value])) };
}

export function fixedConditions(cond) {
  const { simTick: _ignored, ...rest } = cond;
  return rest;
}

export function observedV2(doc) {
  if (!object(doc) || doc.version !== 2) throw Error('Invalid v2 observation');
  if (typeof doc.revision !== 'string' || !doc.revision.trim()) {
    throw Error('Invalid v2 observation: revision must be a non-empty string');
  }
  if (!Number.isInteger(doc.frames) || doc.frames <= 0) throw Error('Invalid v2 observation: frames must be a positive integer');
  if (!Array.isArray(doc.steps) || !doc.steps.length) throw Error('Invalid v2 observation: steps must be a non-empty array');
  if (!Array.isArray(doc.samples) || doc.samples.length !== doc.steps.length) {
    throw Error('Invalid v2 observation: samples length must match steps');
  }
  let prev = 0;
  let baseCond = null;
  let frameOffset = null;
  for (let i = 0; i < doc.steps.length; i++) {
    const step = doc.steps[i];
    if (!Number.isInteger(step) || step <= 0) throw Error(`Invalid v2 observation: step at index ${i} must be a positive integer`);
    if (step <= prev) throw Error(`Invalid v2 observation: steps must be strictly increasing without duplicates (${prev}, ${step})`);
    prev = step;
    const sample = doc.samples[i];
    if (!object(sample) || sample.step !== step || !object(sample.record)) {
      throw Error(`Invalid v2 observation: sample at index ${i} must match step ${step} with a v1 record`);
    }
    observed(sample.record);
    const frame = sample.record.meta?.frame;
    if (!Number.isInteger(frame) || frame < step) {
      throw Error(`Invalid v2 observation: sample meta.frame (${frame}) is invalid for step ${step}`);
    }
    const offset = frame - step;
    if (frameOffset === null) frameOffset = offset;
    else if (offset !== frameOffset) {
      throw Error(`Invalid v2 observation: sample meta.frame (${frame}) drifted from step ${step} (expected ${step + frameOffset})`);
    }
    if (sample.record.revision !== doc.revision) {
      throw Error(`Invalid v2 observation: sample revision at step ${step} does not match outer revision`);
    }
    const cond = fixedConditions(sample.record.conditions);
    if (i === 0) baseCond = cond;
    else if (!equal(baseCond, cond)) {
      throw Error(`Invalid v2 observation: fixed conditions changed between step ${doc.steps[0]} and step ${step}`);
    }
  }
  if (doc.steps.at(-1) !== doc.frames) {
    throw Error(`Invalid v2 observation: last step (${doc.steps.at(-1)}) must equal frames (${doc.frames})`);
  }
  return doc;
}

/**
 * Compare two JSON-compatible values against a map of JSON Pointer -> [before, after] predictions.
 * All unpredicted leaves must stay deeply equal; every prediction must be observed and match.
 */
export function compareValues(left, right, rules, opts = {}) {
  if (!object(rules)) throw Error('Predictions must be an object of JSON pointer -> [before, after]');
  const pending = opts.pending ?? new Set(Object.keys(rules));
  const failures = opts.failures ?? [];
  const checked = opts.checked ?? [];
  const prefix = opts.prefix ?? '';

  function check(x, y, path) {
    if (pending.delete(path)) {
      const pair = rules[path];
      if (!Array.isArray(pair) || pair.length !== 2 || !equal(pair, [x, y])) {
        failures.push({ path, reason: 'prediction missed', before: x, after: y });
      } else {
        checked.push(path);
      }
      return;
    }
    if ((object(x) && object(y)) || (Array.isArray(x) && Array.isArray(y))) {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
        const sub = path + '/' + k.replaceAll('~', '~0').replaceAll('/', '~1');
        if (!Object.hasOwn(x, k) || !Object.hasOwn(y, k)) failures.push({ path: sub, reason: 'missing field' });
        else check(x[k], y[k], sub);
      }
    } else if (!equal(x, y)) {
      failures.push({ path, reason: 'unexpected change', before: x, after: y });
    }
  }

  check(left, right, prefix);
  if (!opts.deferPending) {
    for (const path of pending) failures.push({ path, reason: 'prediction path not observed' });
  }
  return { ok: !failures.length, checked, failureCount: failures.length, failures };
}

function compareV2(a, b, rules) {
  observedV2(a);
  observedV2(b);
  if (!object(rules)) throw Error('Predictions must be an object of JSON pointer -> [before, after]');
  if (a.frames !== b.frames || !equal(a.steps, b.steps)) {
    throw Error(`Incompatible observation steps: frames ${a.frames} vs ${b.frames}, steps [${a.steps.join(',')}] vs [${b.steps.join(',')}]`);
  }
  if (a.conditions !== undefined || b.conditions !== undefined) {
    if (!object(a.conditions) || !object(b.conditions) || !equal(fixedConditions(a.conditions), fixedConditions(b.conditions))) {
      throw Error('Incompatible observation conditions: fixed environment/input metadata differs');
    }
  }
  for (let i = 0; i < a.steps.length; i++) {
    const step = a.steps[i];
    const ca = fixedConditions(a.samples[i].record.conditions);
    const cb = fixedConditions(b.samples[i].record.conditions);
    if (!equal(ca, cb)) {
      throw Error(`Incompatible observation conditions at step ${step}: fixed input, save, device or diagnostic settings differ`);
    }
  }

  const pending = new Set(Object.keys(rules));
  const failures = [];
  const checked = [];
  let firstMismatch = null;
  let tickDrift = null;

  for (let i = 0; i < a.steps.length; i++) {
    const step = a.steps[i];
    const ra = a.samples[i].record;
    const rb = b.samples[i].record;
    const ta = ra.meta.simTick;
    const tb = rb.meta.simTick;
    const simTickMeta = ta === tb ? ta : { before: ta, after: tb };
    if (ta !== tb && !tickDrift) tickDrift = { step, before: ta, after: tb };

    const leftStep = { simTick: ta, ...observed(ra) };
    const rightStep = { simTick: tb, ...observed(rb) };
    const startIdx = failures.length;
    compareValues(leftStep, rightStep, rules, { prefix: `/steps/${step}`, pending, failures, checked, deferPending: true });
    for (let k = startIdx; k < failures.length; k++) {
      const f = failures[k];
      if (f.path === `/steps/${step}/simTick` && f.reason === 'unexpected change') f.reason = 'simTick drift';
      if (!firstMismatch) {
        firstMismatch = { step, simTick: simTickMeta, path: f.path, before: f.before, after: f.after };
      }
    }
  }

  for (const path of pending) {
    failures.push({ path, reason: 'prediction path not observed' });
    if (!firstMismatch) {
      const m = path.match(/^\/steps\/(\d+)(?:\/|$)/);
      const step = m ? Number(m[1]) : null;
      const idx = step !== null ? a.steps.indexOf(step) : -1;
      const simTick = idx >= 0
        ? (a.samples[idx].record.meta.simTick === b.samples[idx].record.meta.simTick
          ? a.samples[idx].record.meta.simTick
          : { before: a.samples[idx].record.meta.simTick, after: b.samples[idx].record.meta.simTick })
        : null;
      firstMismatch = { step, simTick, path, before: undefined, after: undefined };
    }
  }

  return {
    version: 2,
    ok: !failures.length,
    revisions: [a.revision, b.revision],
    frames: a.frames,
    steps: [...a.steps],
    checked,
    failureCount: failures.length,
    failures: failures.slice(0, 24),
    firstMismatch,
    tickDrift,
    scope: 'Multi-step exact watched state, simTick, retained operations and traces across sampled steps. Review assets, external data, candidate identities and unsampled steps separately.',
  };
}

// An exact before/after pair is a prediction. All other observed leaves stay equal.
// Use JSON pointers so dotted operation names and slashes are unambiguous.
export function compareObservation(before, after, predictions) {
  const a = read(before), b = read(after), rules = read(predictions);
  if (a?.version !== b?.version) {
    throw Error(`Incompatible observation versions: ${a?.version} vs ${b?.version}`);
  }
  if (a?.version === 2) return compareV2(a, b, rules);
  const left = observed(a), right = observed(b);
  if (!equal(a.conditions, b.conditions)) throw Error('Incompatible observation conditions. Replay the same input, tick, view and watched sections.');
  const { ok, checked, failureCount, failures } = compareValues(left, right, rules);
  return {
    ok,
    revisions: [a.revision, b.revision],
    checked,
    failureCount,
    failures: failures.slice(0, 24),
    scope: 'Exact watched state, retained operations and traces, RGBA, controls and scene samples. Review assets, external data, candidate identities and unobserved paths separately.',
  };
}
