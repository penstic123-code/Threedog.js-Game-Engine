// Rules of one shape: "this spelling may appear only in these files". Each table entry below is one rule with its own id (R14, R17, R19, R20, R21, R26, R39, R41, R66,
// R68; `check --rule R19` runs just that entry), its own files, and its own why / how-to-fix text. A new "only X may write Y" rule is one more entry here, not a new file.
// An entry is { id, title, files(), allow?, skip?, code?, line | file, note? }:
//   files()  the repo-relative files it reads (a path in `allow`, a [regex, reason][] list, is never read: each reason is written beside the regex)
//   skip     a line matching it is not looked at (comment lines; the rest of a comment on a code line is stripped by `code`)
//   code     true: `line` gets the line with strings and comments stripped (codeOnly), false: the raw line
//   line     (text, raw, file, n) => [{ level?, msg, fix }]: findings on one line (level defaults to error)
//   file     (src, file) => [{ line, msg, fix }]: findings on a whole file (an entry that needs a match across lines uses this instead of `line`)
// Known limit shared by the line entries: a spelling reached through another name (const L = THREE.GLTFLoader) is not seen.
import { engineFiles, walk, lines, read, codeOnly, lineTag, reE, isEngineCode, P, E } from './_lib.mjs';

const COMMENT_LINE = /^\s*(\/\/|\*)/, DOC_LINE = /^\s*\*/, BLOCK_OR_COMMENT_LINE = /^\s*(\*|\/\*|\/\/)/;
const M = P.MODULES_REL;

/** Engine source for the worker / path / loader rules: index.js, vite.config.js, the engine code folders, the add-on packages and the examples (not tests / docs / public) */
export const engineSource = (exts = ['.js']) => [
  P.INDEX_JS_REL, `${P.ENGINE_REL}/vite.config.js`,
  ...[...P.ENGINE_CODE_DIRS_REL, ...P.ADDONS_REL, P.EXAMPLES_REL].flatMap(d => walk(d, exts)),
].filter(f => exts.some(e => f.endsWith(e)));
const allowedBy = (allow, f) => allow.some(([r]) => r.test(f));
const engineCodeAndAddons = () => [P.INDEX_JS_REL, ...[...P.ENGINE_CODE_DIRS_REL, ...P.ADDONS_REL].flatMap(d => walk(d, ['.js', '.mjs']))];

// ---- R14 ----
// A `new THREE.Mesh*Material` elsewhere in engine code would skip neutralMaterial: not marked engine-made and not neutral gray, a colored default the game never chose.
// A line that mentions debug is a warning (a dev-only helper may need a plain material; confirm it). Games, examples and their picture/ folders are plain three.js: not scanned.
const DIRECT = /new (?:THREE\.)?Mesh(Lambert|Phong|Standard|Physical|Toon|Basic)(?:Node)?Material\b/;
// [path regex, reason]
const R14_ALLOW = [
  [reE('render\\/neutral\\.js$'), 'neutralMaterial is the one allowed place: every other engine file calls it'],
  [reE('render\\/occlusion\\.js$'),'its boxes write neither color nor depth: no picture to keep neutral, and a lit material would cost for nothing'],
  [reE('modules\\/debug\\/'), 'the debug panel is a dev tool, never part of a game\'s picture'],
  [reE('core\\/inspect\\/debugView\\.js$'), 'debug view overlay (normals / overdraw / wireframe) is a dev tool, never part of a game\'s picture'],
  [reE('core\\/inspect\\/InspectGi\\.js$'), 'inspect gi draws clay frames for a dev tool reading, never part of a game\'s picture'],
  [reE('render\\/probes\\.js$'), 'probe debug spheres are a dev-only visualiser, never part of a game\'s picture'],
  [reE('render\\/reflectionProbes\\.js$'), 'reflection probe debug spheres are a dev-only visualiser, never part of a game\'s picture'],
  [reE('render\\/fx\\/lightShaft\\.tsl\\.js$'), 'TSL additive light-shaft shader material driven by colorNode (WebGPU equivalent of ShaderMaterial)'],
  [reE('render\\/fx\\/sky\\.tsl\\.js$'), 'TSL sky dome shader material driven by colorNode (WebGPU equivalent of ShaderMaterial)'],
  [reE('render\\/impostor\\.tsl\\.js$'), 'TSL impostor normal-bake shader material driven by colorNode (WebGPU equivalent of ShaderMaterial)'],
];

