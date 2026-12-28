// A/B/C/D evaluation harness for optional offline semantic retrieval (§2.8 C).
// Arm A: production English how-answer at the repository root, with the optional semantic supplement off.
// Arm B: §2.7 keyword + Native platform-filtered corpus ranking (exact + bilingual token overlap)
// Arm C: pure vector offline diagnostic (requires real ONNX component; reports unverified if absent)
// Arm D: Arm B + real semantic supplement (requires real ONNX component; reports unverified if absent)
// Never fabricates Arm C/D scores with fake embeddings.
import { createHash } from 'node:crypto';
import { parseDocRef } from '../../packages/engine/core/base/docRef.js';
import { englishTask } from '../../packages/tools/how-words.mjs';
import { queryPooledWorker, shutdownSemanticWorker } from '../../packages/tools/lib/semantic-how-adapter.mjs';
import { checkedComponent } from './component.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { answer } from '../../packages/tools/how-answer.mjs';
import { buildCorpus, REPO_ROOT } from './corpus.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { split: 'dev', arms: ['A', 'B'] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--split') out.split = argv[++i];
    else if (a === '--arms') out.arms = argv[++i].split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    else if (a === '--component') out.component = argv[++i];
    else if (a === '--out') out.outDir = argv[++i];
    else if (a === '--min-score') out.minScore = Number(argv[++i]);
    else if (a === '--min-margin') out.minMargin = Number(argv[++i]);
  }
  return out;
}

async function vectorQuery(home, q) {
  const req = { id: q.queryId, query: q.query, platform: 'native', version: 1, topK: 5 };
  const reply = await queryPooledWorker(join(HERE, 'worker.mjs'), home, req, 30000);
  const response = reply.response;
  if (!reply.ok || !response?.ok || !Array.isArray(response.results) ||
      !response.results.every(r => typeof r?.id === 'string' && Number.isFinite(r.score))) {
    throw new Error(`worker query failed for ${q.queryId}: ${reply.reason ?? response?.error ?? 'invalid results'}`);
  }
  return response.results;
}

function filterVectorCandidates(results, minScore, minMargin, maxCandidates = 3) {
  if (!results?.length) return [];
  const top = results[0];
  if (!Number.isFinite(top.score) || top.score < minScore) return [];
  if (results.length >= 2 && (top.score - results[1].score) < minMargin && top.score < minScore + 0.12) {
    return [];
  }
  return results.filter(r => r.score >= minScore).slice(0, maxCandidates).map(r => r.id);
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return +sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))].toFixed(2);
}

const STOP_TOKENS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'for', 'with', 'and', 'or', 'is', 'are', 'be', 'do', 'does', 'how', 'can', 'use', 'using',
  'my', 'in', 'it', 'by', 'from', 'at', 'as', 'if', 'into', 'add', 'set', 'get', 'make', 'run', 'have', 'has', 'need', 'want', 'engine',
  'native', 'threedog', 'three', 'game', 'scene', 'object', 'objects', 'render', 'rendering', 'system', 'support', 'built',
]);

function tokenize(s) {
  const text = String(s ?? '').toLowerCase();
  const latin = (text.match(/[a-z0-9_]+/g) ?? []).filter(t => t.length >= 2 && !STOP_TOKENS.has(t));
  const cjk = text.match(/[\u4e00-\u9fff]/g) ?? [];
  const bigrams = [];
  for (let i = 0; i + 1 < cjk.length; i++) bigrams.push(cjk[i] + cjk[i + 1]);
  return [...latin, ...bigrams];
}

function buildArmBIndex(corpus) {
  const docs = [];
  const df = new Map();
  for (const entry of corpus.retained) {
    if (entry.platform === 'web-only' || entry.platform === 'unconfirmed') continue;
    const titleToks = new Set(tokenize(`${entry.title} ${entry.aliases.join(' ')}`));
    const bodyToks = new Set(tokenize(entry.summary));
    const all = new Set([...titleToks, ...bodyToks]);
    for (const t of all) df.set(t, (df.get(t) ?? 0) + 1);
    docs.push({ entry, titleToks, bodyToks, all });
  }
  const N = Math.max(1, docs.length);
  const idf = t => Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
  return { docs, df, idf, N };
}

