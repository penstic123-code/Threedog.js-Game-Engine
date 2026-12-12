// R25 module boundaries → error. One gate, read from the syntax tree of every file (tools/layers.mjs), one allowlist (below, each entry with its reason). It fails:
//   1. a private member (`x._name`) read in another layer than the one that declares it, through any receiver or alias (a module reaching e._x, e.world._x, w._x)
//   2. a member one module reads on another that no public page, contract or @internal states
//   3. a module importing another module's file (any form: relative path, ../../modules/x, dynamic import())
//   4. core, render or ui importing a module, reading e.<module>, calling engine.has('<module>') / modules.get('<module>'), or holding 'module.<name>' in I18n.js
// Why one gate: `_x` members and another module's files are internal and carry no type; a rename breaks the reader silently. Core must load without any module,
// because `?.` turns a broken access into "absent". Modules talk through the public engine.<module> API and events.
// Limits: a private name declared by the reader's own layer too counts as own (a reach between two same-named privates is missed); a private nobody declares
// (three.js, Rapier, browser) is not this rule's business. R50 covers calls on contract-backed modules.
// layers.mjs scans the engine source when it loads, so it is imported only when this engine-only rule runs (every rule file is loaded in a game folder too)

// Private reads across layers left on purpose: 'reader layer|member' -> why. The list only shrinks: a new one means reaching into another layer, give it a public member instead
const KNOWN_PRIVATE = {
  'tools|_tools': 'the official door of the tools (engine._tools)',
  'render|_animation': 'the renderer steps the animation a character owns',
  'modules/*|_poses': 'engine._poses (core/scene/stepPoses.js): the things the engine itself moves on the fixed step sign in to be drawn between steps; no public name for what only characters, rigid and the camera rig use',
  'modules/*|_commits': 'engine._commits (core/ops/commits.js): the queue background results land in at a fixed step; a module without a ctx at hand (a worker reply, a level load) enqueues through it, a game uses ctx.commits',
  'modules/calendar|_modules': 'engine._modules (core/engine/modules.js): calendar reads which modules are installed to place its own hooks, no public name since a game asks engine.dev.moduleOrder',
  'modules/debug|_frameMs': 'the panel shows the budget median frame time twice a second; engine.dev.inspect.perf() walks the materials and is too heavy for that',
  'modules/ambience|_fade': 'skips the per-frame option parse',
  'modules/ambience|_stop': 'skips the per-frame option parse',
  'modules/characters|_hook': 'the hook slot a character installs on its own model',
  'render|_textures': "three's own renderer._textures (its texture store), read only in render/threeCompat.js drawnShadowMap, the one file for three's internals; not decals' member of the same name",
};
// [importing module, target path prefix, why]: only worker-safe files that the owning module itself says it shares with a worker (the module's public entry
// imports core/base/math.js and with it three.js, which a worker must not load)
const IMPORT_ALLOW = [
  ['characters', 'camera/FollowRig.js', 'followRig is a plain factory function, not a module: a vehicle that declares a camera adds a follow camera of its own through engine.cameras.add'],
  ['rigid', 'camera/FollowRig.js', 'followRig is a plain factory function, not a module: a ragdoll adds a follow camera of its own through engine.cameras.add'],
  ['characters', 'collision/grid.js', 'the path worker (characters/pathJob.js) rebuilds the collider grid with the same code collision uses, and the main thread (Character.js, NPC.js, index.js, pathAsync.js, movers/rapier.js) takes passesOf / passesThrough from there too'],
  ['nav', 'collision/grid.js', 'collider layers: the navmesh cut for a layer list skips the colliders walking and A* skip, through the same passesOf / passesThrough'],
  ['rigid', 'collision/grid.js', 'queries through engine.colliders skip colliders whose layer the asker passes: the Rapier half reads the same passesThrough the grid half does (rigidQueries.js)'],
  ['characters', 'nav/tileBuild.js', 'the path worker cuts terrain tiles and mirrors them with the code nav uses for its own mesh (tileBuild.js says so)'],
  ['characters', 'nav/bodyClass.js', 'the coarse path layer and the terrain tiles round a body to the same radius classes (bodyClass.js says so): one ladder, not a copy in each module'],
  ['gen', 'terrain/terrainGen.js', 'a generator that reads the ground runs in the gen worker: genJob.js rebuilds it with createTerrain(cfg), the code the chunk workers run (terrainGen.js says it is shared with workers), from the config engine.terrain.genInput hands out'],
  ['characters', 'nav/navPath.js', 'the path worker runs the one navmesh search on its imported copy of the mesh (navPath.js says so)'],
];
// [core / render / ui file, module, why]; core files keep their bare name, render/ and ui/ files are 'render/x.js'
const CORE_ALLOW = [
  ['thingExplain.js', 'content', 'explain reads the template definition (collide, interact) of a content template instance'],
  ['skip.js', 'calendar', 'engine.time.skip({ to: "06:00" }) reads the calendar clock it skips to and its next clock mark (only the fields of modules/calendar/contract.js)'],
  ['cameras.js', 'characters', 'a platform moves its rider before any camera reads the rider position: the service asks characters.carryRiders once a frame, ahead of the live rig'],
  ['skip.js', 'flow', 'a fading skip goes through flow.transition when flow is installed, so it queues with other transitions'],
];

