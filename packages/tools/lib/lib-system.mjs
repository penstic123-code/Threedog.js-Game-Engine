// Kind `system`: a whole gameplay system as one library entry. A folder systems/<name>/ of a game holds the module code, its content piece, its text,
// its tests and a system.json:
//   { "summary": "...", "module": "tide.js", "plug": "tide({ period: 30 })", "requires": ["world"], "entries": [], "content": "content.js", "text": "text.js" }
//   module: the file with the factory; plug: the call (default: the one exported function); requires: engine modules; entries: other library entries;
//   content: a file whose default export is merged into the game's content; text: a file of i18n strings; tests go in tests/*.mjs as game specs.
// Why a folder and not a module: a module alone leaves its content, text and tests behind, and the next game gets half a system.
// Why add refuses hard-coded art and text: the system goes to a game with another picture and language; a color in it would make every game alike.
// Where a pull puts things: systems/<name>/, tests in tests/specs/<name>-<file> (only that folder is run), one line in
//   content/index.js. Proof: an entry with tests is pulled into an empty game and run there at add (proveEntry); the result stays in entry.json.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { keyName } from './ast-value.mjs';
import { writeAtomic } from './atomic.mjs';
import { noComments } from './text.mjs';
import { contentFiles } from './lib-records.mjs';
import { copyTemplates } from './scaffold.mjs';
import { classifyEngineSymbol } from './engine-symbols.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CODE = /\.m?js$/;
const ART = [[/\b0x[0-9a-fA-F]{6}\b|['"]#[0-9a-fA-F]{6}['"]/, 'a color'], [/['"`][^'"`\n]*\.(?:png|jpe?g|webp|glb|gltf|ktx2|hdr)['"`]/, 'an art file']];
const TEXT = /\b(?:text|title|message|tooltip)\s*:\s*['"`]|\.textContent\s*=\s*['"`]/;

/** system.json of a folder, or a thrown error that shows what to write */
export function readSystem(dir, who = 'lib add --kind system') {
  const f = join(dir, 'system.json');
  if (!existsSync(f)) throw new Error(`${who}: ${dir} has no system.json. Write one: { "summary": "...", "module": "file.js", "requires": ["world"] }`);
  let s;
  try { s = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { throw new Error(`${who}: ${f} is not JSON (${e.message.split('\n')[0]})`); }
  if (typeof s.module !== 'string' || !existsSync(join(dir, s.module))) throw new Error(`${who}: system.json "module" must name the file with the factory (got ${JSON.stringify(s.module)})`);
  return s;
}

/** Everything that keeps a folder from being a system another game can take; each line says what to do. @param {string} dir @param {any} sys @param {string[]} needed module names the code requires */
export function systemProblems(dir, sys, needed) {
  const out = [], own = new Set([sys.content, sys.text].filter(Boolean));
  for (const f of contentFiles(dir).filter(x => CODE.test(x))) {
    const text = noComments(readFileSync(join(dir, f), 'utf8'));
    for (const m of text.matchAll(/(?:from\s*|import\s*\(?\s*)['"](\.[^'"]+)['"]/g)) {
      const to = relative(dir, resolve(dir, dirname(f), m[1]));
      if (to.startsWith('..')) out.push(`${f} imports ${m[1]}, outside the folder: move that file in, or pass the value as a parameter`);
    }
    if (f.startsWith('tests/') || own.has(f)) continue;   // content and text are where art names and words belong
    for (const [re, what] of ART) { const m = re.exec(text); if (m) out.push(`${f} hard-codes ${what} (${m[0]}): take it as a parameter or a style value, so each game gives its own`); }
    const t = TEXT.exec(text);
    if (t) out.push(`${f} hard-codes text (${t[0]}…): use e.i18n.t('key') with the words in i18n (system.json "text")`);
  }
  for (const m of needed) if (!(sys.requires ?? []).includes(m)) out.push(`the code requires module "${m}" but system.json "requires" does not list it: add it`);
  return out;
}

/** Copy a system folder into an entry folder, file by file (fs.cpSync on a folder fails with EIO on some Windows paths) */
export function storeSystem(from, dir) {
  for (const f of contentFiles(from).filter(x => !x.startsWith('node_modules/'))) { mkdirSync(dirname(join(dir, f)), { recursive: true }); copyFileSync(join(from, f), join(dir, f)); }
}

/** Where each entry file goes in a game: [from, to], tests to tests/specs/ because that is the only folder the game's runner reads */
const placesOf = (e, game) => contentFiles(e.dir).map(f => {
  const test = /^tests\/([^/]+\.mjs)$/.exec(f);
  return [join(e.dir, f), test ? join(game, 'tests', 'specs', `${e.name}-${test[1]}`) : join(game, 'systems', e.name, f)];
});

/**
 * The content/index.js with the system's content merged in section by section, or null when its shape is not the usual one (the caller prints the line to add).
 * Why section by section: a bare spread (`...tide`) replaces a section the game already has, so a pulled system with an `items` section would wipe the game's own items.
 * sections: { name: 'list' | 'object' } of the system's content. Handles `export default { a, b, c: expr }`; after a merge the entry reads `items: { ...items, ...tide.items }`.
 */
async function withContent(text, id, path, sections) {
  const { parse } = await import('acorn');
  const source = `import ${id} from '${path}';\n` + text;
  // Parse with the proposed binding so a name collision also leaves the index alone.
  const comments = [];
  let ast;
  try { ast = parse(source, { sourceType: 'module', ecmaVersion: 'latest', onComment: comments, preserveParens: true }); }
  catch (error) { if (error instanceof SyntaxError) return null; throw error; }
  const obj = ast.body.find(s => s.type === 'ExportDefaultDeclaration')?.declaration;
  if (obj?.type !== 'ObjectExpression' || comments.some(c => c.start > obj.start && c.end < obj.end)) return null;
  const seen = new Set(), output = [];
  for (const name of Object.keys(sections)) if (!/^[A-Za-z_$][\w$]*$/.test(name) || name === '__proto__') return null;
  for (const prop of obj.properties) {
    if (prop.type !== 'Property' || prop.method || prop.kind !== 'init') return null;
    const key = keyName(prop);
    if (key == null || seen.has(key)) return null;
    seen.add(key);
    if (!Object.hasOwn(sections, key)) { output.push(source.slice(prop.start, prop.end)); continue; }
    const there = source.slice(prop.value.start, prop.value.end), mine = `${id}.${key}`;
    const label = source.slice(prop.key.start, prop.key.end);
    output.push(`${label}: ${sections[key] === 'list' ? `[...${there}, ...${mine}]` : `{ ...${there}, ...${mine} }`}`);
  }
  for (const name of Object.keys(sections)) if (!seen.has(name)) output.push(`${name}: ${id}.${name}`);
  return source.slice(0, obj.start) + `{ ${output.join(', ')} }` + source.slice(obj.end);
}

/** The ids the system's content would add that the game's content already has with another value, as "items.sword"; null when the game's content cannot be loaded here */
async function clashes(index, contentFile) {
  const stamp = `?t=${Date.now()}`;
  const mine = (await import(pathToFileURL(contentFile).href + stamp)).default ?? {};
  let theirs;
  try { theirs = (await import(pathToFileURL(index).href + stamp)).default ?? {}; } catch { return null; }
  const byId = v => Array.isArray(v) ? new Map(v.map(x => [x?.id, x])) : new Map(Object.entries(v ?? {})), out = [];
  for (const [name, v] of Object.entries(mine)) {
    if (!theirs[name] || typeof theirs[name] !== 'object') continue;
    const have = byId(theirs[name]);
    for (const [k, x] of byId(v)) if (k !== undefined && have.has(k) && JSON.stringify(have.get(k)) !== JSON.stringify(x)) out.push(`${name}.${k}`);
  }
  return out;
}

/**
 * The lines a game adds to main.js for a pulled entry: its plug text (imports relative to the entry folder, `export default <call>;`) with the imports
 * pointed at where the copy landed (dir, from the game's root) and the call handed to engine.use (a module) or engine.gfx.post.add (other code)
 * @param {string} plug @param {string} dir @param {boolean} module
 */
export function mainLines(plug, dir, module) {
  return plug.replace(/(from\s*['"])\.\//g, `$1./${dir}/`).replace(/export default ([^;]+);/, module ? 'engine.use($1);' : 'engine.gfx.post.add($1);   // a post effect; an Object3D goes to engine.add instead').trim();
}

/** A name that can follow `import`: 2dWater and class are entry names, not identifiers */
const identifier = s => { try { new Function(`let ${s}`); return s; } catch { return '_' + s; } };

/** Pull a system entry: same all-or-nothing rule as art copy. Returns the shape of copyArt's result plus wiring and contentNote */
export async function pullSystem(e, game, { force = false, dry = false, plugText }) {
  const sys = readSystem(e.dir, 'lib pull'), places = placesOf(e, game), id = identifier(e.name.replace(/\W+(\w)/g, (_, c) => c.toUpperCase()).replace(/\W/g, ''));
  const text = mainLines(plugText(sys), `systems/${e.name}`, true);
  const differs = (to, body) => existsSync(to) && !readFileSync(to).equals(body);
  const conflicts = [...places.filter(([f, to]) => differs(to, readFileSync(f))).map(([, to]) => to)];
  const r = { writes: places.filter(([f, to]) => !existsSync(to) || differs(to, readFileSync(f))).map(([from, to]) => ({ from, to })), same: places.filter(([f, to]) => existsSync(to) && !differs(to, readFileSync(f))).map(([, to]) => to),
    conflicts, packages: e.needs?.packages ?? [], missing: [], register: [], wiring: { text }, contentNote: null };
  const index = join(game, 'content', 'index.js');
  let sections = null, was = null, path = null;
  if (sys.content) {
    path = `../systems/${e.name}/${sys.content}`; was = existsSync(index) ? readFileSync(index, 'utf8') : null;
    const mine = (await import(pathToFileURL(join(e.dir, sys.content)).href)).default ?? {};
    sections = Object.fromEntries(Object.entries(mine).map(([k, v]) => [k, Array.isArray(v) ? 'list' : 'object']));
    // refuse before any file moves: two things with one id in one section would silently shadow each other
    if (was && !was.includes(path)) {
      const dup = await clashes(index, join(e.dir, sys.content));
      if (dup?.length) throw new Error(`lib pull: ${e.name} adds ${dup.slice(0, 5).join(', ')}${dup.length > 5 ? ` and ${dup.length - 5} more` : ''}, but the game's content already has ${dup.length === 1 ? 'that id' : 'those ids'} with another value: rename in the game (or in ${e.name}'s content.js) and pull again. Nothing was written`);
    }
  }
  if (dry || (conflicts.length && !force)) return r;
  const merge = sys.content && !was?.includes(path);
  const now = merge && await withContent(was ?? 'export default {};\n', id, path, sections);
  for (const [from, to] of places) { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); }
  if (merge) {
    if (now) { mkdirSync(dirname(index), { recursive: true }); writeAtomic(index, now); r.contentNote = `content/index.js now merges systems/${e.name}/${sys.content} section by section`; }
    else r.contentNote = `add to the game's content: import ${id} from '${path}'; and merge its sections (${Object.keys(sections).join(', ')}) into the object content.load gets, e.g. items: { ...items, ...${id}.items }`;
  }
  return r;
}

/** The node_modules a game resolves threedog from, or null */
function modulesOf(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) { if (existsSync(join(d, 'node_modules', 'threedog'))) return join(d, 'node_modules'); if (dirname(d) === d) return null; }
}

/**
 * Pull an entry into an empty game and run its tests there. Returns what goes in entry.json: { ok, date, result } (result: the runner's last line, or why it did not run).
 * Why a real empty game and a real browser: an entry "works" only if it works without the game it came from; that is the claim being stored.
 * @param {any} e entry @param {string} from the game it came from (its node_modules run the test) @param {(game: string) => Promise<any>} pull pulls e into a game
 */
export async function proveEntry(e, from, pull) {
  const date = new Date().toISOString().slice(0, 10), modules = modulesOf(from), no = result => ({ ok: false, date, result });
  if (!modules) return no(`not run: ${from} has no node_modules with threedog (npm install there, then lib add again)`);
  const game = mkdtempSync(join(tmpdir(), 'threedog-lib-proof-'));
  try {
    copyTemplates(game, { name: 'proof' });   // every game is WebGPU / TSL (classic WebGLRenderer and GLSL are gone), so there is one proof game
    symlinkSync(modules, join(game, 'node_modules'), 'junction');
    const pulled = await pull(game);
    // an empty game has only the template's modules: install what the entry says it needs (the template's own stay as they are), then the lines the pull printed for main.js
    const extra = (e.needs?.modules ?? []).filter(m => !['world', 'content', 'settings'].includes(m));
    const wiring = (pulled?.wiring?.text ?? '').split('\n'), imports = wiring.filter(l => /^import /.test(l)), calls = wiring.filter(l => l && !/^import /.test(l));
    if (extra.length || wiring.length > 1) {
      const main = join(game, 'main.js'), text = readFileSync(main, 'utf8');
      const byPkg = new Map();
      for (const m of extra) {
        const pkg = classifyEngineSymbol(m);
        const from = pkg === 'threedog/core' ? 'threedog' : pkg;
        if (!byPkg.has(from)) byPkg.set(from, []);
        byPkg.get(from).push(m);
      }
      const extraImports = [...byPkg].map(([from, ms]) => `import { ${ms.join(', ')} } from '${from}';`);
      writeFileSync(main, [...imports, ...extraImports].join('\n') + '\n' + text.replace(/^(engine\.use\(world\(\).*)$/m, `$1\n${[...(extra.length ? [`engine.use(${extra.map(m => m + '()').join(', ')});`] : []), ...calls].join('\n')}`));
    }
    const r = spawnSync(process.execPath, [join(HERE, '..', 'bin', 'threedog.mjs'), 'test'], { cwd: game, encoding: 'utf8', timeout: 300000 });
    const lines = `${r.stdout}\n${r.stderr}`.trim().split('\n'), total = lines.filter(l => /^Total: /.test(l)).pop();
    const why = lines.filter(l => l.includes('✗')).slice(0, 3).join(' ').replace(/\s+/g, ' ').slice(0, 400); return { ok: r.status === 0, date, result: [total ?? `the run stopped: ${lines.slice(-2).join(' ').slice(0, 300)}`, r.status ? why : ''].filter(Boolean).join(' · ') };
  } catch (x) { return no(`not run: ${x.message.split('\n')[0]}`); } finally {
    // the junction goes first and alone: removing the temp game must never walk into the real node_modules
    try { rmSync(join(game, 'node_modules')); } catch {}
    if (!existsSync(join(game, 'node_modules'))) rmSync(game, { recursive: true, force: true });
  }
}
