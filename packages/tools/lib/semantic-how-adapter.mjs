// Lightweight optional offline semantic retrieval adapter for `how-answer.mjs` (§2.8 B).
// Zero overhead, zero imports, zero disk/process I/O when THREEDOG_SEMANTIC_HOME is unset.
// Never spawns a shell; never reads executables from game folders; never alters stdout/exit code on fault.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { englishTask } from '../how-words.mjs';
import { nativeCommands } from '../project.mjs';

const DEFAULT_TIMEOUT_MS = 2000;
const MAX_CONSECUTIVE_FAILURES = 3;
const MAX_CANDIDATES = 2;
const EXACT_ID_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;

let sessionFailures = 0;
let sessionDisabled = false;
let sharedWorker = null;

/** Reset session state (used by tests and clean shutdown). */
export function resetSemanticSession() {
  sessionFailures = 0;
  sessionDisabled = false;
  shutdownSemanticWorker();
}

/** Terminate any pooled MCP worker cleanly. */
export function shutdownSemanticWorker() {
  if (!sharedWorker) return;
  const w = sharedWorker;
  sharedWorker = null;
  try { w.proc.kill(); } catch { /* ignore */ }
}

/** Read and validate THREEDOG_SEMANTIC_HOME: must be an explicit absolute path (never auto-discovered from cwd/gameDir). */
export function resolveSemanticHome(env = process.env) {
  const raw = env?.THREEDOG_SEMANTIC_HOME;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !isAbsolute(trimmed)) return null;
  return resolve(trimmed);
}

/** Decide whether a weak or unmatched English query is eligible for optional semantic retrieval. */
export function shouldQuerySemantic(query, baseResult, { platform = 'native', mode = 'answer', env = process.env } = {}) {
  if (mode !== 'answer') return false;
  if (platform !== 'native') return false;
  if (!resolveSemanticHome(env)) return false;
  const q = String(query ?? '').trim();
  if (!q || !englishTask(q)) return false;
  if (EXACT_ID_RE.test(q)) return false;
  // Strong existing match: never spawn worker
  if (baseResult?.data?.recommended && !baseResult?.data?.weak) return false;
  return true;
}

function loadKnownIds(home) {
  try {
    const manifestPath = join(home, 'manifest.json');
    if (!existsSync(manifestPath)) return null;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest?.formatVersion !== 1) return null;
    const rowsFile = manifest.files?.rows?.file ?? 'rows.json';
    const rowsPath = join(home, rowsFile);
    if (!existsSync(rowsPath)) return null;
    const rows = JSON.parse(readFileSync(rowsPath, 'utf8'));
    if (!Array.isArray(rows)) return null;
    const byId = new Map();
    for (const r of rows) {
      if (r && typeof r.id === 'string' && r.id) byId.set(r.id, r);
    }
    return {
      byId,
      minScore: Number.isFinite(manifest.thresholds?.minScore) ? manifest.thresholds.minScore : 0.45,
      minGap: Number.isFinite(manifest.thresholds?.minMargin)
        ? manifest.thresholds.minMargin
        : (Number.isFinite(manifest.thresholds?.minGap) ? manifest.thresholds.minGap : 0.0),
    };
  } catch {
    return null;
  }
}

function queryOnceSubprocess(workerPath, home, req, timeoutMs) {
  return new Promise(resolvePromise => {
    let settled = false, timer;
    const finish = val => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(val);
    };
    let proc;
    try {
      proc = spawn(process.execPath, [workerPath, '--component', home], {
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      return finish({ ok: false, reason: `spawn-failed: ${err.message}` });
    }
    timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
      finish({ ok: false, reason: 'timeout' });
    }, timeoutMs);
    timer.unref?.();

    proc.stdin.on('error', () => {});
    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl).trim();
      try { proc.stdin.end(); } catch { /* ignore */ }
      try {
        const parsed = JSON.parse(line);
        finish({ ok: true, response: parsed });
      } catch {
        finish({ ok: false, reason: 'invalid-json' });
      }
    });
    proc.on('error', err => finish({ ok: false, reason: `proc-error: ${err.message}` }));
    proc.on('close', code => finish({ ok: false, reason: `proc-exit-${code}` }));
    try {
      proc.stdin.write(JSON.stringify(req) + '\n');
      proc.stdin.end();
    } catch (err) {
      try { proc.kill(); } catch { /* ignore */ }
      finish({ ok: false, reason: `stdin-write-failed: ${err.message}` });
    }
  });
}

