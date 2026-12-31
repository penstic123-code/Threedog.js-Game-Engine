#!/usr/bin/env node
// Pre-register three/src hooks and Node polyfills BEFORE Node parses the user entry's static ESM imports.
// Usage: npx threedog-native <entry.mjs> [...args]
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { mkdirSync, readdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === '--ctl') {
  process.argv.splice(2, 1);
  await import('./ctl.mjs');
  await new Promise(done => process.stdout.write('', done));
  process.exit(process.exitCode ?? 0);
}
if (args[0] === '--handoff') {
  const briefIdx = args.indexOf('--brief');
  const brief = briefIdx >= 0;
  if (brief) args.splice(briefIdx, 1);
  const full = args.at(-1) === '--full';
  if (full) args.pop();
  const record = args.at(-2) === '--record' ? args.splice(-2)[1] : undefined;
  if (!args[1] || args.length > 3 || args.includes('--record')) throw Error('Usage: --handoff <entry> [focus] [--record file.json] [--full | --brief]');
  const { handoff, handoffBrief } = await import('./handoff.mjs');
  const out = brief ? handoffBrief(args[1], args[2], record) : handoff(args[1], args[2], record, full);
  await new Promise(done => process.stdout.write(JSON.stringify(out, null, 2) + '\n', done));
  process.exit(0);
}
if (args[0] === '--compare') {
  if (args.length !== 4) throw Error('Usage: --compare <before.json> <after.json> <predictions.json>');
  const { compareObservation } = await import('./compareObservation.mjs');
  const report = compareObservation(...args.slice(1));
  await new Promise(done => process.stdout.write(JSON.stringify(report, null, 2) + '\n', done));
  process.exit(report.ok ? 0 : 1);
}
if (args[0] === '--schema') {
  if (args.length > 2) {
    const example = args.slice(1).every(k => /^[\w.]+$/.test(k)) ? args.slice(1).join('.') : 'services.state';
    console.error('Use one dotted path, for example --schema ' + example);
    process.exit(1);
  }
  const writeSchema = value => new Promise(done => process.stdout.write(JSON.stringify(value, null, 2) + '\n', done));
  const { iteration } = await import('./iteration.mjs');
  // Older projects may have the dispatcher or only the original path-based starter.
  let ctl = 'npm run live --';
  if (existsSync('main.mjs') && existsSync('package.json')) {
    let scripts;
    try { scripts = JSON.parse(readFileSync('package.json', 'utf8'))?.scripts; } catch { /* Offline help still works. */ }
    if (!scripts?.live) ctl = existsSync('.threedog/run.mjs')
      ? 'node .threedog/run.mjs native --ctl' : `node "${import.meta.filename}" --ctl`;
  }
  const { live, verify } = iteration(ctl);
  // Static facts come from the same built-in registrations as the live bridge.
  // No addon, scene, session or user code is loaded to look up an RPC.
  const { methods, topics } = JSON.parse(readFileSync(resolve(import.meta.dirname, 'control.generated.json'), 'utf8'));
  const topic = args[1]?.replace(/^rpc\./, '');
  const rpc = methods.find(m => m.name === topic);
  if (rpc) {
    const info = { ...rpc, host: 'Native --dev session. Check runtime prerequisites with engine.capabilities before use.',
      invoke: ctl + ' ' + rpc.name + ' [jsonParams]' };
    await writeSchema(info);
    process.exit(0);
  }
  const { describeCapabilities } = await import('../src/capabilities.js');
  const { entry, chain, ecosystem, help, workflow } = describeCapabilities(null, { help: true });
  const { gfxFx, ...staticChain } = chain; // gfxFx is enumerated only on a live engine.
  const inspect = ctl + ' profiler.optimizations';
  staticChain.optimizations = { ...staticChain.optimizations, inspect,
    offline: staticChain.optimizations.offline.replace(staticChain.optimizations.inspect, inspect) };
  // Some displayed keys are actions containing dots. Resolve them as a whole
  // before interpreting a prefix as a module or searching example text.
  const action = args[1]?.replace(/^chain\./, '');
  if (action?.includes('.') && Object.hasOwn(staticChain, action)) {
    await writeSchema(staticChain[action]);
    process.exit(0);
  }
  const guide = { entry, launch: workflow.launch, verify,
    rpc: Object.groupBy(methods.map(m => m.name), name => name.split('.')[0]),
    live, init: 'threedog-native --init <new-or-empty-directory>',
    inspect: "engine.describe('capabilities').capabilities", chain: staticChain, ecosystem, help };
  const path = args[1]?.split('.') ?? [];
  // Load build-time facts only for discovery. Do not import kits or open a GPU device.
  if (!path.length || path[0] === 'modules' || (!Object.hasOwn(staticChain, path[0]) && !Object.hasOwn(guide, path[0]))) {
    const { metadata: { modules } } = await import('threedog/metadata');
    guide.modules = Object.fromEntries(Object.entries(modules).map(([id, m]) => [id, m.label ?? m.call]));
    if (Object.hasOwn(modules, path[0])) path.unshift('modules');
    const id = path[1];
    if (path[0] === 'modules' && Object.hasOwn(modules, id)) {
      const { call, from, requires, optional, provides, params, names, stage, needs, mount, guards } = modules[id];
      const sameFactory = key => modules[key]?.from === from && modules[key].call === call;
      const prerequisites = [], options = {}, seen = new Set();
      function visit(key) {
        if (key.startsWith('@')) { options[key.slice(1)] = key === '@state' ? { files: false, restart: false } : true; return; }
        if (seen.has(key)) return;
        seen.add(key);
        const dep = modules[key];
        for (const parent of dep?.requires ?? []) visit(parent);
        if (!sameFactory(key) && !prerequisites.some(other => dep && modules[other]?.from === dep.from && modules[other]?.call === dep.call)) prerequisites.push(key);
      }
      visit(id);
      guide.modules[id] = {
        import: `import { ${call} } from '${from}';`, call,
        factoryModules: Object.keys(modules).filter(sameFactory),
        requires, prerequisites, options,
        optional, provides,
        stage, needs, mount, guards, params, names, inspect: `engine.dev?.catalog('${id}')`,
      };
    }
  }
  let value = Object.hasOwn(staticChain, path[0]) ? staticChain : guide;
  for (const key of path) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) {
      // Engine services and input groups are not installable modules. Point
      // to their actual paths without implying a factory or an install step.
      if (value === guide.modules && path.length === 2) {
        const choices = Object.hasOwn(staticChain, key) ? [key] : Object.keys(topics).filter(p => p.endsWith('.' + key));
        if (choices.length) {
          console.error('Unknown module. See Native capabilities: ' + choices.map(p => '--schema ' + p).join(', '));
          process.exit(1);
        }
      }
      // Public symbol lookup uses the same runnable examples as path lookup. Keep exact paths authoritative.
      if (value === guide && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(args[1])) {
        const matches = {};
        const visit = (data, path) => {
          if (typeof data === 'string') {
            const names = data.match(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g) ?? [];
            if (names.some(name => name === args[1] || name.endsWith('.' + args[1]))) {
              // Use the local topic key already disambiguated by control-schema.
              const local = 'chain.' + path;
              matches[Object.hasOwn(topics, local) ? local : path] = data;
            }
          } else if (data && typeof data === 'object') {
            for (const [k, v] of Object.entries(data)) visit(v, path ? path + '.' + k : k);
          }
        };
        visit({ launch: guide.launch, ...staticChain }, '');
        if (Object.keys(matches).length) {
          await writeSchema({ symbol: args[1], matches });
          process.exit(0);
        }
      }
      const group = topic.split('.')[0];
      const rpcNames = Object.hasOwn(guide.rpc, group) && (args[1].startsWith('rpc.') || value === guide) ? guide.rpc[group] : null;
      const choices = rpcNames ?? Object.keys(value === guide ? { ...guide, ...staticChain } : value && typeof value === 'object' ? value : guide);
      console.error('Unknown capability path. Choices: ' + choices.join(', '));
      if (value === guide && !rpcNames) console.error('In an initialized Native project, browse tasks with node .threedog/run.mjs tools how --browse');
      process.exit(1);
    }
    value = value[key];
  }
  await writeSchema(value);
  process.exit(0);
}
if (args[0] === '--init') {
  if (!args[1] || args.length !== 2) throw new Error('Usage: threedog-native --init <new-or-empty-directory>');
  const dir = resolve(args[1]);
  mkdirSync(dir, { recursive: true });
  if (readdirSync(dir).length) throw new Error('Cannot initialize a nonempty directory: ' + dir);
  // Exclusive file creation below also protects against concurrent initialization.
  // Resolve CLI/types portably via node_modules, THREEDOG_NATIVE_DIR / THREEDOG_ENGINE_DIR, or checkout fallback so moving the folder out-of-repo still works.
  const nativePkgDir = resolve(import.meta.dirname, '..');
  const engineRootDir = resolve(nativePkgDir, '../..');
  const absPosix = p => resolve(p).replaceAll('\\', '/');
  const json = (file, obj) => writeFileSync(resolve(dir, file), JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' });
  const starter = readFileSync(resolve(import.meta.dirname, '../templates/main.mjs'), 'utf8');
  writeFileSync(resolve(dir, 'main.mjs'), starter.replace("'starter-project'", JSON.stringify(randomUUID())), { flag: 'wx' });
  writeFileSync(resolve(dir, 'stage.mjs'), readFileSync(resolve(import.meta.dirname, '../templates/stage.mjs')), { flag: 'wx' });
  writeFileSync(resolve(dir, 'AGENTS.md'), readFileSync(resolve(import.meta.dirname, '../templates/AGENTS.md')), { flag: 'wx' });
  writeFileSync(resolve(dir, '.gitignore'), '.threedog/*\n!.threedog/run.mjs\njsconfig.json\nframe.png\n', { flag: 'wx' });
  mkdirSync(resolve(dir, '.threedog'), { recursive: true });
  json('.threedog/local.json', { native: absPosix(nativePkgDir), tools: absPosix(resolve(engineRootDir, 'packages/tools')) });
  writeFileSync(resolve(dir, '.threedog/run.mjs'), `// Portable CLI dispatcher for this project (excluded from release packs by pack.mjs).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [mode, ...rest] = process.argv.slice(2);
const localFile = join(projDir, '.threedog/local.json');
const local = existsSync(localFile) ? JSON.parse(readFileSync(localFile, 'utf8')) : {};

function resolveNativeDir() {
  try {
    const dir = dirname(createRequire(join(projDir, 'package.json')).resolve('threedog-native/package.json'));
    if (existsSync(join(dir, 'bin/threedog-native.mjs'))) return dir;
  } catch { /* not installed in local node_modules */ }
  if (process.env.THREEDOG_NATIVE_DIR && existsSync(join(process.env.THREEDOG_NATIVE_DIR, 'bin/threedog-native.mjs'))) {
    return resolve(process.env.THREEDOG_NATIVE_DIR);
  }
  if (process.env.THREEDOG_ENGINE_DIR && existsSync(join(process.env.THREEDOG_ENGINE_DIR, 'packages/native/bin/threedog-native.mjs'))) {
    return resolve(process.env.THREEDOG_ENGINE_DIR, 'packages/native');
  }
  if (local.native && existsSync(join(local.native, 'bin/threedog-native.mjs'))) return local.native;
  console.error('Cannot locate threedog-native. Install threedog-native or set THREEDOG_NATIVE_DIR.');
  process.exit(1);
}

function resolveToolsBin() {
  try {
    const bin = join(dirname(createRequire(join(projDir, 'package.json')).resolve('@threedog/tools/package.json')), 'bin/threedog.mjs');
    if (existsSync(bin)) return bin;
  } catch { /* fallback */ }
  const sibling = join(nativeDir, '../tools/bin/threedog.mjs');
  if (existsSync(sibling)) return sibling;
  if (local.tools && existsSync(join(local.tools, 'bin/threedog.mjs'))) return join(local.tools, 'bin/threedog.mjs');
  console.error('Cannot locate @threedog/tools. Install @threedog/tools or set THREEDOG_NATIVE_DIR.');
  process.exit(1);
}

const nativeDir = resolveNativeDir();
// Repeated control calls only need the lightweight client, not a second Node process.
if (mode === 'live') {
  process.argv.splice(2, 1);
  await import(pathToFileURL(join(nativeDir, 'bin/ctl.mjs')).href);
  await new Promise(done => process.stdout.write('', done));
  process.exit(process.exitCode ?? 0);
}
const target = mode === 'pack'
  ? join(nativeDir, 'tools/pack.mjs')
  : mode === 'tools'
    ? resolveToolsBin()
    : join(nativeDir, 'bin/threedog-native.mjs');
const r = spawnSync(process.execPath, [target, ...rest], { stdio: 'inherit', shell: false });
process.exit(r.status ?? 1);
`, { flag: 'wx' });
  const cli = 'node ".threedog/run.mjs" native';
  const packCli = 'node ".threedog/run.mjs" pack';
  const toolsCli = 'node ".threedog/run.mjs" tools';
  json('package.json', { private: true, type: 'module', scripts: {
    start: cli + ' main.mjs', live: 'node ".threedog/run.mjs" live', shot: cli + ' main.mjs --shot', schema: cli + ' --schema',
    handoff: cli + ' --handoff main.mjs', compare: cli + ' --compare',
    pack: packCli + ' main.mjs --out dist',
    ...(existsSync(resolve(import.meta.dirname, '../../tools/bin/threedog.mjs')) ? { lib: toolsCli + ' lib', assets: toolsCli + ' assets' } : {}),
  } });
  const fb = relToNative => absPosix(resolve(import.meta.dirname, relToNative));
  json('jsconfig.json', { compilerOptions: { target: 'ESNext', module: 'ESNext', moduleResolution: 'bundler', checkJs: true, maxNodeModuleJsDepth: 0,
    skipLibCheck: true, baseUrl: '.', typeRoots: ['./node_modules/@types', fb('../../../node_modules/@types')], types: ['node'],
    paths: {
      'threedog-native/core': ['./node_modules/threedog-native/src/core.d.ts', fb('../src/core.d.ts')],
      'threedog-native': ['./node_modules/threedog-native/src/index.d.ts', fb('../src/index.d.ts')],
      'threedog': ['./node_modules/threedog/index.d.ts', fb('../../engine/index.d.ts')],
      'threedog/tsl': ['./node_modules/threedog/types/tsl.d.ts', fb('../../engine/types/tsl.d.ts')],
      '@threedog/*': ['./node_modules/@threedog/*', fb('../../*')],
      'three': ['./node_modules/@types/three/index.d.ts', fb('../../../node_modules/@types/three/index.d.ts')],
      'three/addons/*': ['./node_modules/@types/three/examples/jsm/*', fb('../../../node_modules/@types/three/examples/jsm/*')],
      'three/webgpu': ['./node_modules/@types/three/src/Three.WebGPU.d.ts', fb('../../../node_modules/@types/three/src/Three.WebGPU.d.ts')],
      'three/tsl': ['./node_modules/@types/three/src/Three.TSL.d.ts', fb('../../../node_modules/@types/three/src/Three.TSL.d.ts')],
    } }, include: ['**/*.mjs'], exclude: ['node_modules', 'dist'] });
  console.log('Created ' + dir + '. Read AGENTS.md. Edit scenery in stage.mjs. For repeated previews check npm run live -- sessions, then start npm start -- --dev --headless if needed. For short checks see npm run --silent schema -- verify. See npm run --silent schema -- live.scene for reload instructions.');
  process.exit(0);
}
if (!args.length || args[0] === '-h' || args[0] === '--help') {
  console.log('Usage: threedog-native <entry.mjs> [...args]');
  console.log('--init <new-or-empty-directory>  Create a runnable project with editor types and GPU post effects.');
  console.log('<entry> --dev --headless   Keep running. In the project: --ctl shot view.png 3 | --ctl engine.quit. See --schema live.');
  console.log('--schema [path]         Read one topic: verify, live, rpc, engine.step, services, material.surface or modules.rigid.');
  console.log('Find a task in an initialized Native project: node .threedog/run.mjs tools how "inspect lighting" or node .threedog/run.mjs tools how --browse');
  console.log('<entry> --shot view.png --frames 2,6    One run writes view.2.png and view.6.png. See --schema chain.input.sequence.');
  console.log('<entry> --frames 120 --bench --shot run.png    Frame times and active paths in run.png.bench.json.');
  console.log('--schema optimizations    Automatic rendering paths, live checks and one-launch controls.');
  console.log('--handoff <entry> [key] [--record file.json]   Inspect sources and matching evidence. See --schema handoff.');
  console.log('<entry> --observe file.json [--observe-steps 2,4,6 --frames 6] [--watch vars,section] [--pixel x,y [--surface]]  Record a scripted run (v1 or multi-step v2).');
  console.log('--compare before.json after.json predictions.json   Check a replay against JSON pointer -> [before,after].');
  console.log('Runs Node with --import threedog-native/register so static ESM imports share one three/src instance.');
  process.exit(args.length ? 0 : 1);
}

// Only game launches get a concise guide. Keep stdout clean for machine-readable captures.
if (args[0] && !args[0].startsWith('-') && process.env.THREEDOG_NATIVE_GUIDE !== '0') {
  console.error('[3Dog Native] Short checks, human playtest. Current topics: node .threedog/run.mjs tools how --browse | --schema verify | live | rpc | services | optimizations | geometry.shape | renderProfile.world | material | handoff');
}
const registerUrl = pathToFileURL(resolve(import.meta.dirname, '../src/register.js')).href;
const env = { ...process.env };
const index = args.findIndex(s => s === '--observe' || s.startsWith('--observe='));
const output = index < 0 ? null : args[index] === '--observe' ? args[index+1] : args[index].slice('--observe='.length);
if (index >= 0) {
  if (!output || output.startsWith('--') || existsSync(output)) throw Error('Use --observe with a new output file');
  const { handoff } = await import('./handoff.mjs');
  env.THREEDOG_OBSERVE_REVISION = handoff(args[0]).revision;
  delete env.THREEDOG_SAVE_DIR;
  if (args.some(s => s === '--pixel' || s.startsWith('--pixel='))) env.THREEDOG_NATIVE_ALIAS = 'off';
}
// Fast in-process launch when --observe (--random-seed=1) is not requested and args[0] is a direct entry script.
// Avoids spawning a second Node process (~200 ms cold-start overhead).
const entryCandidate = args[0] && !args[0].startsWith('-') ? resolve(args[0]) : null;
if (!output && entryCandidate && existsSync(entryCandidate)) {
  await import(registerUrl);
  process.argv = [process.execPath, entryCandidate, ...args.slice(1)];
  if (args.includes('--dev') || process.env.THREEDOG_DEV === '1') {
    const { trackSources } = await import('../src/control/devSources.js');
    const { parseArgs } = await import('../src/launch.js');
    trackSources(entryCandidate, parseArgs(args.slice(1)).values.get('--dev-root'));
  }
  await import(pathToFileURL(entryCandidate).href);
} else {
  // Only the replay child gets a fixed presentation RNG. Three's denoiser generates
  // a new SimplexNoise texture from Math.random at construction, outside engine.random.
  const replay = output ? ['--random-seed=1'] : [];
  const child = spawn(process.execPath, [...replay, '--import', registerUrl, ...args], {
    stdio: 'inherit',
    env,
  });

  child.on('error', err => {
    console.error(err?.message || String(err));
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    if (code === 0 && output && !existsSync(output)) {
      console.error('No observation written. Use a runGame entry, or query the running engine through devBridge.');
      process.exit(1);
    }
    process.exit(code ?? 1);
  });
}
