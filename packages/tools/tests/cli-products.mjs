// Exercise public CLI dispatch without creating projects or starting a game.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, TOOLS } from '../paths.mjs';
import { isBridge } from '../bin/threedog.mjs';
import { STATIC_TOOLS } from '../threedog/mcp-extra.mjs';
import { search } from '../how.mjs';

export const name = 'CLI product help: separate starters, shot flags, schema lookup and conflicting targets';

export async function run({ check }) {
  const cli = (...args) => spawnSync(process.execPath, [join(TOOLS, 'bin/threedog.mjs'), ...args],
    { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 12000 });
  const help = (...args) => {
    const result = cli(...args, '--help');
    check(args.join(' ') + ' --help exits successfully', result.status === 0, result.stderr);
    return result.stdout || '';
  };
  const init = help('init');
  check('init gives both product entry points and their launch scripts',
    init.includes('--web') && init.includes('npm run dev') && init.includes('--native') && init.includes('npm start'));
  const shot = help('shot', '--native');
  check('Native shot shows its own options and omits browser-only examples',
    shot.includes('--frames') && shot.includes('--warp') && shot.includes('--preset')
    && !/--describe-only|--software|--gpu|--live/.test(shot));
  const web = help('shot');
  check('browser shot still explains browser flags', web.includes('--describe-only') && web.includes('--gpu'));
  const schema = help('inspect', '--schema=services');
  check('schema help gives the lookup syntax without dumping the requested data',
    schema.includes('inspect --schema') && !schema.trim().startsWith('{'));
  const topic = cli('inspect', '--schema', 'services.state');
  const equal = cli('inspect', '--schema=services.state');
  check('the two schema spellings resolve the same topic', topic.status === 0 && equal.status === 0
    && topic.stdout.trim() && topic.stdout === equal.stdout, topic.stderr + equal.stderr);
  for (const args of [['--schema', 'services', 'state'], ['--schema=services', 'state'], ['other', '--schema=services']]) {
    const invalid = cli('inspect', ...args);
    check('schema never drops arguments: ' + args.join(' '), invalid.status === 1 && !invalid.stdout && invalid.stderr.includes('--schema'), invalid.stderr);
  }
  // Invalid Native invocations must fail before any browser maintenance or Web tool startup.
  const guard = 'data:text/javascript,' + encodeURIComponent(`
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    cp.execFile = cp.spawnSync = () => { throw Error('unexpected child process'); };
    syncBuiltinESMExports();`);
  for (const cmd of ['shot', 'dev']) {
    const probe = spawnSync(process.execPath, ['--import', guard, join(TOOLS, 'bin/threedog.mjs'), cmd,
      '--native', '-w', 'missing-alpha-workspace', 'missing-beta-entry'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 12000 });
    check(cmd + ' --native rejects invalid targets without running browser tools',
      probe.status === 1 && probe.stderr.includes('one target only') && !probe.stderr.includes('unexpected child process'), probe.stderr);
  }
  const conflict = cli('shot', '--native', '-w', 'missing-alpha-workspace', 'missing-beta-entry', '--json');
  check('Native shot refuses two targets before workspace resolution and preserves JSON mode',
    conflict.status === 1 && /missing-alpha-workspace/.test(JSON.parse(conflict.stdout).error)
    && /missing-beta-entry/.test(JSON.parse(conflict.stdout).error), conflict.stdout);
  const unknown = cli('constructor', '--help');
  check('an inherited object name receives normal unknown-command guidance',
    unknown.status === 1 && unknown.stderr.includes('Unknown command') && !unknown.stderr.includes('TypeError'));
  const { execute } = await import('../threedog/dispatch.mjs');
  check('the Web dispatcher ignores inherited names', (await execute(ROOT, 'constructor')).summary === 'no command "constructor"');
  check('requesting Native never reaches a live browser', isBridge('shot', ['--live']) && !isBridge('shot', ['--live', '--native']));
  const mixed = cli('shot', '--live', '--native', '--json', '-w', 'missing-alpha-workspace');
  check('mixed shot flags name both options before contacting a page',
    mixed.status === 1 && /--live/.test(mixed.stdout) && /--native/.test(mixed.stdout), mixed.stdout + mixed.stderr);
  const dev = cli('dev', '--native', '-w', 'missing-alpha-workspace', 'missing-beta-entry');
  check('Native dev refuses two targets before workspace resolution',
    dev.status === 1 && /missing-alpha-workspace/.test(dev.stderr) && /missing-beta-entry/.test(dev.stderr), dev.stderr);
  await checkBrowserTargets(check);
}

