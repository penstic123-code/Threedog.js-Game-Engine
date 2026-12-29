// Verification & fault-injection suite for devtools/semantic-how (§2.8 A & C).
// Checks: corpus determinism, zero heldout-alias leakage, missing-model rejection,
// corrupted/truncated vectors.f32, wrong dimension, digest mismatch, and live component if present.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCorpus } from './corpus.mjs';
import { readSection, DOCS } from '../../packages/tools/how.mjs';
import { runBuild } from './build.mjs';
import { loadIndexComponent, rankByVector } from './worker.mjs';
import { englishTask } from '../../packages/tools/how-words.mjs';
import { checkedComponent } from './component.mjs';
import { querySemanticCandidates } from '../../packages/tools/lib/semantic-how-adapter.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const sha256 = buf => createHash('sha256').update(buf).digest('hex');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fault-fixtures') out.faultFixtures = true;
    else if (a === '--component') out.component = argv[++i] ?? '';
    else if (a === '--out') out.outDir = argv[++i];
  }
  return out;
}

function verifyQuerySets(corpus) {
  const dev = JSON.parse(readFileSync(join(HERE, 'queries/dev.json'), 'utf8'));
  const heldout = JSON.parse(readFileSync(join(HERE, 'queries/heldout.json'), 'utf8'));
  assert.ok(heldout.length >= 120, `heldout must have >=120 locked queries, got ${heldout.length}`);
  const counts = { naturalZh: 0, naturalEn: 0, exact: 0, abstain: 0 };
  const corpusIds = new Set(corpus.retained.map(e => e.id));
  const aliasSet = new Set(corpus.retained.flatMap(e => e.aliases.map(a => a.toLowerCase().trim())));
  for (const q of heldout) {
    assert.ok(q.queryId && q.intentGroup && q.query, `malformed query ${JSON.stringify(q)}`);
    if (q.kind === 'natural' && q.lang === 'zh') counts.naturalZh++;
    else if (q.kind === 'natural' && q.lang === 'en') counts.naturalEn++;
    else if (q.kind === 'exact') counts.exact++;
    else if (q.kind === 'abstain') counts.abstain++;
    for (const id of q.acceptableIds) {
      assert.ok(corpusIds.has(id), `heldout ${q.queryId} acceptableId ${id} missing from corpus`);
    }
    if (q.kind === 'natural') {
      assert.equal(aliasSet.has(q.query.toLowerCase().trim()), false, `heldout query ${q.queryId} leaked verbatim into corpus aliases`);
    }
  }
  assert.ok(counts.naturalZh >= 40 && counts.naturalEn >= 40 && counts.exact >= 20 && counts.abstain >= 20,
    `heldout split insufficient: ${JSON.stringify(counts)}`);
  return { devCount: dev.length, heldoutCount: heldout.length, counts };
}