function scoreArmB(corpus, query, index) {
  const qNorm = query.trim().toLowerCase();
  // Exact native schema path match takes top priority
  const exact = corpus.retained.find(e => e.target === 'native' && (e.ref.toLowerCase() === qNorm || e.id.toLowerCase() === `native:${qNorm}`))
    ?? corpus.retained.find(e => e.ref.toLowerCase() === qNorm);
  if (exact) return [{ id: exact.id, score: 100 }];

  const qTokens = [...new Set(tokenize(query))];
  if (!qTokens.length) return [];
  const qIdfSum = qTokens.reduce((acc, t) => acc + index.idf(t), 0);
  if (qIdfSum <= 0) return [];
  const scored = [];
  for (const doc of index.docs) {
    let hitCount = 0;
    let idfHits = 0;
    let maxHitIdf = 0;
    for (const t of qTokens) {
      if (!doc.all.has(t)) continue;
      hitCount++;
      const w = index.idf(t);
      if (w > maxHitIdf) maxHitIdf = w;
      idfHits += doc.titleToks.has(t) ? w * 1.35 : w;
    }
    if (hitCount === 0) continue;
    // Abstain guard: require >=2 distinct domain tokens OR 1 high-specificity domain token (IDF >= 3.0)
    if (hitCount < 2 && maxHitIdf < 3.0) continue;
    const coverage = idfHits / qIdfSum;
    const score = coverage * Math.min(1.5, idfHits / 3.5);
    if (score >= 0.42) scored.push({ id: doc.entry.id, score });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return scored.slice(0, 3);
}

function mapArmAHitToIds(res, corpus) {
  const rec = res?.data?.recommended;
  if (!rec) return [];
  const topic = res.data.native?.topic;
  const file = parseDocRef(rec.ref || rec.at)?.file;
  const hit = topic ? corpus.retained.find(e => e.target === 'native' && e.ref === topic)
    : file && corpus.retained.find(e => e.read && parseDocRef(e.read)?.file === file);
  return hit ? [hit.id] : [];
}

function summarizeArm(armName, rows) {
  let ansTotal = 0, hit1 = 0, hit3 = 0, abstTotal = 0, abstFp = 0, forbiddenHits = 0;
  for (const r of rows) {
    if (r.shouldAbstain) {
      abstTotal++;
      if (r.visibleIds.length > 0) abstFp++;
    } else {
      ansTotal++;
      if (r.visibleIds.slice(0, 1).some(id => r.acceptableIds.includes(id))) hit1++;
      if (r.visibleIds.slice(0, 3).some(id => r.acceptableIds.includes(id))) hit3++;
    }
    if (r.visibleIds.some(id => r.forbiddenIds.includes(id))) forbiddenHits++;
  }
  const lats = rows.map(r => r.ms).filter(Number.isFinite);
  const byBucket = {};
  for (const r of rows) {
    const key = r.shouldAbstain ? 'abstain' : `${r.kind}:${r.lang}`;
    byBucket[key] ??= { total: 0, hit1: 0, hit3: 0, fp: 0 };
    byBucket[key].total++;
    if (r.shouldAbstain) {
      if (r.visibleIds.length > 0) byBucket[key].fp++;
    } else {
      if (r.visibleIds.slice(0, 1).some(id => r.acceptableIds.includes(id))) byBucket[key].hit1++;
      if (r.visibleIds.slice(0, 3).some(id => r.acceptableIds.includes(id))) byBucket[key].hit3++;
    }
  }
  return {
    arm: armName,
    answerable: { total: ansTotal, hit1, hit3, hit1Rate: ansTotal ? +(hit1 / ansTotal).toFixed(4) : 0, hit3Rate: ansTotal ? +(hit3 / ansTotal).toFixed(4) : 0 },
    abstain: { total: abstTotal, falsePositives: abstFp, fpRate: abstTotal ? +(abstFp / abstTotal).toFixed(4) : 0 },
    forbiddenHits,
    latencyMs: { p50: percentile(lats, 0.5), p95: percentile(lats, 0.95), max: percentile(lats, 1.0) },
    byBucket,
  };
}

const args = parseArgs(process.argv.slice(2));
const queryFile = join(HERE, 'queries', `${args.split}.json`);
if (!existsSync(queryFile)) throw new Error(`Unknown split: ${args.split} (${queryFile} not found)`);
const input = readFileSync(queryFile, 'utf8');
const allQueries = JSON.parse(input);
const queries = allQueries.filter(q => englishTask(q.query));
const corpus = buildCorpus();
const armBIndex = buildArmBIndex(corpus);

const report = {
  split: args.split,
  queryCount: queries.length,
  excludedByLanguage: allQueries.filter(q => !englishTask(q.query)).map(q => q.queryId),
  splitDigest: createHash('sha256').update(input).digest('hex'),
  baseline: { A: 'production how-answer, repository root, auto platform, semantic off', language: 'englishTask', vectorPlatform: 'native' },
  corpusDigest: corpus.corpusDigest,
  arms: {},
  unverified: [],
};

if (args.arms.includes('A')) {
  delete process.env.THREEDOG_SEMANTIC_HOME;
  const rows = [];
  for (const q of queries) {
    const t0 = performance.now();
    const res = await answer(REPO_ROOT, q.query);
    const ms = +(performance.now() - t0).toFixed(2);
    const visibleIds = mapArmAHitToIds(res, corpus);
    rows.push({ queryId: q.queryId, lang: q.lang, kind: q.kind, shouldAbstain: q.shouldAbstain, acceptableIds: q.acceptableIds, forbiddenIds: q.forbiddenIds, visibleIds, ms });
  }
  report.arms.A = { summary: summarizeArm('A', rows), rows };
}

if (args.arms.includes('B')) {
  const rows = [];
  for (const q of queries) {
    const t0 = performance.now();
    const ranked = scoreArmB(corpus, q.query, armBIndex);
    const ms = +(performance.now() - t0).toFixed(2);
    const visibleIds = ranked.map(x => x.id);
    rows.push({ queryId: q.queryId, lang: q.lang, kind: q.kind, shouldAbstain: q.shouldAbstain, acceptableIds: q.acceptableIds, forbiddenIds: q.forbiddenIds, visibleIds, ms });
  }
  report.arms.B = { summary: summarizeArm('B', rows), rows };
}

const needVector = args.arms.includes('C') || args.arms.includes('D');
if (needVector) {
  if (!args.component || !existsSync(join(args.component, 'manifest.json'))) {
    for (const arm of ['C', 'D']) {
      if (args.arms.includes(arm)) {
        report.unverified.push({ arm, reason: 'Real ONNX model component not provided (--component missing; set THREEDOG_MODEL_DIR and run build.mjs first). Synthetic embeddings are forbidden.' });
      }
    }
  } else {
    const { dir: home, manifest } = checkedComponent(args.component, corpus.corpusDigest);
    const minScore = Number.isFinite(args.minScore) ? args.minScore : (manifest.thresholds?.minScore ?? 0.62);
    const minMargin = Number.isFinite(args.minMargin) ? args.minMargin : (manifest.thresholds?.minMargin ?? 0.04);
    const runC = args.arms.includes('C'), runD = args.arms.includes('D');
    const rowsC = [];
    const rowsD = [];
    let firstQueryMs = null;
    try {
      for (let i = 0; i < queries.length; i++) {
        const q = queries[i];
        const bT0 = performance.now();
        const bRanked = runD ? scoreArmB(corpus, q.query, armBIndex) : [];
        const bIds = bRanked.map(x => x.id);
        const bStrong = bRanked.length > 0 && bRanked[0].score >= 0.85;
        const bMs = performance.now() - bT0;
        const t0 = performance.now();
        const request = runC || (runD && !bStrong);
        const results = request ? await vectorQuery(home, q) : [];
        const topScore = results[0]?.score ?? 0;
        const margin = results.length >= 2 ? +(topScore - results[1].score).toFixed(4) : 1;
        const vecIds = filterVectorCandidates(results, minScore, minMargin, 3);
        const ms = +(performance.now() - t0).toFixed(2);
        if (request) firstQueryMs ??= ms;
        if (runC) {
          rowsC.push({ queryId: q.queryId, lang: q.lang, kind: q.kind, shouldAbstain: q.shouldAbstain, acceptableIds: q.acceptableIds, forbiddenIds: q.forbiddenIds, visibleIds: vecIds, topScore: +topScore.toFixed(4), margin, ms });
        }
        if (runD) {
          let dIds;
          let dMs = +bMs.toFixed(2);
          if (bStrong) {
            dIds = bIds;
          } else {
            dMs = +(dMs + ms).toFixed(2);
            const merged = [...bIds];
            for (const id of vecIds.slice(0, 2)) {
              if (!merged.includes(id)) merged.push(id);
            }
            dIds = merged.slice(0, 3);
          }
          rowsD.push({ queryId: q.queryId, lang: q.lang, kind: q.kind, shouldAbstain: q.shouldAbstain, acceptableIds: q.acceptableIds, forbiddenIds: q.forbiddenIds, visibleIds: dIds, ms: dMs, usedSemantic: !bStrong });
        }
      }
    } finally {
      shutdownSemanticWorker();
    }
    report.semanticConfig = {
      modelId: manifest.modelId,
      quantization: manifest.quantization,
      minScore,
      minMargin,
      coldFirstQueryMs: firstQueryMs,
    };
    if (args.arms.includes('C')) report.arms.C = { summary: summarizeArm('C', rowsC), rows: rowsC };
    if (args.arms.includes('D')) report.arms.D = { summary: summarizeArm('D', rowsD), rows: rowsD };
  }
}

if (args.outDir) {
  mkdirSync(args.outDir, { recursive: true });
  writeFileSync(join(args.outDir, `eval-${args.split}.json`), JSON.stringify(report, null, 2) + '\n');
}
console.log(JSON.stringify({
  split: report.split,
  queryCount: report.queryCount,
  excludedByLanguage: report.excludedByLanguage.length,
  baseline: report.baseline,
  corpusDigest: report.corpusDigest,
  summaries: Object.fromEntries(Object.entries(report.arms).map(([k, v]) => [k, v.summary])),
  unverified: report.unverified,
}, null, 2));
