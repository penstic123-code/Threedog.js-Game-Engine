// Test the command's dependency graph and watcher lifetime without a GPU or project.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, TOOLS } from '../paths.mjs';

export const name = 'native-iteration: cheap discovery and in-session dev hints';
export const serial = true;

export async function run({ check }) {
  const cli = join(TOOLS, 'bin', 'threedog.mjs');
  const url = file => JSON.stringify(pathToFileURL(file).href);
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createRequire } from 'node:module';
    const loaded = createRequire(import.meta.url).cache;
    await import(${url(cli)});
    const { answer } = await import(${url(join(TOOLS, 'how-answer.mjs'))});
    const r = await answer(process.cwd(), 'reuse a running session');
    if (r.data.native?.topic !== 'live') throw Error(r.text);
    const heavy = ['/typescript/lib/', '/playwright/', '/playwright-core/'];
    console.log(JSON.stringify(Object.keys(loaded).filter(p => heavy.some(dir => p.replaceAll('\\\\', '/').includes(dir)))));`],
  { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  check('ordinary discovery leaves the TypeScript compiler and browser driver unloaded',
    probe.status === 0 && probe.stdout.trim() === '[]', (probe.stderr + probe.stdout).slice(0, 360));

  // The stand-in runner saves the same file twice. It exits with a distinct code.
  // A synchronous child would block the watcher until the file is already restored.
  const dir = mkdtempSync(join(tmpdir(), '3dog-watch-'));
  try {
    for (const d of ['bin', 'build', 'project']) mkdirSync(join(dir, d));
    const game = join(dir, 'project');
    writeFileSync(join(dir, 'build', 'threedog_native.node'), ''); // existence check only
    writeFileSync(join(game, 'main.mjs'), "function spawn() {}\nengine.time.after(0.5, spawn, { channel: 'world' });\n");
    writeFileSync(join(dir, 'bin', 'run.mjs'), `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const file = join(process.argv[2], 'main.mjs');
      const previous = readFileSync(file);
      writeFileSync(file, "function spawn() {}\\nsetTimeout(spawn, 500);\\n");
      setTimeout(() => { writeFileSync(file, previous); console.error('fixture closed'); process.exitCode = 7; }, 1200);`);
    const child = spawnSync(process.execPath, [cli, 'dev', game, '--native'], {
      cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 30000,
      env: { ...process.env, THREEDOG_NATIVE_DIR: dir, THREEDOG_DEV_HINTS: '1', THREEDOG_NATIVE_GUIDE: '1', THREEDOG_HINTS: 'timers' },
    });
    const messages = child.stderr ?? '';
    check('the CLI emits one hint while the child is still running, closes the watcher and forwards the exit code',
      child.status === 7 && messages.split('Switched from world clock').length === 2 &&
      messages.indexOf('Switched from world clock') < messages.indexOf('fixture closed'), [child.status, messages, child.error].join(' '));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}
