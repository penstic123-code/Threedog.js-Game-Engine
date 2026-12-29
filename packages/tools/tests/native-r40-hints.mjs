// Offline positive/negative tests for §2.7 Native R40 platform classification & static schema query.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { metadata } from 'threedog/metadata';
import {
  NATIVE_HINT_PLATFORM,
  auditNativeHintCoverage,
  scanNativeHints,
  activeKinds,
  scanText,
} from '../lib/native-hints.mjs';
import { nativeFirstScreenHint } from '../lib/native-discovery.mjs';

export const name = 'native-r40-hints: 38/38 metadata.hints platform mapping, R40 positive/negative filters, and static --schema services.batching';

export async function run({ check }) {
  // 1. 1:1 coverage against metadata.hints (38 kinds)
  const cov = auditNativeHintCoverage();
  check('all metadata.hints keys are mapped 1:1 with no missing or extra entries', cov.ok && cov.total === Object.keys(metadata.hints).length && cov.total >= 38, JSON.stringify(cov));

  const validStatuses = new Set(['available', 'conditional', 'web-only', 'unconfirmed']);
  const badStatus = Object.entries(NATIVE_HINT_PLATFORM).filter(([, v]) => !validStatuses.has(v.status));
  check('every platform entry uses a valid status', badStatus.length === 0, JSON.stringify(badStatus));

  // 2. Raw R40 hits Math.random(), line-off, art-file exclusion, comments/strings
  const all = activeKinds();
  const rndRaw = scanText('export function roll() { return Math.random(); }\n', all);
  check('R40 scanText hits Math.random() as random', rndRaw.some(r => r.kind === 'random'), JSON.stringify(rndRaw));

  const rndOff = scanText('export function roll() { return Math.random(); } // hint-off(random)\n', all);
  check('R40 respects line-level // hint-off(random)', !rndOff.some(r => r.kind === 'random'), JSON.stringify(rndOff));

  const rndComment = scanText('// Math.random() in a comment\nconst s = "Math.random()";\n', all);
  check('R40 ignores comments and string literals', rndComment.length === 0, JSON.stringify(rndComment));

  const rndArt = scanText('export function jitter() { return Math.random(); }\n', all, { art: true });
  check('R40 respects art-file exclusion for gameplayOnly random hint', !rndArt.some(r => r.kind === 'random'), JSON.stringify(rndArt));

  // 3. Auto-suggest stays silent for Math.random() without replay context (§2.7)
  const rndAuto = scanNativeHints('export function roll() { return Math.random(); }\n', { mode: 'auto' });
  check('Native auto-suggest stays silent for Math.random() without replay context', !rndAuto.some(r => r.kind === 'random'), JSON.stringify(rndAuto));

  const rndCheck = scanNativeHints('export function roll() { return Math.random(); }\n', { mode: 'check' });
  check('Native explicit check still surfaces random hint', rndCheck.some(r => r.kind === 'random'), JSON.stringify(rndCheck));

  // 4. Conditional prerequisites: save requires service:state, unknown/missing stays silent
  const saveCode = 'localStorage.setItem("save", JSON.stringify(state));\n';
  const saveUnknown = scanNativeHints(saveCode, { mode: 'auto', enabledServices: null });
  const saveDisabled = scanNativeHints(saveCode, { mode: 'auto', enabledServices: ['gameplay'] });
  const saveEnabled = scanNativeHints(saveCode, { mode: 'auto', enabledServices: ['state'] });
  check('conditional hint (save) is silent when service:state is unknown or disabled, surfaces when confirmed',
    !saveUnknown.some(r => r.kind === 'save')
    && !saveDisabled.some(r => r.kind === 'save')
    && saveEnabled.some(r => r.kind === 'save' && r.schemaRef === 'services.state'),
    JSON.stringify({ saveUnknown, saveDisabled, saveEnabled }));

  // 5. Web-only hint (hud) is never emitted on Native
  const hudFindings = [{ level: 'warn', line: 1, kind: 'hud', msg: 'dom marker' }];
  const { filterNativeHints } = await import('../lib/native-hints.mjs');
  const filteredHud = filterNativeHints(hudFindings, { enabledServices: ['gameplay', 'state'], installedModules: ['hud'], mode: 'check' });
  check('web-only hint (hud) is always filtered out on Native', filteredHud.length === 0, JSON.stringify(filteredHud));

  // The same shared recipe has different entry points in the two starters.
  const root = mkdtempSync(resolve(tmpdir(), 'td-r40-'));
  try {
    for (const native of [false, true]) {
      const cwd = resolve(root, native ? 'native' : 'web');
      mkdirSync(resolve(cwd, '.threedog'), { recursive: true });
      if (native) writeFileSync(resolve(cwd, '.threedog/run.mjs'), 'throw Error("offline only");');
      writeFileSync(resolve(cwd, 'package.json'), JSON.stringify(native ? {} : { dependencies: { threedog: '*' } }));
      writeFileSync(resolve(cwd, native ? 'main.mjs' : 'main.js'), 'const mixer = new AnimationMixer(model);');
      const res = spawnSync(process.execPath, [resolve(import.meta.dirname, '../bin/threedog.mjs'), 'check', '--rule', 'R40', '--json'],
        { cwd, env: { ...process.env, THREEDOG_HINTS: '' }, windowsHide: true, encoding: 'utf8', timeout: 20000 });
      const hit = JSON.parse(res.stdout).items.find(r => r.kind === 'animation');
      const cmd = (native ? 'node .threedog/run.mjs tools ' : 'threedog ') + 'how --read recipes/08-animation.md';
      check((native ? 'Native' : 'Web') + ' check points to the project command in both formats',
        res.status === 0 && hit?.short.includes(cmd) && hit.fix.includes(cmd), res.stdout);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }

  // 6. First-screen static batching hint + offline --schema services.batching query (zero GPU / no game launch)
  const hint = nativeFirstScreenHint('static mesh batching');
  check('first-screen Native batching hint returns services.batching with <=2 related topics',
    hint?.topic === 'services.batching' && hint.related.length <= 2,
    JSON.stringify(hint));

  const nativeCli = resolve(import.meta.dirname, '../../native/bin/threedog-native.mjs');
  const schemaRes = spawnSync(process.execPath, [nativeCli, '--schema', 'services.batching'], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  });
  assert.equal(schemaRes.status, 0, schemaRes.stderr);
  const schemaVal = JSON.parse(schemaRes.stdout);
  check('static --schema services.batching succeeds offline and explains batching opt-in and disable',
    typeof schemaVal === 'string' && schemaVal.includes('userData.batch=true') && schemaVal.includes('batching:false'),
    String(schemaVal));
}

if (process.argv[1]?.endsWith('native-r40-hints.mjs')) {
  const failures = [];
  await run({
    check(label, ok, detail) {
      if (!ok) failures.push(`${label}: ${detail ?? 'failed'}`);
    },
  });
  if (failures.length) {
    console.error('FAIL native-r40-hints:\n' + failures.join('\n'));
    process.exit(1);
  }
  console.log('PASS native-r40-hints: 38/38 R40 Native mapping, positive/negative filters, and static --schema services.batching');
}
