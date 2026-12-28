// M4-3 & M4-4 verification:
// 1. Unified 7-verb CLI (inspect --schema vs inspect <entity>, observe handoff/record/compare, init --native, pack --help)
// 2. Portable --init project moved to an out-of-repo Chinese + space path (schema, handoff, observe, shot, tsc --noEmit)
// 3. §2.7 budgeted dev hints (0 / 1 / 0 / 0 world-clock -> setTimeout replacement + hint-off / env / pkg disable)
// 4. §2.8 THREEDOG_SEMANTIC_HOME adapter in how-answer.mjs & MCP (0 spawn when unset/strong/exact/card/read/browse,
//    Chinese+space out-of-repo path, fault isolation: missing/corrupt/timeout/crash/unknown-id/NaN, MCP circuit breaker)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { answer, browse, card, readDoc } from '../../tools/how-answer.mjs';
import { querySemanticCandidates, resetSemanticSession, shutdownSemanticWorker } from '../../tools/lib/semantic-how-adapter.mjs';
import { createDevHintSession } from '../../tools/lib/dev-hints.mjs';
import { STATIC_TOOLS } from '../../tools/threedog/mcp-extra.mjs';

const repoRoot = resolve(import.meta.dirname, '../../..');
const toolsBin = join(repoRoot, 'packages/tools/bin/threedog.mjs');
const nativeBin = join(repoRoot, 'packages/native/bin/threedog-native.mjs');
const tscBin = join(repoRoot, 'node_modules/typescript/bin/tsc');

const run = (cmd, args, opts = {}) => spawnSync(cmd, args, {
  encoding: 'utf8',
  timeout: 120000,
  windowsHide: true,
  shell: false,
  ...opts,
});