const err = (file, line, msg, fix) => ({ level: 'error', file, line, msg, fix });

export default {
  id: 'R25', title: 'Module boundaries: no private reach, no module-to-module file import, core names no module, cross-module members stated',
  async run() {
    const { E, short, edges, reaches, known, moduleNames, unstated, inner } = await import('../layers.mjs');
    const out = [];
    // 1. private reads across layers
    const allowedPrivate = r => `${r.from}|${r.name}` in KNOWN_PRIVATE || `${r.from.replace(/^modules\/[^/]+/, 'modules/*')}|${r.name}` in KNOWN_PRIVATE;
    for (const r of reaches) if (!allowedPrivate(r))
      out.push(err(r.file, r.line, `${r.from} reads ${r.owner}'s private ${r.name} (${r.text})`, 'add a small documented method or getter to the owner (@internal is fine when only modules need it) and call that; or add \'layer|member\' to KNOWN_PRIVATE in R25 with its reason'));
    // 2. members one module reads on another, stated nowhere
    for (const s of unstated) {
      const [, member, site] = /^(\S+) \((.+)\)$/.exec(s), [path, line] = [site.replace(/:\d+$/, ''), +site.split(':').pop()];
      out.push(err(`${E}/${path}`, line, `${member} is read across modules and stated nowhere`, 'put it on a public page, in the module contract, or mark its definition @internal'));
    }
    // 3. module imports another module's file
    for (const e of edges) {
      if (!e.from.startsWith('modules/') || !e.to.startsWith('modules/')) continue;
      const mod = e.from.slice(8), path = short(e.target).replace(/^modules\//, '');
      if (IMPORT_ALLOW.some(([a, p]) => a === mod && path.startsWith(p))) continue;
      out.push(err(e.file, e.line, `module "${mod}" imports ${path} directly (written '${e.spec}')`, 'go through the public engine.<module> API or an event; a worker-safe shared file is added to IMPORT_ALLOW in R25 with its reason'));
    }
    // 4. core, render and ui name no module
    for (const e of edges) if (inner(e.from) && e.to.startsWith('modules/'))
      out.push(err(e.file, e.line, `${e.from} imports a module (${e.spec})`, 'core must load without any module: move the shared code into core, or let the module register itself through a hook'));
    for (const k of known) {
      if (k.how === 'string' && !k.call) continue;   // a table key is reported by layer-scan, not failed
      if (!moduleNames.has(k.name)) continue;   // a capability (e.ground, has('ground')) is an interface core is allowed to know; only a module name is flagged
      const base = short(k.file).replace(/^core\/[^/]+\//, '');
      if (CORE_ALLOW.some(([file, mod]) => file === base && mod === k.name)) continue;
      out.push(err(k.file, k.line, k.how === 'i18n' ? `core holds the display name of the ${k.name} module (${k.text})` : `core names the ${k.name} module (${k.text})`,
        k.how === 'i18n' ? `the module registers its own name: engine.i18n.set({ 'zh-CN': { '${k.text}': '…' }, en: { ... } }) in install`
          : 'let the module do it through a hook (describe, counts, skip, isReady) or an event (session:end, engine:ready); if core truly needs it, add [file, module, reason] to CORE_ALLOW in R25'));
    }
    out.note = `${Object.keys(KNOWN_PRIVATE).length} allowed privates, ${IMPORT_ALLOW.length} allowed imports, ${CORE_ALLOW.length} allowed core names; module names: ${moduleNames.size}`;
    return out;
  },
};
