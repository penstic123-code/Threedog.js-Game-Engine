// Offline only. Check the actual CLI/MCP answer and keep the general docs order intact.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { answer, browse } from '../how-answer.mjs';
import { DOCS, search, queryTokens } from '../how.mjs';
import { incidentalRecipe } from '../how-reference.mjs';
import { ROOT, TOOLS } from '../paths.mjs';
import { shouldQuerySemantic, querySemanticCandidates } from '../lib/semantic-how-adapter.mjs';
import { nativeFirstScreenHint } from '../lib/native-discovery.mjs';
import { STATIC_TOOLS } from '../threedog/mcp-extra.mjs';

export const name = 'Native discovery: offline tasks surface one grounded host route without changing general documentation ranking';

export async function run({ check }) {
  // A traveller or a crop may be out of sight without being out of the simulation.
  for (const task of ['simulate distant NPCs', 'offscreen NPC simulation', 'persistent world',
    'villagers keep working when the player is far away', 'living world', 'engine.world']) {
    const r = await answer(ROOT, task, { platform: 'native' });
    check('world records without an optional search component: ' + task,
      r.text.split('Offline semantic')[0].includes('--schema modules.world') && !r.data.recommended?.mutates, r.text.slice(0, 260));
  }
  const worlds = await answer(ROOT, 'world', { platform: 'native' });
  const stalls = await answer(ROOT, 'avoid first frame shader compilation stutter', { platform: 'native' });
  check('a mitigation is only a reference, not a claim that every stall is prevented',
    !stalls.data.recommended && stalls.text.includes('--schema gfx.prepare'), stalls.text);
  for (const q of ['avoid restoring checkpoint', 'avoid writing inventory', 'avoid shader stutter and GPU readbacks']) {
    const r = await answer(ROOT, q, { platform: 'native' });
    check('no action or incomplete prevention guide for ' + q, !r.data.recommended && !r.text.includes('--schema gfx.prepare'), r.text);
  }
  const courier = await answer(ROOT, 'persistent NPC simulation and autonomous trade routes', { platform: 'native' });
  check('a compound task can find simulation without claiming to supply a trade system',
    !courier.data.recommended && courier.text.includes('--schema modules.world')
    && /Not confirmed here: .*trade/.test(courier.text), courier.text.slice(0, 300));
  check('the bare module name distinguishes saved state and background lighting',
    !worlds.data.recommended && ['modules.world', 'renderProfile.world'].every(k => worlds.text.includes('--schema ' + k)), worlds.text);
  check('the world browser includes the persistent simulation as well as the distance loader',
    ['world', 'stream'].every(id => browse('world', ROOT).data.ids.includes(id)));
  for (const task of ['renderProfile.world', 'stream large world', 'advance simulation without rendering', 'offscreen render target', 'NPC dialogue']) {
    const r = await answer(ROOT, task, { platform: 'native' });
    check('world simulation must not displace unrelated topics: ' + task, !r.text.includes('--schema modules.world'), r.text.slice(0, 240));
  }
  const cases = [
    ['world.add', 'world.add'],
    ['engine.world.add', 'world.add'],
    ['engine.inventory.of', 'inventory.of'],
    ['engine.gfx.prepare', 'gfx.prepare'],
    ['engine.jobs', 'services.jobs'],
    ['farm soil', 'grid.soil'],
    ['inventory containers', 'inventory.of'],
    ['use an existing inventory', 'inventory.of'],
    ['import item counts into backpack', 'inventory.of'],
    ['prewarm shaders', 'gfx.prepare'],
    ['streaming geometry upload budget', 'gfx.prepare'],
    ['validate world layout', 'geometry.layout'],
    ['check building footprint and slope', 'geometry.layout'],
    ['prevent placement across a road', 'geometry.layout'],
    ['draw overhead map', 'geometry.layout'],
    ['which changes require restart', 'engine.status'],
    ['profile slow objects', 'profiler.cpu'],
    ['slow jobs', 'profiler.cpu'],
    ['profile frame spikes', 'profiler.cpu'],
    ['grid.move', 'grid.move'],
    ['move and rotate furniture on a grid', 'grid.move'],
    ['grid placement', 'grid.place'],
    ['grid.remove', 'grid.remove'],
    ['engine.ground.set', 'engine.ground.set'],
    ['custom ground height', 'engine.ground.set'],
    ['restore checkpoint without restart', 'game.restore'],
    ['advance simulation without rendering', 'engine.step'],
    ['advance simulation without rendering or drawing', 'engine.step'],
    ['spatial audio', 'services.audio'],
    ['positional sound', 'services.audio'],
    ['play a sound at an object', 'services.audio'],
    ['inspect pixel lighting', 'capture.pixel'],
    ['stream large world', 'services.stream'],
    ['profile GPU frame time', 'profiler.gpu'],
    ['automatic rendering optimizations', 'profiler.optimizations'],
    ['check optimization fallback', 'profiler.optimizations'],
    ['FPS drops', 'profiler.optimizations'],
    ['why culling disabled', 'profiler.optimizations'],
    ['native scene sync', 'profiler.optimizations'],
    ['optimize slow frames', 'profiler.optimizations'],
    ['capture orbit screenshots', 'camera.captureOrbit'],
    ['capture a screenshot', 'capture.frame'],
    ['take a screenshot', 'capture.frame'],
    ['adjust light contrast', 'renderProfile.placement'],
    ['save registered state without restarting', 'game.save'],
    ['capture several frames in one run', 'chain.input.sequence'],
    ['inspect project values', 'handoff.observe'],
    ['bake vertex ambient occlusion', 'geometry.bakeVertexAO'],
    ['hot reload material', 'engine.reload'],
    ['find floating objects', 'entity.checkPlacement'],
    ['save load round trip test', 'dev.checkSave'],
    ['save game', 'services.state'],
    ['load game', 'services.state'],
    ['save and load progress', 'services.state'],
    ['save progress to disk', 'services.state'],
    ['replay keyboard input', 'input.sequence'],
    ['check object placement', 'entity.checkPlacement'],
    ['restore checkpoint', 'game.restore'],
    ['advance simulation', 'engine.step'],
    ['audio playSfx', 'services.audio'],
    ['GPU frame time', 'profiler.gpu'],
    ['camera.get', 'camera.get'],
    ['release held keys', 'input.releaseAll'],
    ['read heap memory usage', 'profiler.memory'],
    ['distance between entities', 'entity.distance'],
    ['step without drawing', 'engine.step'],
    ['simulate without rendering', 'engine.step'],
    ['load a checkpoint', 'game.restore'],
    ['query game state', 'game.state'],
    ['check loaded code', 'engine.status'],
    ['hot swap module', 'engine.reload'],
    ['live process', 'engine.sessions'],
    ['list sessions', 'engine.sessions'],
    ['reuse a running session', 'live'],
    ['reuse dev session', 'live'],
    ['start headless session', 'live'],
    ['session status', 'engine.status'],
    ['game status', 'game.status'],
    ['test a change', 'verify'],
    ['handoff source', 'handoff.source'],
    ['inspect runtime errors', 'engine.errors'],
    ['inspect object visibility', 'entity.visible'],
    ['raycast pick entity', 'entity.pick'],
    ['diagnose black screen', 'capture.diagnose'],
    ['read pixel color', 'capture.pixel'],
    ['screenshot without changing time', 'capture.frame'],
    ['profile memory', 'profiler.memory'],
    ['GPU timing', 'profiler.gpu'],
    ['static meshes batching', 'services.batching'],
    ['batch many dynamic meshes', 'services.batching'],
    ['first person mouse look', 'services.cameras'],
    ['reload scene module', 'live.scene'],
    ['hot reload a scene', 'live.scene'],
    ['hot reload a scene module', 'live.scene'],
    ['hot reload a model', 'engine.reload'],
    ['reuse an existing dev session', 'live'],
    ['test a small change', 'verify'],
    ['game loop', 'services.loop'],
    ['fixed timestep', 'services.loop'],
    ['schedule work across frames', 'services.jobs'],
    ['display a score on screen', 'ui'],
    ['display a HUD in WebView2', 'ui'],
    ['game code runs in Node', 'ui'],
    ['long main-thread work', 'services.jobs'],
    ['fixed updates', 'services.loop'],
    ['bind keyboard actions', 'input.action'],
    ['detect a key press', 'input.action'],
    ['compare observations', 'handoff.compare'],
    ['inspect lighting', 'lighting.inspect'],
    ['read GPU exposure', 'lighting.read'],
    ['geometry.loft', 'geometry.loft'],
    ['get camera position', 'camera.get'],
    ['read camera position', 'camera.get'],
    ['set camera position', 'camera.set'],
    ['planar reflection', 'material.reflection'],
    ['wet road puddle reflections', 'material.reflection'],
    ['reflect nearby trees in puddles', 'material.reflection'],
    ['scene too dark', 'lighting.inspect'],
    ['diagnose dark shadows', 'lighting.inspect'],
    ['turn off auto exposure', 'quality.exposure'],
    ['turn on auto exposure', 'quality.exposure'],
    ['enable automatic exposure', 'quality.exposure'],
    ['receive shadows on a mesh', 'material.standard'],
    ['combine bands and shade', 'material.bands'],
    ['show albedo', 'material.albedo'],
    ['screenshot my current view without advancing simulation', 'capture.frame'],
    ['get camera position with no writes', 'camera.get'],
    ['get camera position without moving the camera', 'camera.get'],
    ['check camera position without moving the camera', 'camera.get'],
    ['inspect pixel lighting without advancing time', 'capture.pixel'],
    ['take a screenshot without UI', 'capture.frame'],
    ['show albedo without light or shadow', 'material.albedo'],
    ['wet highlights without a mirror pass', 'material.finish'],
    ['tint a material without affecting duplicates', 'material.color'],
    ['read game status without changing game and without advancing simulation', 'game.status'],
    ['take a screenshot without UI and without advancing time', 'capture.frame'],
  ];
  for (const [query, expected] of cases) {
    const r = await answer(ROOT, query, { platform: 'native' });
    const base = await answer(ROOT, query, { platform: 'web', full: true });
    const full = await answer(ROOT, query, { platform: 'native', full: true });
    // Native --full retains the Native documentation order. Browser-only
    // chapters can legitimately change the Web list for the same words.
    const general = full.data.general;
    const docs = search(DOCS, query, 5, { platform: 'native', renderer: 'webgpu', evidence: true });
    const incidental = !docs.weak && incidentalRecipe(docs[0], queryTokens(query).concepts);
    const expectedRoutes = docs.map(h => h.line).filter(line => line !== general?.recommended?.line);
    const ordered = incidental && !general?.recommended
      ? general?.weak && general.routes.length === 0 && full.text.includes('No single recipe covers this task')
      : (docs.weak || !docs.length || general?.recommended?.line === docs[0].line)
        && expectedRoutes.every((line, i) => general?.routes[i] === line);
    check(query, r.data?.native?.topic === expected && r.text.split('\n')[0].includes(expected)
      && r.data.recommended?.ref === expected && r.data.recommended.line === r.text.split('\n')[0]
      && !base.data?.native && full.data?.native?.topic === expected
      && !/^Recommended \(/m.test(full.text)
      && general?.query === query && !general.native
      && ordered
      && !general.routes.some(line => /"Browser WebGPU\b/.test(line))
      && !base.data.routes.some(line => /"Native\b/.test(line))
      && Buffer.byteLength(r.text) <= 4000 && r.text.split('\n').length <= 40, r.text.slice(0, 200));
  }
  const riding = await answer(ROOT, 'Let two players share a vehicle', { platform: 'native' });
  check('an incidental heading and unrelated paragraph cannot jointly support a reading lead',
    !/10-items-quests|buy, sell|modules.inventory/i.test(riding.text) && !riding.data.recommended?.ref, riding.text);
  const shopLead = await answer(ROOT, 'Let two players buy and sell items', { platform: 'native' });
  check('a matching paragraph retains the shopping guide', /10-items-quests/.test(shopLead.text) && /buy, sell/i.test(shopLead.text), shopLead.text);
  const floor = await answer(ROOT, 'DDGI contribution', { platform: 'native' });
  for (const q of ['Let two players share a vehicle and keep their own inventory after loading.', 'change one shared material']) {
    for (const platform of ['native', 'web']) {
      const result = await answer(ROOT, q, { platform });
      check(platform + ' avoids an incidental recipe on ' + q, !result.data.recommended?.ref?.includes('terrain-plants')
        && !result.text.split('\n')[0].includes('terrain-plants'), result.text.slice(0, 180));
    }
  }
  check('a prose-only fallback never masquerades as a verified method',
    floor.ok && !floor.data?.recommended?.ref?.startsWith('api/engine.md'), floor.text.slice(0, 170));
  for (const q of ['turn off shadows', 'enable camera lighting', 'disable reverb wet levels', 'shadow boxing', 'replay keyboard input without advancing time',
    'save registered state without restarting and without files', 'save registered state without files and without restarting',
    'load registered state without restarting and without files', 'restore checkpoint without simulation']) {
    const r = await answer(ROOT, q, { platform: 'native' });
    check('unverified intent gets no recommendation for ' + q, !r.data.recommended, r.text.slice(0, 140));
  }
  for (const q of ['hold to charge and release to fire', 'hold a key to release an arrow', 'inspect a frame and advance later']) {
    const r = await answer(ROOT, q, { platform: 'native' });
    check('a secondary verb cannot authorize a control operation for ' + q, !r.data?.native?.mutates && !r.data?.native?.advances, r.text.slice(0, 140));
  }
  // Exclusions apply equally to code, read-only controls and toggles. Matching one
  // qualifier never proves another, and a reader cannot replace a missing subtask.
  for (const [task, condition, topic] of [
    ['reflect nearby objects', 'without planar reflections', 'material.reflection'],
    ['planar reflections', 'without extra scene draws', 'material.reflection'],
    ['turn on auto exposure', 'without removing fixed EV settings', 'quality.exposure'],
    ['find floating objects', 'without a raycast', 'entity.checkPlacement'],
    ['take a screenshot', 'without changing simulation time or lighting', 'capture.frame'],
    ['capture orbit screenshots', 'without advancing time', 'capture.frame'],
    ['tint material', 'without affecting duplicates and without cloning', 'material.color'],
    ['tint material', 'without cloning and without affecting duplicates', 'material.color'],
    ['read game status', 'without changing game and without simulation', 'game.status'],
    ['read game status', 'without simulation and without changing game', 'game.status'],
    ['read game status', 'without simulation or changing game', 'game.status'],
  ]) {
    const q = task + ' ' + condition;
    const r = await answer(ROOT, q, { platform: 'native' });
    check('an unsupported condition stays visible for ' + q,
      r.data?.weak && !r.data.recommended && !r.data.native && r.text.includes('--schema ' + topic)
      && r.text.split('\n').some(line => line.startsWith('Not confirmed here:') && line.includes(condition)), r.text.slice(0, 280));
  }
  for (const task of ['hot reload scene texture', 'hot reload a scene dependency', 'hot reload a scene without a dev session']) {
    const r = await answer(ROOT, task, { platform: 'native' });
    check('a partial reload guide leaves the target unconfirmed: ' + task,
      !r.data.recommended && r.text.includes('--schema live.scene') && r.text.includes('Not confirmed here:'), r.text);
  }
  const spatial = await answer(ROOT, 'play a sound at an object', { platform: 'native' });
  check('positional audio explains setup, listener and reversible source placement',
    spatial.data?.recommended?.ref === 'services.audio' && ["audio:{sounds:", 'audio:ready', 'engine.camera',
      'voice?.setPosition([x,y,z])', 'voice?.setPosition(doorMesh)', 'voice?.stop()'].every(s => spatial.text.includes(s)), spatial.text);
  const symbol = await answer(ROOT, 'TSL.reflector', { platform: 'native' });
  check('a public symbol in an example can point to its topic without prescribing that technique',
    !symbol.data.recommended && /--schema material\.reflection/.test(symbol.text), symbol.text.slice(0, 150));
  const group = await answer(ROOT, 'modules.colliders', { platform: 'native' });
  check('module metadata directs explicit lookups to Native setup without claiming it is installed',
    /--schema modules\.colliders/.test(group.text) && !/Installed:/.test(group.text), group.text.slice(0, 130));
  const partial = await answer(ROOT, 'leave footprints on the ground', { platform: 'native' });
  check('a shared purpose can suggest a module without claiming a complete solution',
    partial.data.weak && !partial.data.recommended && /--schema modules\.decals/.test(partial.text)
    && !/Installed:/.test(partial.text), partial.text.slice(0, 180));
  const falsePair = await answer(ROOT, 'sunlight leaks through cabin walls', { platform: 'native' });
  check('incidental words cannot recommend a collision module for lighting',
    !/--schema modules\.colliders/.test(falsePair.text), falsePair.text.slice(0, 180));
  const ambiguous = await answer(ROOT, 'why is my scene so flat', { platform: 'native' });
  check('a literal tie offers both authoring choices without forcing a style',
    !ambiguous.data?.recommended && /--schema renderProfile\.placement/.test(ambiguous.text)
    && /--schema material\.unlit/.test(ambiguous.text), ambiguous.text.slice(0, 180));
  const partialSky = await answer(ROOT, 'fade distant mountains into the sky', { platform: 'native' });
  check('a secondary reading suggestion must have its own visible evidence and limits',
    !partialSky.data?.recommended && /distant/.test(partialSky.text)
    && /--read recipes\//.test(partialSky.text) && /Not confirmed here: .*mountains/.test(partialSky.text), partialSky.text.slice(0, 320));
  for (const [task, required] of [
    ['first person mouse look jump terrain', ['--schema services.cameras', 'coyoteTime', '--read recipes/', 'Not confirmed here: terrain']],
    ['custom sky vertex colors fog textures', ['--schema renderProfile.world', '--schema material.vertexColors', 'Not confirmed here: textures']],
    ['Jump a short time after stepping off a ledge', ['coyoteTime', '--read recipes/']],
    ['Display the garden through a portal in a wall.', ['--read engine.onRender']],
    ['modules.input', ['--schema input']],
  ]) {
    const r = await answer(ROOT, task, { platform: 'native' });
    check('show only evidenced parts of ' + task, !r.data?.recommended && required.every(s => r.text.includes(s)), r.text.slice(0, 400));
  }
  for (const [task, wrong] of [
    ["Keep the player's purchases between sessions.", 'engine.sessions'],
    ['Ship a patch with only the changed files.', 'capture.diff'],
    ['Guarantee identical replays across different processors', 'services.batching'],
    ['first person walking collision', 'services.cameras'],
    ['Mute music while keeping tool sounds', 'live.scene'],
    ['why game state', 'game.state'],
    ['Why does the game state reset after restarting?', 'settings.reset'],
  ]) {
    const r = await answer(ROOT, task, { platform: 'native' });
    check('no incidental match for ' + task, !r.text.includes('--schema ' + wrong) && !r.text.includes('--read ' + wrong), r.text.slice(0, 250));
  }
  for (const task of ['detach a model for reuse', 'detach a model without disposing it', 'temporarily detach a model',
    'detach a model from its parent', 'load a 3D model', 'load a sword from assets']) {
    const r = await answer(ROOT, task, { platform: 'native' });
    check('model copies distinguish reattachment from final release: ' + task, r.data?.recommended?.ref === 'services.assets'
      && r.text.includes('engine.assets.model(path)') && r.text.includes('root.removeFromParent()')
      && r.text.includes('parent.add(root)') && r.text.includes('engine.remove(root) only when finished'), r.text);
  }
  for (const task of ['detach a camera', 'detach a texture', 'detach a camera from a model',
    'detach a skeleton from a model', 'please detach a child from a model', 'detach a model without disposing it and without cloning',
    'do not detach a model', 'reuse geometry']) {
    check('no incidental model life cycle match for ' + task, nativeFirstScreenHint(task)?.topic !== 'services.assets');
  }
  for (const task of ['override diffuse color', 'override diffuse color on one mesh', 'tint one mesh without affecting duplicates']) {
    const r = await answer(ROOT, task, { platform: 'native' });
    check('color edits keep the lighting curve and explain shared slots: ' + task,
      r.data?.recommended?.ref === 'material.color' && r.text.includes('material.color.set(')
      && r.text.includes('Assign the clone') && r.text.includes('shared material directly'), r.text.slice(0, 250));
  }
  for (const task of ['delete mesh color', 'remove mesh color', 'destroy mesh color', 'spawn mesh color',
    'load mesh color', 'create diffuse color', 'save material color', 'reflect mesh color', 'tint diffuse response',
    'override light color', 'override water color', 'emissive mesh color', 'override emissive mesh color',
    'override diffuse color without affecting duplicates and without cloning', 'do not override diffuse color']) {
    check('a qualified or negated color is not a plain tint: ' + task, nativeFirstScreenHint(task)?.topic !== 'material.color');
  }
  const diffuse = await answer(ROOT, 'override diffuse response', { platform: 'native' });
  check('unspecified diffuse scope offers both owners before applying a curve',
    !diffuse.data?.recommended && ['material.projectLighting', 'material.scope'].every(topic => diffuse.text.includes('--schema ' + topic)), diffuse.text);
  for (const target of ['one mesh', 'all meshes']) {
    const r = await answer(ROOT, 'override diffuse response for ' + target, { platform: 'native' });
    check('diffuse override distinguishes shared and local edits for ' + target, r.data?.recommended?.ref === 'material.scope'
      && r.text.includes('overrideDiffuseResponse(curve, { mesh })') && r.text.includes('overrideDiffuseResponse(curve) for the project'), r.text);
  }
  check('explicit project lighting keeps the global example',
    nativeFirstScreenHint('override diffuse response across the project')?.topic === 'material.projectLighting');
  for (const q of ['do not set camera position', 'avoid restoring checkpoint', 'get camera orbit', 'read entity set', 'never delete this entity',
    'check the game without advancing simulation', 'read current checkpoint without restoring']) {
    const hint = nativeFirstScreenHint(q);
    check('read or refusal never offers a writer for ' + q, !hint?.mutates && !hint?.advances, hint?.topic);
  }
  // A state, a yes/no question and an imperative often contain identical concepts.
  for (const [command, method, descriptions] of [
    ['pause the engine', 'engine.pause', ['is the engine paused?', 'the engine is paused', 'engine pause', 'pause the engine?']],
    ['follow an entity with the camera', 'camera.follow', ['is the camera following an entity?', 'camera following entity']],
    ['delete an entity', 'entity.delete', ['is an entity deleted?', 'entity deleted', 'deleted entity']],
    ['set camera position', 'camera.set', ['is the camera position set?', 'camera position set']],
    ['move mouse pointer', 'input.mouseMove', ['mouse moved', 'mouse move']],
    ['inject gamepad button', 'input.gamepad', ['gamepad connected', 'gamepad disconnected']],
    ['cancel readback ticket', 'capture.cancel', ['is the readback ticket cancelled?', 'readback ticket cancelled']],
  ]) {
    for (const q of [command, 'please ' + command, 'how do I ' + command + '?', method]) {
      const hint = nativeFirstScreenHint(q);
      check('an explicit command or API keeps its method for ' + q, hint?.topic === method && hint.mutates, hint?.topic);
    }
    for (const q of descriptions) {
      const r = await answer(ROOT, q, { platform: 'native' });
      check('a state description cannot request a control change for ' + q,
        !r.data?.native?.mutates && !r.data?.native?.advances && r.data?.recommended?.ref !== method, r.text.slice(0, 150));
    }
  }
  for (const method of ['capture.frameAsync', 'capture.poll', 'capture.cancel', 'profiler.frameLog', 'profiler.capture']) {
    check('session resources and recorded data have a mutation marker for ' + method, nativeFirstScreenHint(method)?.mutates === true);
  }
  for (const q of ['read profiler frame log', 'read profiler frame log without clearing it', 'read frame log without clearing entries',
    'read frame log without clearing recorded entries', 'clear the profiler frame log']) {
    const hint = nativeFirstScreenHint(q);
    check('a mixed method documents how to preserve the recording for ' + q,
      hint?.topic === 'profiler.frameLog' && hint.mutates && /clear:false/.test(hint.summary), hint?.topic);
  }
  for (const q of ['read frame log without entries', 'read frame log without clearing the session',
    'read frame log without clearing entries and without simulation']) {
    check('an optional operation only supports its own object for ' + q, !nativeFirstScreenHint(q)?.mutates);
  }
  check('a question about missing entries does not request a clear', !nativeFirstScreenHint('is the profiler frame log cleared?')?.mutates);
  for (const q of ['play a video on a mesh', 'play a particle effect', 'play an animation on a mesh']) {
    check('play does not imply spatial audio for ' + q, nativeFirstScreenHint(q)?.topic !== 'services.audio');
  }
  for (const q of ['reflect enemy bullets', 'mirror player movement', 'dark UI theme', 'audio reverb wet mix', 'tree lod by distance', 'lit particles', 'loft sections']) {
    const hint = nativeFirstScreenHint(q);
    check('keep unrelated domains separate for ' + q, !['material.reflection', 'lighting.inspect'].includes(hint?.topic), hint?.topic);
  }
  const game = mkdtempSync(join(tmpdir(), 'td-discovery-'));
  try {
    const cli = join(TOOLS, 'bin/threedog.mjs');
    const invoke = (args, env = process.env) => spawnSync(process.execPath, [cli, ...args], { cwd: game, env, windowsHide: true, encoding: 'utf8' });
    writeFileSync(join(game, 'main.mjs'), [
      'throw Error("discovery must be offline");',
      'function later(){ setTimeout(() => {}, 300); }',
      'function save(state){ localStorage.setItem("save", JSON.stringify(state)); }',
      'function hud(){ point.project(camera); }',
    ].join('\n'));
    const outside = invoke(['check', '--rule', 'R40', '--json']);
    const report = JSON.parse(outside.stdout);
    const missed = await STATIC_TOOLS.check.run(game, { rule: 'R40' });
    check('an unrelated external directory is not a passing repository check',
      outside.status === 1 && !report.ok && report.items[0]?.code === 'scope'
      && report.summary.includes(game) && report.summary.includes(ROOT) && !missed.ok && missed.text.includes('Not checked'), missed.text);
    writeFileSync(join(game, 'package.json'), JSON.stringify({ scripts: { start: 'node threedog-native.mjs main.mjs' } }));
    const legacy = await STATIC_TOOLS.how.run(game, { task: 'reuse a running session' });
    check('path-only Native starter without a live script can list sessions',
      legacy.data?.native?.sessions?.endsWith('threedog-native.mjs" --ctl sessions'), legacy.text);
    const scene = JSON.parse(invoke(['inspect', '--schema', 'live.scene']).stdout);
    for (const [topic, part] of [['world.add','streaming:true'], ['inventory.of','counts:'], ['gfx.prepare','perFrame:1'],
      ['geometry.layout','inspectLayout'], ['engine.status','sources.plan'], ['profiler.cpu','slow jobs']]) {
      const found = invoke(['inspect', '--schema', topic]);
      check('recommended Native schema path resolves: ' + topic, found.status === 0 && found.stdout.includes(part), found.stderr);
    }
    check('bare world still resolves the installable module', JSON.parse(invoke(['inspect', '--schema', 'world']).stdout).call === 'world');
    check('paste setup into the original engine callback and reload via the same CLI',
      scene.setup.includes('engine.hot') && scene.setup.includes('install(engine)')
      && scene.check.includes(legacy.data.native.sessions.replace(/sessions$/, 'reload module stage.mjs')), scene.check);
    mkdirSync(join(game, '.threedog'));
    writeFileSync(join(game, 'package.json'), '{}');
    writeFileSync(join(game, '.threedog', 'run.mjs'), '');
    const brief = await answer(game, 'building placement furniture');
    check('placement exposes related example without requiring a second search',
      brief.data.native?.topic === 'grid.place' && brief.text.includes('modular-building'), brief.text.slice(0, 100));
    const placement = await answer(game, 'building placement furniture', { full: true });
    check('placement stays first, with separate assembly and generation references',
      placement.data.native?.topic === 'grid.place' && placement.text.includes('streaming:true')
      && placement.text.includes('modular-building') && placement.text.includes('@threedog/arch'), placement.text.slice(0, 500));
    for (const task of ['build a house walls doors windows roof', 'assemble a cottage from wall pieces', 'how can players build their own house', 'wall pieces']) {
      const r = await STATIC_TOOLS.how.run(game, { task });
      check('copyable example without claiming Native support for ' + task,
        !r.data.recommended && r.data.routes.some(line => line.includes('modular-building'))
        && r.text.includes('node .threedog/run.mjs tools lib pull modular-building --examples --dry')
        && r.text.includes('node .threedog/run.mjs tools how --read recipes/16-world.md#21')
        && /verify Native/i.test(r.text), r.text.slice(0, 500));
    }
    const road = await answer(game, 'wet road');
    check('other copyable techniques use the same catalog', road.text.includes('lib pull wet-road --examples --dry'), road.text);
    for (const task of ['build a character inventory', 'window resize', 'sunlight leaks through cabin walls',
      'place a chess piece on a grid', 'building inventory window']) {
      const r = await answer(game, task);
      check('no building kit from incidental words in ' + task, !r.text.includes('modular-building'), r.text.slice(0, 250));
    }
    const empty = invoke(['lib', 'list', 'modular-building', '--lib', join(game, 'empty-library')]);
    check('personal library misses point at engine examples without mixing scopes',
      empty.status === 0 && empty.stdout.includes('empty-library') && empty.stdout.includes('node .threedog/run.mjs tools lib list --examples'), empty.stdout);
    const dispatched = await STATIC_TOOLS.how.run(game, { task: 'reuse a running session' });
    check('dispatcher without a live script can list sessions',
      dispatched.data?.native?.sessions === 'node .threedog/run.mjs native --ctl sessions', dispatched.text);
    const guide = JSON.parse(invoke(['inspect', '--schema', 'live']).stdout);
    check('old dispatcher can inspect and capture without npm run live',
      guide.start.includes(dispatched.data.native.sessions) && guide.capture.startsWith('node .threedog/run.mjs native --ctl shot'), guide.capture);
    for (const [task, ref, mutates, advances] of [
      ['click mouse button', 'input.click', true, true],
      ['move camera briefly and capture a frame', 'camera.capture', true, true],
      ['read frame log without clearing entries', 'profiler.frameLog', true, false],
      ['capture.sequence', 'capture.sequence', false, true],
      ['capture a screenshot', 'capture.frame', false, false],
    ]) {
      const cliResult = invoke(['how', task]), r = await STATIC_TOOLS.how.run(game, { task });
      const note = r.text.split('\n').find(line => line.startsWith('Calling this method can ')) ?? '';
      check('the first answer shows possible session effects for ' + task,
        cliResult.status === 0 && cliResult.stdout.trim() === r.text && r.data.recommended?.ref === ref
        && note.includes('change game or session state') === mutates && note.includes('advance simulation time') === advances, r.text);
    }
    for (const id of ['inventory', 'terrainDraw', 'characters', 'world']) {
      const cliCard = invoke(['how', '--card', id]), mcpCard = await STATIC_TOOLS.how.run(game, { card: id });
      check('Native cards separate module calls from startup options: ' + id,
        cliCard.status === 0 && cliCard.stdout.trim() === mcpCard.text
        && (id !== 'world' || mcpCard.text.includes('streaming'))
        && mcpCard.text.includes('Other required module calls: ' + (id === 'characters' ? 'world()' : 'none'))
        && mcpCard.text.split('\n').includes('node .threedog/run.mjs native --schema modules.' + id), mcpCard.text);
    }
    for (const [task, topics] of [
      ['MeshBasicNodeMaterial', ['material.unlit', 'material.reflection']],
      ['MeshStandardNodeMaterial', ['material.standard', 'material.reflection', 'material.vertexColors']],
      ['runFrames', ['input.test', 'chain.input.sequence']],
    ]) {
      const cmd = invoke(['how', task]), mcp = await STATIC_TOOLS.how.run(game, { task });
      check('symbol references preserve each local owner without prescribing it: ' + task,
        cmd.status === 0 && cmd.stdout.trim() === mcp.text && !mcp.data.recommended && mcp.data.weak
        && mcp.text.startsWith('Indexed Native references only') && topics.every(key => mcp.text.includes('--schema ' + key))
        && !mcp.text.includes('--schema input.sequence'), mcp.text);
    }
    for (const task of ['UnknownNodeMaterial', 'MeshBasicNodeMaterialExtra', 'quality.sceneColor', 'do not use MeshBasicNodeMaterial']) {
      const r = await STATIC_TOOLS.how.run(game, { task });
      check('no incidental multi-symbol advice: ' + task, !r.data.recommended && !r.text.includes('Indexed Native references only'), r.text);
    }
    const old = '# Our game\nKeep our bindings unchanged.\n';
    writeFileSync(join(game, 'AGENTS.md'), old);
    for (const [task, topic, setup] of [['save game', 'services.state', 'state:true'], ['use threads', 'services.threads', 'threads:']]) {
      const cliResult = invoke(['how', task]), mcpResult = await STATIC_TOOLS.how.run(game, { task });
      check('old project gets current setup in CLI and MCP for ' + task,
        cliResult.status === 0 && cliResult.stdout.trim() === mcpResult.text && mcpResult.data.native?.topic === topic
        && mcpResult.text.split('\n')[0].includes(setup) && mcpResult.text.includes('--schema ' + topic)
        && !mcpResult.text.includes('AI.md'), mcpResult.text.slice(0, 180));
    }
    // Independent reading paths are not a combined operation. Keep global
    // limits even when only one target can be verified.
    for (const [task, expected] of [
      ['read game status and list sessions', ['game.status', 'engine.sessions']],
      ['read game status and inspect wormhole topology without advancing time', ['game.status', null]],
      ['read game status and list sessions without advancing time', ['game.status', 'engine.sessions']],
      ['read only: engine.step and game.status', [null, 'game.status']],
      ['game.status and engine.step without advancing time', ['game.status', null]],
      ['read only: engine.step and engine.quit', [null, null]],
      ['read game status and read frame log without changing game state', ['game.status', null]],
      ['read game status and list sessions without writing files', [null, null]],
    ]) {
      const cli = invoke(['how', task]), r = await STATIC_TOOLS.how.run(game, { task });
      check('separate bounded reads for ' + task, cli.status === 0 && cli.stdout.trim() === r.text
        && !r.data.recommended && !r.data.native && r.data.targets?.length === expected.length
        && r.data.targets.every((t, i) => t.topic === expected[i]
          && r.text.includes(t.topic ? '--schema ' + t.topic : 'Not confirmed: ' + t.task))
        && !r.text.includes('--ctl') && !r.text.includes('--schema engine.step'), r.text);
    }
    const ref = 'recipes/04-content-save.md §5';
    const read = invoke(['how', '--read', ref]), readMcp = await STATIC_TOOLS.how.run(game, { read: ref });
    check('an explicit shared recipe carries its Native boundary through CLI and MCP',
      read.status === 0 && read.stdout.trim() === readMcp.text.trim() && readMcp.text.startsWith('Shared reference.')
      && readMcp.text.includes('native --schema services') && Buffer.byteLength(readMcp.text) <= 4000
      && readMcp.text.split('\n').length <= 40, readMcp.text.slice(0, 140));
    const retry = await STATIC_TOOLS.how.run(game, { task: '查存档' });
    check('Native retry stays in project and guides are never rewritten',
      !retry.ok && retry.text.includes('.threedog/run.mjs tools how --browse') && !retry.text.includes('AI.md')
      && readFileSync(join(game, 'AGENTS.md'), 'utf8') === old, retry.text);
    const checked = invoke(['check', '--rule', 'R40', '--json'], { ...process.env, THREEDOG_HINTS: '' });
    const warnings = JSON.parse(checked.stdout).items;
    check('Native scan finds the game timer without assuming state or browser HUD',
      checked.status === 0 && warnings.length === 1 && warnings[0].kind === 'timers'
      && warnings[0].file === 'main.mjs' && warnings[0].line === 2, checked.stdout);
    const task = 'planar reflection';
    const command = invoke(['how', task]), mcp = await STATIC_TOOLS.how.run(game, { task });
    check('standalone Native project follows the same local schema route in CLI and MCP',
      command.status === 0 && command.stdout.trim() === mcp.text && mcp.data?.recommended?.ref === 'material.reflection'
      && mcp.text.includes('node .threedog/run.mjs native --schema material.reflection'), command.stdout.slice(0, 180));
    const index = invoke(['how', '--browse']), browse = await STATIC_TOOLS.how.run(game, { browse: 'categories' });
    check('project browse lists actual paths, marks writes and uses the same launcher in MCP',
      index.status === 0 && index.stdout.trim() === browse.text && /material: [^\n]*reflection/.test(browse.text)
      && /camera: [^\n]*release\*/.test(browse.text) && /node \.threedog\/run\.mjs tools how --browse/.test(browse.text)
      && /capture: [^\n]*cancel\*/.test(browse.text) && /profiler: [^\n]*frameLog\*/.test(browse.text)
      && Buffer.byteLength(browse.text) <= 4000 && browse.text.split('\n').length <= 40, browse.text.slice(0, 150));
    const typo = invoke(['schema', 'material.reflection']);
    check('a mistaken schema command names a working route and stays an error', typo.status === 1
      && /native --schema material\.reflection/.test(typo.stderr), typo.stderr);
    const missing = invoke(['how', task], { ...process.env, THREEDOG_NATIVE_DIR: game });
    check('an unavailable index cannot turn two unrelated partial hits into a recommendation',
      missing.status === 0 && !/^Recommended|^Native \(|--schema/.test(missing.stdout), missing.stdout.slice(0, 180));
    const common = await answer(game, 'first person walking collision');
    check('general examples cannot switch a Native project to a web starter', !/unknown, no game here|in main\.js|import \{ createEngine/.test(common.text), common.text.slice(0, 280));

    // The local runtime can differ from this checkout. Look up data only,
    // checking both the CLI's cwd and an MCP call that names another project.
    const pkg = join(game, 'node_modules', 'threedog-native'), bin = join(pkg, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'threedog-native', exports: { './package.json': './package.json' } }));
    writeFileSync(join(bin, 'control.generated.json'), JSON.stringify({ methods: [], topics: { 'fixture.owner': 'Installed package only.' } }));
    const partial = invoke(['how', task]);
    check('a package without a launcher falls back to the checkout', partial.stdout.includes('material.reflection'), partial.stderr);
    writeFileSync(join(bin, 'threedog-native.mjs'), 'throw Error("offline discovery must never run an installed CLI")');
    const localOnly = await STATIC_TOOLS.how.run(game, { task: 'MeshBasicNodeMaterial' });
    check('an installed index without symbol evidence never borrows checkout references',
      !localOnly.text.includes('--schema material.unlit') && !localOnly.text.includes('--schema material.reflection'), localOnly.text);
    const outsideIndex = await answer(game, 'save game');
    check('a Web task heading cannot establish support in another Native version',
      outsideIndex.data.weak && !outsideIndex.data.recommended && !outsideIndex.text.includes('state:true')
      && /verify Native prerequisites/.test(outsideIndex.text), outsideIndex.text.slice(0, 200));
    const installed = invoke(['how', 'fixture.owner']);
    const installedMcp = await STATIC_TOOLS.how.run(game, { task: 'fixture.owner' });
    check('installed Native package resolves without evaluating game or launcher code',
      installed.status === 0 && /Installed package only/.test(installed.stdout)
      && installed.stdout.trim() === installedMcp.text, installed.stdout.slice(0, 200));
    const fixture = (topics, methods = []) => writeFileSync(join(bin, 'control.generated.json'), JSON.stringify({ topics, methods }));
    for (const via of ['by copying', 'using copies', 'with copies']) {
      fixture({ 'example.tint': 'Tint surfaces without changing neighbors ' + via + '.' });
      check('an implementation is not an exclusion: ' + via,
        nativeFirstScreenHint('tint surfaces without changing neighbors', game)?.topic === 'example.tint'
        && !nativeFirstScreenHint('tint surfaces without ' + via.split(' ')[1], game));
    }
    for (const [erase, supported] of [[{ type: 'boolean' }, true], [{ type: 'boolean', required: true }, false], [{ type: 'string' }, false], [undefined, false]]) {
      fixture({}, [{ name: 'log.history', summary: 'Read or erase buffered records from the activity log (erase:false by default).',
        mutates: true, advances: false, params: { erase } }]);
      check('only a real optional boolean supports an omitted action: ' + JSON.stringify(erase),
        !!nativeFirstScreenHint('read activity log without erasing records', game) === supported);
    }
    writeFileSync(join(bin, 'control.generated.json'), '{');
    const broken = invoke(['how', task]);
    const unavailable = await STATIC_TOOLS.how.run(game, { task: 'save game' });
    check('missing Native index is explicit even for exact Web headings',
      !unavailable.data.recommended && /index unavailable/.test(unavailable.text) && !/AI\.md/.test(unavailable.text), unavailable.text.slice(0, 120));
    check('a broken index cannot leak an unrelated checkout topic', /index unavailable/.test(broken.stdout) && !/--schema/.test(broken.stdout), broken.stdout.slice(0, 200));
  } finally { rmSync(game, { recursive: true, force: true }); }
  // A save task now has a local setup guide. It must never issue a session write.
  const save = await answer(ROOT, 'save game', { platform: 'native' });
  check('save game selects local setup and never a control operation',
    save.data.native?.host === 'game code' && !save.data.native.mutates && !save.text.includes('--ctl'), save.text);
  for (const q of ['model', 'tree', 'frame', 'render time', 'profile avatar', 'floating text labels', 'spatial UI panel', 'change water color', 'unknown gadget nonsense', 'third person camera collision', 'add a camera', 'jump higher', 'animated tree', 'get all enemies', 'set material', 'get camera orbit', 'camera position']) {
    const r = await answer(ROOT, q, { platform: 'native' });
    check('no unrelated Native method for ' + q, !r.data?.native, r.text.slice(0, 180));
  }
  const env = { THREEDOG_SEMANTIC_HOME: ROOT };
  for (const task of ['reuse dev session', 'list sessions', 'session status']) {
    const r = await STATIC_TOOLS.how.run(ROOT, { task });
    check('sessions can be found before connecting: ' + task,
      r.ok && r.text.includes('live -- sessions') && r.text.includes('live -- status'), r.text.slice(0, 300));
  }
  for (const q of ['恢复检查点', '不渲染推进模拟', '查找物体悬空', 'GPU帧耗时', '下雨', '空间音频', 'дождь rain', 'restore checkpoint 中文', 'música']) {
    const r = await answer(ROOT, q, { full: true });
    const mcp = await STATIC_TOOLS.how.run(ROOT, { task: q });
    check('reject unsupported query before lookup: ' + q,
      !r.ok && r.text === mcp.text && !mcp.ok && /English/.test(r.text) && !r.data?.recommended && !r.data?.native
      && !nativeFirstScreenHint(q) && !shouldQuerySemantic(q, r, { env })
      && (await querySemanticCandidates(q, r, { env })).reason === 'english-only', r.text.slice(0, 180));
  }
}

if (process.argv[1]?.endsWith('native-discovery.mjs')) {
  const failures = [];
  await run({ check: (q, ok, details) => { if (!ok) failures.push([q, details]); } });
  assert.deepEqual(failures, []);
  console.log('PASS', name);
}
