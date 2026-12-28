import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveSemanticHome } from '../../packages/tools/lib/semantic-how-adapter.mjs';
import { loadIndexComponent } from './worker.mjs';

export function checkedComponent(component, digest) {
  const env = { THREEDOG_SEMANTIC_HOME: component };
  const home = resolveSemanticHome(env);
  assert.ok(home, '--component requires an absolute path to a trusted local component');
  const worker = join(home, 'worker.mjs');
  assert.ok(existsSync(worker), 'Missing worker.mjs in component');
  const idx = loadIndexComponent(home, { runtime: true });
  assert.equal(createHash('sha256').update(readFileSync(worker)).digest('hex'), idx.manifest.files?.worker?.sha256, 'worker.mjs SHA-256 digest mismatch');
  assert.equal(idx.manifest.corpusDigest, digest, 'Stale component. Build a new index in a fresh directory.');
  return idx;
}