// A filter that matches nothing stops the real runner after discovery, before a build or a browser.
async function checkBrowserTargets(check) {
  const temp = mkdtempSync(join(tmpdir(), 'td-test-products-'));
  const guard = 'data:text/javascript,' + encodeURIComponent(`
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    cp.execFile = () => { throw Error('unexpected browser sweep'); };
    syncBuiltinESMExports();`);
  const run = (cwd, ...args) => spawnSync(process.execPath, ['--import', guard, join(TOOLS, 'bin/threedog.mjs'), 'test', ...args, '--json', 'unmatched-test-filter'],
    { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  try {
    const root = join(temp, 'multi'), native = join(root, 'games/native-game'), web = join(root, 'games/web-game');
    const standalone = join(temp, 'standalone'), dep = join(root, 'node_modules/threedog');
    mkdirSync(dep, { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { threedog: '*' } }));
    writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: 'threedog' }));
    for (const dir of [native, web, standalone]) {
      const specs = join(dir, 'tests/specs');
      mkdirSync(specs, { recursive: true });
      writeFileSync(join(dir, 'package.json'), '{}');
      writeFileSync(join(dir, 'main.js'), '');
      if (dir !== web) {
        mkdirSync(join(dir, '.threedog'));
        writeFileSync(join(dir, '.threedog/run.mjs'), 'throw Error("must stay offline")');
      }
      const marker = dir === web ? 'WEB_SPEC_IMPORTED' : 'NATIVE_SPEC_IMPORTED';
      writeFileSync(join(specs, 'probe.mjs'), `console.error('${marker}'); export const specs = [{ name:'probe', url:'/', run(){} }];`);
    }
    const card = (cwd, id) => STATIC_TOOLS.how.run(cwd, { card: id, full: true });
    const site = join(temp, 'site');
    mkdirSync(site);
    writeFileSync(join(site, 'package.json'), JSON.stringify({ dependencies: { threedog: '*' } }));
    writeFileSync(join(site, 'main.js'), '');
    // No Vite execution, output cleanup or browser startup, even if dispatch regresses.
    const noLaunch = 'data:text/javascript,' + encodeURIComponent(`
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      cp.execFile = () => { throw Error('unexpected browser sweep'); };
      cp.spawnSync = () => { console.error('VITE_CALLED'); return { status: 0 }; };
      syncBuiltinESMExports();`);
    const vite = (cwd, ...args) => spawnSync(process.execPath, ['--import', noLaunch, join(TOOLS, 'bin/threedog.mjs'), ...args],
      { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    for (const result of [vite(standalone, 'dev'), vite(root, 'preview', 'native-game'), vite(root, 'build', '-w', 'native-game')])
      check('Vite rejects a Native workspace before launch', result.status === 1 && result.stderr.includes('node .threedog/run.mjs native --schema live')
        && !/VITE_CALLED|unexpected browser sweep/.test(result.stderr), result.stderr);
    const preview = vite(root, 'preview', 'web-game');
    check('Web preview retains the selected Vite workspace', preview.status === 0 && preview.stderr.includes('VITE_CALLED') && preview.stdout.includes('web-game'));
    const shot = spawnSync(process.execPath, [join(TOOLS, 'shot.mjs'), '--size', 'invalid'], { cwd: standalone, encoding: 'utf8', timeout: 15000 });
    check('headless Web screenshot directs Native starters to their own checks', shot.status === 1 && shot.stderr.includes('node .threedog/run.mjs native --schema verify'), shot.stderr);
    const gallery = spawnSync(process.execPath, ['--import', noLaunch, join(TOOLS, 'gallery.mjs'), '--port', 'invalid'],
      { cwd: standalone, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    check('browser gallery rejects Native before sweeping or launching a browser', gallery.status === 1 &&
      gallery.stderr.includes('node .threedog/run.mjs native --schema verify') && !gallery.stderr.includes('unexpected browser sweep'), gallery.stderr);
    const status = spawnSync(process.execPath, [join(TOOLS, 'bin/threedog.mjs'), 'status', '--json'], { cwd: standalone, encoding: 'utf8', timeout: 15000 });
    check('browser bridge tells a Native caller how to inspect its own session', status.status === 1 && JSON.parse(status.stdout)?.code === 'blocked' &&
      status.stdout.includes('node .threedog/run.mjs native --schema live'), status.stdout);
    const mcp = spawnSync(process.execPath, [join(TOOLS, 'bin/threedog.mjs'), 'mcp'], {
      cwd: standalone, encoding: 'utf8', windowsHide: true, timeout: 15000,
      input: ['describe', 'constructor'].map((name, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } })).join('\n') + '\n',
    });
    const replies = mcp.stdout.trim().split('\n').map(line => JSON.parse(line).result?.structuredContent);
    check('MCP uses the Native status hint as well', replies[0]?.code === 'blocked' && replies[0].text.includes('--schema live'), mcp.stdout);
    check('MCP rejects inherited properties as unknown tools', replies[1]?.summary === 'No tool "constructor"', mcp.stdout);
    for (const [dir, shown, hidden] of [[standalone, 'Native daylight', 'Browser WebGPU'], [site, 'Browser WebGPU', 'Native daylight']]) {
      const lighting = await card(dir, '23-lighting');
      const result = spawnSync(process.execPath, [join(TOOLS, 'bin/threedog.mjs'), 'how', '--card', '23-lighting', '--full'],
        { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 15000 });
      check('lighting card keeps only the selected host: ' + shown,
        lighting.ok && lighting.text.includes(shown) && !lighting.text.includes(hidden) &&
        (dir === site || !lighting.data.example?.at.includes('browser-webgpu')), lighting.text);
      check('CLI and MCP use the same example: ' + shown, result.status === 0 && result.stdout.trim() === lighting.text, result.stderr);
    }
    const game = await card(standalone, 'inventory'), page = await card(web, 'inventory');
    check('Native module cards do not offer a browser starter', !/createEngine\(|document\./.test(game.text) && game.text.includes('--schema modules.inventory'), game.text);
    check('Web module cards retain runnable browser examples', /createEngine\(/.test(page.text) && !page.text.includes('--schema'), page.text);
    const doc = join(temp, 'docs');
    mkdirSync(join(doc, 'recipes'), { recursive: true });
    writeFileSync(join(doc, 'recipes/00-test.md'), '# Shared\n## Native mode\n### Floortoken\nAn inherited heading.\n## Publictoken\n');
    const lookup = (q, platform) => search(doc, q, 5, { platform }).map(r => r.line).join(' ');
    check('recipe subsections inherit product scope until the next peer heading', !lookup('floortoken', 'web') &&
      lookup('floortoken', 'native').includes('Floortoken') && lookup('publictoken', 'web').includes('Publictoken'));
    // Deliberately invalid measurement parameters also keep a broken guard from starting a browser.
    for (const [script, flag] of [['perf', '--size'], ['capture', '--size'], ['stress', '--frames']]) {
      const probe = (cwd, ...args) => spawnSync(process.execPath, [join(TOOLS, script + '.mjs'), ...args, flag, 'invalid'],
        { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 });
      for (const result of [probe(standalone), probe(root, '-w', 'native-game')]) {
        check(script + ' directs Native projects to the local profiler', result.status === 1 &&
          result.stderr.includes('node .threedog/run.mjs native --schema profiler.status'), result.stderr);
      }
      const browser = probe(root, '-w', 'web-game');
      check(script + ' still validates Web options', browser.status === 1 && browser.stderr.includes(flag), browser.stderr);
    }
    for (const result of [run(standalone), run(root, '-w', 'native-game')]) {
      const report = JSON.parse(result.stdout);
      check('Native selection stops before Web dependency checks and spec imports', result.status === 1 && !report.ok
        && report.items.some(i => i.level === 'error' && i.message.includes('Native') && i.message.includes('node .threedog/run.mjs native --schema verify'))
        && !/SPEC_IMPORTED|npm install|unexpected browser sweep/.test(result.stderr), result.stderr);
    }
    const mixed = run(root), webOnly = run(root, '-w', 'web-game');
    check('mixed discovery skips Native specs and reports the omission in JSON', mixed.status === 1
      && JSON.parse(mixed.stdout).items.some(i => i.level === 'warn' && i.message.includes('games/native-game'))
      && mixed.stderr.includes('WEB_SPEC_IMPORTED') && !mixed.stderr.includes('NATIVE_SPEC_IMPORTED'), mixed.stderr);
    check('named Web discovery keeps its normal route', webOnly.status === 1 && webOnly.stderr.includes('WEB_SPEC_IMPORTED')
      && webOnly.stderr.includes('NOTHING MATCHED') && !webOnly.stderr.includes('NATIVE_SPEC_IMPORTED'), webOnly.stderr);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