// ---- R39 ----
// When no game code sets a color the engine draws in gray, so an unstyled game looks unfinished rather than styled by accident; real colors belong in the game.
// A 0xRRGGBB literal whose channels differ by more than 0x30 is a warning; `// R39: <reason>` on the line confirms a color that has to be one (a debug overlay, a data value).
const R39_ALLOW = [[reE('modules\\/debug\\/'), 'the debug panel is a dev tool']];
const isGrey = hex => { const r = (hex >> 16) & 255, g = (hex >> 8) & 255, b = hex & 255; return Math.max(r, g, b) - Math.min(r, g, b) <= 0x30; };

// ---- R17 ----
// Interactions, trigger zones, markers and ops measure from engine.control.position(). A module that reads engine.players.local.character on its own breaks as soon as a player takes a
// vehicle or another body (player.possess), and each module would grow its own fallback. Code that means the player's own body ends the line with // player-body.
const WHO_ACTS = /character\?\.position\s*\?\?[^;]*focus|me\s*\?\s*me\.position\s*:\s*[\w.]*focus/;

// ---- R19 ----
// Workers outside the pool bypass threads: false, the main-thread fallback and the commits rule (results that change gameplay take effect on a fixed tick), so threads on / off
// would no longer give identical results. A Worker is accepted only as `create: () => new Worker(` on one line (the lane factory); a Worker built in a helper and returned to
// create is flagged (inline it). A line naming BroadcastChannel is exempt: cross-tab notes (core/saves/Saves.js) carry no work. A postMessage through another name is not seen.
const POOL = new Set([`${P.CORE_REL}/threads/Threads.js`, `${P.CORE_REL}/threads/threadServe.js`]);

// ---- R20 ----
// Two A* / Recast copies drift apart, and the threads 0 / threads 2 bit-identical guarantee holds only for the one shared core. Matched on the whole file text (comments included), reported at the first matching line; an astar import written
// with another relative path is not seen.
const R20_CHECKS = [
  { re: /\.(computePath|findStraightPath)\(/, ok: f => f === `${M}/nav/navPath.js`, msg: 'Recast path search outside modules/nav/navPath.js', fix: 'query the navmesh through engine.characters.findPath' },
  { re: /from '\.\/astar\.js'/, ok: f => [`${M}/characters/pathCoarse.js`, `${M}/characters/pathJob.js`].includes(f), msg: 'imports astar.js', fix: 'use engine.characters.findPath' },
  { re: /Math\.abs\([^\n)]*\by\b[^\n)]*\)\s*[<>]=?[^\n;]*\b(height|body|level)\b/, ok: f => !/modules\/(characters|nav|collision)\//.test(f), msg: 'a height tolerance of its own', fix: 'ask sameFloor (core/scene/floor.js): one floor must mean the same to every system' },
];

