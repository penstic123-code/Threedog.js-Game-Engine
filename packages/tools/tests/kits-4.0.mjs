// 4.0 A4 verification: thin kernel entry `threedog/core` (zero L3 exports/imports),
// optional `@threedog/kits` package (5 subpaths + KIT_CATALOG + R24 boundary),
// zero-L3 blank scaffold (`threedog init --blank`), AST migration tool (`migrate-4.0.mjs`),
// MIGRATING-4.0.md, and clean `npm pack --dry-run` output.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { metadata } from 'threedog/metadata';
import { ADDONS_REL, ENGINE, ROOT, TOOLS } from '../paths.mjs';
import { copyTemplates, parseArgs } from '../lib/scaffold.mjs';
import { npm } from '../lib/proc.mjs';
import { leaveGames } from './fixtures/games-dir.mjs';

export const name = 'kits 4.0: threedog/core zero-L3 guard, @threedog/kits subpaths and catalog, init --blank scaffold, migrate-4.0 AST split and npm pack hygiene';

const FORBIDDEN_CORE_EXPORTS = [
  'inventory', 'quests', 'dialogue', 'pickups', 'interactions', 'triggers', 'hud', 'settings',
  'photo', 'content', 'contentParts', 'characters', 'Character', 'NPC', 'openWorld', 'presets',
  'calendar', 'terrain', 'createTerrain', 'vegetation', 'sky', 'weather', 'water', 'fog', 'ambience', 'debug',
];

const EXPECTED_KIT_EXPORTS = {
  rpg: ['characters', 'Character', 'NPC', 'interactions', 'dialogue', 'inventory', 'pickups', 'quests', 'triggers', 'hud', 'content', 'contentParts'],
  'open-world': ['openWorld', 'calendar', 'terrain', 'createTerrain', 'vegetation', 'sky', 'weather', 'water', 'fog', 'ambience', 'settings', 'debug'],
  photo: ['photo'],
  presets: ['presets'],
};

const PACK_ENV = { ...process.env, npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false' };

function dtsValueExports(file) {
  const program = ts.createProgram([file], {
    noEmit: true,
    skipLibCheck: true,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    types: [],
  });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(file);
  const mod = sf && checker.getSymbolAtLocation(sf);
  const names = new Set();
  if (mod) {
    for (const sym of checker.getExportsOfModule(mod)) {
      if (sym.declarations?.some(d => ts.isExportSpecifier(d) && (d.isTypeOnly || d.parent.parent.isTypeOnly))) continue;
      const real = sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
      if (real.flags & ts.SymbolFlags.Value) names.add(sym.name);
    }
  }
  const syntaxErrors = sf ? program.getSyntacticDiagnostics(sf).map(d => ts.flattenDiagnosticMessageText(d.messageText, ' ')) : ['missing file'];
  return { names, syntaxErrors };
}

function packFiles(dir) {
  const r = npm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: dir, env: PACK_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout || String(r.error)).slice(0, 300), files: new Set() };
  const parsed = JSON.parse(r.stdout);
  return { ok: true, error: '', files: new Set(parsed[0].files.map(f => f.path.replace(/\\/g, '/'))) };
}

