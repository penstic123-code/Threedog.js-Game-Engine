// Exercise the CLI's workspace selection as well as the MCP handler. Source is read, never run.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE, TOOLS } from '../paths.mjs';
import { STATIC_TOOLS } from '../threedog/mcp-extra.mjs';
import { answer, card, readDoc } from '../how-answer.mjs';
import { projectFacts } from '../how-project.mjs';

export const name = 'how products: CLI and MCP identify the host independently of the entry filename';

export async function run({ check }) {
  const root = mkdtempSync(join(tmpdir(), 'td-how-products-'));
  const query = async (dir, task) => {
    const cli = spawnSync(process.execPath, [join(TOOLS, 'bin', 'threedog.mjs'), 'how', task],
      { cwd: dir, windowsHide: true, encoding: 'utf8' });
    const result = await STATIC_TOOLS.how.run(dir, { task });
    check('CLI and MCP agree for ' + dir + ' / ' + task,
      cli.status === 0 && cli.stdout.trim() === result.text.trim(), cli.stderr || cli.stdout.slice(0, 220));
    return result;
  };
  try {
    for (const entry of ['main.js', 'src/main.ts', 'src/bootstrap.js', 'main.mjs']) {
      const dir = join(root, 'web-' + entry.replace('/', '-'));
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' }, dependencies: { threedog: '*' } }));
      writeFileSync(join(dir, 'index.html'), '<script type="module" src="/' + entry + '"></script>');
      writeFileSync(join(dir, entry), 'throw Error("offline");\nengine.use(photo());');
      const result = await query(dir, 'take a screenshot');
      check('Browser page uses its own source hints for ' + entry,
        !result.data.native && result.data.install?.installed.includes('photo()') && !result.text.includes('--schema'), result.text.slice(0, 240));
      const perf = await query(dir, 'measure frame time');
      check('Web timing points to browser CPU measurements for ' + entry,
        !perf.data.native && perf.data.recommended?.ref === 'recipes/27-perf.md §1'
        && perf.text.includes('engine.dev.inspect.perf().cpuMs'), perf.text.slice(0, 240));
    }
    const web = join(root, 'web-main.js');
    writeFileSync(join(web, 'main.js'), [
      "import { photo as pictures } from '@threedog/kits/photo';",
      "const help = 'engine.use(inventory())';",
      'engine.use (pictures());',
    ].join('\n'));
    writeFileSync(join(web, 'src', 'other.ts'), "import * as TD from 'threedog'; const x: number = 0; engine.use(TD.world());");
    writeFileSync(join(web, 'src', 'scopes.ts'), [
      "import { sky as makeSky } from 'threedog';",
      "import * as TD from 'threedog';",
      "import { custom as music } from './local';",
      "function install(makeSky, TD) { engine.use(makeSky(), TD.inventory(), music()); }",
    ].join('\n'));
    const seen = projectFacts(web).calls;
    check('source hints respect import aliases, namespaces and quoted examples', seen.has('photo') && seen.has('world') && !seen.has('inventory'), [...seen].join());
    check('local factories and shadowed imports are not engine modules', !seen.has('sky') && !seen.has('music') && !seen.has('inventory'), [...seen].join());
    for (const [entry, names] of [['procedural-town', ['gen', 'hlod']], ['styletest', ['particles', 'lightPool']]]) {
      const calls = projectFacts(join(ENGINE, 'examples', entry)).calls;
      check('relative engine imports in ' + entry, names.every(name => calls.has(name)), [...calls].join());
    }
    for (const [task, ref, method] of [
      ['prewarm scene chunks', '27-perf.md', 'gfx.prepare'],
      ['check building overlap', '16-world.md', 'inspectLayout'],
      ['add a building', '16-world.md', 'createModularBuilding'],
      ['lit materials', '23-lighting.md', 'MeshStandardMaterial'],
      ['place lights', '23-lighting.md', 'PointLight'],
      ['read GPU time', '27-perf.md', 'cpuMs'],
      ['switch quality', '11-ui.md', 'applyPreset'],
    ]) {
      const r = await answer(web, task);
      check('Web guide opens the owning section for ' + task, r.data.recommended?.ref.includes(ref) && r.text.includes(method), r.text.slice(0, 180));
    }
    const conflict = await STATIC_TOOLS.how.run(web, { task: 'save game', card: 'photo' });
    check('MCP refuses conflicting lookup modes', !conflict.ok && /task/.test(conflict.text) && /card/.test(conflict.text));
    const categories = await STATIC_TOOLS.how.run(web, { read: ' ', browse: ' categories ' });
    check('MCP ignores whitespace in mode selection', categories.ok && categories.data?.categories?.length > 0);
    const webPart = await answer(web, 'add a browser module', { full: true });
    check('a browser task never selects the Native WebView2 guide', !webPart.text.includes('On native (WebView2)'));
    const native = join(root, 'native');
    mkdirSync(join(native, 'level'), { recursive: true });
    writeFileSync(join(native, 'package.json'), JSON.stringify({ scripts: { start: 'node threedog-native.mjs level/game.mjs' } }));
    writeFileSync(join(native, 'level', 'game.mjs'), 'throw Error("offline");');
    writeFileSync(join(native, 'index.html'), '<canvas></canvas>');
    writeFileSync(join(native, 'main.js'), 'throw Error("UI");');
    const shot = await query(native, 'take a screenshot');
    check('The Native launcher wins even with a browser UI and a nested entry',
      shot.data.native?.topic === 'capture.frame', shot.text.slice(0, 250));
    const timing = await query(native, 'measure frame time');
    check('Native timing retains its own profiler', timing.data.native?.topic === 'profiler.gpu', timing.text.slice(0, 250));
    for (const [q, topic] of [['prewarm scene chunks', 'gfx.prepare'], ['check building overlap', 'geometry.layout'],
      ['place lights', 'lighting.local'], ['add a point light', 'lighting.local'], ['add a spot light', 'lighting.local']]) {
      const r = await answer(native, q);
      check('Native task reaches its owner: ' + q, r.data.native?.topic === topic, r.text.slice(0, 180));
    }
    const layout = await answer(native, 'inspectLayout');
    check('a named export leads to its specific Native guide', layout.text.includes('--schema geometry.layout') && !layout.data.recommended);
    const pointer = readDoc('capture.frame', { dir: native });
    const step = readDoc('engine.step', { dir: native });
    check('offline lookup flags time and state changes without dispatch', step.ok && step.text.includes('advance simulation time')
      && step.text.includes('change game or session state') && step.text.includes('--schema engine.step'), step.text);
    const part = dir => readDoc('recipes/11-ui.md §2', { dir, full: true }).text;
    check('a shared UI section keeps its Native child only on Native', part(native).includes('On native (WebView2)')
      && !part(web).includes('On native (WebView2)') && part(web).includes('Your own part'));
    check('an exact Native control name opens its offline reference only in Native', pointer.ok && pointer.text.includes('--schema capture.frame') && !readDoc('capture.frame', { dir: web }).ok);
    const typo = await card(native, 'photto');
    check('misspelled card gets an actionable correction', !typo.ok && typo.text.includes('how --card photo'));
    const shared = await answer(native, 'gpuCull');
    check('exact shared export leads to a shared reference without inventing Native support', !shared.data.recommended && shared.text.includes('15-combat.md'));
    writeFileSync(join(native, 'package.json'), JSON.stringify({ scripts: { start: 'threedog-native level/game.mjs' } }));
    const bin = await query(native, 'take a screenshot');
    check('The installed Native executable is a launcher too', bin.data.native?.topic === 'capture.frame');
    const unknown = await STATIC_TOOLS.how.run(root, { task: 'take a screenshot' });
    check('An unidentified project has no implied Native session',
      !unknown.data.native && !unknown.text.includes('--schema'), unknown.text.slice(0, 220));
    const named = await STATIC_TOOLS.how.run(root, { task: 'capture.frame' });
    check('Named Native topics remain discoverable outside a game', named.data.native?.topic === 'capture.frame');
  } finally { rmSync(root, { recursive: true, force: true }); }
}