// ---- 1. M4-3 Unified CLI: inspect --schema vs inspect <entity> ----
{
  const s1 = run(process.execPath, [toolsBin, 'inspect', '--schema', 'services.batching'], { cwd: repoRoot });
  const s2 = run(process.execPath, [nativeBin, '--schema', 'services.batching'], { cwd: repoRoot });
  assert.equal(s1.status, 0, `threedog inspect --schema failed: ${s1.stderr}`);
  assert.equal(s2.status, 0);
  assert.equal(s1.stdout, s2.stdout, 'threedog inspect --schema must match threedog-native --schema byte-for-byte');
  assert.doesNotMatch(s1.stderr, /sl\.interposer|amd_fidelityfx|D3D12/i, 'offline --schema must not initialize GPU/vendor');

  const bad = run(process.execPath, [toolsBin, 'inspect', '--schema', 'no.such.path'], { cwd: repoRoot });
  assert.equal(bad.status, 1, 'unknown schema path must exit 1');
  assert.match(bad.stderr, /Unknown capability path/);

  // Non-schema inspect must NOT guess schema by name (e.g. inspect batching still uses live bridge)
  const tmpNoServer = mkdtempSync(join(tmpdir(), '3dog-m4-nosrv-'));
  try {
    writeFileSync(join(tmpNoServer, 'package.json'), '{"name":"nosrv","type":"module"}\n');
    const live = run(process.execPath, [toolsBin, 'inspect', 'batching'], { cwd: tmpNoServer });
    assert.notEqual(live.status, 0, 'inspect batching without live server must not masquerade as schema');
    assert.doesNotMatch(live.stdout, /"batching":\s*"/i);
  } finally {
    rmSync(tmpNoServer, { recursive: true, force: true });
  }
  console.log('ok   M4-3 inspect --schema parity & non-guessing inspect <entity>');
}

// ---- 2. M4-3 Portable --init moved to out-of-repo Chinese + space path ----
{
  const baseTmp = mkdtempSync(join(tmpdir(), '3dog-m4-init-'));
  const initDir = join(baseTmp, 'initial-dir');
  const movedParent = join(baseTmp, '测试 目录');
  const movedDir = join(movedParent, 'starter 项目');
  try {
    const rInit = run(process.execPath, [toolsBin, 'init', initDir, '--native'], { cwd: repoRoot });
    assert.equal(rInit.status, 0, `threedog init --native failed:\n${rInit.stderr}\n${rInit.stdout}`);
    assert.equal(existsSync(join(initDir, 'DESIGN.md')), false, 'must not generate empty DESIGN.md');
    assert.equal(existsSync(join(initDir, 'STATUS.md')), false, 'must not generate empty STATUS.md');
    assert.equal(existsSync(join(initDir, '.gitignore')), true, 'must keep .gitignore');
    assert.equal(existsSync(join(initDir, 'jsconfig.json')), true, 'must keep jsconfig.json');

    // Non-empty directory protection
    const rDup = run(process.execPath, [toolsBin, 'init', initDir, '--native'], { cwd: repoRoot });
    assert.notEqual(rDup.status, 0, 'must refuse to overwrite non-empty directory');

    // Move project to out-of-repo Chinese + space path at a different depth
    mkdirSync(movedParent, { recursive: true });
    renameSync(initDir, movedDir);

    // 2a. npm run --silent schema works after move
    const rSchema = run('npm.cmd', ['run', '--silent', 'schema', '--', 'services.batching'], { cwd: movedDir, shell: true });
    assert.equal(rSchema.status, 0, `moved schema failed: ${rSchema.stderr}`);
    assert.match(rSchema.stdout, /batch/i);

    // 2b. threedog observe handoff works offline after move
    const rHandoff = run(process.execPath, [toolsBin, 'observe', 'handoff', join(movedDir, 'main.mjs')], { cwd: movedDir });
    assert.equal(rHandoff.status, 0, `moved observe handoff failed: ${rHandoff.stderr}`);
    const handoffJson = JSON.parse(rHandoff.stdout);
    assert.ok(handoffJson.revision, 'handoff must report revision');

    // 2c. TypeScript checkJs typecheck works after move
    const rTsc = run(process.execPath, [tscBin, '--noEmit', '-p', join(movedDir, 'jsconfig.json')], { cwd: movedDir });
    assert.equal(rTsc.status, 0, `tsc --noEmit failed in moved Chinese+space dir:\n${rTsc.stdout}\n${rTsc.stderr}`);

    // 2d. threedog observe record works after move
    const obsFile = join(movedDir, 'obs.json');
    const rObs = run(process.execPath, [toolsBin, 'observe', join(movedDir, 'main.mjs'), '--out', obsFile, '--frames', '2', '--headless', '--no-rt', '--no-upscale'], {
      cwd: movedDir,
      env: { ...process.env, THREEDOG_NATIVE_GUIDE: '0' },
    });
    assert.equal(rObs.status, 0, `moved observe failed:\n${rObs.stderr}\n${rObs.stdout}`);
    assert.equal(existsSync(obsFile), true, 'observation file must exist');
    const obs = JSON.parse(readFileSync(obsFile, 'utf8'));
    assert.equal(obs.conditions?.frames ?? obs.frames, 2);

    // 2e. npm run shot works after move
    const shotFile = join(movedDir, 'out-frame.png');
    const rShot = run('npm.cmd', ['run', 'shot', '--', 'out-frame.png', '--frames', '2', '--headless', '--width', '128', '--height', '80', '--no-rt', '--no-upscale'], {
      cwd: movedDir,
      shell: true,
      env: { ...process.env, THREEDOG_NATIVE_GUIDE: '0' },
    });
    assert.equal(rShot.status, 0, `moved shot failed:\n${rShot.stderr}\n${rShot.stdout}`);
    const png = readFileSync(shotFile);
    assert.equal(png.toString('ascii', 1, 4), 'PNG');

    console.log('ok   M4-3 portable --init moved to out-of-repo Chinese+space path (schema, handoff, tsc, observe, shot)');
  } finally {
    rmSync(baseTmp, { recursive: true, force: true });
  }
}

// ---- 3. M4-4 §2.7 Dev hints (0 / 1 / 0 / 0 world-clock -> setTimeout sequence + switches) ----
{
  const tmpProj = mkdtempSync(join(tmpdir(), '3dog-m4-hints-'));
  try {
    writeFileSync(join(tmpProj, 'package.json'), '{"name":"hint-test","type":"module"}\n');
    const file = join(tmpProj, 'gameplay.mjs');
    const printed = [];
    const sess = createDevHintSession({ projectDir: tmpProj, env: {}, interactive: true, writeStderr: m => printed.push(m) });

    // Save 1: original world-clock call -> 0 hints
    const c1 = sess.inspectFile(file, "function spawn() {}\nengine.time.after(0.5, spawn, { channel: 'world' });\n");
    // Save 2: replaced with setTimeout -> 1 hint
    const c2 = sess.inspectFile(file, "function spawn() {}\nsetTimeout(spawn, 500);\n");
    // Save 3: newline-only edit -> 0 hints (deduplicated)
    const c3 = sess.inspectFile(file, "function spawn() {}\n\nsetTimeout(spawn, 500);\n");
    // Save 4: add // hint-off(timers) -> 0 hints
    const c4 = sess.inspectFile(file, "function spawn() {}\nsetTimeout(spawn, 500); // hint-off(timers)\n");
    assert.deepEqual([c1.length, c2.length, c3.length, c4.length], [0, 1, 0, 0], 'world->setTimeout sequence must emit 0/1/0/0');
    assert.match(printed[0], /engine\.time\.after\(0\.5, spawn, \{ channel: 'world' \}\)/);

    // Shadowed setTimeout must emit 0
    const sShadow = createDevHintSession({ projectDir: tmpProj, env: {}, interactive: true, writeStderr: () => {} });
    sShadow.inspectFile(file, "function spawn() {}\nengine.time.after(0.5, spawn, { channel: 'world' });\n");
    const shRes = sShadow.inspectFile(file, "function setTimeout() {}\nfunction spawn() {}\nsetTimeout(spawn, 500);\n");
    assert.equal(shRes.length, 0, 'shadowed setTimeout must emit 0 hints');

    // Env / pkg disable switches
    const sEnvOff = createDevHintSession({ projectDir: tmpProj, env: { THREEDOG_HINTS: 'off' }, interactive: true, writeStderr: () => {} });
    sEnvOff.inspectFile(file, "function spawn() {}\nengine.time.after(0.5, spawn, { channel: 'world' });\n");
    assert.equal(sEnvOff.inspectFile(file, "function spawn() {}\nsetTimeout(spawn, 500);\n").length, 0);

    const sGuideOff = createDevHintSession({ projectDir: tmpProj, env: { THREEDOG_NATIVE_GUIDE: '0' }, interactive: true, writeStderr: () => {} });
    sGuideOff.inspectFile(file, "function spawn() {}\nengine.time.after(0.5, spawn, { channel: 'world' });\n");
    assert.equal(sGuideOff.inspectFile(file, "function spawn() {}\nsetTimeout(spawn, 500);\n").length, 0);

    console.log('ok   M4-4 §2.7 dev hints (0/1/0/0 sequence, shadow safety, disable switches)');
  } finally {
    rmSync(tmpProj, { recursive: true, force: true });
  }
}

// ---- 4. M4-4 §2.8 THREEDOG_SEMANTIC_HOME adapter (unset, gating, Chinese+space dir, faults, MCP circuit breaker) ----
{
  const prevHome = process.env.THREEDOG_SEMANTIC_HOME;
  const semRoot = mkdtempSync(join(tmpdir(), '3dog-语义 目录-'));
  try {
    delete process.env.THREEDOG_SEMANTIC_HOME;
    resetSemanticSession();
    // The path tests Unicode handling. The task itself must reach the
    // English-only retrieval path, and MCP must see the same Native host.
    mkdirSync(join(semRoot, '.threedog'));
    writeFileSync(join(semRoot, 'package.json'), '{}');
    writeFileSync(join(semRoot, 'main.mjs'), 'throw Error("discovery must stay offline")');
    writeFileSync(join(semRoot, '.threedog', 'run.mjs'), '');
    const qMiss = 'reduce the cost of thousands of pine trees';
    const baseMiss = await answer(semRoot, qMiss, { platform: 'native' });
    assert.ok(baseMiss.ok && !baseMiss.data?.recommended && !baseMiss.data?.native, 'expected an accepted weak task');
    assert.equal(baseMiss.data?.semantic, undefined, 'unset THREEDOG_SEMANTIC_HOME must never add data.semantic');

    // Build synthetic fault/protocol fixture component in out-of-repo Chinese + space directory
    const compDir = join(semRoot, 'semantic comp 部件');
    mkdirSync(compDir, { recursive: true });
    const spawnLog = join(semRoot, 'spawns.log');
    const modeFile = join(semRoot, 'mode.txt');
    const rows = [
      { id: 'native:services.batching', ref: 'services.batching', title: 'services.batching', summary: 'Static shared copy batching', platform: 'available', requires: [] },
      { id: 'native:renderProfile.world', ref: 'renderProfile.world', title: 'renderProfile.world', summary: 'Daylight world profile', platform: 'available', requires: [] },
      { id: 'card:saves', ref: 'saves', title: 'Save games', platform: 'conditional', requires: [] },
      { id: 'card:hud', ref: 'hud', title: 'hud', summary: 'Web HUD', platform: 'web-only', requires: [] },
    ];
    writeFileSync(join(compDir, 'rows.json'), JSON.stringify(rows));
    writeFileSync(join(compDir, 'manifest.json'), JSON.stringify({
      formatVersion: 1,
      dimension: 4,
      rowCount: rows.length,
      thresholds: { minScore: 0.45, minGap: 0.02 },
      files: { rows: { file: 'rows.json' } },
    }));
    writeFileSync(join(compDir, 'worker.mjs'), `
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(${JSON.stringify(spawnLog)}, 'spawn\\n');
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'crash') process.exit(2);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (mode === 'timeout') { await new Promise(resolve => setTimeout(resolve, 10000)); }
  if (mode === 'bad-json') { process.stdout.write('not-json\\n'); continue; }
  if (mode === 'unknown-id') { process.stdout.write(JSON.stringify({ id: req.id, ok: true, results: [{ id: 'native:bogus.id', score: 0.99 }] }) + '\\n'); continue; }
  if (mode === 'nan-score') { process.stdout.write(JSON.stringify({ id: req.id, ok: true, results: [{ id: 'native:services.batching', score: null }] }) + '\\n'); continue; }
  process.stdout.write(JSON.stringify({
    id: req.id,
    ok: true,
    results: [
      { id: 'card:hud', score: 0.95 },
      { id: 'native:services.batching', score: 0.88 },
      { id: 'native:renderProfile.world', score: mode === 'low' ? 0.44999 : mode === 'close' ? 0.50 : 0.62 },
      ...(mode === 'close' ? [{ id: 'card:saves', score: 0.49 }] : []),
    ],
  }) + '\\n');
}
`);

    process.env.THREEDOG_SEMANTIC_HOME = compDir;
    writeFileSync(modeFile, 'ok');

    // 4a. Strong match, exact ID, --card, --read, --browse, and Web platform must NEVER spawn worker
    await answer(repoRoot, 'save game', { platform: 'native' });
    await answer(repoRoot, 'services.batching', { platform: 'native' });
    await answer(repoRoot, qMiss, { platform: 'web' });
    browse('');
    await card(repoRoot, 'saves');
    readDoc('AI.md');
    assert.equal(existsSync(spawnLog), false, 'strong/exact/web/browse/card/read must NEVER spawn semantic worker');

    // 4b. A weak task appends platform-filtered candidates without changing the first answer.
    const enriched = await answer(semRoot, qMiss, { platform: 'native' });
    assert.ok(enriched.text.startsWith(baseMiss.text), 'original answer text and order must remain intact at the top');
    assert.equal(enriched.data.semantic.length, 2, 'must append at most 2 candidates (web-only filtered out)');
    assert.equal(enriched.data.semantic[0].id, 'native:services.batching');
    assert.match(enriched.text, /node \.threedog\/run\.mjs native --schema services\.batching/);
    assert.match(enriched.text, /Semantic candidate \(语义候选\): services\.batching/);
    writeFileSync(modeFile, 'low');
    assert.deepEqual((await querySemanticCandidates(qMiss, {})).candidates.map(c => c.score), [0.88],
      'a second hit below 0.45 must not round up to the threshold');
    writeFileSync(modeFile, 'close');
    assert.equal((await querySemanticCandidates(qMiss, { text: 'native --schema services.batching' })).reason,
      'ambiguous-gap', 'a duplicate winner cannot qualify an ambiguous replacement pair');
    assert.deepEqual((await querySemanticCandidates(qMiss, { text: 'time: Time, saves, scenes and data\nnative --schema renderProfile.world' }))
      .candidates.map(c => c.id), ['native:services.batching', 'card:saves'], 'browse headings are not links to a card');
    writeFileSync(modeFile, 'ok');

    // 4c. Fault modes must all return baseMiss unchanged
    const executable = process.execPath;
    try {
      process.execPath = '';  // force a synchronous spawn failure before the timeout is armed
      for (const reuseWorker of [false, true]) {
        assert.equal((await answer(semRoot, qMiss, { platform: 'native', reuseWorker })).text, baseMiss.text);
      }
    } finally { process.execPath = executable; }
    const manifest = join(compDir, 'manifest.json'), original = readFileSync(manifest);
    writeFileSync(manifest, '{');
    assert.equal((await answer(semRoot, qMiss, { platform: 'native' })).text, baseMiss.text);
    writeFileSync(manifest, original);
    for (const faultMode of ['crash', 'bad-json', 'unknown-id', 'nan-score', 'timeout']) {
      writeFileSync(modeFile, faultMode);
      const res = await answer(semRoot, qMiss, { platform: 'native' });
      assert.equal(res.text, baseMiss.text, `fault '${faultMode}' must fall back to exact original text`);
      assert.equal(res.data?.semantic, undefined, `fault '${faultMode}' must not emit data.semantic`);
    }
    writeFileSync(modeFile, 'ok');
    assert.deepEqual((await answer(semRoot, qMiss, { platform: 'native' })).data.semantic, enriched.data.semantic);

    // 4d. MCP session circuit breaker disables after 3 consecutive failures
    resetSemanticSession();
    rmSync(spawnLog, { force: true });
    writeFileSync(modeFile, 'crash');
    for (let i = 0; i < 5; i++) {
      const r = await STATIC_TOOLS.how.run(semRoot, { task: qMiss });
      assert.equal(r.text, baseMiss.text);
    }
    const spawnCount = readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean).length;
    assert.equal(spawnCount, 3, `MCP circuit breaker must disable after 3 failures, got ${spawnCount} spawns for 5 calls`);

    // 4e. Relative THREEDOG_SEMANTIC_HOME must be ignored (security: explicit absolute path only)
    resetSemanticSession();
    rmSync(spawnLog, { force: true });
    process.env.THREEDOG_SEMANTIC_HOME = './relative-path';
    const relRes = await answer(semRoot, qMiss, { platform: 'native' });
    assert.equal(relRes.text, baseMiss.text);
    assert.equal(existsSync(spawnLog), false);

    console.log('ok   M4-4 §2.8 THREEDOG_SEMANTIC_HOME adapter (gating, Chinese+space dir, fault isolation, MCP circuit breaker)');
  } finally {
    shutdownSemanticWorker();
    resetSemanticSession();
    if (prevHome === undefined) delete process.env.THREEDOG_SEMANTIC_HOME;
    else process.env.THREEDOG_SEMANTIC_HOME = prevHome;
    rmSync(semRoot, { recursive: true, force: true });
  }
}

console.log('PASS m4-cli-semantic-check (M4-3 & M4-4)');