export function queryPooledWorker(workerPath, home, req, timeoutMs) {
  return new Promise(resolvePromise => {
    let settled = false, timer;
    const finish = val => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sharedWorker && sharedWorker.pending.size === 0) {
        sharedWorker.proc.unref?.();
      }
      resolvePromise(val);
    };
    if (!sharedWorker || sharedWorker.home !== home || sharedWorker.workerPath !== workerPath || sharedWorker.proc.killed || sharedWorker.proc.exitCode !== null) {
      shutdownSemanticWorker();
      try {
        const proc = spawn(process.execPath, [workerPath, '--component', home], {
          stdio: ['pipe', 'pipe', 'ignore'],
          shell: false,
          windowsHide: true,
        });
        proc.stdin.on('error', () => {});
        const state = { home, workerPath, proc, buf: '', pending: new Map() };
        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', chunk => {
          state.buf += chunk;
          let nl;
          while ((nl = state.buf.indexOf('\n')) >= 0) {
            const line = state.buf.slice(0, nl).trim();
            state.buf = state.buf.slice(nl + 1);
            if (!line) continue;
            try {
              const parsed = JSON.parse(line);
              const cb = state.pending.get(parsed.id);
              if (cb) { state.pending.delete(parsed.id); cb({ ok: true, response: parsed }); }
            } catch {
              const cbs = [...state.pending.values()];
              state.pending.clear();
              for (const cb of cbs) cb({ ok: false, reason: 'invalid-json' });
            }
          }
        });
        const failAll = reason => {
          if (sharedWorker === state) sharedWorker = null;
          const cbs = [...state.pending.values()];
          state.pending.clear();
          for (const cb of cbs) cb({ ok: false, reason });
        };
        proc.on('error', err => failAll(`proc-error: ${err.message}`));
        proc.on('close', code => failAll(`proc-exit-${code}`));
        sharedWorker = state;
      } catch (err) {
        return finish({ ok: false, reason: `spawn-failed: ${err.message}` });
      }
    }
    const w = sharedWorker;
    w.proc.ref?.();
    timer = setTimeout(() => {
      w.pending.delete(req.id);
      shutdownSemanticWorker();
      finish({ ok: false, reason: 'timeout' });
    }, timeoutMs);
    w.pending.set(req.id, finish);
    try {
      w.proc.stdin.write(JSON.stringify(req) + '\n');
    } catch (err) {
      w.pending.delete(req.id);
      shutdownSemanticWorker();
      finish({ ok: false, reason: `stdin-write-failed: ${err.message}` });
    }
  });
}

export function shownDestinations(existingText) {
  const shown = new Set();
  for (const [, mode, ref] of existingText.matchAll(/--(card|schema)\s+([\w@/-]+(?:\.[\w@/-]+)*)/g)) {
    shown.add((mode === 'schema' ? 'native:' : 'card:') + ref);
  }
  for (const [, id] of existingText.matchAll(/\b(?:recipes|api)\/([\w-]+)\.md\b/g)) shown.add('card:' + id);
  return shown;
}

/**
 * Query optional offline semantic component and return up to 2 validated, deduplicated candidates.
 * Never throws; returns `{ ok, candidates, reason }`.
 */