// ---- R21 ----
// Loads that skip assets._fetch are not recorded as tasks, so engine.loading (loading screen, describe "waiting for ...") cannot see them, and the asset has no manifest name a
// style or a model() call can use. Allowed: assetLoad.js (the one download / decode entry), Assets.js (only creates the loader instances), Baked.js (its parseAsync is
// GLTFExporter: export, not load), browserHost.js (host.fonts.make is the browser half of assetLoad.js's loadFont; assets still decide when it loads), and
// characters-ext/vrm.js (optional VRM format add-on loader kept outside threedog/core so @pixiv/three-vrm never enters core). Game code is not scanned.
const R21_ALLOWED = new Set([
  ...['assetLoad.js', 'Assets.js', 'Baked.js'].map(f => `${P.CORE_REL}/assets/${f}`),
  `${P.CORE_REL}/engine/browserHost.js`,
  `${P.rel(P.addonDir('characters-ext'))}/vrm.js`,
]);
const ENGINE_BYPASS = /new (GLTFLoader|TextureLoader|KTX2Loader|DRACOLoader|FBXLoader|OBJLoader|ImageBitmapLoader|FontFace)\b|\.(loadAsync|parseAsync)\(|document\.fonts\.add\(/;

// ---- R26 ----
// Engine code goes through patchMaterial so patches have names, cache keys and composition checks; a second EffectComposer renders a chain the engine does not know about (MSAA,
// slots, resize, dispose). Owners: render/patches.js and its NodeMaterial side render/fx/patchNodes.tsl.js (which extends three's node-graph key with the patches' own).
// Also a warning in engine code: `<material>.clone()` on a line without copyPatches (a clone starts without the source's patches, so a pack's wind or custom patch would drop).
// A game's own onBeforeCompile / EffectComposer is plain three.js and fine; `m['onBeforeCompile'] = f` or a composer built through an alias is not seen; tests and tools are not scanned.
const R26_OWNERS = new Set([E('render/patches.js'), E('render/fx/patchNodes.tsl.js')]);
const CLONE = /[mM]aterials?\w*(\[\w+\])?\.clone\(\)/;
const R26_CHECKS = [
  { re: /\.onBeforeCompile\s*=(?!=)/, what: 'assigns onBeforeCompile directly',
    fix: "use applyEffects(material, { patches: [{ name, glsl: { vertex|fragment: { anchor: code } } }] }) (render/patches.js); it stacks with the material's own onBeforeCompile and the engine's effects" },   // why: it replaces every engine patch on that material (wind, clouds, season, a pack's own) and their shadow pass
  { re: /\.customProgramCacheKey\s*=(?!=)/, what: 'assigns customProgramCacheKey directly', fix: 'give the patch a cacheKey instead: applyEffects(material, { patches: [{ name, cacheKey, glsl }] })' },   // why: it replaces the program key the engine patches build, so differently patched materials can share one program
  { re: /\bnew\s+EffectComposer\s*\(/, what: 'builds its own EffectComposer', fix: "add a named effect instead: engine.gfx.post.add({ name, slot: 'scene' | 'hdr' | 'ldr' | 'final', node: (input, ctx) => node }) (recipe 21 Post effect chain)" },   // why: the engine renders through the engine.gfx.post slots
];

// ---- R41 ----
// speed / runSpeed / gravityScale / jumpSpeed on a character are the game's base values: player.speed = 6 is always fine in a game. An engine module that changes them (stamina, a
// status effect, mud) adds a modifier instead, engine.mod('move.speed', { owner, id, mul }), so effects from several systems end in any order and the game's own write is never undone.
// Matched on code (=, +=, -=, *=, /=) on anything but `this` (an object's own field, set by its own class). Object.assign(c, { speed }) and destructured writes are not seen; a receiver
// that is not a character (vehicle.speed) is flagged too and goes in the entry's allowlist (R41_ALLOW) as [file relative to modules, receiver.field, reason].
const R41_ALLOW = [];
const BASE_WRITE = /([\w$.\]\)]+)\.(speed|runSpeed|gravityScale|jumpSpeed)\s*(?:[-+*/])?=(?!=)/g;
/** The base-field writes on one source line: [{ receiver, field, text }] (comments, strings and this.<field> left out) */
export const baseWrites = raw => /^\s*\*/.test(raw) ? [] : [...codeOnly(raw).matchAll(BASE_WRITE)].filter(m => m[1] !== 'this').map(m => ({ receiver: m[1], field: m[2], text: m[0].trim() }));

// ---- R66 ----
// A rig, a menu or a cutscene asks for the lens through setFov (the base view) or holdFov (what a holder shows); three writers of camera.fov, each remembering a value of its own to put
// back, once lost a slider moved during a shot and ended overlapping shots half way. The hold's record only works if nothing goes around it. Matched on code under core, modules, render
// and ui: a write of .fov on anything but `this` (a rig's own option field). Object.assign(camera, { fov }) is not seen. A game's own fov is its right.
const FOV_WRITE = /([\w$.\]\)]+)\.fov\s*(?:[-+*/])?=(?!=)/g;
const FOV_OWNER = `${P.CORE_REL}/scene/view.js`;

