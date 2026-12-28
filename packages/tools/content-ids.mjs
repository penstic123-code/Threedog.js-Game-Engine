// threedog content ids [-w game | <game folder>] [--write]: give every stateful content entry that relies on its index id (pickups, template instances with state /
// container / interact / body) the id it has today, written into the content file, so inserting an entry above it can no longer shift it.
// Why the id it has today ('chest:3') and not a nicer one: old saves name it that way, so writing it changes nothing for a player. A readable id
// comes after, as a rename in content/renames.js ({ 'chest:3': 'chest-home' }), which moves the saved state along.
// Dry run by default (prints each change as -/+ lines); --write applies. Which entries and which ids: missingIds in the engine's content/ids.js,
// the same list the dev warning at load uses. Where they are in the file: the content source walker (vite/vite-threedog-content-src.js).
// Only object literals written directly in the exported array are edited (an entry built by a loop or after a spread is listed as "edit by hand").
//
// threedog content set|add|remove: one entry (content-write.mjs). threedog content stamp|capture and set --source: arrangements (content-stamp.mjs).
// set --source <arrangement> <part> field=value is an explicit batch edit of every copy: copies are plain entries and never follow on their own.
import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseAst } from 'vite';
import { abs, rel, command, CONTENT_IDS_REL } from './paths.mjs';
import { partOf } from './content-check/load.mjs';
import { exportedLiteral } from './vite/vite-threedog-content-src.js';
import { keyName, literalValue } from './lib/ast-value.mjs';
import { isEntry } from './lib/cli-args.mjs';
import { freshContent, lit, sameIdSpace, writeBatch } from './content-write.mjs';

const { missingIds } = await import(pathToFileURL(abs(CONTENT_IDS_REL)).href);

/**
 * The edits for one game folder: { files: [{ path, before, after, lines: ['- …', '+ …'] }], manual: ['content/props.js[4] -> chest:4 (built by code)'] }
 * @param {string} dir  game folder
 */
export async function planIds(dir) {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${rel(dir)} is not a game folder`);
  const { data, parts, index } = await freshContent(dir);
  const byFile = new Map();
  for (const m of missingIds(data)) {   // m.index is in the joined kind; a folder kind (content/props/*.js) maps it to the file and its own index
    const at = partOf(parts, m.file, m.index);
    if (!at) throw new Error(`no source file for ${m.file}[${m.index}]`);
    if (index.ids[m.id]?.some(e => e.kind !== m.file && sameIdSpace(m.file, e.kind))) throw new Error(`id '${m.id}' is already used by another world entry`);
    if (/[#/]/.test(m.id)) throw new Error(`id '${m.id}' may not contain "#" or "/"`);
    const field = m.file === 'pickups' ? 'item' : 'template';
    if (!byFile.has(at.path)) byFile.set(at.path, []);
    byFile.get(at.path).push({ ...m, local: at.index, field, name: data[m.file][m.index][field] });
  }
  const out = { files: [], manual: [] };
  for (const [path, list] of byFile) {
    const code = readFileSync(path, 'utf8'), node = exportedLiteral(parseAst(code));
    const edits = [], spread = node?.elements?.findIndex(x => x?.type === 'SpreadElement') ?? -1;
    for (const m of list) {
      const el = node?.type === 'ArrayExpression' ? node.elements[m.local] : null;
      // A spread or computed key may supply an id later. Even a written id: null would override the inserted one.
      const props = el?.type === 'ObjectExpression' && (spread < 0 || m.local < spread) ? el.properties : [];
      const fields = props.filter(p => p.type === 'Property' && keyName(p) === m.field);
      if (fields.length !== 1 || m.name == null || literalValue(fields[0].value) !== m.name ||
        props.some(p => p.type !== 'Property' || p.computed || keyName(p) === 'id')) {
        out.manual.push(`${rel(path)}[${m.local}] -> id: '${m.id}' (cannot safely insert an id here: edit by hand)`);
        continue;
      }
      const id = lit(m.id), next = code[el.start + 1];
      edits.push({ at: el.start + 1, text: ` id: ${id},${/\s/.test(next) ? '' : ' '}`, entry: m });
    }
    if (!edits.length) continue;
    let after = code;
    for (const e of [...edits].sort((a, b) => b.at - a.at)) after = after.slice(0, e.at) + e.text + after.slice(e.at);
    const a = code.split('\n'), b = after.split('\n'), lines = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) lines.push(`${rel(path)}:${i + 1}`, `- ${a[i].trim()}`, `+ ${b[i].trim()}`);
    out.files.push({ path, before: code, after, lines, entries: edits.map(e => e.entry) });
  }
  return out;
}

/** Recheck the joined positions too: a new earlier part can shift an unchanged file's ids. */
export function applyIds(dir, plan) {
  const verify = ({ data, parts }) => {
    for (const f of plan.files) for (const m of f.entries) {
      const at = partOf(parts, m.file, m.index), row = data[m.file]?.[m.index];
      if (at?.path !== f.path || at.index !== m.local || row?.id !== m.id || row[m.field] !== m.name)
        throw new Error(`${rel(f.path)}: '${m.id}' is missing or on a different entry after loading`);
    }
  };
  return writeBatch(dir, async put => {
    for (const f of plan.files) await put(f.path, f.before, f.after);
  }, { verify });
}

async function main(argv) {
  const [sub, ...rest] = argv;
  if (sub === 'stamp') return (await import('./content-stamp.mjs')).stampMain(rest);
  if (sub === 'capture') return (await import('./content-stamp.mjs')).captureMain(rest);
  if (sub === 'set' && rest.some(a => a === '--source' || a.startsWith('--source='))) return (await import('./content-stamp.mjs')).sourceMain(rest);
  if (sub === 'set' || sub === 'add' || sub === 'remove') return (await import('./content-write.mjs')).main(sub, rest);
  if (sub !== 'ids') { console.log('Usage: threedog content ids [-w game] [--write]   (dry run by default; --write applies) · threedog content set|add|remove|stamp|capture … (each alone prints its usage)'); return 1; }
  let dir, folders, opt;
  // an optional game folder by path (the engine's examples are not workspaces)
  try { ({ dir, rest: folders, opt } = command(rest, { positional: true, flags: ['write'] })); } catch (e) { console.log('✗ ' + e.message); return 1; }
  if (folders.length > 1) { console.log(`✗ one game folder only, got ${folders.join(' ')}`); return 1; }
  if (folders[0]) dir = resolve(folders[0]);
  const write = !!opt.write;
  let plan;
  try { plan = await planIds(dir); } catch (e) { console.log('✗ ' + e.message); return 1; }
  const n = plan.files.reduce((s, f) => s + f.entries.length, 0);
  for (const f of plan.files) console.log(f.lines.join('\n'));
  for (const m of plan.manual) console.log('! ' + m);
  if (!n && !plan.manual.length) { console.log(`✓ ${rel(dir)}: every stateful content entry has a written id`); return 0; }
  if (write) {
    const done = await applyIds(dir, plan);
    if (!done.ok) { console.log('✗ ' + done.error); return 1; }
  }
  console.log(write ? `wrote ${n} id(s) into ${plan.files.length} file(s). Rename one later through content/renames.js: { 'old': 'new' }`
    : `${n} id(s) to write (dry run). Run again with --write to apply`);
  if (plan.manual.length) console.log(`! ${plan.manual.length} id(s) still need hand editing`);
  return 0;
}

if (isEntry(import.meta.url)) process.exit(await main(process.argv.slice(2)));
