// Discovered by `npm test -- "p0-loop-error-isolation"` (packages/tools/run.mjs toolTests).
// Bridges packages/engine/tests/p0-loop-error-isolation.test.mjs into the repo test runner.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ENGINE } from '../paths.mjs';

export const name = 'p0-loop-error-isolation: picture/ui soft-degrade and gameplay fixed-step isolation (node)';
export const serial = true;

export async function run({ check }) {
  const script = join(ENGINE, 'tests', 'p0-loop-error-isolation.test.mjs');
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 30000 });
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  check('p0-loop-error-isolation script exits 0', r.status === 0, out.slice(0, 600));
  check('Case 1 picture & ui soft-degrade verified', /ok\s+Case 1:/.test(out), out.slice(0, 600));
  check('Case 2 gameplay fixed-step isolation verified', /ok\s+Case 2:/.test(out), out.slice(0, 600));
}
