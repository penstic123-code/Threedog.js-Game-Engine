// A standalone check owns only its newly allocated project, including on failure.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// For standalone test processes only. A running dev session's overrides take
// precedence over createEngine({ devRoot, saveDir }), even for a temporary project.
export function isolateTestSession() {
  delete process.env.THREEDOG_DEV;
  delete process.env.THREEDOG_DEV_ROOT;
  delete process.env.THREEDOG_SAVE_DIR;
}

export function tempProject(prefix, { keep = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  if (keep) console.log('Keeping test output in', root);
  else process.once('exit', () => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  return root;
}
