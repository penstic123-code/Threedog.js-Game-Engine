// threedog examples list / pull: the engine's copyable examples. Offline, no browser, temp folders only.
// Why a unit test: the pull is only useful if the list is complete (a technique folder missing from pullable.json is invisible), the files it
// names exist and import nothing that stays behind, and an edited copy in the game is never overwritten without --force.
import { symlinkSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { publishBatch } from '../lib/atomic.mjs';
import { ENGINE } from '../paths.mjs';
import { importedPackages } from '../art.mjs';
import { gameOf } from '../lib.mjs';
import { pullable, listExamples, pullExample } from '../examples.mjs';

export const name = 'examples: every technique folder is listed, pulls copy only listed files with no imports left behind, never overwrite without --force';

const throws = fn => { try { fn(); return ''; } catch (e) { return e.message; } };

export async function run({ check }) {
  const all = pullable(), dirs = Object.values(all).map(e => e.dir);
  const techniques = readdirSync(join(ENGINE, 'examples/techniques'), { withFileTypes: true }).filter(d => d.isDirectory()).map(d => `techniques/${d.name}`);
  check('every examples/techniques/* folder is in pullable.json', techniques.every(d => dirs.includes(d)), 'missing: ' + techniques.filter(d => !dirs.includes(d)).join(', '));
  const list = listExamples();
  for (const { name, dir } of list) {
    const readme = readFileSync(join(ENGINE, dir, 'README.md'), 'utf8');
    for (const [command, args] of readme.matchAll(/`threedog lib pull\s+([^`]+)`/g)) {
      check(name + ' README pulls from the engine catalog', args.split(/\s+/).includes('--examples'), command);
    }
  }
  check('list: each example has a summary (its README\'s first line)', list.length === Object.keys(all).length && list.every(x => x.summary.length > 10), JSON.stringify(list));
  // relative imports of a pulled file must point at another pulled file: the copy has to run where it lands
  const left = [];
  for (const [n, e] of Object.entries(all)) for (const f of e.files.filter(f => f.endsWith('.js'))) {
    const src = readFileSync(join(ENGINE, 'examples', e.dir, f), 'utf8');
    for (const m of src.matchAll(/^\s*import\s[^'"]*['"](\.[^'"]+)['"]/gm)) if (!e.files.includes(posix.join(posix.dirname(f), m[1]))) left.push(`${n}/${f} -> ${m[1]}`);   // relative to the importing file: picture/index.js imports ./palette.js
  }
  check('pulled files import only each other or packages (nothing left behind)', !left.length, left.join(', '));

  const tmp = mkdtempSync(join(tmpdir(), 'threedog-examples-'));
  try {
    const game = join(tmp, 'game'), sub = join(game, 'src');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(game, 'package.json'), '{"name":"game"}');
    const repo = join(tmp, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'package.json'), '{"workspaces":["../game"]}');
    check('workspace path selects the game but never the repo itself', await gameOf('../game', repo) === game && await gameOf('.', repo).then(() => false, () => true));
    check('package imports retain their scope and drop subpaths and builtins', importedPackages("import a from '@abc/ui/path'; import '@abc/audio'; import 'node:path'; import 'other/sub'").join() === '@abc/ui,@abc/audio,other');
    const dry = pullExample('contact-shadows', { cwd: sub, dry: true });
    check('planning a pull lists the files without creating the destination', dry.written.length && !existsSync(dry.out));
    const r = pullExample('contact-shadows', { cwd: sub });
    const dest = join(game, 'techniques', 'contact-shadows');
    check('pull: default folder is <game root>/techniques/<name>/, only the listed files', r.out === dest && readdirSync(dest).sort().join() === [...all['contact-shadows'].files].sort().join(), JSON.stringify(r));
    check('pull: reports the import line and the packages the code imports (its AO is the engine\'s own, so threedog alone)', /applyContactShadows/.test(r.use) && r.packages.join() === 'threedog', JSON.stringify(r));
    const again = pullExample('contact-shadows', { cwd: sub });
    check('pull again unchanged: nothing written, no error', again.written.length === 0 && again.same.length === r.written.length, JSON.stringify(again));
    writeFileSync(join(dest, 'contactShadows.js'), '// edited by the game\n');
    const refused = throws(() => pullExample('contact-shadows', { cwd: sub }));
    check('an edited copy stops the pull without --force, and nothing is written', /already has a different contactShadows\.js; nothing was written/.test(refused) && readFileSync(join(dest, 'contactShadows.js'), 'utf8') === '// edited by the game\n', refused);
    pullExample('contact-shadows', { cwd: sub, force: true, dry: true });
    check('a forced dry run preserves an edited copy', readFileSync(join(dest, 'contactShadows.js'), 'utf8') === '// edited by the game\n');
    pullExample('contact-shadows', { cwd: sub, force: true });
    check('--force overwrites', readFileSync(join(dest, 'contactShadows.js'), 'utf8') !== '// edited by the game\n');
    const out = pullExample('rc2d', { cwd: sub, out: 'fx/rc' });
    check('--out is relative to the current folder', out.out === join(sub, 'fx', 'rc') && existsSync(join(sub, 'fx', 'rc', 'shaders.js')));
    check('an unknown name fails with did-you-mean', /did you mean day-night-grade\?/.test(throws(() => pullExample('day-night-grad', { cwd: sub }))));
    check('an Object member name ("constructor") is just an unknown example', /no example "constructor"/.test(throws(() => pullExample('constructor', { cwd: sub }))));
    // a manifest entry that climbs out ("../x") is refused before anything is read or written
    const fake = join(tmp, 'engine');
    mkdirSync(join(fake, 'examples', 'evil'), { recursive: true });
    writeFileSync(join(fake, 'examples', 'secret.txt'), 'outside');
    writeFileSync(join(fake, 'examples', 'pullable.json'), JSON.stringify({ examples: { evil: { dir: 'evil', files: ['../secret.txt'], use: '' } } }));
    const escaped = throws(() => pullExample('evil', { cwd: sub, engineDir: fake }));
    const manifest = (name, dir, files) => writeFileSync(join(fake, 'examples', 'pullable.json'), JSON.stringify({ examples: { [name]: { dir, files } } }));
    manifest('bad', '../examples', ['secret.txt']);
    const target = join(tmp, 'copy');
    check('manifest cannot choose the examples root itself', !!throws(() => pullExample('bad', { engineDir: fake, out: target })) && !existsSync(target));
    manifest('../other', 'evil', ['a.txt']);
    writeFileSync(join(fake, 'examples/evil/a.txt'), 'new');
    check('name stays below techniques', !!throws(() => pullExample('../other', { engineDir: fake, cwd: game })));
    manifest('ok', 'evil', ['a.txt']);
    const linked = join(tmp, 'linked'), external = join(tmp, 'external');
    mkdirSync(external);
    mkdirSync(linked);
    symlinkSync(external, join(linked, 'techniques'), 'junction');
    check('linked default root cannot redirect writes', !!throws(() => pullExample('ok', { engineDir: fake, cwd: linked })) && !existsSync(join(external, 'ok/a.txt')));
    const first = join(tmp, 'first'), late = join(tmp, 'late'), old = join(tmp, 'old');
    writeFileSync(old, 'original');
    const collision = throws(() => publishBatch(({ write }) => {
      write(first, 'created', true);
      write(old, 'replacement');
      writeFileSync(late, 'competing edit');
      write(late, 'copy', true);
    }));
    check('late conflict preserves competing data and rolls back both creation and replacement', !!collision && !existsSync(first)
      && readFileSync(old, 'utf8') === 'original' && readFileSync(late, 'utf8') === 'competing edit', collision);
    check('a listed file outside the example folder is refused, nothing written', /outside its folder: \.\.\/secret\.txt/.test(escaped) && !existsSync(join(game, 'techniques', 'secret.txt')), escaped);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
