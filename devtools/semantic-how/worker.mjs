// Local stdin/stdout JSON-lines semantic query worker (§2.8 B).
// Reads { id, query, platform, version }, validates manifest/vectors, replies { id, ok, results: [{ id, score, ref, title, requires }] }.
// Never writes diagnostics to stdout; never initiates network requests.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadTokenizer } from './tokenizer.mjs';

const sha256File = p => createHash('sha256').update(readFileSync(p)).digest('hex');

export function loadIndexComponent(componentDir, { runtime = false } = {}) {
  const dir = resolve(componentDir);
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error(`Missing manifest.json in ${dir}`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.formatVersion !== 1) throw new Error(`Unsupported manifest formatVersion: ${manifest.formatVersion}`);
  if (!Number.isInteger(manifest.dimension) || manifest.dimension <= 0) throw new Error(`Invalid dimension: ${manifest.dimension}`);
  if (!Number.isInteger(manifest.rowCount) || manifest.rowCount <= 0) throw new Error(`Invalid rowCount: ${manifest.rowCount}`);

  const vecPath = join(dir, manifest.files?.vectors?.file ?? 'vectors.f32');
  const rowsPath = join(dir, manifest.files?.rows?.file ?? 'rows.json');
  if (!existsSync(vecPath) || !existsSync(rowsPath)) throw new Error('Missing vectors.f32 or rows.json');

  if (manifest.files?.vectors?.sha256 && sha256File(vecPath) !== manifest.files.vectors.sha256) {
    throw new Error('vectors.f32 SHA-256 digest mismatch');
  }
  if (manifest.files?.rows?.sha256 && sha256File(rowsPath) !== manifest.files.rows.sha256) {
    throw new Error('rows.json SHA-256 digest mismatch');
  }

  const rows = JSON.parse(readFileSync(rowsPath, 'utf8'));
  if (!Array.isArray(rows) || rows.length !== manifest.rowCount) {
    throw new Error(`rows.json length (${rows?.length}) does not match manifest.rowCount (${manifest.rowCount})`);
  }
  const vecBuf = readFileSync(vecPath);
  const expectedBytes = manifest.rowCount * manifest.dimension * 4;
  if (vecBuf.byteLength !== expectedBytes) {
    throw new Error(`vectors.f32 byte length (${vecBuf.byteLength}) does not match expected ${expectedBytes}`);
  }
  const vectors = new Float32Array(vecBuf.buffer, vecBuf.byteOffset, manifest.rowCount * manifest.dimension);
  for (let i = 0; i < vectors.length; i++) {
    if (!Number.isFinite(vectors[i])) throw new Error(`Non-finite vector element at index ${i}`);
  }
  if (runtime) {
    for (const key of ['onnx', 'tokenizer']) {
      const file = manifest.files?.[key];
      if (!file?.path || !existsSync(file.path)) throw new Error(`Missing ${key} model file`);
      if (file.sha256 && sha256File(file.path) !== file.sha256) throw new Error(`${key} SHA-256 digest mismatch`);
    }
  }
  return { dir, manifest, rows, vectors };
}

/** Cosine dot-product search over normalized vectors, grouped by unique stable ID descending (tie-break by ID). */
export function rankByVector(index, queryVec, { platform = 'native', topK = 5 } = {}) {
  const { manifest, rows, vectors } = index;
  const dim = manifest.dimension;
  if (queryVec.length !== dim) throw new Error(`Query vector dimension ${queryVec.length} != index dimension ${dim}`);
  const bestById = new Map();
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (platform === 'native' && (row.platform === 'web-only' || row.platform === 'unconfirmed')) continue;
    let dot = 0;
    const base = r * dim;
    for (let d = 0; d < dim; d++) dot += vectors[base + d] * queryVec[d];
    if (!Number.isFinite(dot)) continue;
    const prev = bestById.get(row.id);
    if (!prev || dot > prev.score) {
      bestById.set(row.id, { id: row.id, score: dot, ref: row.ref, title: row.title, requires: row.requires ?? [] });
    }
  }
  return [...bestById.values()]
    .sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, topK);
}

export async function runWorker(componentDir) {
  const index = loadIndexComponent(componentDir, { runtime: true });
  const onnxPath = index.manifest.files.onnx.path;
  const tokPath = index.manifest.files.tokenizer.path;
  const ort = await import('onnxruntime-node');
  const tokenizer = loadTokenizer(tokPath);
  const session = await ort.InferenceSession.create(onnxPath, { executionProviders: ['cpu'] });
  const dim = index.manifest.dimension;

  const encodeQuery = async text => {
    const enc = tokenizer.encode((index.manifest.queryPrefix || '') + text, index.manifest.maxSequenceLength || 512);
    const feeds = {
      input_ids: new ort.Tensor('int64', enc.input_ids, [1, enc.length]),
      attention_mask: new ort.Tensor('int64', enc.attention_mask, [1, enc.length]),
    };
    if (session.inputNames.includes('token_type_ids')) {
      feeds.token_type_ids = new ort.Tensor('int64', enc.token_type_ids, [1, enc.length]);
    }
    const outMap = await session.run(feeds);
    const raw = outMap[session.outputNames[0]].data.subarray(0, dim);
    let sum = 0;
    for (let i = 0; i < dim; i++) sum += raw[i] * raw[i];
    const norm = Math.sqrt(sum);
    if (!(norm > 0)) throw new Error('Zero query vector norm');
    const v = new Float32Array(dim);
    for (let i = 0; i < dim; i++) v[i] = raw[i] / norm;
    return v;
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    try {
      const qVec = await encodeQuery(String(req.query ?? ''));
      const results = rankByVector(index, qVec, { platform: req.platform ?? 'native', topK: req.topK ?? 5 });
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, results }) + '\n');
    } catch (err) {
      process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: err?.message || String(err) }) + '\n');
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const idx = process.argv.indexOf('--component');
  const compDir = idx >= 0 ? process.argv[idx + 1] : process.env.THREEDOG_SEMANTIC_HOME;
  if (!compDir) {
    console.error('Usage: node worker.mjs --component <dir>');
    process.exit(1);
  }
  runWorker(compDir).catch(err => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
