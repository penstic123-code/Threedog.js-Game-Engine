// api-count reads every group (a group read as 0 means the reader broke), and the API lock (rules/R55-api-lock.mjs) tells removed, changed and new
// names apart and finds the migration notes. The lock itself runs in `threedog check`; this tests its pieces offline. Reads the type declarations and sources only.
import { apiCount, GROUPS, nativeExamples, surfaceLines, publicItems } from '../api-count.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE } from '../paths.mjs';
import { renderOptions } from '../apidoc/lib.mjs';
import { parse, diff, unreleased, releasing, breaks, marked } from '../rules/R55-api-lock.mjs';

export const name = 'api count: every group has items; the API lock tells removed, changed and new names apart';

export async function run({ check }) {
  const native = nativeExamples().map(f => f.replace(/\\/g, '/'));
  if (native.length) {
    check('Native games include their helpers and showcases', native.some(f => f.endsWith('/lake/meadow.mjs')) && native.some(f => f.endsWith('/meadow-showcase.mjs')));
    check('Benchmark and check scripts are excluded', !native.some(f => /-(?:bench|test|check)\.m?js$/.test(f)));
  }
  const r = await apiCount();
  const { CLI_COMMANDS, USAGE } = await import('../bin/threedog.mjs');
  check('Native forwards are recognized and documented', ['observe', 'pack'].every(c => CLI_COMMANDS().has(c) && USAGE.includes('threedog ' + c + ' ')));
  check('the report counts all recognized commands', r.groups['CLI commands'].total === CLI_COMMANDS().size);
  check('a variadic batch of the same effect returns a handle per input', publicItems().some(i => i.name === 'gfx.post.add' && i.handle));
  check('return types retain the s in string for R69', publicItems().some(i => i.name === 'formatClock' && i.ret === 'string'));
  check('every group has items (a group read as 0 means the reader broke, not that the API shrank)', GROUPS.every(g => r.groups[g].total > 0), GROUPS.map(g => `${g} ${r.groups[g].total}`).join(' · '));

  // what the counter reads: only real values are exports, and a factory returning a tuple or an array of modules has options and APIs like one returning a single module
  const lines = await surfaceLines(), has = (g, n) => lines.some(l => l.startsWith(`${g} | ${n} |`));
  check('a class declared only as a type is not an exported value', !has('exports threedog', 'Sky') && !has('exports threedog', 'Weather') && has('exports threedog', 'Engine'));
  check('tuple and array factories count their options and every API', ['weather.rain', 'terrain.viewDistance', 'openWorld.seed'].every(n => has('module options', n)) && ['weather.set', 'gfx.terrain.recolor'].every(n => has('module APIs', n)));

  // inherited option fields (extends Partial<…> / extends Pick<…> / extends X) are listed with the description their parent declares
  for (const [type, key] of [['TerrainOptions', 'seed'], ['PhotoOptions', 'quality'], ['SkyOptions', 'clouds']]) {
    const L = []; renderOptions(L, type);
    check(`options of ${type} list the inherited field "${key}" with its description`, L.some(l => l.startsWith(`  - \`${key}?:`) && l.split('` ')[1]?.length > 5), L.join(' ').slice(0, 300));
  }

  const base = parse(['# c', 'g | a | () => void', 'g | b | number', 'g | c | string']);
  const now = parse(['g | a | (x: number) => void', 'g | b | number', 'g | d |']);
  const d = diff(base, now);
  check('lock: a signature change is "changed"', d.changed.join() === 'g | a', JSON.stringify(d));
  check('lock: a missing name is "removed"', d.removed.join() === 'g | c', JSON.stringify(d));
  check('lock: a new name is "added" (it needs only the snapshot)', d.added.join() === 'g | d', JSON.stringify(d));

  // [guard] @experimental is one form with three readers: the tag on the declaration, the lock line, the rule. Names from the freeze list's unstable rows:
  // a tag lost in a refactor would silently turn a name that follows Rapier or Recast into a 1.0 promise
  const open = new Set(r.experimental.map(k => k.split(' | ')[1]));
  const must = ['rigid.rapier', 'rigid.world', 'nav.navMesh', 'nav.query', 'nav.tileCache', 'nav.helper', 'assets.gltf', 'assets.draco', 'assets.ktx2',
    'gfx.post.object', 'gfx.shadows.csm', 'wind', 'temporalAA', 'threads', 'grids', 'hlod', 'swarm', 'stream.addSource', 'stream.teleport',
    'stream.addReadyCheck', 'stream.sources', 'gfx.post.take', 'gfx.post.antialias', 'terrain.edit', 'gfx.terrain', 'gfx.vegetation', 'gfx.weather', 'gfx.probes.bake', 'gfx.probes.load',
    'gfx.lightmap', 'dev.moduleOrder', 'stream.unloadFactor',
    'gfx.batching.held', 'world.steps', 'level.heightfield'];
  check('[guard] every name of the unstable rows is marked', must.every(n => open.has(n)), must.filter(n => !open.has(n)).join(', '));
  check('a tag on a module covers its API (grids.add)', open.has('grids.add'));
  check('a tag on an engine member covers its sub-objects (threads.lane)', open.has('threads.lane'));
  const commands = readFileSync(join(ENGINE, 'docs/COMMANDS.md'), 'utf8');
  check('[guard] sub-commands have no lock line: the docs mark them', ['content stamp', 'content capture'].every(c => new RegExp(`threedog ${c} [^\\n]*\\| \\(experimental\\)`).test(commands)));

  const m = parse(['g | gone | x @experimental', 'g | moved | () => void @experimental', 'g | bare | @experimental', 'g | stable | number', 'g | keep | number', 'g | kept | number @experimental']);
  check('lock: the mark is read with or without a signature', marked(m.get('g | gone')) && marked(m.get('g | bare')) && !marked(m.get('g | stable')));
  const b = breaks(m, parse(['g | moved | (x: number) => void @experimental', 'g | bare | @experimental', 'g | keep | number @experimental', 'g | kept | number']));
  check('[guard] lock: a marked name may go or change with no note', !b.removed.includes('g | gone') && !b.changed.includes('g | moved'), JSON.stringify(b));
  check('[guard] lock: a stable name stays a break', b.removed.join() === 'g | stable', JSON.stringify(b));
  check('[guard] lock: marking a stable name needs a note, and is not read as a retype', b.marked.join() === 'g | keep' && !b.changed.length, JSON.stringify(b));

  const log = '# Changelog\n\n## Unreleased\n\n- `c` is gone.\n\n## 0.7.1 (x)\n\n- `old` was here.\n';
  check('lock: notes are the text under "## Unreleased" only', unreleased(log).includes('`c`') && !unreleased(log).includes('old'), unreleased(log));
  check('lock: no Unreleased heading means no notes', unreleased('## 0.7.1\n- x\n') === '');
  const rel = '# Changelog\n\n## 0.8.0 (x)\n\n- `c` is gone.\n\n## 0.7.1 (x)\n\n- `old` was here.\n';
  check('lock: a release being prepared (newest version, no tag yet) keeps its notes; once tagged it has none', releasing(rel, () => false).includes('`c`') && !releasing(rel, () => false).includes('old') && releasing(rel, t => t === 'v0.8.0') === '');
  const empty = '## Unreleased\r\n  \r\n' + rel.slice(rel.indexOf('## 0.8.0'));
  check('lock: a blank Unreleased section falls through to the pending release', !unreleased(empty) && releasing(empty, () => false).includes('`c`'));
  // [guard] the ground provider contract stays documented (api/ground.md) and the engine.ground facade (height, slope, snap ...) is in the lock
  const surface = await surfaceLines(), gdoc = readFileSync(join(ENGINE, 'docs/api/ground.md'), 'utf8');
  check('[guard] api/ground.md shows what a provider supplies (height, slope, type), the lock lists engine.ground.height', ['ground.height(', 'ground.slope(', 'ground.type('].every(n => gdoc.includes(n)) && surface.some(l => l.startsWith('engine sub-objects | ground.height |')));
}
