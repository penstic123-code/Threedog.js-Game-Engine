// R69 public names use one verb table (error). The three rules every doc teaches (AI.md "Three rules"): each thing has a name describe / explain finds;
// each thing has an owner, and adding it gives back a handle with remove(); a value several sides change has one owner. A public name that breaks them is
// a second way to say the same act, which an AI then guesses wrong. This file owns the table (VERBS) and the checks; CONVENTIONS.md names the same verbs on
// lines this rule compares (a list kept by hand in two places drifted before).
//   1. the first word of a callable's leaf (`addBox` -> add, `onFixed` -> on, `isReady` -> is) is a verb in VERBS, or the leaf is a noun query / factory:
//      a noun leaf may only read or build, so one that returns nothing, a Promise of nothing or a handle is an action without a verb;
//   2. a verb with returns 'handle' (add, define, on, take, watch, bind ...) gives back a handle with remove() (the checker reads the awaited return type, null aside);
//   3. a define* function takes the name first (a string): a defined kind is found by its name;
//   4. the other words for the same act are errors: register create make subscribe listen declare mount hook insert append put spawn, and the giving-back
//      words clear forget release unload dispose (each allowed only where it does something remove cannot say: EXCEPTIONS names that);
//   5. giving back is a handle's remove(): a service never has remove / removeX;
//   6. two or more addX under one parent that return the same type are one add({ kind | shape });
//   7. an export that starts with make is a factory: create is the word.
// EXCEPTIONS: a name that may break a rule on purpose, each with its reason. PENDING: a name another task renames or deletes (task named); it is reported as one
// note, not an error, so the check stays green while the work is queued. Both lists rot-check: an exception that no longer applies, or a pending name that
// is gone from the surface, is an error (delete the row), so the lists cannot outlive the work.
// Why from the type checker (api-count's pass, shared with R55) and not from source: the public surface is what an AI's editor shows. Engine repository only.
// Known limits: a word that is an English verb but missing from VERBS and returns a value reads as a noun (add it to VERBS when found); the check cannot see a
// verb used in the wrong sense (set doing add's job): review does. ctx registrars are not on the public surface (modules.js keeps them by review); host.* is
// for platform implementers and follows the platform's names.
import { existsSync } from 'node:fs';
import { publicItems } from '../api-count.mjs';
import { read, abs, P } from './_lib.mjs';

