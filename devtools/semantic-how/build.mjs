// Build standalone offline semantic-how index (§2.8 A).
// Strictly refuses missing --model-dir / missing model files (never fakes ONNX embeddings).
// Supports --corpus-only to validate deterministic corpus extraction without weights.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCorpus } from './corpus.mjs';
import { loadTokenizer } from './tokenizer.mjs';
import { catalogDigest } from '../../packages/tools/lib/semantic-how-adapter.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST_SPEC = JSON.parse(readFileSync(join(HERE, 'MODEL-MANIFEST.json'), 'utf8'));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--corpus-only') out.corpusOnly = true;
    else if (a === '--model-dir') out.modelDir = argv[++i];
    else if (a === '--out') out.outDir = argv[++i];
    else if (a === '--model-id') out.modelId = argv[++i];
    else if (a === '--dim') out.dim = Number(argv[++i]);
    else if (a.startsWith('--model-dir=')) out.modelDir = a.slice('--model-dir='.length);
    else if (a.startsWith('--out=')) out.outDir = a.slice('--out='.length);
    else if (a.startsWith('--model-id=')) out.modelId = a.slice('--model-id='.length);
    else if (a.startsWith('--dim=')) out.dim = Number(a.slice('--dim='.length));
  }
  return out;
}

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');

function l2Normalize(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) {
    if (!Number.isFinite(vec[i])) throw new Error(`Non-finite embedding value at dim ${i}`);
    sum += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sum);
  if (!(norm > 0) || !Number.isFinite(norm)) throw new Error(`Invalid zero/non-finite vector norm: ${norm}`);
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

