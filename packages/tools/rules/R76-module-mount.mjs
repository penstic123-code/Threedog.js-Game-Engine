// R76 where a module lands (error): a module's api sits at ONE place, chosen by its definition and by nothing else.
//   1. A module of `type: 'picture'` has `mount: 'gfx.<x>'` (draw services) or `mount: 'audio.<x>'` (sound services), so engine.<name> stays free for
//      rules modules. EXCEPTIONS lists a picture module that must not be mounted, with the reason.
//   2. A module without type 'picture' has no `gfx.` / `audio.` mount (those are the picture and sound namespaces), and a `mount` is only `gfx.<x>`, `audio.<x>`
//      or `dev.<x>` (a dev tool of any type, e.g. the debug panel at engine.dev.panel).
//   3. Module code does not assign to an engine top-level member itself (`e.npcs = ...`, `engine.quests = ...`) or into a mount namespace (`e.dev.panel = ...`,
//      `e.gfx.sky = ...`): install returns the api and the engine puts
//      it at the module's place (core/engine/modules.js). Exceptions are the two real owners of a kernel slot, listed in WRITES with the reason.
// Why: a module that hangs its api somewhere else by hand is invisible to describe / explain module and to unuse() (which puts the old value back).
// Read from the generated metadata (type, mount) and the syntax tree of modules/ (a write counts only when the property is a top-level engine member name,
// so a local `e.since = 0` on some entry object is not read as an engine write). Engine repository only.
import { metadata } from 'threedog/metadata';
import { publicItems } from '../api-count.mjs';
import { ts, parse, visit, lineOf, walk, P } from './_lib.mjs';

/** picture module name -> why it has no mount */
export const EXCEPTIONS = {
};
/** 'folder/file.js:member' -> why this module writes that engine member itself */
export const WRITES = {
};
const NAMESPACES = new Set(['gfx', 'audio', 'dev']);
const MOUNT = /^(gfx|audio|dev)\.[a-z]\w*$/i;

/** Problems in the module table: { name, type, mount }[] */
export function mountProblems(mods, exceptions = EXCEPTIONS) {
  const out = [], at = { file: 'packages/tools/rules/R76-module-mount.mjs', line: 1 }, seen = new Set();
  for (const m of mods) {
    const here = { file: m.file ?? at.file, line: 1 };
    if (m.mount !== undefined && !MOUNT.test(m.mount)) out.push({ level: 'error', ...here, msg: `module ${m.name} has mount '${m.mount}'`, fix: "use 'gfx.<x>', 'audio.<x>' or 'dev.<x>', or leave mount out" });
    else if (m.mount !== undefined && !m.mount.startsWith('dev.') && m.type !== 'picture') out.push({ level: 'error', ...here, msg: `module ${m.name} (type '${m.type}') is mounted at ${m.mount}, which is for picture modules`, fix: "give the module type: 'picture' if it draws or sounds, else remove mount" });
    else if (m.type === 'picture' && m.mount === undefined) {
      if (m.name in exceptions) seen.add(m.name);
      else out.push({ level: 'error', ...here, msg: `picture module ${m.name} has no mount`, fix: `add mount: 'gfx.${m.name}' (or 'audio.${m.name}'), or list it in EXCEPTIONS of R76 with the reason` });
    }
  }
  for (const k of Object.keys(exceptions)) if (!seen.has(k)) out.push({ level: 'error', ...at, msg: `EXCEPTIONS lists '${k}', which is no longer a picture module without mount`, fix: 'delete the line' });
  return out;
}

/** Writes `e.<member> = ...` / `engine.<member> = ...` and into a mount namespace (`e.dev.<x> = ...`, member 'dev.<x>') in one parsed file: [{ member, line }] */
export function engineWrites(sf, members) {
  const out = [];
  visit(sf, n => {
    if (!ts.isBinaryExpression(n) || n.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isPropertyAccessExpression(n.left)) return;
    const o = n.left.expression, isEngine = x => ts.isIdentifier(x) && (x.text === 'e' || x.text === 'engine');
    if (isEngine(o) && members.has(n.left.name.text)) out.push({ member: n.left.name.text, line: lineOf(n) });
    else if (ts.isPropertyAccessExpression(o) && isEngine(o.expression) && NAMESPACES.has(o.name.text)) out.push({ member: `${o.name.text}.${n.left.name.text}`, line: lineOf(n) });
  });
  return out;
}

export default {
  id: 'R76', title: 'Modules land where their definition says (picture modules mount, no hand-written engine.<name> =)', game: false,
  async run() {
    const mods = Object.entries(metadata.modules).map(([name, m]) => ({ name, type: m.type, mount: m.mount, file: m.file }));
    const out = mountProblems(mods);
    const members = new Set(publicItems().filter(i => i.group === 'engine members').map(i => i.name)), used = new Set();
    for (const file of walk(P.MODULES_REL)) {
      if (/[.]generated[.]js$/.test(file)) continue;
      for (const w of engineWrites(parse(file), members)) {
        const key = `${file.slice(P.MODULES_REL.length + 1)}:${w.member}`;
        if (key in WRITES) { used.add(key); continue; }
        out.push({ level: 'error', file, line: w.line, msg: `module code assigns engine.${w.member} itself`, fix: 'return the api from install (it lands at the module\'s name or mount); a real owner of a kernel slot goes into WRITES of R76 with the reason' });
      }
    }
    for (const k of Object.keys(WRITES)) if (!used.has(k)) out.push({ level: 'error', file: 'packages/tools/rules/R76-module-mount.mjs', line: 1, msg: `WRITES lists '${k}', which no longer writes that member`, fix: 'delete the line' });
    return out;
  },
};