const GROUPS = /^(engine members|engine sub-objects|module APIs)$/;
const DEFINES = /^define([A-Z]|$)/, NAME_FIRST = /^\??(?:<[^>]*>)?\(\s*\w+\??: string\b/;

/** word -> { means, returns: 'handle' | 'any', reserved? }: the one verb table. A reserved verb has one meaning, one return and one way to undo */
export const VERBS = {
  // reserved: one meaning each
  add: { reserved: true, returns: 'handle', means: 'put one instance into a collection; the kind or shape is in the spec' },
  define: { reserved: true, returns: 'handle', means: 'name a kind or a rule, referred to by that name elsewhere (name first)' },
  take: { reserved: true, returns: 'handle', means: 'hold a shared point; the higher layer or priority wins' },
  on: { reserved: true, returns: 'handle', means: 'listen (onX only for a frame stage or one data stream)' },
  once: { reserved: true, returns: 'handle', means: 'listen for one event' },
  watch: { reserved: true, returns: 'handle', means: 'follow the changes of a data owner (add, change, remove, show)' },
  bind: { reserved: true, returns: 'handle', means: 'set the keys of an action' },
  set: { reserved: true, returns: 'any', means: 'write a value' },
  get: { reserved: true, returns: 'any', means: 'look up by name; null when absent' },
  list: { reserved: true, returns: 'any', means: 'list everything' },
  has: { reserved: true, returns: 'any', means: 'is there one' },
  is: { reserved: true, returns: 'any', means: 'is it in a state' },
  run: { reserved: true, returns: 'any', means: 'do a named action that can be refused' },
  use: { reserved: true, returns: 'any', means: 'install a module' },
  unuse: { reserved: true, returns: 'any', means: 'uninstall a module' },
  open: { reserved: true, returns: 'any', means: 'open a UI part' },
  close: { reserved: true, returns: 'any', means: 'close a UI part' },
  load: { reserved: true, returns: 'any', means: 'read data from storage into the engine' },
  save: { reserved: true, returns: 'any', means: 'write data back to storage' },
  describe: { reserved: true, returns: 'any', means: 'say what a thing is' },
  explain: { reserved: true, returns: 'any', means: 'say why a thing is so' },
  // domain verbs that give back a handle
  possess: { returns: 'handle', means: 'a player takes a body' },
  live: { returns: 'handle', means: 'the camera that is live now (a read: it gives back the handle that was added)' },
  after: { returns: 'handle', means: 'run later' },
  every: { returns: 'handle', means: 'run repeatedly' },
  override: { returns: 'handle', means: 'replace a default for as long as the handle lives' },
  wrap: { returns: 'handle', means: 'put code around one method of an object; remove() unwraps' },
  preview: { returns: 'handle', means: 'show what an action would do before it is done' },
  // domain verbs, any return
  ...Object.fromEntries(('freeze skip go transition advance start end quit new halt step play stop duck emit attach replace bake render recolor ripple tint scale refresh rebuild retry edit '
    + 'can undo allow guard route trade transfer say launch jump face move push walk place sync teleport impulse cast pick find gate simulate reconnect cut regrow capture '
    + 'prepare queue flush erase write collect export import apply check test track preload trim reset autosave wait change inspect trace note recent profile pose catalog count').split(' ').map(w => [w, { returns: 'any' }])),
};
const RESERVED = Object.keys(VERBS).filter(k => VERBS[k].reserved), DOMAIN = Object.keys(VERBS).filter(k => !VERBS[k].reserved);

// the other words for define / add and the words for giving back (remove is the handle's): value = what to say instead
const SYNONYMS = { register: 'define (a kind or rule) or add (one instance)', create: 'add (an instance); an exported factory says create', make: 'add (an instance); an exported factory says create',
  subscribe: 'on', listen: 'on', declare: 'define', mount: 'add', hook: 'on', insert: 'add', append: 'add', put: 'set (a value) or add (an instance)', spawn: 'add (the kind is in the spec)' };
const TAKEOUT = ['clear', 'forget', 'release', 'unload', 'dispose'];

/** name -> why it may break the rule (the verbs that undo something remove cannot say) */
export const EXCEPTIONS = {
  'dispose': 'engine.dispose() ends the whole engine and frees the renderer (three.js: renderer.dispose); the one teardown every owner of resources has',
  'level.unload': 'takes the loaded level out as a whole (the pair of level.load): the level is one scene, not a registration with a handle',
  'assets.release': 'lets go of the data of a model or texture name when nothing draws it (the pair of the load): it frees memory, it removes no registration',
  'page.releaseLock': 'lets go of the pointer lock the browser gave (document.exitPointerLock); the verb follows the browser, nothing registered goes away',
  'dev.clear': 'ends everything one owner overrode or switched (the view too) in one call, as the owner argument says; the single override has no handle to remove',
  'rays.addStatic': 'a static mesh and a provider of meshes are two different things (design 1.1: verbNoun where the nouns differ), though both give back a plain handle',
  'rays.addProvider': 'see rays.addStatic',
  'gfx.decals.clear': 'kills the live decals of a kind (all of them without a kind) and leaves the kind defined; the pair of gfx.particles.clear',
  'inventory.removeContainer': 'deleting a record does not delete its bag (the game decides whether a searched corpse keeps its items), and the net contract syncs containers through this call; it ends the bag itself, not a handle',
  'content.spawn': 'fills a template instance (state defaults, container, stage clock, ground height) that world.add alone does not; the instance it makes is an ordinary world record, which has the handle',
  'remove': 'engine.remove(obj) frees a three.js object (not a record: effects, level roots, models a module built); the object is the only handle there is, as three.js scene.remove(obj) does',
  'add': 'engine.add(obj, { id }) registers a three.js object with the engine and gives back the same object (three.js scene.add); the object is the handle, and engine.remove(obj) takes it out',
  'random.fromJSON': 'the pair of toJSON that three.js and JSON.stringify teach (Object3D.fromJSON, ObjectLoader); the leaf follows the platform, it is not a registration',
  'mod': 'the third rule every game doc teaches by name (a shared value has one owner: engine.mod); the call is the owner naming the bundle of changes it holds, and the handle takes them back',
  'gfx.particles.clear': 'kills the live particles of an effect (all of them without a name) and leaves the effect defined; nothing registered goes away, so it is not remove',
};

/** name -> the task that renames or deletes it. Reported as one note while it stands; an error once the name is gone from the surface (delete the row) */
const rows = (task, names) => Object.fromEntries(names.split(' ').map(n => [n, task]));
export const PENDING = {
  // renamed or deleted by a task of docs/plans/done/2026-12-08-verb-table-design.md (the row goes in the commit that does the task)
  ...rows('gameplay core step 3 (world.define / world records with handles)', 'world.add world.remove world.move world.set world.view'),
  ...rows('gameplay core steps 4-7 (parts on the world record)', 'pickups.takers'),
  ...rows('camera step 2 (engine.cameras, *Rig names, view.take for values)', 'view.manual'),
  ...rows('collision step 4 leftover (rigid.setPosition becomes entry.set({ position }))', 'rigid.setPosition'),
  ...rows('surplus-API batch 2 (photo.capture)', 'photo.take photo.canTake'),
  ...rows('surplus-API batch 3 (audio defineBus / defineCondition / defineMeasure / setReverb, jobs queue / flush)', 'audio.addBus audio.condition audio.measure audio.reverb jobs.add jobs.run'),
  ...rows('surplus-API batch 4 (sky setClouds / setLayer, sky.replace returns a handle)', 'gfx.sky.clouds gfx.sky.layer'),
  // names the rule found that no first design table listed, each given to a batch (docs/plans/done/2026-12-08-verb-table-design.md §7)
  ...rows('gameplay core step 2 (Character handle: support, linkPose)', 'characters.support characters.linkPose'),
  ...rows('gameplay core step 3 (world.define / world records with handles)', 'world.forEachNear world.pauseSimulation'),
  ...rows('collision steps 4-5 (engine.colliders)', 'rigid.ragdoll ground.forEachCollider'),
};

const firstWord = n => n.match(/^[a-z]+/)?.[0] ?? '';
const startsWord = (n, w) => n === w || /^[A-Z]/.test(n[w.length] ?? '');   // `removeX` starts with the word remove, `removal` does not
const err = (i, msg, fix) => ({ level: 'error', file: i.decl, line: 1, msg, fix });

/**
 * What breaks the rule in a list of public items.
 * @param {{ group: string, name: string, decl: string, handle: boolean | null, sig?: string, ret?: string | null, voidReturn?: boolean }[]} items
 * @returns {object[] & { pending?: string[] }} problems; `.pending` names the flagged items a PENDING row covers
 */
export function verbProblems(items, exceptions = EXCEPTIONS, pending = PENDING) {
  const out = [], flagged = new Set(), parked = new Set(), families = new Map();
  const ok = name => !Object.hasOwn(exceptions, name) && !Object.hasOwn(pending, name);
  for (const i of items) {
    if ((i.group === 'exports threedog' || i.group === 'exports @threedog/kits') && /^make([A-Z]|$)/.test(i.name)) {
      flagged.add(i.name);
      if (Object.hasOwn(pending, i.name)) parked.add(i.name);
      else out.push(err(i, `${i.name}: an exported factory says create, not make`, `rename it create${i.name.slice(4)} (the rename removes the old name in the same change and the CHANGELOG lists it)`));
    }
    if (!GROUPS.test(i.group) || i.handle === null || i.name.startsWith('host.')) continue;
    const n = i.name.split('.').pop(), w = firstWord(n), verb = VERBS[w], parent = i.name.includes('.') ? i.name.slice(0, i.name.lastIndexOf('.')) : '';
    const problems = [];   // [msg, fix]
    if (Object.hasOwn(SYNONYMS, w) && startsWord(n, w)) problems.push([`${i.name}: '${w}' is another word for define / add`, `use ${SYNONYMS[w]}`]);
    else if (TAKEOUT.includes(w) && startsWord(n, w)) problems.push([`${i.name}: '${w}' is another word for remove`, "giving back is the handle's remove(); list the name in R69 EXCEPTIONS only where it does something remove cannot say"]);
    else if (w === 'remove' && startsWord(n, w)) problems.push([`${i.name}: a service has no remove`, 'return a handle from add / define / take / on and undo with h.remove(); to wipe stored data say erase']);
    else if (verb?.returns === 'handle' && !i.handle) problems.push([`${i.name} (${w}) does not give back a handle with remove()`, `return { remove() } (ctx.track takes it); '${w}' means: ${verb.means}`]);
    else if (!verb && (i.voidReturn || i.handle)) problems.push([`'${w}' is not in the verb table (${i.name} returns ${i.handle ? 'a handle' : 'nothing'}): a noun may only read or build`, `use a verb from R69 VERBS (add / define / set ...), or add '${w}' with its meaning to VERBS`]);
    if (DEFINES.test(n) && !NAME_FIRST.test(i.sig ?? '')) problems.push([`${i.name} defines without taking the name first`, 'define(name, def): the name is the first argument']);
    if (w === 'add' && n !== 'add' && parent && i.ret) { const k = `${parent}\0${i.ret}`; families.set(k, [...(families.get(k) ?? []), i]); }
    if (!problems.length) continue;
    flagged.add(i.name);
    if (!ok(i.name)) { if (Object.hasOwn(pending, i.name)) parked.add(i.name); continue; }
    for (const [msg, fix] of problems) out.push(err(i, msg, fix));
  }
  for (const fam of families.values()) if (fam.length > 1) {
    for (const i of fam) { flagged.add(i.name); if (Object.hasOwn(pending, i.name)) parked.add(i.name); }
    const live = fam.filter(i => ok(i.name));
    if (live.length) out.push(err(live[0], `${live.map(i => i.name).join(', ')} are one add under several names (same return type)`, 'merge them into add({ kind | shape }); the kind is in the spec, not in the function name'));
  }
  const names = new Set(items.map(i => i.name)), self = 'packages/tools/rules/R69-one-verb-set.mjs';
  for (const name of Object.keys(exceptions)) if (!flagged.has(name)) out.push({ level: 'error', file: self, line: 1, msg: `R69 exception '${name}' no longer applies (gone, or it now keeps the rule)`, fix: 'delete it from EXCEPTIONS' });
  for (const [name, task] of Object.entries(pending)) if (!names.has(name)) out.push({ level: 'error', file: self, line: 1, msg: `R69 pending '${name}' (${task}) is gone from the public surface: its task is done`, fix: 'delete the row from PENDING' });
  out.pending = [...parked];
  return out;
}

// docs/api-conventions.md names the exceptions and the verbs for engine maintainers; the tables here stay the one source (they hold the reasons and the meanings),
// and each line must name exactly its keys
const DOC_REL = 'docs/api-conventions.md';
const docLines = (exceptions, verbs) => [
  { label: 'Exceptions to the verb rules', re: /^\s*Exceptions to the verb rules\b/, keys: Object.keys(exceptions), table: 'EXCEPTIONS' },
  { label: 'Reserved verbs', re: /^\s*Reserved verbs\b/, keys: Object.keys(verbs).filter(k => verbs[k].reserved), table: 'VERBS' },
  { label: 'Domain verbs', re: /^\s*Domain verbs\b/, keys: Object.keys(verbs).filter(k => !verbs[k].reserved), table: 'VERBS' },
];

/** The doc lines against the tables: names missing from a line and names it has that the table does not @param {string} text */
export function docListProblems(text, exceptions = EXCEPTIONS, verbs = VERBS) {
  const L = text.split('\n'), out = [];
  for (const d of docLines(exceptions, verbs)) {
    const at = L.findIndex(l => d.re.test(l));
    if (at < 0) { out.push({ level: 'error', file: DOC_REL, line: 1, msg: `CONVENTIONS.md has no "${d.label}" line`, fix: `restore the line under "Registrations return a handle": the names of R69 ${d.table}` }); continue; }
    const named = new Set([...L[at].split(':').slice(1).join(':').matchAll(/`([\w.]+)`/g)].map(m => m[1])), keys = new Set(d.keys);
    for (const k of keys) if (!named.has(k)) out.push({ level: 'error', file: DOC_REL, line: at + 1, msg: `R69 ${d.table} \`${k}\` is missing from the CONVENTIONS "${d.label}" line`, fix: `add \`${k}\` to the line` });
    for (const n of named) if (!keys.has(n)) out.push({ level: 'error', file: DOC_REL, line: at + 1, msg: `the CONVENTIONS "${d.label}" line names \`${n}\`, which is not in R69 ${d.table}`, fix: 'drop it from the line, or add it to the table' });
  }
  return out;
}

export default {
  id: 'R69', title: 'Public names use the verb table: add / define / take / on give back a handle, no register / create / put for them, no remove on a service', game: false,
  run() {
    const items = publicItems(), out = verbProblems(items);
    if (existsSync(abs(DOC_REL))) out.push(...docListProblems(read(DOC_REL)));
    out.note = `${items.length} public names, ${RESERVED.length} reserved + ${DOMAIN.length} domain verbs, ${Object.keys(EXCEPTIONS).length} exceptions, ${Object.keys(PENDING).length} pending rows (${out.pending.length} flagged, queued for their task)`;
    return out;
  },
};