export async function runBuild(opts) {
  const outDir = resolve(opts.outDir || join(HERE, 'out/component'));
  const corpus = buildCorpus();
  const sourceDigest = catalogDigest();

  if (opts.corpusOnly) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'corpus.json'), JSON.stringify(corpus, null, 2) + '\n');
    return { mode: 'corpus-only', outDir, stats: corpus.stats, corpusDigest: corpus.corpusDigest };
  }

  if (!opts.modelDir || !existsSync(opts.modelDir)) {
    throw new Error(`Missing --model-dir: verified local model directory is required (got ${opts.modelDir || '(none)'})`);
  }
  const modelDir = resolve(opts.modelDir);
  const missing = [];
  for (const req of MANIFEST_SPEC.model.requiredFiles) {
    const p = join(modelDir, req.filename);
    if (!existsSync(p)) missing.push(req.filename);
  }
  if (missing.length) {
    throw new Error(`Missing required model file(s) in ${modelDir}: ${missing.join(', ')}`);
  }
  if (existsSync(outDir)) throw new Error(`Output already exists: ${outDir}. Choose a new --out directory.`);

  const onnxPath = join(modelDir, 'model_quantized.onnx');
  const tokPath = join(modelDir, 'tokenizer.json');
  const onnxSha = sha256File(onnxPath);
  const tokSha = sha256File(tokPath);

  let ort;
  try {
    ort = await import('onnxruntime-node');
  } catch (err) {
    throw new Error(`onnxruntime-node is not installed in devtools/semantic-how: ${err.message}`);
  }

  const tokenizer = loadTokenizer(tokPath);
  const session = await ort.InferenceSession.create(onnxPath, { executionProviders: ['cpu'] });
  const rows = corpus.rows;
  let dim = Number.isInteger(opts.dim) && opts.dim > 0 ? opts.dim : null;
  let vectors = dim ? new Float32Array(rows.length * dim) : null;

  for (let i = 0; i < rows.length; i++) {
    const enc = tokenizer.encode(rows[i].text, MANIFEST_SPEC.model.maxSequenceLength + 1);
    if (enc.length > MANIFEST_SPEC.model.maxSequenceLength) throw new Error(`Row ${i} exceeds tokenizer capacity`);
    const feeds = {
      input_ids: new ort.Tensor('int64', enc.input_ids, [1, enc.length]),
      attention_mask: new ort.Tensor('int64', enc.attention_mask, [1, enc.length]),
    };
    if (session.inputNames.includes('token_type_ids')) {
      feeds.token_type_ids = new ort.Tensor('int64', enc.token_type_ids, [1, enc.length]);
    }
    const outputMap = await session.run(feeds);
    const firstOut = outputMap[session.outputNames[0]];
    const outDim = firstOut?.dims?.at(-1);
    if (!firstOut || !Number.isInteger(outDim) || outDim <= 0) {
      throw new Error(`Unexpected ONNX output shape: ${JSON.stringify(firstOut?.dims)}`);
    }
    if (dim === null) {
      dim = outDim;
      vectors = new Float32Array(rows.length * dim);
    } else if (outDim !== dim) {
      throw new Error(`Unexpected ONNX output shape: ${JSON.stringify(firstOut?.dims)} (expected last dim ${dim})`);
    }
    // CLS pooling: first token of last_hidden_state
    const clsSlice = firstOut.data.subarray(0, dim);
    const normed = l2Normalize(clsSlice);
    vectors.set(normed, i * dim);
  }

  // Stage in a fresh sibling. Existing components may be in use by an MCP session.
  mkdirSync(dirname(outDir), { recursive: true });
  const stageDir = mkdtempSync(outDir + '.staging-');
  try {
    const vecBuf = Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength);
    if (vecBuf.byteLength !== rows.length * dim * 4) {
      throw new Error(`Vector buffer size mismatch: ${vecBuf.byteLength} vs ${rows.length * dim * 4}`);
    }
    const vecPath = join(stageDir, 'vectors.f32');
    const rowsPath = join(stageDir, 'rows.json');
    const manifestPath = join(stageDir, 'manifest.json');
    const workerPath = join(stageDir, 'worker.mjs');
    writeFileSync(vecPath, vecBuf);
    writeFileSync(rowsPath, JSON.stringify(rows, null, 2) + '\n');
    // Keep the tokenizer and optional ONNX dependency beside their owning
    // devtool. A local component only needs a launcher and the index files.
    const worker = new URL('./worker.mjs', import.meta.url).href;
    writeFileSync(workerPath, `import { runWorker } from ${JSON.stringify(worker)};\nawait runWorker(import.meta.dirname);\n`);

    const manifest = {
      formatVersion: 1,
      platform: MANIFEST_SPEC.targetPlatform,
      corpusDigest: corpus.corpusDigest,
      catalogDigest: sourceDigest,
      modelId: opts.modelId || MANIFEST_SPEC.model.id,
      quantization: MANIFEST_SPEC.model.quantization,
      indexPrecision: MANIFEST_SPEC.model.indexPrecision,
      pooling: MANIFEST_SPEC.model.pooling,
      l2Normalize: true,
      queryPrefix: MANIFEST_SPEC.model.queryPrefix,
      maxSequenceLength: MANIFEST_SPEC.model.maxSequenceLength,
      dimension: dim,
      rowCount: rows.length,
      thresholds: MANIFEST_SPEC.thresholds,
      files: {
        onnx: { path: onnxPath, sha256: onnxSha },
        tokenizer: { path: tokPath, sha256: tokSha },
        worker: { file: 'worker.mjs', sha256: sha256File(workerPath) },
        vectors: { file: 'vectors.f32', bytes: vecBuf.byteLength, sha256: sha256File(vecPath) },
        rows: { file: 'rows.json', sha256: sha256File(rowsPath) },
      },
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

    renameSync(stageDir, outDir);
    return { mode: 'full', outDir, stats: corpus.stats, manifest };
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const res = await runBuild(args);
    console.log(JSON.stringify({ ok: true, mode: res.mode, outDir: res.outDir, stats: res.stats, corpusDigest: res.corpusDigest ?? res.manifest?.corpusDigest }, null, 2));
  } catch (err) {
    console.error(err?.message || String(err));
    process.exit(1);
  }
}