function staticTransitiveGraph(entryAbs) {
  const visited = new Set();
  const queue = [entryAbs];
  while (queue.length) {
    const cur = queue.shift();
    if (visited.has(cur) || !existsSync(cur)) continue;
    visited.add(cur);
    const sf = ts.createSourceFile(cur, readFileSync(cur, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const specs = [];
    for (const st of sf.statements) {
      if ((ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
        specs.push(st.moduleSpecifier.text);
      }
    }
    for (const spec of specs) {
      if (!spec.startsWith('.')) continue;
      const base = join(dirname(cur), spec);
      const next = [base, base + '.js', join(base, 'index.js')].find(existsSync);
      if (next && !visited.has(next)) queue.push(next);
    }
  }
  return [...visited].map(f => relative(ENGINE, f).split(sep).join('/')).sort();
}

export async function run({ check }) {
  // ── 1. Thin kernel entry: threedog (index.js) and threedog/core (core-entry.js) ──
  const enginePkg = JSON.parse(readFileSync(join(ENGINE, 'package.json'), 'utf8'));
  const coreExport = enginePkg.exports?.['./core'];
  const internalExports = ['./internal/kits-rpg', './internal/kits-open-world', './internal/kits-photo', './internal/kits-presets'];
  check('packages/engine/package.json exposes ./core and ./internal/kits-* with types + default and ships core-entry.js, kits-*-internal.js & MIGRATING-4.0.md',
    coreExport?.default === './core-entry.js' && coreExport?.types === './types/core-entry.d.ts'
    && internalExports.every(k => enginePkg.exports?.[k]?.default && enginePkg.exports?.[k]?.types)
    && enginePkg.files.includes('core-entry.js') && enginePkg.files.includes('MIGRATING-4.0.md')
    && ['kits-rpg-internal.js', 'kits-open-world-internal.js', 'kits-photo-internal.js', 'kits-presets-internal.js'].every(f => enginePkg.files.includes(f)),
    JSON.stringify({ coreExport, internalExports: internalExports.map(k => enginePkg.exports?.[k]) }));

  const rootEntryPath = join(ENGINE, 'index.js');
  const rootDtsPath = join(ENGINE, 'index.d.ts');
  const coreEntryPath = join(ENGINE, 'core-entry.js');
  const coreDtsPath = join(ENGINE, 'types', 'core-entry.d.ts');
  let coreMod = null;
  let coreErr = '';
  try { coreMod = await import('threedog/core'); } catch (e) { coreErr = e.message; }
  check('import("threedog/core") resolves cleanly in Node', !!coreMod, coreErr);

  const rootMod = await import('threedog');
  if (coreMod) {
    const coreNames = Object.keys(coreMod).sort();
    const rootNames = Object.keys(rootMod).sort();
    const leakedCore = FORBIDDEN_CORE_EXPORTS.filter(n => n in coreMod);
    const leakedRoot = FORBIDDEN_CORE_EXPORTS.filter(n => n in rootMod);
    check('threedog and threedog/core both export zero L3 / kit symbols',
      leakedCore.length === 0 && leakedRoot.length === 0 && JSON.stringify(coreNames) === JSON.stringify(rootNames),
      JSON.stringify({ leakedCore, leakedRoot, coreCount: coreNames.length, rootCount: rootNames.length }));

    const mustHaveCore = [
      'createEngine', 'Engine', 'THREE', 'Animator', 'world', 'grids', 'colliders', 'rigid', 'nav', 'level',
      'particles', 'decals', 'swarm', 'gen', 'hlod', 'lightPool', 'music', 'net', 'fakeNetwork', 'webSocket',
      'followRig', 'firstPersonRig', 'fixedRig', 'topDownRig', 'shotRig', 'flow', 'timeline', 'ease',
      'readParams', 'pageParams', 'screenToGround', 'sampleGrid', 'compositeGround', 'PICTURE_SLOTS',
      'ao', 'applyEffects', 'autoExposure', 'bakeVertexAO', 'checkOptions', 'cloneMaterial', 'createWindow',
      'drawOnly', 'fadeScreen', 'formatClock', 'inRange', 'isDrawOnly', 'lightShaft', 'loft', 'materialPatches',
      'mergeColored', 'parseClock', 'pickTarget', 'skyRadianceColor', 'skyRadianceScale', 'switchTarget',
      'terrainMaterial', 'threePatches', 'toast', 'toggleOnKey', 'uiFocus',
    ];
    const missingCore = mustHaveCore.filter(n => !(n in coreMod));
    const unexpectedCore = rootNames.filter(n => !mustHaveCore.includes(n));
    check('threedog and threedog/core export exactly the listed L1 + L2 primitives',
      missingCore.length === 0 && unexpectedCore.length === 0, JSON.stringify({ missingCore, unexpectedCore }));
    const identityMismatch = coreNames.filter(n => coreMod[n] !== rootMod[n]);
    check('threedog/core re-exports the exact same L1/L2 bindings as threedog', identityMismatch.length === 0, identityMismatch.join(', '));

    const l3Prefixes = [
      'modules/gameplay/', 'modules/characters/', 'modules/triggers/', 'modules/hud/',
      'modules/settings/', 'modules/photo/', 'modules/content/', 'presets.js',
      'modules/terrain/', 'modules/vegetation/', 'modules/sky/', 'modules/calendar/',
      'modules/weather/', 'modules/water/', 'modules/fog/', 'modules/ambience/', 'modules/debug/',
      'kits-rpg-internal.js', 'kits-open-world-internal.js', 'kits-photo-internal.js', 'kits-presets-internal.js',
    ];
    const rootGraph = staticTransitiveGraph(rootEntryPath);
    const coreGraph = staticTransitiveGraph(coreEntryPath);
    const leakedGraphRoot = rootGraph.filter(f => l3Prefixes.some(p => f.startsWith(p)));
    const leakedGraphCore = coreGraph.filter(f => l3Prefixes.some(p => f.startsWith(p)));
    check('packages/engine/index.js and core-entry.js static transitive import graphs contain 0 L3 modules',
      leakedGraphRoot.length === 0 && leakedGraphCore.length === 0 && rootGraph.length > 10,
      JSON.stringify({ rootGraphSize: rootGraph.length, leakedGraphRoot, leakedGraphCore }));

    const rootSrc = readFileSync(rootEntryPath, 'utf8');
    const l2Contracts = ['collidersContract', 'flowContract', 'levelContract', 'navContract', 'particlesContract'];
    check('packages/engine/index.js registers L2 capability contracts',
      l2Contracts.every(c => rootSrc.includes(c)) && rootSrc.includes('CAP_CONTRACTS'),
      l2Contracts.filter(c => !rootSrc.includes(c)).join(', '));

    for (const [label, dtsPath] of [['packages/engine/index.d.ts', rootDtsPath], ['packages/engine/types/core-entry.d.ts', coreDtsPath]]) {
      if (existsSync(dtsPath)) {
        const { names: dtsNames, syntaxErrors } = dtsValueExports(dtsPath);
        const missingInDts = coreNames.filter(n => !dtsNames.has(n));
        const extraInDts = [...dtsNames].filter(n => !coreNames.includes(n));
        const leakedInDts = FORBIDDEN_CORE_EXPORTS.filter(n => dtsNames.has(n));
        check(`${label} matches index.js with zero L3 declarations`,
          syntaxErrors.length === 0 && missingInDts.length === 0 && extraInDts.length === 0 && leakedInDts.length === 0,
          JSON.stringify({ syntaxErrors, missingInDts, extraInDts, leakedInDts }));
      } else {
        check(`${label} exists`, false, 'missing file');
      }
    }
  }

  // ── 2. Independent workspace package @threedog/kits ──
  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const kitsDir = join(ROOT, 'packages', 'kits');
  check('packages/kits is registered in root workspaces and ADDONS_REL',
    rootPkg.workspaces.includes('packages/kits') && ADDONS_REL.includes('packages/kits'),
    JSON.stringify({ workspaces: rootPkg.workspaces, ADDONS_REL }));

  let kitsRoot = null;
  const subMods = {};
  const kitImportErrors = [];
  for (const [key, spec] of [
    ['root', '@threedog/kits'],
    ['rpg', '@threedog/kits/rpg'],
    ['open-world', '@threedog/kits/open-world'],
    ['photo', '@threedog/kits/photo'],
    ['presets', '@threedog/kits/presets'],
  ]) {
    try {
      const m = await import(spec);
      if (key === 'root') kitsRoot = m;
      else subMods[key] = m;
    } catch (e) {
      kitImportErrors.push(`${spec}: ${e.message}`);
    }
  }
  check('all 5 @threedog/kits entry points import cleanly offline', kitImportErrors.length === 0, kitImportErrors.join(' | '));

  if (kitsRoot && kitImportErrors.length === 0) {
    const catalog = kitsRoot.KIT_CATALOG;
    check('@threedog/kits exports declarative KIT_CATALOG covering rpg, open-world, photo and presets',
      !!catalog && Object.keys(EXPECTED_KIT_EXPORTS).every(k => catalog[k]?.entry === `@threedog/kits/${k}`),
      JSON.stringify(catalog ? Object.keys(catalog) : null));

    const exportMismatches = [];
    for (const [sub, expected] of Object.entries(EXPECTED_KIT_EXPORTS)) {
      const actual = Object.keys(subMods[sub]).sort();
      const want = [...expected].sort();
      if (JSON.stringify(actual) !== JSON.stringify(want)) exportMismatches.push(`${sub}: got [${actual}] want [${want}]`);
      if (JSON.stringify([...(catalog?.[sub]?.exports ?? [])].sort()) !== JSON.stringify(want)) {
        exportMismatches.push(`KIT_CATALOG.${sub}.exports mismatch`);
      }
      for (const sym of expected) {
        if (kitsRoot[sym] !== subMods[sub][sym]) exportMismatches.push(`root.${sym} !== ${sub}.${sym}`);
        if (sym in rootMod) exportMismatches.push(`threedog still exports L3 symbol ${sym}`);
      }
    }
    check('@threedog/kits subpaths and KIT_CATALOG match exact domain exports with zero L3 left on threedog root',
      exportMismatches.length === 0, exportMismatches.slice(0, 6).join(' | '));

    // Cross-check against metadata.generated.js: every L3 module is accounted for in KIT_CATALOG
    const catalogModules = new Set(Object.values(catalog ?? {}).flatMap(c => c.modules ?? []));
    const l3MetaModules = Object.entries(metadata.modules).filter(([, m]) => m.layer === 'L3').map(([id]) => id).sort();
    const missingL3 = l3MetaModules.filter(id => !catalogModules.has(id));
    const unknownCatalogMods = [...catalogModules].filter(id => !metadata.modules[id]);
    check('KIT_CATALOG modules align with metadata.generated.js and cover all L3 modules',
      missingL3.length === 0 && unknownCatalogMods.length === 0,
      JSON.stringify({ l3MetaModules, missingL3, unknownCatalogMods }));

    if (coreMod) {
      const coreSet = new Set(Object.keys(coreMod));
      const kitSet = new Set(Object.values(EXPECTED_KIT_EXPORTS).flat());
      const overlap = [...coreSet].filter(n => kitSet.has(n));
      const rootKitKeys = Object.keys(kitsRoot).filter(k => k !== 'KIT_CATALOG').sort();
      check('threedog L1/L2 and @threedog/kits L3 have disjoint exports and every kit is covered',
        overlap.length === 0 && JSON.stringify(rootKitKeys) === JSON.stringify([...kitSet].sort()),
        JSON.stringify({ overlap, coreSize: coreSet.size, kitSize: kitSet.size, rootKitCount: rootKitKeys.length }));
    }

    // R24 package boundary: zero relative ../engine/ imports anywhere in packages/kits/
    const kitFiles = readdirSync(kitsDir, { withFileTypes: true }).filter(e => e.isFile() && /\.(js|mjs|d\.ts)$/.test(e.name)).map(e => e.name);
    const badBoundary = kitFiles.filter(f => /\.\.\/engine\//.test(readFileSync(join(kitsDir, f), 'utf8')));
    check('R24: packages/kits/ uses package-name imports only (zero ../engine/ relative paths)',
      kitFiles.length >= 10 && badBoundary.length === 0,
      JSON.stringify({ count: kitFiles.length, badBoundary }));
  }

  // ── 3. Zero-L3 blank scaffold: threedog init --blank ──
  check('parseArgs supports --blank, npm_config_blank, and enforces mutual exclusion with --2d / --example',
    parseArgs(['g', '--blank'], {}).blank === true
    && parseArgs(['g'], { npm_config_blank: 'true' }).blank === true
    && !!parseArgs(['g', '--blank', '--2d'], {}).error
    && !!parseArgs(['g', '--blank', '--example', 'side2d'], {}).error,
    JSON.stringify({
      blank: parseArgs(['g', '--blank'], {}),
      env: parseArgs(['g'], { npm_config_blank: 'true' }),
      with2d: parseArgs(['g', '--blank', '--2d'], {}),
      withEx: parseArgs(['g', '--blank', '--example', 'side2d'], {}),
    }));

  const tmpBlank = mkdtempSync(join(tmpdir(), 'td-blank-a4-'));
  try {
    copyTemplates(tmpBlank, { name: 'blankcheck', blank: true });
    const files = readdirSync(tmpBlank, { withFileTypes: true, recursive: true })
      .filter(e => e.isFile())
      .map(e => relative(tmpBlank, join(e.parentPath, e.name)).split(sep).join('/'))
      .sort();
    const blankMain = readFileSync(join(tmpBlank, 'main.js'), 'utf8');
    const blankAgents = readFileSync(join(tmpBlank, 'AGENTS.md'), 'utf8');
    const blankPkg = JSON.parse(readFileSync(join(tmpBlank, 'package.json'), 'utf8'));
    const leftoverPlaceholders = files.filter(f => !f.endsWith('.png') && /__[A-Z_]+__/.test(readFileSync(join(tmpBlank, f), 'utf8')));

    check('init --blank skips picture/ and content/, fills all placeholders, and has no @threedog/kits dependency',
      !files.some(f => f.startsWith('picture/') || f.startsWith('content/') || f === 'assets.js')
      && leftoverPlaceholders.length === 0
      && !blankPkg.dependencies?.['@threedog/kits'],
      JSON.stringify({ pic: files.filter(f => f.startsWith('picture/')), leftoverPlaceholders, deps: blankPkg.dependencies }));

    const blankCode = blankMain.replace(/^\/\/.*$/gm, '');
    check('init --blank main.js imports only threedog/core and uses renderProfile: unlit-flat',
      /from 'threedog\/core'/.test(blankCode)
      && !/from 'threedog'/.test(blankCode)
      && !/@threedog\/kits/.test(blankMain)
      && /renderProfile:\s*'unlit-flat'/.test(blankCode)
      && /fixedRig\(/.test(blankCode),
      blankMain.slice(0, 300));

    const l3AnchorLeak = ['inventory', 'quests', 'dialogue', 'openWorld', 'picture/index.js'].filter(w => blankAgents.includes(w));
    check('init --blank only writes one concise L1+L2 guide',
      !existsSync(join(tmpBlank, 'CLAUDE.md')) && Buffer.byteLength(blankAgents) < 4096 && l3AnchorLeak.length === 0,
      JSON.stringify({ bytes: Buffer.byteLength(blankAgents), l3AnchorLeak }));
  } finally {
    rmSync(tmpBlank, { recursive: true, force: true });
  }

  // Standalone CLI `threedog init <tmp> --blank` regression: must pick templates/blank/package.json (zero @threedog/kits) and emit only AGENTS.md
  const tmpStandalone = mkdtempSync(join(tmpdir(), 'td-blank-cli-'));
  const tmpBlankOut = join(tmpStandalone, 'my-blank-game');
  try {
    const bin = join(TOOLS, 'bin', 'threedog.mjs');
    const initRun = spawnSync(process.execPath, [bin, 'init', tmpBlankOut, '--blank'], {
      cwd: tmpStandalone,
      env: { ...process.env, THREEDOG_HOME: join(tmpStandalone, 'home') },
      encoding: 'utf8',
    });
    const cliPkg = existsSync(join(tmpBlankOut, 'package.json')) ? JSON.parse(readFileSync(join(tmpBlankOut, 'package.json'), 'utf8')) : null;
    const cliAgents = existsSync(join(tmpBlankOut, 'AGENTS.md')) ? readFileSync(join(tmpBlankOut, 'AGENTS.md'), 'utf8') : '';
    check('standalone CLI threedog init --blank excludes @threedog/kits and writes one guide',
      initRun.status === 0 && !!cliPkg && !cliPkg.dependencies?.['@threedog/kits'] && !!cliAgents && !existsSync(join(tmpBlankOut, 'CLAUDE.md')),
      JSON.stringify({ status: initRun.status, deps: cliPkg?.dependencies, out: (initRun.stdout + initRun.stderr).slice(0, 240) }));
  } finally {
    rmSync(tmpStandalone, { recursive: true, force: true });
  }

  // Real monorepo check on a temporary --blank workspace game (cleaned up in finally)
  const gamesDir = join(ROOT, 'games');
  const hadGames = existsSync(gamesDir);
  const blankGameDir = join(gamesDir, 'zz-blank-a4');
  try {
    rmSync(blankGameDir, { recursive: true, force: true });
    copyTemplates(blankGameDir, { name: 'zz-blank-a4', blank: true });
    const pkgPath = join(blankGameDir, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    for (const k of Object.keys(pkg.dependencies ?? {})) if (k === 'threedog' || k.startsWith('@threedog/')) pkg.dependencies[k] = '*';
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
    const bin = join(TOOLS, 'bin', 'threedog.mjs');
    const mapRun = spawnSync(process.execPath, [bin, 'map', '-w', 'games/zz-blank-a4'], { cwd: ROOT, encoding: 'utf8' });
    const chkRun = spawnSync(process.execPath, [bin, 'check', '-w', 'games/zz-blank-a4'], { cwd: ROOT, encoding: 'utf8' });
    check('init --blank workspace passes threedog map and threedog check with 0 errors',
      mapRun.status === 0 && chkRun.status === 0,
      `map=${mapRun.status} check=${chkRun.status}\n${(chkRun.stdout + chkRun.stderr).slice(0, 400)}`);
  } finally {
    rmSync(blankGameDir, { recursive: true, force: true });
    leaveGames(hadGames);
  }

  // ── 4. MIGRATING-4.0.md + AST migration script migrate-4.0.mjs ──
  const migDocPath = join(ENGINE, 'MIGRATING-4.0.md');
  const migDoc = existsSync(migDocPath) ? readFileSync(migDocPath, 'utf8') : '';
  const migNeed = ['threedog/core', '@threedog/kits/rpg', '@threedog/kits/open-world', '@threedog/kits/photo', '@threedog/kits/presets', '--blank', 'migrate-4.0.mjs', 'renderProfile', 'addTrail', 'addDsp', 'Animator', 'A5'];
  const migMissing = migNeed.filter(w => !migDoc.includes(w));
  check('packages/engine/MIGRATING-4.0.md covers 4.0 split, --blank, migrate-4.0.mjs, 3.3 L2 primitives and A5 roadmap',
    migDoc.length > 500 && migMissing.length === 0,
    `len=${migDoc.length}, missing: ${migMissing.join(', ')}`);

  const migScriptPath = join(TOOLS, 'migrate-4.0.mjs');
  let migMod = null;
  let migErr = '';
  try { migMod = await import(pathToFileURL(migScriptPath).href); } catch (e) { migErr = e.message; }
  check('packages/tools/migrate-4.0.mjs loads and exports classifyEngineSymbol, transformSource, migrateDir',
    !!migMod && typeof migMod.classifyEngineSymbol === 'function' && typeof migMod.transformSource === 'function' && typeof migMod.migrateDir === 'function',
    migErr);

  if (migMod) {
    const classBad = [];
    for (const [sub, syms] of Object.entries(EXPECTED_KIT_EXPORTS)) {
      for (const s of syms) {
        const got = migMod.classifyEngineSymbol(s);
        if (got !== `@threedog/kits/${sub}`) classBad.push(`${s} -> ${got}`);
      }
    }
    for (const s of ['createEngine', 'Engine', 'THREE', 'world', 'grids', 'colliders', 'rigid', 'followRig', 'flow', 'timeline', 'particles']) {
      const got = migMod.classifyEngineSymbol(s);
      if (got !== 'threedog/core') classBad.push(`${s} -> ${got}`);
    }
    check('classifyEngineSymbol maps every kit and core symbol accurately', classBad.length === 0, classBad.slice(0, 6).join(', '));

    const sample = [
      '// leading comment',
      "import { createEngine, world, inventory, Character as Char, openWorld, photo, presets } from 'threedog';",
      "import { bloom } from '@threedog/post-effects';",
      "import type { Engine, Inventory } from 'threedog';",
      'const x = createEngine({});',
      '',
    ].join('\n');
    const r1 = migMod.transformSource(sample, 'sample.ts');
    const r2 = migMod.transformSource(r1.code, 'sample.ts');
    check('transformSource splits mixed threedog imports accurately and is idempotent',
      r1.changed === true
      && r1.code.includes("import { createEngine, world } from 'threedog/core';")
      && r1.code.includes("import { inventory, Character as Char } from '@threedog/kits/rpg';")
      && r1.code.includes("import { openWorld } from '@threedog/kits/open-world';")
      && r1.code.includes("import { photo } from '@threedog/kits/photo';")
      && r1.code.includes("import { presets } from '@threedog/kits/presets';")
      && r1.code.includes("import { bloom } from '@threedog/post-effects';")
      && r1.code.includes('// leading comment')
      && r2.changed === false && r2.code === r1.code,
      r1.code);

    const tmpMig = mkdtempSync(join(tmpdir(), 'td-mig-a4-'));
    try {
      mkdirSync(join(tmpMig, 'src'), { recursive: true });
      const fileA = join(tmpMig, 'src', 'main.js');
      writeFileSync(fileA, "import { createEngine, inventory, openWorld } from 'threedog';\nexport const ok = [createEngine, inventory, openWorld];\n");
      const chk1 = spawnSync(process.execPath, [migScriptPath, '--check', tmpMig], { cwd: ROOT, encoding: 'utf8' });
      const stillOriginal = readFileSync(fileA, 'utf8').includes("from 'threedog'");
      const wr = spawnSync(process.execPath, [migScriptPath, '--write', tmpMig], { cwd: ROOT, encoding: 'utf8' });
      const migratedText = readFileSync(fileA, 'utf8');
      const chk2 = spawnSync(process.execPath, [migScriptPath, '--check', tmpMig], { cwd: ROOT, encoding: 'utf8' });
      check('migrate-4.0.mjs CLI --check fails dry-run, --write rewrites cleanly, second --check exits 0',
        chk1.status === 1 && stillOriginal && wr.status === 0
        && migratedText.includes("from 'threedog/core'")
        && migratedText.includes("from '@threedog/kits/rpg'")
        && migratedText.includes("from '@threedog/kits/open-world'")
        && chk2.status === 0,
        JSON.stringify({ chk1: chk1.status, stillOriginal, wr: wr.status, chk2: chk2.status, out: (wr.stdout + wr.stderr).slice(0, 200) }));
    } finally {
      rmSync(tmpMig, { recursive: true, force: true });
    }
  }

  // ── 5. npm pack --dry-run hygiene ──
  if (existsSync(join(kitsDir, 'package.json'))) {
    const pk = packFiles(kitsDir);
    const mustShip = ['package.json', 'index.js', 'index.d.ts', 'rpg.js', 'rpg.d.ts', 'open-world.js', 'open-world.d.ts', 'photo.js', 'photo.d.ts', 'presets.js', 'presets.d.ts', 'catalog.js'];
    const missingShip = mustShip.filter(f => !pk.files.has(f));
    const dirty = [...pk.files].filter(f => {
      const txt = readFileSync(join(kitsDir, f), 'utf8');
      return /[A-Za-z]:\\Users\\|\/Users\/|\/home\/|\bSculta\b|\.\.\/engine\//i.test(txt);
    });
    check('packages/kits npm pack --dry-run ships all entry files cleanly with zero private paths or Sculta leaks',
      pk.ok && missingShip.length === 0 && dirty.length === 0,
      JSON.stringify({ ok: pk.ok, err: pk.error, missingShip, dirty }));
  } else {
    check('packages/kits/package.json exists for npm pack --dry-run', false, 'missing packages/kits/package.json');
  }

  const pe = packFiles(ENGINE);
  const mustEngine = [
    'core-entry.js', 'types/core-entry.d.ts', 'MIGRATING-4.0.md',
    'kits-rpg-internal.js', 'kits-open-world-internal.js', 'kits-photo-internal.js', 'kits-presets-internal.js',
    'types/kits-rpg-internal.d.ts', 'types/kits-open-world-internal.d.ts', 'types/kits-photo-internal.d.ts', 'types/kits-presets-internal.d.ts',
  ];
  const missingEngine = mustEngine.filter(f => !pe.files.has(f));
  check('packages/engine npm pack --dry-run includes core-entry, internal kit subpaths, types and MIGRATING-4.0.md',
    pe.ok && missingEngine.length === 0,
    JSON.stringify({ ok: pe.ok, err: pe.error, missingEngine }));
}
