// Assemble the local binary distribution on disk without workspace links or a loader flag.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, statSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const packages = process.argv[2] && !process.argv[2].startsWith('--') ? resolve(process.argv[2], 'packages') : resolve(import.meta.dirname, '../..');
const root = mkdtempSync(join(tmpdir(), 'native-installed-'));
const modules = join(root, 'node_modules'), dist = join(modules, 'threedog-native');
const copy = (src, dest, filter) => cpSync(src, dest, { recursive: true, dereference: true, filter });
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const manifest = read(join(packages, 'native/package.json'));
const publish = (part, filter) => copy(join(packages, part), join(dist, 'packages', part), filter);
const dep = (name, target = modules) => {
  const dirs = ['native/node_modules', 'engine/node_modules', 'tools/node_modules', '../node_modules'];
  const source = dirs.map(dir => join(packages, dir, name)).find(path => existsSync(path));
  assert.ok(source, 'Missing fixture dependency: ' + name);
  copy(source, join(target, name), p => basename(p) !== 'node_modules');
};
const environment = { ...process.env, NODE_OPTIONS: '', NODE_PATH: '', THREEDOG_DEV: '0' };
for (const name of ['THREEDOG_DEV_ROOT', 'THREEDOG_SAVE_DIR', 'THREEDOG_HEADLESS', 'THREEDOG_PACKED', 'THREEDOG_NATIVE_COLLECT'])
  delete environment[name];
