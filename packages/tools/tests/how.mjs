// threedog how "<task>": keyword search over AI.md rows, recipe headings and the plain three.js answers (THREE.md), offline, no browser.
// Why a unit test: the ranking must be deterministic and must not match inside other words ("rain" in "terrain"), or the top hit sends an AI to the
// wrong recipe; and a task three.js does on its own (tone mapping, a render target) must answer with the three.js way first, not an engine wrapper.
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE } from '../paths.mjs';
import { installedCalls } from '../gamemap/text.mjs';
import { SYNONYMS } from '../how-words.mjs';
import { docEntries, search, tryNext, libraryHits, queryTokens, readSection } from '../how.mjs';
import { answer, card, routeModules, exampleLines, readDoc } from '../how-answer.mjs';
import { docRef, parseDocRef, docReadCommand } from 'threedog/error-hints';
import { STATIC_TOOLS } from '../threedog/mcp-extra.mjs';

export const name = 'how: offline doc search is deterministic, matches word starts only, plain three.js first, weighs rare words, knows synonyms, says when nothing fits';

export async function run({ check }) {
  const docs = join(ENGINE, 'docs');
  // one answer: a game with world() only, so pickups is absent and inventory() too; the CLI and the MCP tool print the same text
  const game = mkdtempSync(join(tmpdir(), 'how-game-'));
  try {
    writeFileSync(join(game, 'package.json'), '{"name":"g","dependencies":{"threedog":"*"}}');
    writeFileSync(join(game, 'main.js'), "import { createEngine, world } from 'threedog';\nconst engine = createEngine({});\nengine.use(world());\n");
    writeFileSync(join(game, 'AGENTS.md'), 'Keep this game-specific rule.\n');
    const save = await STATIC_TOOLS.how.run(game, { task: 'save game' });
    const topics = await STATIC_TOOLS.how.run(game, { browse: 'categories' });
    check('existing Web projects receive Web answers and keep local rules',
      save.data.recommended?.ref?.includes('04-content-save') && !save.data.native && !topics.data.native
      && !topics.text.includes('--schema') && readFileSync(join(game, 'AGENTS.md'), 'utf8') === 'Keep this game-specific rule.\n', save.text.slice(0, 170));
    const a = await answer(game, 'items and pickups'), lines = a.text.split('\n');
    check('[guard] an answer leads with one route, and it does not read as the only way', /^Recommended \(.*not the only allowed one\): /.test(lines[0]) && lines.filter(l => l.startsWith('Recommended')).length === 1, lines[0]);
    check('[guard] static hints distinguish a missing source call from an absent runtime module', /Installed \(static source hint\): world\(\)/.test(a.text) && /Not found in source: .*pickups\(\)/.test(a.text) && !a.text.includes('Not installed:') && /Missing dependency: /.test(a.text), a.text.slice(0, 500));
    check('[guard] a module a route needs and the game lacks is named with who requires it', a.data.install.absent.includes('pickups()') && a.data.install.source === 'source-hint', JSON.stringify(a.data.install));
    check('[guard] observations attach provenance (metadata, manifest, source-hint, runtime=null when disconnected)',
      Array.isArray(a.data.observations)
      && a.data.observations.some(o => o.id === 'world' && o.source === 'source-hint' && o.field === 'callPresent' && o.value === true)
      && a.data.observations.some(o => o.id === 'pickups' && o.source === 'source-hint' && o.field === 'callPresent' && o.value === false)
      && a.data.observations.some(o => o.id === 'pickups' && o.source === 'manifest' && o.field === 'package:@threedog/kits' && o.value === false)
      && a.data.observations.every(o => o.source !== 'runtime' || o.value === null),
      JSON.stringify(a.data.observations));
    const vegCardCli = await card(game, 'vegetation');
    const vegCardMcp = await STATIC_TOOLS.how.run(game, { card: 'vegetation' });
    check('[guard] CLI and MCP card(vegetation) return identical text and structured observations (unknown runtime=null)',
      vegCardCli.text === vegCardMcp.text
      && vegCardCli.data?.entry?.id === 'vegetation'
      && vegCardCli.data?.observations?.some(o => o.source === 'runtime' && o.field === 'mounted' && o.value === null)
      && vegCardCli.data?.observations?.some(o => o.source === 'manifest' && o.field === 'package:@threedog/kits' && o.value === false),
      JSON.stringify(vegCardCli.data?.observations));
    // [guard] the words a first-time author typed in the usability run lead to the section that teaches it (English task words)
    const LEADS = [['walk indoors', /23-lighting\.md "Indirect light by default/], ['indoors exposure', /23-lighting\.md "Indirect light by default/], ['equip item', /10-items-quests\.md "Equip/], ['equip gear weapon equip', /10-items-quests\.md "Equip/],
      ['open a chest', /10-items-quests\.md "Chests/], ['chest items', /10-items-quests\.md "Chests/]];
    for (const [q, want] of LEADS) { const first = (await answer(game, q)).text.split('\n')[0]; check(`[guard] how "${q}" leads to ${want.source.replace(/\\/g, '')}`, want.test(first), first.slice(0, 160)); }
    // the section text replaces the old ten-line example; the limit is the output rule's bytes (docs/testing/tool-output-sizes.md), not a line count
    check('it has the section or an example and a next route, within the 4 KB output rule', /^(Example|The section)/m.test(a.text) && /^When it does not fit: /m.test(a.text) && Buffer.byteLength(a.text) <= 4096, String(Buffer.byteLength(a.text)));
    const full = await answer(game, 'items and pickups', { full: true });
    check('--full lists the other routes, the default only counts them', /^Other routes:$/m.test(full.text) && /^Other routes: \d+ more/m.test(a.text));
    // [guard] a game that exists gets the lines to add, not a second createEngine; with no game the whole file stays the answer
    for (const q of ['pickup', 'saved game value', 'press a key on a thing', 'after a delay', 'steer the hero']) {
      const t = await answer(game, q), code = t.data.example?.join('\n') ?? '';
      check(`[guard] "${q}" in a game leads with the lines to add`, /in-an-existing-game/.test(t.data.recommended?.at ?? '') && /^Add to your game, reuse what is there/m.test(t.text) && !code.includes('createEngine') && t.data.example.length === 2, t.text.slice(0, 300));
    }
    const mcp = await STATIC_TOOLS.how.run(game, { task: 'items and pickups' });
    check('[guard] CLI and MCP how are one answer', mcp.text === a.text);
    // the most asked tasks answer with their whole example from recipe 01 (the spec "recipe 01" runs those blocks)
    for (const q of ['pickup', 'custom picture piece', 'saved game value', 'input action', 'rain effect', 'custom npc behaviour', 'custom path source']) {
      const t = await answer(ENGINE, q);
      check(`[guard] "${q}" leads with its recipe 01 section, whole`, /01-start/.test(t.data.recommended?.at ?? '') && t.data.example.length === 2 && /^Example \(complete/m.test(t.text) && t.data.next.length > 0, t.text.slice(0, 300));
    }
    check('no game folder: installed is unknown, not a guess', /Installed: unknown/.test((await answer(join(game, 'nowhere'), 'items and pickups')).text));
    check('an optional use (a has particles guard) does not count as a needed module', !routeModules("engine.has('particles') && engine.gfx.particles.emit(1)").length && routeModules('engine.gfx.particles.emit(1)').length === 1);
    check('a plain three.js answer needs nothing installed', /Installed: nothing to install/.test((await answer(game, 'tone mapping')).text));
    // health check D3: the Installed line reads the recipe page's own module list, not one phrase's section text
    const talk = (await answer(ENGINE, 'talk to npc')).text, folder = (await answer(ENGINE, 'where the picture lives')).text;
    check('[guard] a recipe route takes its modules from the page: the NPC section says characters(), a picture section does not say calendar()', /characters\(\)/.test(talk) && !/Installed: nothing to install/.test(talk) && /Installed: nothing to install/.test(folder), `${talk.slice(0, 400)} | ${folder.slice(0, 400)}`);
    // [guard] layered framing (L1 Core / L2 Primitive / L3 Optional Preset + Custom alternative before example/section) matches AI.md grouping and stays within 40 lines / 4000 bytes
    const LAYER_CASES = [
      ['save game', 'L1 Core'],
      ['after a delay', 'L1 Core'],
      ['tone mapping', 'L2 Primitive'],
      ['rigid bodies', 'L2 Primitive'],
      ['rays mouse picking', 'L2 Primitive'],
      ['placement grid', 'L2 Primitive'],
      ['water reflections', 'L2 Primitive'],
      ['items and pickups', 'L3 Optional Preset'],
      ['inventory', 'L3 Optional Preset'],
      ['talk to an npc', 'L3 Optional Preset'],
    ];
    const layerBad = [];
    for (const [q, want] of LAYER_CASES) {
      const r = await answer(game, q), ls = r.text.split('\n'), bytes = Buffer.byteLength(r.text);
      const hasTag = ls[0].startsWith(`Recommended ([${want}] `);
      const altIdx = ls.findIndex(l => l.startsWith('Custom alternative: '));
      const bodyIdx = ls.findIndex(l => /^(Example|Add to your game|The section)/.test(l));
      const altOk = want === 'L3 Optional Preset' ? (altIdx > 0 && (bodyIdx < 0 || altIdx < bodyIdx)) : altIdx === -1;
      if (!hasTag || !altOk || ls.length > 40 || bytes > 4000) layerBad.push(`${q}: ${ls[0]} (alt=${altIdx}, body=${bodyIdx}, ${ls.length}L, ${bytes}B)`);
    }
    check('[guard] how: L1/L2/L3 layer labels and Custom alternative placement match AI.md without page-mention pollution', !layerBad.length, layerBad.join(' | '));
    const installed = installedCalls("engine.use(openWorld({camera:false, water:false, settings:{sky: false}}), custom())");
    check('how and GAMEMAP expand the actual open-world preset without confusing nested options', ['world', 'sky', 'characters', 'custom'].every(k => installed.includes(k)) && !installed.includes('water'), installed.join(', '));
    check('a weak query names no recommendation',!/^Recommended/.test((await answer(game, 'qqzzxx wibble game')).text));
  } finally { rmSync(game, { recursive: true, force: true }); }
  const rain = search(docs, 'rain'), again = search(docs, 'rain');
  check('"rain" finds the weather recipe in the top 3 and never terrain', rain.slice(0, 3).some(h => /weather/.test(h.line)) && !rain.some(h => /17-terrain-plants/.test(h.line)), JSON.stringify(rain.map(h => h.line)));
  check('same query twice gives the same list', JSON.stringify(rain) === JSON.stringify(again));
  check('a hit names a recipe path, an AI.md row or THREE.md, at most 5', rain.length <= 5 && rain.every(h => /recipes\/|AI\.md|THREE\.md/.test(h.line)));
  check('English task words find the (picture) rows (brush strokes, colored shadows)', search(docs, 'brush strokes').length > 0 && search(docs, 'colored shadows').length > 0);
  check('nonsense gives no hit', search(docs, 'qqzzxx').length === 0);
  const tone = search(docs, 'tone mapping'), rt = search(docs, 'mirror render target'), bvh = search(docs, 'raycast');
  check('"tone mapping" answers with the plain three.js row first (THREE.md: set renderer.toneMapping)', /^plain three\.js .*toneMapping.*THREE\.md/.test(tone[0]?.line ?? ''), JSON.stringify(tone.map(h => h.line)));
  check('"mirror render target" answers with the plain three.js row first', /^plain three\.js · Render targets/.test(rt[0]?.line ?? ''), JSON.stringify(rt.map(h => h.line)));
  check('THREE.md is indexed: "raycast" finds the page-wide BVH change', bvh.some(h => /THREE\.md/.test(h.line) && /Ray acceleration \(BVH\)/.test(h.line)), JSON.stringify(bvh.map(h => h.line)));
  const rigid = search(docs, 'rigid bodies').map(h => h.line);
  check('a THREE.md row that names an engine API is labelled engine + three.js, not plain three.js', rigid.some(l => /^engine \+ three\.js · Rigid bodies/.test(l)) && !rigid.some(l => /^plain three\.js · Rigid bodies/.test(l)), JSON.stringify(rigid));
  check('the engine route stays in the list: at most 3 plain hits', [rain, tone, rt, bvh, search(docs, 'fog')].every(r => r.filter(h => h.line.startsWith('plain three.js')).length <= 3));
  // 时间归 calendar、天空只画：第一条是 engine.calendar（06），画天空的 08 紧跟在前三，都在 plain three.js 之前
  const dn = search(docs, 'day night').map(h => h.line), firstPlain = dn.findIndex(l => l.startsWith('plain three.js'));
  check('"day night" answers with the engine route: calendar first (time), the sky recipe in the top 3 (drawing), both before plain three.js',
    /engine\.calendar/.test(dn[0] ?? '') && /18-sky-weather-water\.md §4/.test(dn[0] ?? '') && dn.slice(0, 3).some(l => /18-sky-weather-water/.test(l)) && (firstPlain === -1 || firstPlain >= 2), JSON.stringify(dn));
  // [守] 一件事一个入口：常见任务用平常话问，第一条必须是那一个推荐入口（CONVENTIONS.md "One task, which entry"），技巧示例只能排在后面。
  // 不过时改文档关键词（AI.md 行、THREE.md、菜谱标题），不改这里的期望
  const TASKS = [
    ['simulate distant NPCs', /engine\.world|16-world\.md §1\b/],
    ['offscreen NPC simulation', /engine\.world|16-world\.md §1\b/],
    ['persistent world', /engine\.world|16-world\.md §1\b/],
  // 7b: AI.md rows are generated from the type tags (member paths + recipe pointer); the expectation names the row's own path/pointer instead of the old hand row's code snippet
    ['recoil', /15-combat/],
    // benchmark 2026-11-16: fresh AIs missed these three
    ['screen shake', /07-camera/],
    ['game time seconds', /engine\.time\.now/],
    ['explosion push physics bodies', /13-physics/],
    ['hit stop', /time\.world/],
    ['stealth vision cone', /14-nav/],
    ['pixel art', /21-picture-code/],
    ['pixel perfect camera', /21-picture-code/],
    ['smooth movement fixed step', /02-time-events/],
    ['isometric camera pan', /07-camera/],
    ['sprite character', /08-animation/],
    ['hitscan raycast weapon', /15-combat/],
    ['win lose', /15-combat/],
    ['chase camera behind car', /07-camera/],
    ['leaderboard best time', /04-content-save/],
    ['data that outlives saves', /04-content-save/],
    ['save high scores persist best lap times', /04-content-save/],
    ['ride a boat', /06-control-input/],
    ['choice cursor', /11-ui/],
    ['applyEffects', /THREE\.md/],
    ['move the player by script', /06-control-input/],
    ['elevator', /06-control-input/],
    ['climb', /01-start/],
    ['moving platform', /15-combat|06-control-input/],
    ['playthrough script clean start', /28-dev-tools/],
    ['make windows glow at night', /uNight/],
    ['close a dialogue', /close a dialogue/],
    ['pick a dialogue choice', /Pick a dialogue choice/],
    ['teleport the player in a test', /dev\.state\.apply\(\{ pos \}\)/],
    // 0.5 acceptance: "game test" led to the dev bridge, the spec-file example sat unindexed in COMMANDS.md
    ['game test', /A game test.*tests\/specs\/.*COMMANDS\.md/],
    ['write a test for my game', /A game test.*tests\/specs\//],
    ['teleport the player far away', /engine\.stream/],
    ['settings turn off my effect', /11-ui/],
    ['quality menu disable custom post effect', /11-ui\.md §6/],
    ['set the time of day', /engine\.calendar/],
    ['day night cycle', /engine\.calendar/],
    ['seasons', /engine\.calendar/],
    ['speed up time', /engine\.mod/],
    ['timer after 3 seconds', /02-time-events\.md §1/],
    ['bullet time on enemies', /engine\.mod/],
    ['many bullets', /engine\.swarm/],
    ['enemy crowd', /engine\.swarm/],
    ['thousands of projectiles', /15-combat/],
    ['add a fixed camera', /cameras\.add/],
    ['switch camera at runtime', /cameras\.add/],
    ['third person camera', /followRig/],
    ['soft shadows under props', /on by default.*post\.get\('ao'\)/],
    ['ambient occlusion in a code-built model', /bakeVertexAO/],
    ['wet road after rain', /engine\.weather/],
    ['puddles', /engine\.weather/],
    ['many torches', /lightPool/],
    ['change the sun intensity', /sun\.intensity/],
    ['environment lighting reflections', /engine\.gfx\.sky/],
    ['baked light probes', /\.probes/],
    ['bloom', /24-post/],
    // 0.8: words a player uses for depth of field must name dof (they used to land on the shadows row)
    ['blur background', /dof/], ['focus blur', /dof/], ['bokeh', /dof/], ['miniature', /dof/], ['tilt shift', /dof/], ['cinematic', /dof/],
    ['add a post processing pass', /engine\.gfx\.post\.add/],
    ['tone mapping', /toneMapping/],
    ['save game', /04-content-save\.md §5/],
    ['pathfinding', /14-nav.md §2/],
    ['pick up items', /\.pickups/],
    ['talk to an npc', /09-npc-dialogue\.md §1/],   // the conversation first; the bubble form is the next test (health check D3)
    ['bark over an npc head', /channel: 'bubble'/],
    ['pause the game for a menu', /05-flow.md §6/],
    ['build on a grid', /engine\.grids/],
    ['inventory', /engine\.inventory/],
    // WebGPU 路线只有一个入口：recipe 22（开法、TSL 材质、引擎函数都从那里读）
    ['webgpu', /22-shaders/],
    ['webgpu renderer', /22-shaders/],
    ['tsl', /22-shaders/],
    ['tsl shader', /22-shaders/],
    ['node material', /22-shaders/],
    // K2 pilot: regression guards for the four K1 how misses (player creation, camera rigs, physics entry, resource disposal)
    ['create walking player placeAt possess', /01-start\.md §7|players\.add/],
    ['camera followRig switch priority photo', /recipe 07|07-camera/],
    ['physics rigid body colliders rays', /engine\.rigid\.add.*recipe 13|13-physics\.md §3/],
    ['dispose destroy unuse release clear remove resource', /engine\.remove\(obj\).*assets\.release\(name\).*engine\.unuse\(name\).*engine\.dispose\(\).*THREE\.md §5/],
  ];
  // library hits come from name and summary, show the pull command, and are printed after the docs hits (they are not part of search())
  const libList = [{ name: 'rain', kind: 'picture', summary: 'Rain: slanted line segments in the vertex shader' }, { name: 'sea-night', kind: 'picture', summary: 'night sea colors' }];
  const lh = libraryHits(libList, 'rain'), none2 = libraryHits(libList, 'qqzzxx');
  check('how also lists library entries by name and summary, with the pull command', lh.length === 1 && /library · rain \(picture\).*threedog lib pull rain/.test(lh[0]) && none2.length === 0, JSON.stringify(lh));
  // [guard] full sentences, casual and player wording (queries a first-time AI actually typed, which the old version answered wrong first): rarity weighs common words down, how-words.mjs synonym groups,
  // camelCase splitting. The first result must be on target. When it is wrong, first see whether the docs lack the word (an AI.md line, a recipe title) or a synonym group does, and fix that, not the expectation here
  const SPOKEN = [
    ['game is slow, find why fps drops', /27-perf/],
    ['low fps stutter', /27-perf/],
    // look-dev lives in the gallery (recipe 20), textures from nodes in recipe 22: no tool of their own, so how must reach the sections
    ['look at one material alone under studio light', /Look-dev/],
    ['turntable a shader', /Look-dev/],
    ['seamless tiling texture', /Textures from nodes/],
    ['bake a tsl node into a texture', /Textures from nodes/],
    ['performance', /27-perf/],
    ['custom sky', /engine\.gfx\.sky\.replace/],
    ['volumetric fog', /24-post/],
    ['god rays', /24-post/],
    ['top-down farm: place on grid, crops grow over days, sell at shop', /16-world\.md §3|16-world|engine\.grids/],
    ['save', /04-content-save\.md §5/],
    ['2D side-scroller with sprites and dynamic lights', /07-camera.md §8|01-start.md §14/],   // the 2D starts (01 §14) also teach a side-scroller: both lead to it,
    ['sprite lighting normal map 2d', /08-animation.md §5|01-start.md §14/],   // §14 is the 2D start: it names 2D too, both are fair answers,
    ['push boxes with physics puzzle', /engine\.rigid|13-physics/],
    ['can the player push rigid bodies', /13-physics/],
    ['third person character running and jumping on terrain', /addPlayer|presets\.player/],
    // Phrasings that earlier blind tests asked but only got third-person results for, or nothing (2026-11-10)
    ['first person walk collide custom geometry walls', /01-start\.md §13/],
    ['cave echo dripping sounds by place', /12-audio\.md §3/],
    ['spot light lamp that follows the player with shadows', /A light the player carries/],
    ['my own toon material with color bands and outline', /ShaderMaterial|22-shaders/],
    ['rainy night street with wet ground, street lamps and fog', /weather|lightPool/],
    ['sky color for my shader', /uSkyHorizon|Sky color for my shader/],
    ['horizon color', /Sky color for my shader/],
    ['title start continue', /Title -> start -> continue/],
    // the judging map (recipe 26): asked as a wish, not as a knob name
    ['make it look good', /26-judge-picture/],
    ['tune the (picture)', /26-judge-picture/],
    ['look prettier', /26-judge-picture/],
    ['visual polish', /26-judge-picture/],
    // a game-wide model setup and one node of a kit file (20-models-assets.md 2f), asked the way a game report put them
    ['post-process every model the engine spawns', /20-models-assets.*Every model through one setup/],
    ['reference a node inside a multi-part glb', /20-models-assets.*multi-part GLB/],
    // M6: asset reuse decision table (advisory only, no new API)
    ['when to bake a static model vs runtime gen cache vs lib', /20-models-assets.*Choosing how to reuse an asset/],
    ['reuse a model across two games', /20-models-assets.*Choosing how to reuse an asset/],
    ['fixed building bake to glb', /20-models-assets.*Choosing how to reuse an asset/],
    // P2-3: ribbon / blade trails discoverability
    ['sword trail', /25-particles-decals.*Ribbon trails/],
    ['ribbon trail', /25-particles-decals.*Ribbon trails/],
    // P2-4 & 3.3 primitives AI discoverability guards (addDsp, addSpring/setMorph, toonBand/orderedDither, renderProfile)
    ['audio compressor', /12-audio.*Lightweight WebAudio DSP/],
    ['highpass eq dsp', /12-audio.*Lightweight WebAudio DSP/],
    ['spring bone', /08-animation/],
    ['morph target', /08-animation/],
    ['toonBand', /22-shaders/],
    ['ordered dither', /22-shaders/],
    ['renderProfile', /21-picture-code/],
    ['unlit flat', /21-picture-code/],
    // P2-5: offline Blender batch export and audio check/transcode discoverability
    ['transcode wav to ogg ffmpeg', /COMMANDS\.md.*assets audio/],
    ['batch export blend files headless blender', /19-level-blender|build-blender/],
    // E1-E6: pre-installed art & audio ecosystem packages (English first-hit guards)
    ['tsl procedural textures voronoi hologram', /22-shaders|@threedog\/shaders/],
    ['3d lut cube color grading tsl', /22-shaders|@threedog\/shaders/],
    ['volumetric 3d clouds beer cloud shadows', /18-sky-weather-water.*Volumetric 3D clouds|@threedog\/shaders/],
    ['procedural tree ez-tree bush grass clump rock', /17-terrain-plants|@threedog\/flora/],
    ['3d wfc modular building dungeon road network', /16-world.*21|@threedog\/arch/],
    ['csg boolean mesh fracture verlet cloth rope', /25-particles-decals|@threedog\/vfx/],
    ['vrm avatar mtoon node material stylized quadruped', /08-animation.*13|@threedog\/characters-ext/],
    ['3d world space text floating damage numbers spatial panel', /11-ui.*8|@threedog\/characters-ext/],
    ['procedural zzfx sfx physical footsteps adaptive music', /12-audio.*11|@threedog\/synth/],
  ];
  const off = SPOKEN.map(([q, want]) => [q, search(docs, q)[0]?.line ?? '(none)', want]).filter(([, first, want]) => !want.test(first));
  check(`${SPOKEN.length} whole-sentence / spoken queries: the first answer is the right recipe or row`, off.length === 0, off.map(([q, l]) => `"${q}" -> ${l}`).join('\n'));
  // say so when nothing fits: no entry covers enough of the query's weight -> weak, plus the words that appear nowhere in the docs; the CLI then says "not found, try these words / read AI.md line ..."
  const weak = search(docs, 'camera wibble boss'), none = search(docs, 'qqzzxx');
  check('a query the docs barely cover is marked weak and names the words the docs never use', weak.weak === true && weak.unknown.includes('wibble') && !weak.unknown.includes('boss'), JSON.stringify({ weak: weak.weak, unknown: weak.unknown }));
  check('a word only its synonym appears for is not reported as unknown (rainy, the docs say rain)', !search(docs, 'rainy street').unknown.includes('rainy'), JSON.stringify(search(docs, 'rainy street').unknown));
  check('a good hit is not marked weak (a long sentence with a right first answer)', SPOKEN.every(([q]) => !search(docs, q).weak), SPOKEN.filter(([q]) => search(docs, q).weak).map(([q]) => q).join(', '));
  // [guard] the weak verdict reads the list: a query spread over rows is answered even though no one row holds a third of it (judged on one row, rewording that row flipped the answer to "no match")
  const fake = mkdtempSync(join(tmpdir(), 'how-weak-'));
  writeFileSync(join(fake, 'AI.md'), ['alpha', 'bravo', 'charlie', 'delta'].map(w => `| ${w} task | \`engine.${w}\` | 01-a.md |`).join('\n'));
  const spread = search(fake, 'alpha bravo charlie delta echo foxtrot golf'), thin = search(fake, 'alpha echo foxtrot golf hotel india');
  rmSync(fake, { recursive: true });
  check('[guard] weak reads the whole list: words spread over rows are a match, one word of six is not', spread.weak === false && thin.weak === true, JSON.stringify({ spread: spread.weak, thin: thin.weak }));
  // [guard] a command-line question reaches the command's row in COMMANDS.md (its two tables are entries), not a recipe title that shares a word
  const cmdQs = ['list art resources of one game on one page', 'count draw calls of one steady frame headless'];
  check('[guard] how: a command-line question has the COMMANDS.md row as its first hit', cmdQs.every(q => /^COMMANDS\.md · /.test(search(docs, q)[0]?.line ?? '')), cmdQs.map(q => search(docs, q)[0]?.line.slice(0, 60)).join(' | '));
  // [guard] a weak answer is the closest three, one line each: no section text or paragraph under them (a long list of half-matches reads like an answer)
  const weakText = (await answer(game, 'camera boss qqzz')).text, listedLines = weakText.split('\n').filter(l => /^\d\. /.test(l));
  check('[guard] how: "no good match" lists at most three closest hits, one line each', /^No good match/.test(weakText) && listedLines.length >= 1 && listedLines.length <= 3 && !/^\s+read: /m.test(weakText) && weakText.length < 3000, weakText.slice(0, 600));
  // [guard] a recipe's card and a section's first bullet do not rank: they name other sections and one item, not this section
  const fake2 = mkdtempSync(join(tmpdir(), 'how-rank-'));
  mkdirSync(join(fake2, 'recipes'));
  writeFileSync(join(fake2, 'recipes', '01-a.md'), '# Top\n\n> **Sections:** 1 Zebra crossing\n\n## 1. Zebra crossing\nHow to paint one.\n\n## 2. Rules\n- one lamp near a yak\n');
  const zebra = search(fake2, 'zebra crossing'), yak = search(fake2, 'yak');
  rmSync(fake2, { recursive: true });
  check('[guard] the section answers, not the list of sections above it; a bullet word ranks nothing', /Zebra crossing/.test(zebra[0]?.line) && zebra.length === 1 && yak.length === 0, JSON.stringify([zebra, yak]));
  check('the "nothing found" hint says what to try and where to read', /2-4 English task words/.test(tryNext(none)) && /AI\.md/.test(tryNext(none)) && /qqzzxx/.test(tryNext(none)), tryNext(none));
  // [guard] the MCP how tool gives the same hint as the CLI (it once answered a bare "No match" with no words to try) ('camera boss qqzz': the weak query needs a word no doc uses; 'camera shake boss' became a real answer)
  const mNone = await STATIC_TOOLS.how.run(ENGINE, { task: 'qqzzxx' }), mWeak = await STATIC_TOOLS.how.run(ENGINE, { task: 'camera boss qqzz' });
  check('[guard] MCP how: no match and a weak match carry the CLI hint (words the docs never use, 2-4 task words)',
    /Search words are English/.test(mNone.text) && /qqzzxx/.test(mNone.text) && /No good match/.test(mWeak.text) && /boss/.test(mWeak.text), mNone.text + ' | ' + mWeak.text.slice(0, 200));
  // [guard] a route without code never shows another system's example as its own
  const quiet = { line: 'api/hud.md · hud.show', at: 'api/hud.md', para: '', blocks: [] }, foreign = { at: 'recipes/18-sky-weather-water.md#rain', blocks: ['engine.use(weather());'], line: '' }, sameSystem = { at: 'recipes/20-x.md#a', blocks: ['engine.hud.show();'], line: '' };
  check('[guard] how: an example from another system is not borrowed', exampleLines(quiet, [quiet, foreign], false).code.length === 0 && /none in the docs/.test(exampleLines(quiet, [quiet, foreign], false).lines[0]));
  check('[guard] how: a route may show a block of its own module', exampleLines(quiet, [quiet, foreign, sameSystem], false).code[0] === sameSystem.blocks[0]);
  const oneLine = t => !t.includes('\n') && t.length < 140 && /how --browse/.test(t) && /Search words are English/.test(t) && /docs\/AI\.md/.test(t);
  const ru = await answer(game, 'дождь'), mixed = await answer(game, 'дождь rain'), accent = await answer(game, 'música'), unknownZh = await answer(game, '阿巴阿巴');
  check('[guard] how: unsupported and mixed scripts return one short diagnostic', [ru, mixed, accent, unknownZh].every(r => !r.ok && oneLine(r.text)), `${ru.text} | ${unknownZh.text}`);
  // Core English task words route directly to the right engine answer, CLI === MCP, within output budget
  const englishCases = [
    ['day night cycle', /engine\.calendar|18-sky-weather-water/],
    ['inventory shop', /engine\.inventory|10-items-quests/],
    ['rootMotion rootDelta roll animation character', /08-animation.md.*8|Root motion/],
    ['undrawn mesh hidden', /COMMANDS\.md · threedog inspect/],
    ['rain weather', /weather|Rain effect/],
    ['audio filter lowpass', /12-audio/],
    ['slow motion', /02-time-events/],
    ['sword slash ribbon trail', /25-particles-decals[\s\S]*addTrail/],
    ['audio dsp compressor', /12-audio[\s\S]*addDsp/],
    ['audio dsp highpass', /12-audio[\s\S]*addDsp/],
    ['addSpring spring bones', /08-animation/],
    ['setMorph morph targets', /08-animation/],
    ['orderedDither dither', /22-shaders/],
    ['renderProfile unlit-flat stylized-toon', /21-picture-code[\s\S]*renderProfile/],
    ['assets audio convert ffmpeg ogg', /assets audio/],
    ['assets audio check wav ogg', /assets audio/],
    ['assets build-blender blend glb', /build-blender/],
    // E1-E6: English first-hit guards for all 6 ecosystem packages
    ['volumetric clouds beer shadows', /18-sky-weather-water[\s\S]*attachVolumetricClouds/],
    ['tslTextures procedural textures shaders', /22-shaders[\s\S]*@threedog\/shaders/],
    ['lut3d cube lut shaders', /22-shaders[\s\S]*lut3d/],
    ['createTree procedural flora', /17-terrain-plants[\s\S]*@threedog\/flora/],
    ['createModularBuilding procedural architecture', /16-world[\s\S]*@threedog\/arch/],
    ['solveWfc3D wfc procedural architecture', /16-world[\s\S]*solveWfc3D/],
    ['generateDungeon procedural architecture', /16-world[\s\S]*generateDungeon/],
    ['generateRoadNetwork procedural architecture', /16-world[\s\S]*generateRoadNetwork/],
    ['csgBoolean manifoldBoolean vfx', /25-particles-decals[\s\S]*csgBoolean/],
    ['fractureMesh spawnFractureRigids vfx', /25-particles-decals[\s\S]*fractureMesh/],
    ['createVerletCloth cloth vfx', /25-particles-decals[\s\S]*createVerletCloth/],
    ['loadVrm vrm avatar MToonNodeMaterial', /08-animation[\s\S]*loadVrm/],
    ['createText3D 3d world-space text', /11-ui[\s\S]*createText3D/],
    ['createSpatialPanel spatial panels', /11-ui[\s\S]*createSpatialPanel/],
    ['synthSfx registerSfx zzfx synth', /12-audio[\s\S]*synthSfx/],
    ['createFootstepSynth procedural footsteps synth', /12-audio[\s\S]*createFootstepSynth/],
    ['createAdaptiveMusic adaptive music synth', /12-audio[\s\S]*createAdaptiveMusic/],
  ];
  const englishBad = [];
  for (const [q, re] of englishCases) {
    const r = await answer(game, q), mr = await STATIC_TOOLS.how.run(game, { task: q });
    if (!/^Recommended /.test(r.text) || !re.test(r.text) || r.text !== mr.text || r.text.split('\n').length > 40 || Buffer.byteLength(r.text) > 4000)
      englishBad.push(`${q} -> ${r.text.split('\n')[0]} (${r.text.split('\n').length}L, ${Buffer.byteLength(r.text)}B)`);
  }
  check('[guard] how: English queries hit the right route directly (CLI === MCP, <= 40 lines, <= 4000 B)', !englishBad.length, englishBad.join(' | '));
  // English words that match nothing: the short line, then AI.md's domains (pick one instead of guessing more words), still short
  const miss = (await answer(game, 'qqzzxx')).text, [first, next] = miss.split('\n');
  check('[guard] how: nothing found answers in one short line, then the domains', oneLine(first.replace('No match for "qqzzxx". ', '')) && /^Domains/.test(next) && miss.length < 2048, miss);
  // [guard] section pointers (review 2026-11-09): a heading with quotes reads back as itself, a broken selector is no pointer, and the printed command
  // needs no quotes, so a heading with an apostrophe cannot break it in bash or PowerShell
  const quoted = 'Check "advance 10h normally == skip 10h"';
  check('[guard] docRef: a heading with quotes round-trips', parseDocRef(docRef('recipes/49-x.md', quoted))?.title === quoted);
  check('[guard] docRef: a broken selector is no pointer', ['recipes/07-camera.md §不存在', 'recipes/07-camera.md §1.2', 'recipes/07-camera.md §1 tail'].every(r => parseDocRef(r) === null) && parseDocRef('recipes/a.md#中文-x')?.anchor === '中文-x');
  const cmd = docReadCommand(docRef('recipes/09-npc-dialogue.md', "Avoidance (NPCs don't clump)"));
  check('[guard] docRef: the read command has no quote of any kind', !/['"]/.test(cmd) && /--read recipes\/09-npc-dialogue\.md#avoidance-npcs-dont-clump --full$/.test(cmd), cmd);
  const back = readDoc(cmd.replace(/^threedog how --read | --full$/g, ''));
  check('[guard] how --read: the printed command opens the section, and always says how to get all of it', back.ok && /^##+ Avoidance/.test(back.text) && /threedog how --read \S+ --full$/.test(back.text), back.text.slice(0, 200));
  // [guard] how --read <api name> (how-field.mjs): one option by name from the API pages, through a method's option type, the createEngine options and a page's
  // properties; a typo gets close names, never a guess. The MCP tool takes the same field, so the two cannot answer differently
  const field = n => readDoc(n).text;
  check('[guard] how --read InteractPart.once prints that one field of InteractPart', /^InteractPart\.once \(api\/interactions\.md\)\n {2}`once\?: boolean`/.test(field('InteractPart.once')) && field('InteractPart.once').split('\n').length <= 4, field('InteractPart.once'));
  check('[guard] how --read: createEngine options, engine.<module>.<method>, a type with its fields', /`budget\?: BudgetLimits`/.test(field('createEngine.budget')) && /saves\.autosave\(minutes/.test(field('engine.saves.autosave'))
    && /fields: .*\bonce\b.*\bspent\b/.test(field('InteractPart')), field('InteractPart'));
  check('[guard] how --read: an unknown name is not ok and lists close names', !readDoc('interactions.pic').ok && /Close: .*interactions\.pick/.test(field('interactions.pic')), field('interactions.pic'));
  // [guard] review 2026-11-09 (docs/plans/done/research/2026-11-09-gpt-review-agent-entry.md): a named option heading ("followRig options"), two levels through a field's type,
  // a type it extends, an inline { files? } in the signature, and a namespace typed wrong; each once answered "unknown"
  for (const [name, re] of [['followRig.pointerLock', /^FollowRigOptions\.pointerLock /], ['createEngine.budget.fps', /^BudgetLimits\.fps /], ['PlayerBodyOptions.speed', /^CharacterOptions\.speed /],
    ['saves.exportFile.files', /^saves\.exportFile\.files \(an inline option/], ['engine.onFixed.channel', /^engine\.onFixed\.channel /]]) check(`[guard] how --read ${name}`, readDoc(name).ok && re.test(field(name)), field(name));
  check('[guard] how --read: a namespace typed wrong gets the whole name back', /Close: interactions\.pick\./.test(field('interactons.pick')), field('interactons.pick'));
  check('[guard] the MCP how tool reads the same name', (await STATIC_TOOLS.how.run(game, { read: 'InteractPart.once' })).text === field('InteractPart.once'));
  // [guard] the whole answer, with its section and Signatures line, stays within the output rule in bytes and lines
  const long = await answer(game, 'save and load the game');
  check('[guard] how: the answer with its section and Signatures is at most 4000 bytes and 40 lines', Buffer.byteLength(long.text) <= 4000 && long.text.split('\n').length <= 40 && /^The section/m.test(long.text) && /^Signatures: /m.test(long.text) && long.data.signatures?.length >= 1 && !!long.data.ref && /--read \S+ --full$/m.test(long.text), `${Buffer.byteLength(long.text)} B, ${long.text.split('\n').length} lines`);
  // [guard] R20-2: a pointer that climbs out of the docs folder reads nothing (it printed any .md on the disk)
  check('[guard] readSection refuses a pointer outside the docs folder', readSection(docs, '../../../README.md') === null && readSection(docs, '../README.md') === null);
  // [guard] R15-6: MCP snap / picture_compare keep to a plain name / a .png inside the game
  { const T = (await import('../threedog/mcp-tools.mjs')).TOOLS, bad = (t, a) => { try { T[t].args(a); return false; } catch { return true; } };
    check('[guard] MCP shot name and picture_compare out cannot leave the game', bad('shot', { name: '../../x.js' }) && bad('shot', { name: 'a.js' }) && !bad('shot', { name: 'shot-1' }) && bad('picture_compare', { reference: 'a.png', screenshot: 'b.png', out: 'C:/x/f.json' }) && bad('picture_compare', { reference: 'a.png', screenshot: 'b.png', out: '../x.png' }) && !bad('picture_compare', { reference: 'a.png', screenshot: 'b.png', out: 'shots/s.png' })); }
  // [guard] readSection compresses long leading prose so the first complete closed ```js block fits whole
  const fakeCode = mkdtempSync(join(tmpdir(), 'how-code-'));
  try {
    mkdirSync(join(fakeCode, 'recipes'));
    const prose = Array.from({ length: 12 }, (_, i) => `Leading explanation line ${i + 1} with extra detail.`).join('\n');
    writeFileSync(join(fakeCode, 'recipes', '01-c.md'), `# Top\n\n## 1. Setup\n${prose}\n\`\`\`js\nconst a = 1;\nconst b = 2;\n\`\`\`\nTail line.\n`);
    const sec = readSection(fakeCode, 'recipes/01-c.md §1', { max: 2000, maxLines: 8, indent: 2 });
    const fences = (sec.text.match(/^```/gm) ?? []).length;
    check('[guard] readSection: compresses long leading prose to keep the first closed ```js block intact', sec.text.includes('const b = 2;') && fences === 2 && sec.text.split('\n').length === 8 && sec.more.startsWith('…'), sec.text);
    const file = join(fakeCode, 'recipes', '01-c.md');
    writeFileSync(file, ['# Top', '## 1. Setup', '```txt', 'not prose', '## Imaginary', '```', 'Guide.', '```js', '# embedded', '```'].join('\n'));
    const rows = docEntries(fakeCode), setup = rows.find(h => h.title === '1. Setup');
    check('[guard] examples keep code headings out of the index and prose', rows.length === 2 && setup?.para === 'Guide.' && setup.snip === 'Guide.' && setup.blocks.join() === '# embedded');
    const words = SYNONYMS.flat().map(w => w.toLowerCase());
    check('[guard] one sense per synonym, weapon stays literal', new Set(words).size === words.length && !words.includes('weapon'));
    check('equipment and shooting keep separate routes', /10-items-quests/.test(search(docs, 'equip gear weapon equip')[0]?.ref) && /15-combat/.test(search(docs, 'hitscan raycast weapon')[0]?.ref));
    const library = [{ name: 'orchid' }, { name: 'orchid-telescope' }];
    check('library matches both concepts of a pair and two of three', libraryHits(library, 'orchid telescope').length === 1 && libraryHits(library, 'orchid telescope harbor').length === 1);
    for (const [key, terms, weak] of [['both', ['orchid', 'orchid', 'telescope', 'telescope'], false], ['one', ['orchid', 'telescope', 'orchid', 'telescope'], true]]) {
      const d = join(fakeCode, key); mkdirSync(d);
      const table = terms.map((word, i) => '| ' + (i < 2 ? 'dup' : 'alt') + ' | ' + word + ' | x |');
      writeFileSync(join(d, 'AI.md'), table.concat(Array.from({ length: 70 }, (_, i) => '| filler' + i + ' | abc | q |')).join('\n'));
      const answers = search(d, 'orchid telescope tundra', 2);
      check('[guard] coverage after deduplication: ' + key, answers.weak === weak, JSON.stringify(answers));
    }
  } finally { rmSync(fakeCode, { recursive: true, force: true }); }
  check('[guard] how: mixed scripts never return partial English results', !mixed.ok && oneLine(mixed.text) && !mixed.data.recommended, mixed.text.slice(0, 200));
  check('[guard] how: a plain English task is not told to use English', !/Search words are English/.test((await answer(game, 'rain')).text));
  check('[guard] how: word forms reach the docs word (losing -> lose, enemies -> enemy)', queryTokens('losing').concepts[0].alts.some(x => x.a === 'lose') && queryTokens('enemies').concepts[0].alts.some(x => x.a === 'enemy'));
  // [guard] plain task words reach api pages and recipe/COMMANDS text, not only the AI.md rows; "never used" is said only after a search of every docs line.
  // The queries are not the ones from the test reports: a word of an api line (jingle is not in it, victory is), a word that is only a form of a docs word, a word only in a body line
  const at = (q, re, n = 5, o) => search(docs, q, n, o).some(h => re.test(h.line));
  check('api names are found by task words: "victory jingle" -> music.playStinger, "interrupt keys typo" does not fail, "wheel suspension" -> rigid',
    at('victory jingle', /music\.playStinger/) && at('wheel suspension', /rigid/), JSON.stringify(search(docs, 'victory jingle').map(h => h.line)));
  check('a word only in a recipe body line is found ("dissolve" sits in recipe 20 under a heading about something else)', at('dissolve', /20-models-assets/),
    JSON.stringify(search(docs, 'dissolve').map(h => h.line)));
  const fakeDocs = mkdtempSync(join(tmpdir(), 'how-lines-'));
  mkdirSync(join(fakeDocs, 'recipes'));
  writeFileSync(join(fakeDocs, 'recipes', '01-a.md'), '# Alpha\n\n## 1. Basics\nStart here.\n\nThe zeppelin mooring is a body line, under no heading that names it.\n');
  const zep = search(fakeDocs, 'zeppelin mooring'), nope = search(fakeDocs, 'zeppelin submarine');
  rmSync(fakeDocs, { recursive: true });
  check('a word only in a recipe body line is found, and a word in no line is the only one reported unused', zep.length > 0 && zep.unknown.length === 0 && nope.unknown.join() === 'submarine', JSON.stringify({ zep, unknown: nope.unknown }));
  // renderer: in a TSL game the GLSL-only row is not the first answer for a shader task. No GLSL game is left to test the other half with:
  // WebGLRenderer was removed and the docs carry no GLSL-only row any more (THREE.md's onBeforeCompile row is the only one left, a pointer to TSL)
  const own = search(docs, 'custom shader material', 5, { renderer: 'webgpu' });
  check('renderer orders shader answers: a TSL game does not start with a GLSL-only row', !/onBeforeCompile/.test(own[0]?.line ?? '') && own.length > 0, JSON.stringify(own.map(h => h.line.slice(0, 80))));
  const shaderHits = ['custom sky shader', 'custom shader on a material'].flatMap(q => search(docs, q, 5, { renderer: 'webgpu' }));
  check('[guard] a WebGPU game is not shown GLSL as the answer: no GLSL sample printed under a row, and no onBeforeCompile row first',
    !shaderHits.some(h => /ShaderMaterial|onBeforeCompile/.test(h.para ?? '')) && !/onBeforeCompile/.test(search(docs, 'custom sky shader', 5, { renderer: 'webgpu' })[0]?.line ?? ''), JSON.stringify(shaderHits.map(h => h.para)));
  const wrong = TASKS.map(([q, want]) => [q, search(docs, q)[0]?.line ?? '(none)', want]).filter(([, first, want]) => !want.test(first) || /technique examples/.test(first));
  check(`${TASKS.length} common tasks: the first answer is the one recommended entry, never a technique example`, wrong.length === 0, wrong.map(([q, l]) => `"${q}" -> ${l}`).join('\n'));
}