export async function querySemanticCandidates(query, baseResult, {
  platform = 'native',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  reuseWorker = false,
  env = process.env,
} = {}) {
  if (!englishTask(query)) return { ok: false, candidates: [], reason: 'english-only' };
  if (reuseWorker && sessionDisabled) return { ok: false, candidates: [], reason: 'session-disabled' };
  const home = resolveSemanticHome(env);
  if (!home) return { ok: false, candidates: [], reason: 'unconfigured' };
  const workerPath = join(home, 'worker.mjs');
  if (!existsSync(workerPath)) {
    return recordFailure(reuseWorker, 'worker-missing');
  }
  const indexMeta = loadKnownIds(home);
  if (!indexMeta) {
    return recordFailure(reuseWorker, 'manifest-invalid');
  }
  const reqId = randomUUID();
  const req = { id: reqId, query: String(query), platform, version: 1, topK: 5 };
  const res = reuseWorker
    ? await queryPooledWorker(workerPath, home, req, timeoutMs)
    : await queryOnceSubprocess(workerPath, home, req, timeoutMs);

  if (!res.ok) return recordFailure(reuseWorker, res.reason);
  const msg = res.response;
  if (!msg || msg.id !== reqId || msg.ok !== true || !Array.isArray(msg.results)) {
    return recordFailure(reuseWorker, msg?.error || 'bad-worker-response');
  }

  // Validate each returned candidate against manifest rows (reject unknown IDs or non-finite scores).
  // Only suppress an existing destination. The task itself, browse categories
  // and unrelated words containing a short ID are not links to that capability.
  const shown = shownDestinations(String(baseResult?.text ?? ''));
  const seen = new Set();
  const valid = [];
  for (const item of msg.results) {
    if (!item || typeof item.id !== 'string' || !Number.isFinite(item.score)) {
      return recordFailure(reuseWorker, 'non-finite-or-malformed-item');
    }
    const row = indexMeta.byId.get(item.id);
    if (!row) {
      return recordFailure(reuseWorker, `unknown-id:${item.id}`);
    }
    if (platform === 'native' && (row.platform === 'web-only' || row.platform === 'unconfirmed')) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    valid.push({
      id: item.id,
      score: item.score,
      ref: row.ref,
      title: row.title || row.ref,
      summary: row.summary || '',
      requires: Array.isArray(row.requires) ? row.requires : [],
    });
  }

  sessionFailures = 0;
  valid.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
  if (!valid.length || valid[0].score < indexMeta.minScore) {
    return { ok: true, candidates: [], reason: 'below-threshold' };
  }
  // An already shown top hit cannot establish confidence for its replacements.
  const fresh = valid.filter(c => !shown.has(c.id.startsWith('native:') ? 'native:' + c.ref : c.id));
  const ambiguous = ([a, b]) => b && a.score - b.score < indexMeta.minGap && a.score < indexMeta.minScore + 0.15;
  if (ambiguous(valid) || (fresh[0] !== valid[0] && ambiguous(fresh))) {
    return { ok: true, candidates: [], reason: 'ambiguous-gap' };
  }
  // Eligibility is per candidate at full precision. Round only for display.
  const filtered = fresh.filter(c => c.score >= indexMeta.minScore)
    .slice(0, MAX_CANDIDATES).map(c => ({ ...c, score: +c.score.toFixed(4) }));
  return { ok: true, candidates: filtered, reason: filtered.length ? 'ok' : 'already-present' };
}

function recordFailure(reuseWorker, reason) {
  if (reuseWorker) {
    sessionFailures++;
    if (sessionFailures >= MAX_CONSECUTIVE_FAILURES) {
      sessionDisabled = true;
      shutdownSemanticWorker();
    }
  }
  return { ok: false, candidates: [], reason };
}

/** Format at most 2 semantic candidates without altering original recommended/routes order. */
export function formatSemanticLines(candidates, dir) {
  if (!candidates?.length) return [];
  const { schema, tools } = nativeCommands(dir);
  return candidates.slice(0, MAX_CANDIDATES).map(c => {
    const reqNote = c.requires?.length ? ` (requires: ${c.requires.join(', ')})` : '';
    const inspectCmd = c.id.startsWith('native:')
      ? schema + c.ref
      : tools + 'how --card ' + c.ref;
    const desc = c.summary ? ` · ${c.summary.slice(0, 72)}` : '';
    return `Semantic candidate (语义候选): ${c.ref}${desc}${reqNote} · ${inspectCmd}`;
  });
}