function spawn(script, args = []) {
  const out = spawnSync(process.execPath, [script, ...args], {
    cwd: root, encoding: 'utf8', env: environment, windowsHide: true, timeout: 120000,
  });
  if (out.error) throw out.error;
  return out;
}
function run(script, args = []) {
  const out = spawn(script, args);
  process.stdout.write(out.stdout);
  if (out.status !== 0) throw new Error(out.stderr || 'Child exited: ' + out.status);
  return out.stdout;
}
function remove(path) {
  const rootRelative = relative(root, path);
  assert.ok(rootRelative && !rootRelative.startsWith('..') && !isAbsolute(rootRelative), path);
  assert.ok(existsSync(path), 'Removal target was missing from the complete install: ' + path);
  rmSync(path, { recursive: true });
  assert.ok(!existsSync(path), path);
}
try {
  for (const part of ['native/src', 'native/package.json','engine/package.json','engine/core','engine/render','engine/modules/lights/slots.js','engine/modules/lights/sources.js','engine/types',
    'engine/index.d.ts','engine/ui','engine/grid','tools/lib/gltf-source.mjs','tools/lib/image.mjs','tools/lib/pngBuild.mjs','tools/picture/look.mjs']) {
    if (existsSync(join(packages, part))) publish(part, p => !['node_modules', 'examples'].includes(basename(p)));
  }
  // Copy the optional native Data addon as well, where the checkout has built it.
  const dataBinary = 'native/build-data/data_core_native.node';
  if (existsSync(join(packages, dataBinary))) publish(dataBinary);
  publish('native/build', p => basename(p) === 'build' || /\.(node|dll)$/.test(p));
  const exports = JSON.parse(JSON.stringify(manifest.exports).replaceAll('./src/', './packages/native/src/'));
  writeFileSync(join(dist, 'package.json'), JSON.stringify({ name: manifest.name, version: manifest.version, type: 'module', exports }));
  for (const name of ['three', 'meshoptimizer', 'mikktspace', 'ktx-parse']) dep(name);
  const main = join(root, 'game.mjs');
  writeFileSync(main, `
    import assert from 'node:assert/strict';
    import { registerHooks, createRequire } from 'node:module';
    import { fileURLToPath } from 'node:url';
    import { realpathSync } from 'node:fs';
    import { relative, isAbsolute } from 'node:path';
    const full = process.argv.includes('--extensions');
    const stateOnly = process.argv.includes('--state');
    const removed = process.argv.includes('--removed');
    const requested = process.argv.find(arg => arg.startsWith('--request='))?.split('=')[1];
    const require = createRequire(import.meta.url);
    const check = file => {
      const path = relative(import.meta.dirname, realpathSync(file));
      assert.ok(!isAbsolute(path) && !path.startsWith('..'), file);
      if (!full && !stateOnly) assert.doesNotMatch(path.replaceAll('\\\\','/'), /core\\/(data|saves)\\/|ops\\/players|inspect\\/dev|node-web-audio|three-mesh-bvh/);
    };
    const files = new Set();
    registerHooks({load(url, ctx, next){
      if (url.startsWith('file:')) { check(fileURLToPath(url)); files.add(url); }
      return next(url,ctx);
    }});
    const m = await import('threedog-native'), short = await import('threedog-native/core');
    assert.equal(m.createEngine, short.createEngine);
    if (removed) await assert.rejects(import('threedog-native/data'), error => {
      assert.ok(['ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED'].includes(error.code), error);
      assert.match(error.message, /data/i);
      return true;
    });
    const T = await import('three');
    assert.equal(T.Mesh, m.THREE.Mesh);
    assert.equal(require('three/webgpu').Mesh, T.Mesh);
    const options = {
      headless:true,width:64,height:64,warp:true,saveDir:import.meta.dirname,
      quality:{preset:'low',rt:false,upscaler:'off',ddgi:false,log:false},
    };
    if (requested) {
      assert.throws(() => m.createEngine({ ...options, [requested]: true }), error => {
        assert.equal(error.code, 'native-capability-unavailable');
        assert.match(error.message, new RegExp('\\\\b' + requested + '\\\\b', 'i'));
        return true;
      });
      console.log(JSON.stringify({ missingCapability: requested }));
    }
    for (let i=0; !requested && i<2;i++) {
      const scene = new T.Scene(), camera = new T.PerspectiveCamera(50,1,.1,10);
      camera.position.z = 3;
      const mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({color:0x8899aa}));
      scene.add(mesh);
      const e = m.createEngine({ ...options, scene, camera,
        ...(full && {rules:true,rays:true,state:{files:false},data:true}),
        ...(stateOnly && {state:{files:false}}) });
      const round = { ammo: 4 };
      try {
        if (!full && !stateOnly) for (const x of ['data','saves','session','ops','dev','players','audio','stream','threads','hot']) assert.ok(e[x] == null, x);
        if (full) {
          const h = e.rays.addStatic(mesh);
          h.remove();
          e.data.define.component('X',{x:'f32'});
          e.data.spawn({X:{x:4}});
        }
        if (removed) for (const x of ['data', 'audio']) assert.ok(e[x] == null, x);
        if (full || stateOnly) e.saves.define('round', { state: round });
        Object.keys(e);
        await e.start();
        e.describe();
        await m.runFrames(e,3);
        assert.ok(e.renderer.readPixels()[(32*64+32)*4] > 10);
        if (full || stateOnly) {
          round.ammo = 0;
          assert.equal(await e.session.newGame(), true);
          assert.equal(round.ammo, 4);
        }
      } finally { await e.dispose(); mesh.geometry.dispose(); mesh.material.dispose(); }
      assert.equal(e.phase, 'disposed');
    }
    for (const file of Object.keys(require.cache)) check(file);
    console.log(JSON.stringify({full,stateOnly,removed,files:files.size,three:T.REVISION,binary:Object.keys(require.cache).find(p=>p.endsWith('.node'))}));
  `);
  assert.match(run(main), /"full":false/);
  for (const name of ['three-mesh-bvh', 'acorn', 'node-web-audio-api', 'typescript', '@types/three', '@types/webxr', '@webgpu/types']) dep(name);
  assert.match(run(main, ['--extensions']), /"full":true/);

  // Compile the same project against the installed public declarations before and after removal.
  // Compare the type diagnostics against the intact install so unrelated baseline issues stay visible.
  const typeSource = join(root, 'consumer.mts');
  writeFileSync(typeSource, sTypeSource());
  const typeCheck = join(root, 'type-check.mjs');
  writeFileSync(typeCheck, sTypeCheck());
  const compile = mode => JSON.parse(runQuietly(typeCheck, [mode]));
  const baseline = compile('full');
  assert.ok(baseline.emitted);
  assert.deepEqual(baseline.consumerDiagnostics, []);
  console.log(JSON.stringify({ typeBaseline: baseline.diagnostics.length, issues: baseline.diagnostics, emitted: baseline.emitted }));

  assert.deepEqual(baseline.diagnostics, []);
  assert.deepEqual(compile('nodenext').diagnostics, []);
  const removedParts = [
    'native/src/data',
    'engine/core/data',
    'engine/core/audio',
    'engine/core/engine/audioService.js',
    // Keep the two published Audio API declarations. As with data-api.d.ts, no runtime source is required.
  ];
  if (existsSync(join(dist, 'packages', dataBinary))) removedParts.push(dataBinary);
  for (const part of removedParts) remove(join(dist, 'packages', part));
  const removedDependencies = ['acorn', 'node-web-audio-api'];
  for (const name of removedDependencies) remove(join(modules, name));
  console.log(JSON.stringify({ removedParts, removedDependencies }));

  const failures = [];
  for (const args of [
    ['--removed'],
    ['--removed', '--state'],
    ['--removed', '--request=audio'],
    ['--removed', '--request=data'],
  ]) {
    try { run(main, args); }
    catch (error) { failures.push(new Error(args.join(' ') + ': ' + error.message, { cause: error })); }
  }
  try {
    const stripped = compile('removed');
    const added = stripped.diagnostics.filter(row => !baseline.diagnostics.includes(row));
    console.log(JSON.stringify({ typeAfterRemoval: stripped.diagnostics.length, emitted: stripped.emitted, typeDiagnosticsAdded: added }));
    assert.ok(stripped.emitted, 'The installed consumer did not emit JavaScript');
    assert.deepEqual(added, [], 'Removing an optional capability broke public declaration resolution or checking');
  } catch (error) { failures.push(error); }
  if (process.argv.includes('--pack')) packWithoutExtensions();
  if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
} finally {
  const temporaryPath = relative(tmpdir(), root);
  assert.ok(temporaryPath.startsWith('native-installed-') && basename(temporaryPath) === temporaryPath, root);
  rmSync(root, { recursive: true, force: true });
}

