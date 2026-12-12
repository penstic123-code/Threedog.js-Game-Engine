#!/usr/bin/env node
// Verification script for N2b AI loop: starts cube-game in headless dev mode and drives it
// using the existing threedog CLI (packages/tools/bin/threedog.mjs) with zero changes to packages/tools.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const nativeDir = resolve(import.meta.dirname, '../..');
const repoRoot = resolve(nativeDir, '../..');
const cliBin = resolve(repoRoot, 'packages/tools/bin/threedog.mjs');
const gameEntry = resolve(nativeDir, 'examples/cube-game/main.js');
const devJson = resolve(nativeDir, '.threedog/dev.json');
const shotFile = resolve(nativeDir, 'out/ai-loop.png');
const useWarp = process.argv.includes('--warp');

if (existsSync(shotFile)) rmSync(shotFile);

const gameArgs = [gameEntry, '--dev', '--headless', '--play', ...(useWarp ? ['--warp'] : [])];
const child = spawn(process.execPath, gameArgs, {
  cwd: nativeDir,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let gameOut = '';
let gameErr = '';
child.stdout.on('data', c => { gameOut += c; });
child.stderr.on('data', c => { gameErr += c; });

function runCli(args) {
  console.log(`\n$ threedog ${args.join(' ')}`);
  const r = spawnSync(process.execPath, [cliBin, ...args], {
    cwd: nativeDir,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    throw new Error(`CLI command failed (exit ${r.status}): threedog ${args.join(' ')}`);
  }
  return r.stdout;
}

async function waitForDevJson(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`cube-game exited early (code ${child.exitCode}):\n${gameOut}\n${gameErr}`);
    }
    if (existsSync(devJson)) {
      try {
        const info = JSON.parse(readFileSync(devJson, 'utf8'));
        if (info.pid === child.pid && info.port && info.token) return info;
      } catch { /* half-written, retry */ }
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${devJson}:\n${gameOut}\n${gameErr}`);
}

try {
  const info = await waitForDevJson();
  console.log(`[ai-loop] game ready on ${info.origin} (pid ${info.pid})`);

  const xBefore = Number(runCli(['describe', 'cube.x']).trim());
  if (!Number.isFinite(xBefore)) throw new Error('describe cube.x is not a number: the game did not register the cube');

  // Existing CLI: press takes --for <seconds> (1 s = 60 frames @ 60Hz); step takes <seconds> (0.5 s = 30 frames @ 60Hz)
  runCli(['press', 'KeyD', '--for', '1']);
  runCli(['step', '0.5']);

  const xAfter = Number(runCli(['describe', 'cube.x']).trim());
  if (!(xAfter > xBefore + 1)) {
    throw new Error(`expected cube.x to increase after pressing KeyD (before=${xBefore}, after=${xAfter})`);
  }

  // CLI dev-bridge screenshot: `shot --live` (writes PNG via native bridge op:'shot')
  runCli(['shot', '--live', 'out/ai-loop.png', '--no-picture']);

  if (!existsSync(shotFile) || statSync(shotFile).size < 1000) {
    throw new Error(`expected non-empty PNG at ${shotFile}`);
  }
  console.log(`\n[ai-loop] PASS: cube.x ${xBefore.toFixed(3)} -> ${xAfter.toFixed(3)}, shot=${shotFile} (${statSync(shotFile).size} bytes)`);
} finally {
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise(r => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 3000);
      child.once('exit', () => { clearTimeout(t); r(); });
    });
  }
  // Clean up dev.json if forced SIGKILL prevented exit handler
  if (existsSync(devJson)) {
    try {
      const info = JSON.parse(readFileSync(devJson, 'utf8'));
      if (info.pid === child.pid) rmSync(devJson, { force: true });
    } catch { /* ignore */ }
  }
}