// ---- R68 ----
// A private name called from a tool has no type and no test near it, so a rename in core broke the tool silently; core/inspect/toolDoor.js is the one list of what tools may do there.
// Scanned: packages/tools minus its tests, rules and contract.mjs (a stand-in engine builds these names, it does not reach them). Matched: `e | E | eng | engine` . _name and the debug
// view's userData._dbgOf mark; an engine held in a local of another name is not followed.
const TOOL_REACH = /\b(?:e|E|eng|engine)\??\.(_(?!tools\b)[a-zA-Z]\w*)|userData\??\.(_dbgOf)\b/g;
/** The private names a line of tool code reaches for @param {string} line */
export const reaches = line => [...codeOnly(line).matchAll(TOOL_REACH)].map(m => m[1] ?? m[2]);
const toolFiles = () => walk(P.TOOLS_REL, ['.js', '.mjs']).filter(f => !/\/(tests|rules)\/|\/contract\.mjs$/.test(f));

/** @type {{ id: string, title: string, files: () => string[], allow?: any[], skip?: RegExp, code?: boolean, line?: Function, file?: Function, note?: (files: string[]) => string }[]} */
export const LINE_RULES = [
  { id: 'R14', title: 'No material made directly in engine code (use neutralMaterial)', files: () => engineFiles().filter(f => !allowedBy(R14_ALLOW, f)), skip: BLOCK_OR_COMMENT_LINE, code: true,
    line: (code, raw) => !DIRECT.test(code) ? [] : /debug|Debug/.test(raw)
      ? [{ level: 'warn', msg: 'creates a material directly (debug use, please confirm)', fix: 'if it is debug-only, keep it; otherwise use neutralMaterial(what, params) from render/neutral.js' }]
      : [{ msg: 'creates a material directly', fix: 'use neutralMaterial(what, params) from render/neutral.js, exposed as engine.<module>.material' }] },
  { id: 'R17', title: 'Modules read the acting character through engine.control.position()', files: () => engineFiles().filter(f => reE('modules\\/').test(f)), code: true,
    line: (code, raw, f, n) => !WHO_ACTS.test(code) || lineTag(f, n, ['player-body']) ? [] : [{ level: 'warn', msg: `reads the player directly as "who acts": ${raw.trim().slice(0, 80)}`,
      fix: "use engine.control.position() (follows the local player's body); if it really is the player's own body, end the line with // player-body" }] },
  { id: 'R19', title: 'Workers only through engine.threads', files: engineSource, skip: COMMENT_LINE,
    line: (l, _raw, f) => [
      ...(/new Worker\(/.test(l) && !/create: \(\) => new Worker\(/.test(l) ? [{ msg: 'new Worker outside an engine.threads lane', fix: 'create workers only in engine.threads.lane({ create: () => new Worker(...), local }) or use world.define(kind, { simulate: { worker: true } })' }] : []),
      ...(/\.postMessage\(/.test(l) && !POOL.has(f) && !/BroadcastChannel/.test(l) ? [{ msg: 'postMessage outside core/threads/Threads.js', fix: 'send work through a lane (lane.run); only the pool talks to workers directly' }] : []),
    ] },
  { id: 'R20', title: 'One pathfinding core', files: engineSource,
    file: (src, f) => R20_CHECKS.flatMap(c => {
      const m = !c.ok(f) && c.re.exec(src);
      return m ? [{ line: src.slice(0, m.index).split('\n').length, msg: c.msg, fix: c.fix }] : [];
    }) },
  { id: 'R21', title: 'Asset loading through engine.assets', files: () => engineSource(['.js', '.mjs']).filter(f => !R21_ALLOWED.has(f)), skip: COMMENT_LINE,
    line: l => !ENGINE_BYPASS.test(l) ? [] : [{ msg: `loads an asset around engine.assets: ${l.trim().slice(0, 80)}`,
      fix: 'load through engine.assets (model / texture / font / manifest) so engine.loading sees it; a font goes in manifest({ fonts }) and style.ui.fonts names it; new formats go in core/assets/assetLoad.js' }] },
  { id: 'R26', title: 'Shader code goes through applyEffects, post-processing through engine.gfx.post', files: () => engineCodeAndAddons().filter(f => !R26_OWNERS.has(f)), code: true,
    line: (code, raw, f) => [
      ...R26_CHECKS.filter(c => c.re.test(code)).map(c => ({ msg: `${c.what}: ${raw.trim().slice(0, 80)}`, fix: c.fix })),
      ...(isEngineCode(f) && CLONE.test(code) && !/copyPatches\(/.test(code) ? [{ level: 'warn', msg: `clones a material without its shader patches: ${raw.trim().slice(0, 80)}`,
        fix: 'wrap it: copyPatches(src, src.clone()) (render/patches.js), so wind, clouds and pack patches stay on the clone' }] : []),
    ] },
  { id: 'R39', title: 'Engine fallback colors are neutral gray (real colors belong in the game)', files: () => engineFiles().filter(f => !allowedBy(R39_ALLOW, f)), skip: BLOCK_OR_COMMENT_LINE, code: true,
    line: (code, raw) => /\/\/\s*R39:/.test(raw) ? [] : [...code.matchAll(/0x([0-9a-fA-F]{6})\b/g)].filter(m => !isGrey(parseInt(m[1], 16))).map(m => ({ level: 'warn', msg: `non-gray fallback color 0x${m[1]}`,
      fix: 'make the fallback gray and let the game set the color (a module option); if the color is meant (a debug overlay, data), add `// R39: <reason>` on the line' })) },
  { id: 'R41', title: 'Engine modules change move stats through engine.mod, never the base fields', files: () => walk(M), note: () => `allowlist: ${R41_ALLOW.length}`,
    line: (_code, raw, f) => baseWrites(raw).filter(w => !R41_ALLOW.some(([file, what]) => file === f.slice(M.length + 1) && what === `${w.receiver}.${w.field}`)).map(w => ({ msg: `an engine module writes the base ${w.field} (${w.text})`,
      fix: `add a modifier instead: engine.mod('move.${w.field}', { owner: '<module>', id, mul | add | set }) (the base belongs to the game); not a character? add [file, receiver.field, reason] to ALLOW in R41` })) },
  { id: 'R66', title: 'camera.fov is written only by core/scene/view.js', files: () => P.ENGINE_CODE_DIRS_REL.flatMap(d => walk(d)).filter(f => f !== FOV_OWNER), skip: DOC_LINE, code: true,
    line: code => [...code.matchAll(FOV_WRITE)].filter(m => m[1] !== 'this').map(m => ({ msg: `a write of the lens outside core/scene/view.js (${m[0].trim()})`,
      fix: 'setFov(engine, v) for the base view, holdFov(engine, v) for what a holder of the camera shows (core/scene/view.js)' })) },
  { id: 'R68', title: 'Tools reach engine internals only through engine._tools', files: toolFiles, note: files => `${files.length} tool files`,
    line: (_code, raw) => reaches(raw).map(name => ({ msg: `a tool reaches the engine's private ${name}`, fix: 'go through engine._tools; when it has no word for this, add one in core/inspect/toolDoor.js' })) },
];

/** Run one table entry: its findings as rule results ({ level, file, line, msg, fix }) */
function runEntry(r) {
  const out = [], files = r.files();
  for (const f of files) {
    if (r.file) {
      let src; try { src = read(f); } catch { continue; }   // vite.config.js may be absent
      for (const x of r.file(src, f)) out.push({ level: 'error', file: f, ...x });
      continue;
    }
    let L; try { L = lines(f); } catch { continue; }
    L.forEach((raw, i) => {
      if (r.skip?.test(raw)) return;
      for (const x of r.line(r.code ? codeOnly(raw) : raw, raw, f, i + 1)) out.push({ level: 'error', file: f, line: i + 1, ...x });
    });
  }
  if (r.note) out.note = r.note(files);
  return out;
}

/** The entries as rule objects ({ id, title, run }) that rules/index.mjs runs one by one */
export default LINE_RULES.map(r => ({ id: r.id, title: r.title, run: () => runEntry(r) }));