function packWithoutExtensions() {
  // Reuse exactly the amputated runtime, outside node_modules so license detection sees the source tree.
  const sdk = join(root, 'sdk'), native = join(sdk,'packages/native');
  copy(join(dist,'packages'), join(sdk,'packages'));
  for(const part of ['package.json','LICENSE']) copy(join(packages,'..',part),join(sdk,part));
  for(const part of ['native/tools','native/bin/bake.mjs','native/addon/CMakeLists.txt','tools/vite/gameConfig.js','tools/vite/vite-threedog-cache.js','engine/modules/settings/view.js',
    'engine/bin/lightmapPack.mjs','native/thirdparty/licenses','native/thirdparty/nvrhi','native/thirdparty/nvidia/streamline',
    'native/build/dxc','native/build/webview2']) {
    copy(join(packages,part),join(sdk,'packages',part),p=>statSync(p).isDirectory() || basename(p)==='LICENSE' || /[.](?:nuspec|txt|mjs|js)$/i.test(p));
  }
  // Acorn belongs to this compiler. Runtime resolution cannot walk into tools/node_modules.
  for(const name of ['acorn','postject','commander']) dep(name,join(native,'tools/node_modules'));
  for(const state of [false,true]){
    const dir=join(root,state?'persistent':'minimal'), destination=dir+'-release', entry=join(dir,'main.mjs');
    const saveDir = join(dir, 'saves');
    mkdirSync(dir);
    writeFileSync(entry, `
      import { runGame, THREE as T } from 'threedog-native';
      await runGame({ width:128,height:72,quality:{preset:'low',upscaler:'off',ddgi:false,rt:false},state:${state} }, e=>{
        if(e.data || e.audio || !!e.saves!==${state}) throw Error('unrequested or missing service');
        if(e.saves && e.saves.store.dir!==${JSON.stringify(saveDir)}) throw Error('unexpected sample save directory');
        const round={score:0};
        e.saves?.define('round',{state:round});
        e.camera.position.set(0,0,3); e.camera.lookAt(0,0,0);
        e.scene.background=new T.Color(0x101820);
        e.scene.add(new T.Mesh(new T.BoxGeometry(),new T.MeshBasicMaterial({color:0x54aacc})));
        e.onFixed(()=>{ round.score++; });
        e.onFrame(()=>{ if(round.score===2)console.log('isolated-step',e.saves?.collect().parts.round?.score ?? round.score); });
      });
    `);
    run(join(native,'tools/pack.mjs'),[entry,'--out',destination,'--console','--name','Sample','--no-prewarm']);
    const list = readdirSync(join(destination,'app'),{recursive:true}).map(p=>p.replaceAll('\\','/'));
    assert.deepEqual(list.filter(p=>/(engine\/core|native\/src)\/(data|audio)\/|audioService|node-web-audio|data_core_native|node_modules\/acorn/.test(p)),[]);
    assert.equal(list.some(p=>p.endsWith('/saves/Saves.js')),state);
    const result=spawnSync(join(destination,'Sample.exe'),['--headless','--save-dir',saveDir,'--frames','4','--shot',join(dir,'proof.png')],{cwd:destination,encoding:'utf8',env:environment,timeout:120000,windowsHide:true});
    assert.equal(result.status,0,result.stderr+result.stdout);
    assert.match(result.stdout,/isolated-step 2/);
    assert.ok(existsSync(join(dir,'proof.png')));
    console.log(JSON.stringify({strippedPack:true,state,entries:list.length,exit:result.status}));
  }
}

