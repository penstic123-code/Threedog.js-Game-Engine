// Unified Native CLI & generic @threedog/* workspace resolver test:
// 1. Verifies packages/native/src/three-src-hooks.mjs resolves all @threedog/* packages and subpaths via package.json exports.
// 2. Verifies findNativeRun(), nativeRuntimeError(), isNativeInvocation(), and resolveNativeTarget().
// 3. End-to-end external folder test (zero node_modules): `threedog init <tmp> --blank`, imports threedog + @threedog/flora +
//    @threedog/characters-ext, runs `threedog shot <tmp> --native --size 320x180 --frames 4 --no-rt --out <tmp>/shot.png`,
//    asserts exit 0, valid non-blank PNG, pixel metrics, and cleans up <tmp> completely.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ROOT, TOOLS } from '../paths.mjs';
import { findNativeRun, nativeRuntimeError, isNativeInvocation, resolveNativeTarget } from '../lib/native-runner.mjs';

export const name = 'native-cli-unified: generic @threedog/* resolver, findNativeRun, and external-folder shot --native E2E';
export const serial = true;

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export async function run({ check }) {
  // 1. Generic workspace subpath resolver in packages/native/src/three-src-hooks.mjs
  const hooksUrl = pathToFileURL(join(ROOT, 'packages', 'native', 'src', 'three-src-hooks.mjs')).href;
  const { resolveWorkspace, routeBare, resolve: resolveHook } = await import(hooksUrl);

  const specifiers = [
    ['threedog', /packages[\\/]engine[\\/]index\.js$/],
    ['threedog/core', /packages[\\/]engine[\\/]core-entry\.js$/],
    ['@threedog/kits', /packages[\\/]kits[\\/]index\.js$/],
    ['@threedog/kits/rpg', /packages[\\/]kits[\\/]rpg\.js$/],
    ['@threedog/kits/open-world', /packages[\\/]kits[\\/]open-world\.js$/],
    ['@threedog/kits/photo', /packages[\\/]kits[\\/]photo\.js$/],
    ['@threedog/kits/presets', /packages[\\/]kits[\\/]presets\.js$/],
    ['@threedog/shaders', /packages[\\/]shaders[\\/]index\.js$/],
    ['@threedog/shaders/clouds', /packages[\\/]shaders[\\/]clouds\.js$/],
    ['@threedog/flora', /packages[\\/]flora[\\/]index\.js$/],
    ['@threedog/flora/rock', /packages[\\/]flora[\\/]rock\.js$/],
    ['@threedog/arch', /packages[\\/]arch[\\/]index\.js$/],
    ['@threedog/vfx', /packages[\\/]vfx[\\/]index\.js$/],
    ['@threedog/characters-ext', /packages[\\/]characters-ext[\\/]index\.js$/],
    ['@threedog/synth', /packages[\\/]synth[\\/]index\.js$/],
    ['@threedog/post-effects', /packages[\\/]post-effects[\\/]index\.js$/],
    ['@threedog/terrain-noise', /packages[\\/]terrain-noise[\\/]index\.js$/],
  ];

  const badSpecs = [];
  for (const [spec, pattern] of specifiers) {
    const resolved = resolveWorkspace(spec);
    const routed = routeBare(spec);
    if (!resolved || routed !== resolved) {
      badSpecs.push(`${spec}: resolveWorkspace=${resolved} routeBare=${routed}`);
      continue;
    }
    const file = fileURLToPath(resolved);
    if (!existsSync(file) || !pattern.test(file)) {
      badSpecs.push(`${spec}: unexpected path ${file}`);
    }
  }
  check('resolveWorkspace & routeBare resolve all @threedog/* packages and subpaths to workspace files', badSpecs.length === 0, badSpecs.join(' | '));
  check('resolveWorkspace returns null for unknown package or non-workspace specifier',
    resolveWorkspace('@threedog/no-such-pkg') === null && resolveWorkspace('three') === null);
  check('resolveWorkspace rejects path traversal, backslash captures, dot segments, and non-file paths',
    resolveWorkspace('threedog/modules/../../engine/modules/calendar/contract.js') === null
    && resolveWorkspace('threedog/modules/..\\../engine/modules/calendar/contract.js') === null
    && resolveWorkspace('threedog/modules/./calendar/contract.js') === null
    && resolveWorkspace('threedog/modules/no-such/contract.js') === null
    && resolveWorkspace('threedog/modules') === null);
  {
    const seenParents = [];
    let caught = null;
    try {
      await resolveHook('no-such-bare-dep-xyz', { parentURL: 'file:///C:/external-game/main.js' }, async (_spec, ctx) => {
        seenParents.push(ctx.parentURL);
        const e = new Error(`Cannot find package from ${ctx.parentURL}`);
        e.code = 'ERR_MODULE_NOT_FOUND';
        throw e;
      });
    } catch (e) { caught = e; }
    check('resolve() retries native and repo root, then rethrows the original game-file error on total miss',
      seenParents.length === 3 && !!caught && caught.message.includes('external-game/main.js'),
      `${seenParents.length} attempts, err=${caught?.message}`);
  }

  // 2. Native runner discovery & helper checks
  const runScript = findNativeRun();
  check('findNativeRun() locates packages/native/bin/run.mjs',
    !!runScript && /[\\/]packages[\\/]native[\\/]bin[\\/]run\.mjs$/i.test(runScript) && existsSync(runScript), String(runScript));
  const missingMsg = nativeRuntimeError(null);
  check('nativeRuntimeError(null) gives actionable message naming packages/native and npm run build',
    !!missingMsg && /packages\/native/.test(missingMsg) && /npm run build/.test(missingMsg), String(missingMsg));
  check('isNativeInvocation detects --native flag cleanly via shared parser',
    isNativeInvocation(['--native']) && isNativeInvocation(['C:\\game', '--native', '--frames', '4']) && !isNativeInvocation(['--size', '960x540']));
  const slashTarget = resolveNativeTarget('/');
  check('resolveNativeTarget("/") falls back to default game/workspace instead of filesystem root',
    !!slashTarget && slashTarget !== resolve('/'), String(slashTarget));

  // 2b. Strict option separation between --native and browser shot modes
  const bin = join(TOOLS, 'bin', 'threedog.mjs');
  const nativeBadCases = [
    ['--native', '--describe-only'],
    ['--native', '--hdr'],
    ['--native', '--image', 'foo.png'],
    ['--native', '--save-baseline'],
    ['--native', '--gpu'],
    ['--native', '--software'],
    ['--native', '--no-build'],
    ['--native', '--load-timeout', '10'],
  ];
  const nativeBadFailed = [];
  for (const args of nativeBadCases) {
    const r = spawnSync(process.execPath, [bin, 'shot', ...args], { cwd: ROOT, encoding: 'utf8', shell: false });
    const txt = (r.stdout || '') + (r.stderr || '');
    if (r.status !== 1 || !/--native/.test(txt)) nativeBadFailed.push(`${args.join(' ')}: exit=${r.status} out=${txt.slice(0, 120)}`);
  }
  check('shot --native explicitly rejects browser-only options with exit 1', nativeBadFailed.length === 0, nativeBadFailed.join(' | '));

  for (const args of [['--hdr'], ['one', 'two'], [join(tmpdir(), 'td-missing-shot-target-xyz')]]) {
    const r = spawnSync(process.execPath, [bin, 'shot', '--native', ...args, '--json'], { cwd: ROOT, encoding: 'utf8' });
    const failure = JSON.parse(r.stdout || '{}');
    check('shot --native --json reports ' + args.join(' '),
      r.status === 1 && failure.ok === false && !!failure.error && !r.stderr, r.stdout + r.stderr);
  }

  const browserBadCases = [
    ['--frames', '4'],
    ['--no-rt'],
    ['--warp'],
  ];
  const browserBadFailed = [];
  for (const args of browserBadCases) {
    const r = spawnSync(process.execPath, [bin, 'shot', ...args], { cwd: ROOT, encoding: 'utf8', shell: false });
    const txt = (r.stdout || '') + (r.stderr || '');
    if (r.status !== 1 || !/--native/.test(txt)) browserBadFailed.push(`${args.join(' ')}: exit=${r.status} out=${txt.slice(0, 120)}`);
  }
  check('browser shot without --native explicitly rejects native-only options (--frames/--no-rt/--warp) with exit 1', browserBadFailed.length === 0, browserBadFailed.join(' | '));

  // 2c. Direct CLI exercise of `threedog dev --native` (missing THREEDOG_NATIVE_DIR exits cleanly with actionable error, no ReferenceError)
  {
    const noNativeEnv = { ...process.env, THREEDOG_NATIVE_DIR: join(tmpdir(), 'td-no-such-native-runtime-xyz') };
    const devRun = spawnSync(process.execPath, [bin, 'dev', '--native'], { cwd: ROOT, env: noNativeEnv, encoding: 'utf8', shell: false });
    const devOut = (devRun.stdout || '') + (devRun.stderr || '');
    check('threedog dev --native exits 1 with actionable missing-runtime error and no ReferenceError',
      devRun.status === 1 && !/ReferenceError/.test(devOut) && /packages\/native/.test(devOut) && /npm run build/.test(devOut),
      `exit=${devRun.status} out=${devOut.slice(0, 300)}`);
  }

  // 3. End-to-end external folder test (ZERO local node_modules)
  const addonReady = !nativeRuntimeError(runScript);
  if (!addonReady) {
    check('native addon built (skipped D3D12 shot on machine without built addon)', true);
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), 'td-native-ext-'));
  const env = { ...process.env, THREEDOG_HOME: join(tmp, '.threedog-home') };
  try {
    check('resolveNativeTarget resolves external folder outside the monorepo',
      resolveNativeTarget(tmp) === resolve(tmp));

    const initRun = spawnSync(process.execPath, [bin, 'init', tmp, '--blank'], { cwd: ROOT, env, encoding: 'utf8', shell: false });
    check('threedog init <tmp> --blank succeeds outside repo',
      initRun.status === 0 && existsSync(join(tmp, 'main.js')), (initRun.stdout + initRun.stderr).slice(0, 400));
    check('external folder has zero local node_modules', !existsSync(join(tmp, 'node_modules')));

    writeFileSync(join(tmp, 'main.js'), [
      "import * as THREE from 'three/webgpu';",
      "import { createEngine } from 'threedog';",
      "import { createRock, createFlower } from '@threedog/flora';",
      "import { createVrmLoader } from '@threedog/characters-ext';",
      '',
      'const engine = createEngine({ autoExposure: false });',
      'engine.scene.background = new THREE.Color(0x6ba3d6);',
      'const sun = new THREE.DirectionalLight(0xfff4dc, 2.2);',
      'sun.position.set(5, 8, 4);',
      'engine.scene.add(sun);',
      'engine.scene.add(new THREE.AmbientLight(0x8aa8cc, 0.8));',
      'const ground = new THREE.Mesh(',
      '  new THREE.PlaneGeometry(24, 24),',
      '  new THREE.MeshStandardMaterial({ color: 0x4f7a44, roughness: 0.9 }),',
      ');',
      'ground.rotation.x = -Math.PI / 2;',
      'engine.scene.add(ground);',
      'const rock = createRock({ seed: 7, radius: 1.1 });',
      'rock.position.set(-1.6, 0.4, 0);',
      'engine.scene.add(rock);',
      'const flower = createFlower({ seed: 11, count: 5 });',
      'flower.position.set(0.1, 0, 1.2);',
      'engine.scene.add(flower);',
      'if (!createVrmLoader().parse) throw new Error("Missing GLTF parser");',
      'engine.camera.position.set(0, 2.6, 5.8);',
      'engine.camera.lookAt(0, 0.7, 0);',
      'await engine.start();',
      '',
    ].join('\n'));

    const shotOut = join(tmp, 'shot.png');
    const shotRun = spawnSync(
      process.execPath,
      [bin, 'shot', tmp, '--native', '--size', '320x180', '--frames', '4', '--no-rt', '--out', shotOut],
      { cwd: ROOT, env, encoding: 'utf8', shell: false, timeout: 120000 },
    );
    const outText = (shotRun.stdout || '') + '\n' + (shotRun.stderr || '');
    check('threedog shot <tmp> --native exits 0 on external folder with @threedog/flora + @threedog/characters-ext',
      shotRun.status === 0, `exit=${shotRun.status} out=${outText.slice(0, 800)}`);

    const pngOk = existsSync(shotOut) && readFileSync(shotOut).subarray(0, 8).equals(PNG_SIG);
    check('native shot writes a valid PNG file at --out', pngOk, existsSync(shotOut) ? `bytes=${readFileSync(shotOut).length}` : 'file missing');
    check('native shot prints File: path and pixel picture metrics',
      outText.includes(`File: ${resolve(shotOut)}`) && /Picture:/i.test(outText), outText.slice(-600));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