async function verifyFaultFixtures() {
  const tmp = mkdtempSync(join(tmpdir(), '3dog-sem-faults-'));
  try {
    // 1. Missing model directory must throw explicitly
    await assert.rejects(() => runBuild({ modelDir: join(tmp, 'does-not-exist'), outDir: join(tmp, 'out1') }), /Missing --model-dir/);
    const emptyModel = join(tmp, 'empty-model');
    mkdirSync(emptyModel, { recursive: true });
    await assert.rejects(() => runBuild({ modelDir: emptyModel, outDir: join(tmp, 'out2') }), /Missing required model file/);

    // 2. Build a synthetic fixture component ONLY for fault-injection testing of loader & ranker
    const dim = 4;
    const rows = [
      { rowIndex: 0, id: 'native:services.batching', chunk: 0, target: 'native', platform: 'available', ref: 'services.batching', title: 'services.batching', requires: [], text: 'batching' },
      { rowIndex: 1, id: 'card:hud', chunk: 0, target: 'shared', platform: 'web-only', ref: 'hud', title: 'hud', requires: [], text: 'hud' },
    ];
    const vecs = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0]);
    const vecBuf = Buffer.from(vecs.buffer);
    const rowsBuf = Buffer.from(JSON.stringify(rows));

    const makeFixture = (name, mutate) => {
      const d = join(tmp, name);
      mkdirSync(d, { recursive: true });
      const manifest = {
        formatVersion: 1,
        dimension: dim,
        rowCount: rows.length,
        files: {
          vectors: { file: 'vectors.f32', bytes: vecBuf.byteLength, sha256: sha256(vecBuf) },
          rows: { file: 'rows.json', sha256: sha256(rowsBuf) },
        },
      };
      writeFileSync(join(d, 'vectors.f32'), vecBuf);
      writeFileSync(join(d, 'rows.json'), rowsBuf);
      writeFileSync(join(d, 'manifest.json'), JSON.stringify(manifest, null, 2));
      mutate?.(d, manifest);
      return d;
    };

    // Valid fixture loads and filters web-only entries on native platform
    const goodDir = makeFixture('good');
    // Rebuilding must not destroy a working index or another directory at --out.
    for (const file of ['model_quantized.onnx', 'tokenizer.json']) writeFileSync(join(emptyModel, file), '');
    await assert.rejects(() => runBuild({ modelDir: emptyModel, outDir: goodDir }), /already exists/);
    const idx = loadIndexComponent(goodDir);
    const ranked = rankByVector(idx, new Float32Array([1, 0, 0, 0]), { platform: 'native', topK: 5 });
    assert.deepEqual(ranked.map(r => r.id), ['native:services.batching'], 'web-only row must be excluded on native');

    // Fault 1: truncated vectors.f32
    const truncDir = makeFixture('trunc', d => writeFileSync(join(d, 'vectors.f32'), vecBuf.subarray(0, 8)));
    assert.throws(() => loadIndexComponent(truncDir), /mismatch|byte length/i);

    // Fault 2: wrong dimension in manifest
    const badDimDir = makeFixture('baddim', (d, m) => {
      m.dimension = 8;
      writeFileSync(join(d, 'manifest.json'), JSON.stringify(m));
    });
    assert.throws(() => loadIndexComponent(badDimDir), /byte length/i);

    // Fault 3: NaN value in vectors.f32 (with updated digest to isolate finite check)
    const nanDir = makeFixture('nan', (d, m) => {
      const bad = new Float32Array([NaN, 0, 0, 0, 0, 1, 0, 0]);
      const buf = Buffer.from(bad.buffer);
      writeFileSync(join(d, 'vectors.f32'), buf);
      m.files.vectors.sha256 = sha256(buf);
      writeFileSync(join(d, 'manifest.json'), JSON.stringify(m));
    });
    assert.throws(() => loadIndexComponent(nanDir), /Non-finite/i);

    // Fault 4: corrupted manifest formatVersion
    const badVerDir = makeFixture('badver', (d, m) => {
      m.formatVersion = 99;
      writeFileSync(join(d, 'manifest.json'), JSON.stringify(m));
    });
    assert.throws(() => loadIndexComponent(badVerDir), /Unsupported manifest/i);

    // Fault 5: digest mismatch without touching length
    const badShaDir = makeFixture('badsha', d => {
      const flipped = new Float32Array([0, 1, 0, 0, 1, 0, 0, 0]);
      writeFileSync(join(d, 'vectors.f32'), Buffer.from(flipped.buffer));
    });
    assert.throws(() => loadIndexComponent(badShaDir), /SHA-256 digest mismatch/i);

    return {
      missingModelRejected: true,
      existingOutputPreserved: true,
      platformFilterVerified: true,
      faultCasesPassed: ['truncated-vectors', 'wrong-dimension', 'non-finite-vector', 'bad-format-version', 'digest-mismatch'],
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const args = parseArgs(process.argv.slice(2));
const corpusA = buildCorpus();
const indexed = new Set(corpusA.rows.map(r => r.id));
for (const entry of corpusA.retained) {
  if (entry.source === 'recipe') assert.ok(readSection(DOCS, entry.ref), 'Unreachable section: ' + entry.ref);
  if (entry.source === 'example') assert.ok(corpusA.rows.some(r => r.id === entry.id && r.text === entry.title),
    'Example name should be searchable independently of the description: ' + entry.id);
}
for (const id of ['example:modular-building', 'recipe:recipes/16-world.md#21', 'native:ecosystem.optionalArtStarters.@threedog/arch']) {
  assert.ok(indexed.has(id), 'Missing discovery route: ' + id);
}
const corpusB = buildCorpus();
assert.equal(corpusA.corpusDigest, corpusB.corpusDigest, 'corpus extraction must be deterministic');
const queryReport = verifyQuerySets(corpusA);
const faultReport = await verifyFaultFixtures();

let componentReport = { status: 'unverified-no-model-component' };
if (args.component !== undefined) {
  const env = { THREEDOG_SEMANTIC_HOME: args.component };
  const idx = checkedComponent(args.component, corpusA.corpusDigest);
  // Exercise the actual adapter and launcher. A self-match tests connectivity,
  // not the relevance of candidates for unseen tasks.
  const probe = idx.rows.find(r => r.target === 'native' && r.chunk === 0 && englishTask(r.text));
  assert.ok(probe, 'Missing English Native query probe');
  const result = await querySemanticCandidates(probe.text, {}, { env });
  assert.ok(result.ok && result.candidates.some(c => c.id === probe.id && c.ref === probe.ref),
    `Component query failed for ${probe.id}: ${result.reason}`);
  componentReport = {
    status: 'verified-component-query',
    probe: probe.id,
    dimension: idx.manifest.dimension,
    rowCount: idx.manifest.rowCount,
    corpusDigestMatches: true,
  };
}

const summary = {
  ok: true,
  corpus: { digest: corpusA.corpusDigest, stats: corpusA.stats },
  queries: queryReport,
  faults: faultReport,
  component: componentReport,
};
if (args.outDir) {
  mkdirSync(args.outDir, { recursive: true });
  writeFileSync(join(args.outDir, 'verify-report.json'), JSON.stringify(summary, null, 2) + '\n');
}
console.log(JSON.stringify(summary, null, 2));