function runQuietly(script, args) {
  const out = spawn(script, args);
  if (out.status !== 0) throw new Error(out.stderr || 'Child exited: ' + out.status);
  return out.stdout;
}

function sTypeSource() {
  return `
    import { createEngine } from 'threedog-native';
    import { createEngine as createCore } from 'threedog-native/core';
    import type { PostEffectDef } from 'threedog-native';
    const declared: PostEffectDef<'normal'> = { needsBuffers: ['normal'], node(input, ctx) { ctx.buffer('normal'); return input; } };
    const undeclared: PostEffectDef = { node(input, ctx) {
      // @ts-expect-error No buffer requested by this effect.
      ctx.buffer('normal');
      return input;
    } };
    const sameFactory: typeof createEngine = createCore;
    export async function play() {
      const engine = sameFactory({ headless: true, state: { files: false } });
      await engine.start();
      engine.saves?.define('round', { state: { ammo: 4 } });
      return engine.dispose();
    }
  `;
}

function sTypeCheck() {
  return `
    import ts from 'typescript';
    import { existsSync } from 'node:fs';
    import { basename, join, relative } from 'node:path';
    const directory = import.meta.dirname;
    const options = {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ES2022,
      // TS 5.9 lib.dom lacks GPUCanvasContext referenced by @types/three r188.
      types: ['@webgpu/types'],
      skipLibCheck: false,
      outDir: join(directory, 'consumer-build-' + process.argv[2]),
    };
    if (process.argv[2] === 'nodenext') {
      options.module = ts.ModuleKind.NodeNext;
      options.moduleResolution = ts.ModuleResolutionKind.NodeNext;
    }
    options.noImplicitAny = true;
    const consumer = join(directory, 'consumer.mts');
    const program = ts.createProgram([consumer], options);
    const emitted = program.emit();
    const diagnostics = [...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics]
      .map(d => relative(directory, d.file?.fileName ?? directory).replaceAll('\\\\', '/') + ' TS' + d.code
        + ' ' + ts.flattenDiagnosticMessageText(d.messageText, ' '))
      .sort();
    console.log(JSON.stringify({
      emitted: !emitted.emitSkipped && existsSync(join(options.outDir, 'consumer.mjs')),
      consumerDiagnostics: diagnostics.filter(d => d.startsWith(basename(consumer) + ' ')),
      diagnostics,
    }));
  `;
}
