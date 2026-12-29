// Save format and per-part versions. A save is the envelope { format, savedAt, versions: { part: n }, parts: { part: data } }:
//   format is the version of the envelope itself (FORMAT); a save from a newer format is refused as a whole, one without format is format 1.
//   Each saves.define part carries its own version and migrate steps, so one module changing its format never touches the others; a part missing from versions is version 1.
// Everything here runs before a load touches the game, and on a copy: a refused load leaves the game and the stored save as they were.
import { typedReviver, stringifySave } from './saveTyped.js';
import { codedError } from '../base/errorHints.js';
import { fmt, isThenable } from '../base/validate.js';
import { readParams } from '../base/params.js';

/** Version of the save envelope. Raise it only when the envelope itself changes shape (never for a part's data: that is the part's own version). */
export const FORMAT = 1;

const DEV = {
  asyncAtomic: "saves.define('{key}'): an atomic part's load must be synchronous, but it is an async function. An atomic op's rollback puts the part back before the op returns; a load still running after its first await would write the old data over what the outer op committed, its events past the mute. Make load plain (do the async work before), or drop atomic: true",
  badScope: "saves.define('{key}'): scope is 'world' (shared with the other machines of a net() game) or 'local' (this machine's own: view, sound, settings), got {got}",
  protoName: "saves.define('__proto__'): a save cannot hold a part with this name (assigning it swaps the parts object's prototype, and save text drops it on reading), so its data would be lost without a word. Pick another name",
  badFirst: "saves.define('{key}'): first must be true, false or a finite number (lower loads earlier, true counts as 0), got {got}",
  badVersion: "saves.define('{k}'): version must be a whole number >= 1 (raise it by 1 whenever this part's saved data changes shape), got {v}",
  badMigrate: "saves.define('{k}'): migrate is { fromVersion: data => newData }, e.g. migrate: { 1: d => ({ ...d, gold: 0 }) }; key {m} is not a version below {v}",
  tooNew: "[saves] not loaded: {list}. The save comes from a newer build of the game, which this build cannot read; nothing was changed and the save is kept. " +
    'To read it, run the newer build, or raise this part\'s version (with migrate steps) to match.',
  format: 'the save envelope is format {f}, this build reads up to format {max}',
  corrupt: "[saves] not loaded: slot '{slot}' is not a readable save ({why}). Nothing was changed and the stored save is kept as it was.",
  noStep: "save part '{k}' is version {from} but this build is version {to}, and migrate has no step {from}: add migrate: { {from}: data => newData } to saves.define('{k}')",
};

// first: true loads before the rest (rank 0); a number ranks it (lower earlier: the level 0, the zones that need the level 1); no first = after them all
const firstRank = p => p.first === true ? 0 : Number.isFinite(p.first) ? p.first : Infinity;
// The same stable order for reading a save and restoring a rollback point.
export function byLoadOrder([, a], [, b]) {
  const x = firstRank(a), y = firstRank(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

// Only load() can wait. A rejected asynchronous result must not escape after the refusal.
export function syncPartData(key, data, method = 'save') {
  if (!isThenable(data)) return data;
  Promise.resolve(data).catch(() => { /* report the synchronous contract error below even for a rejected thenable */ });
  const code = method === 'initial' ? 'save-initial-required' : method === 'migrate' ? 'save-refused' : 'save-part-threw';
  throw codedError(code, `${method}() of save part '${key}' returned a Promise. Return the data synchronously.`);
}

/**
 * Validate a part's version and migrate steps at register time (a typo shows up at once, not when an old save happens to be read).
 * @param {string} key
 * @param {number} version
 * @param {Record<string, Function>} migrate
 * @returns {void}
 * @internal
 */
function checkPartVersion(key, version, migrate) {
  if (!Number.isInteger(version) || version < 1) throw codedError('save-version', fmt(DEV.badVersion, { k: key, v: version }));
  for (const [m, fn] of Object.entries(migrate)) {
    if (!/^[1-9]\d*$/.test(m) || Number(m) >= version || typeof fn !== 'function') throw codedError('save-version', fmt(DEV.badMigrate, { k: key, m, v: version }));
  }
}

const PROVIDER = { initial: 'any?', state: 'object?', save: 'function', load: 'function', first: 'any?', version: 'any?', migrate: 'any?', atomic: 'any?', notAtomic: 'string?', checkNewGame: 'any?', summary: 'bool?', scope: 'string?' };
const SCOPES = ['world', 'local'];

/**
 * Validate what saves.define was given before the part is registered: its shape, first, scope, version and migrate steps (a typo shows up at once, not at the player's first save or load).
 * @param {string} key
 * @param {any} provider
 * @returns {void}
 * @internal
 */
export function checkProvider(key, provider) {
  readParams(`saves.define('${key}')`, PROVIDER, provider);
  if (provider.first !== undefined && typeof provider.first !== 'boolean' && !Number.isFinite(provider.first)) throw codedError('module-params', fmt(DEV.badFirst, { key, got: JSON.stringify(provider.first) }));
  if (key === '__proto__') throw codedError('module-params', DEV.protoName);
  const { load, version = 1, migrate = {}, atomic = false, scope = 'world' } = provider;
  if (!SCOPES.includes(scope)) throw codedError('module-params', fmt(DEV.badScope, { key, got: JSON.stringify(scope) }));
  // shortcut: only a load declared async is known here; a plain function that returns a Promise is refused when the rollback meets it (restoreParts, saveApply.js)
  if (atomic === true && load.constructor?.name === 'AsyncFunction') throw codedError('module-params', fmt(DEV.asyncAtomic, { key }));
  checkPartVersion(key, version, migrate);
}

/** JSON reviver for save data from outside (stored text, imported files): drops "__proto__" keys, which Object.assign would turn into a prototype swap, and turns typed-array markers back into typed arrays (saveTyped.js) */
const clean = (k, v) => (k === '__proto__' ? undefined : typedReviver(v));
// Typed arrays are valid part values, never a table of parts or versions.
const isTable = v => v != null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);

/** Save objects built from parseSave results that readSave may take as they are (no copy): a merge of freshly parsed parts. One use each */
const FRESH = new WeakSet();
/** Mark a save object made only of freshly parsed data, so the next readSave of it skips the stringify + parse copy (a big save is not copied twice per load) @param {object} obj @returns {any} */
export const fresh = obj => (FRESH.add(obj), obj);

/**
 * Parse save text (or copy a save object) into a fresh, prototype-safe object. Throws on unreadable text.
 * @param {string | object} json
 * @returns {any}
 * @internal
 */
export function parseSave(json) { return JSON.parse(typeof json === 'string' ? json : stringifySave(json), clean); }

/**
 * A part's saved version; one the table does not have is version 1. Part names are the game's: 'constructor' finds Object's own in a plain lookup, as `in` does on parts.
 * @param {Record<string, number> | undefined} versions
 * @param {string} k
 * @returns {number}
 * @internal
 */
export function partVersion(versions, k) { return versions && Object.hasOwn(versions, k) ? versions[k] : 1; }

/**
 * Upgrade one part's data from its saved version to the current one, step by step (on a copy: the caller's save stays as it was).
 * @param {string} key
 * @param {{ version: number, migrate: Record<string, (d: any, save: { parts: Record<string, any>, versions: Record<string, number> }) => any> }} p
 * Each step gets (data, save): save is { parts, versions } of the whole save as read (before any part was upgraded), read only. It is there because
 * some upgrades depend on another part: the world part renaming runtime ids (`kind-3` -> `kind#3`) means every other part that keys data by a record id
 * (containers) has to rename the same ids, and only the world part's records tell which ids those are.
 * @param {any} data
 * @param {number} from
 * @param {{ parts: Record<string, any>, versions: Record<string, number> }} [save]
 * @returns {any}
 * @internal
 */
export function upgradePart(key, p, data, from, save = { parts: {}, versions: {} }) {
  if (from >= p.version) return data;
  let d = structuredClone(data);
  for (let v = from; v < p.version; v++) {
    const fn = p.migrate[v];
    if (!fn) throw codedError('save-refused', fmt(DEV.noStep, { k: key, from: v, to: p.version }));
    d = syncPartData(key, fn(d, save), 'migrate') ?? d;
  }
  return d;
}

/**
 * Everything that can be checked before a load touches the running game: readable JSON, the envelope format, the save shape, no part from a newer build,
 * every migrate step present. Returns the parsed save (prototype-safe), the upgraded registered parts (in load order) and the parts no registered module owns
 * (kept, so a save does not lose them), or the reason the load is refused.
 * @param {string | object | undefined} json  the stored save text, or a save object
 * @param {Map<string, { version: number, first: boolean, migrate: Record<string, Function> }>} providers
 * @param {string} slot  for the message only
 * @returns {{ data: any, list: [string, any, any][], foreign: { parts: Record<string, any>, versions: Record<string, number>, whole: any } } | { reason: 'missing' | 'corrupt' | 'tooNew' | 'migrate', dev: string }}
 * @internal
 */
export function readSave(json, providers, slot) {
  if (json == null) return { reason: 'missing', dev: `[saves] slot '${slot}' does not exist` };
  let data;
  try { data = FRESH.delete(json) ? json : parseSave(json); } catch (e) { return { reason: 'corrupt', dev: fmt(DEV.corrupt, { slot, why: e.message }) }; }
  if (!isTable(data?.parts)) return { reason: 'corrupt', dev: fmt(DEV.corrupt, { slot, why: 'no parts' }) };
  const format = data.format ?? 1;
  if (!Number.isInteger(format) || format < 1) return { reason: 'corrupt', dev: fmt(DEV.corrupt, { slot, why: `format ${JSON.stringify(data.format)}` }) };
  if (format > FORMAT) return { reason: 'tooNew', dev: fmt(DEV.tooNew, { list: fmt(DEV.format, { f: format, max: FORMAT }) }) };
  // a null part is damage, not "empty": world.fromJSON(null) would load as an empty world and wipe the playthrough. The writer never writes one
  // (collectParts leaves out a part whose save() returns null / undefined), so only a hand edit or a broken file has it
  const nul = Object.keys(data.parts).filter(k => data.parts[k] === null);
  if (nul.length) return { reason: 'corrupt', dev: fmt(DEV.corrupt, { slot, why: `part${nul.length > 1 ? 's' : ''} ${nul.map(k => `'${k}'`).join(', ')} is null` }) };
  // versions decide which migrate steps run: a value that is no whole number passes every comparison, so no step ran and load() got the old shape. Parts nobody owns here
  // count too: a part registered later reads its version from this table. Only a missing table means version 1
  const versions = data.versions === undefined ? (data.versions = {}) : data.versions;
  if (!isTable(versions)) return { reason: 'corrupt', dev: fmt(DEV.corrupt, { slot, why: 'invalid versions table' }) };
  const odd = Object.keys(versions).filter(k => !Number.isInteger(versions[k]) || versions[k] < 1);
  if (odd.length) return { reason: 'corrupt', dev: fmt(DEV.corrupt, { slot, why: `version of ${odd.map(k => `'${k}'`).join(', ')}` }) };
  const list = [...providers].filter(([k]) => Object.hasOwn(data.parts, k)).sort(byLoadOrder);
  const newer = list.filter(([k, p]) => partVersion(versions, k) > p.version).map(([k, p]) => `part '${k}' is version ${versions[k]}, this build reads up to ${p.version}`);
  if (newer.length) return { reason: 'tooNew', dev: fmt(DEV.tooNew, { list: newer.join('; ') }) };
  // whole: the save as read, for migrate steps that need another part (upgradePart); kept on foreign so a part registered later (adoptPart) sees it too
  const whole = { parts: data.parts, versions }, foreign = { parts: {}, versions: {}, whole };
  for (const k of Object.keys(data.parts)) if (!providers.has(k)) { foreign.parts[k] = data.parts[k]; foreign.versions[k] = partVersion(versions, k); }
  try { return { data, foreign, list: list.map(([k, p]) => [k, p, upgradePart(k, p, data.parts[k], partVersion(versions, k), whole)]) }; } catch (e) { return { reason: 'migrate', dev: e.message }; }
}

/**
 * What list() shows of a save without its text: the parts a game marked `summary: true`, as { v: { part: version of the provider that read it }, parts: { part: data } }.
 * It is kept beside every stored save (the store's summary table / side file), so list() never reads a save's text. `v` lists every marked part the summary
 * was built for, also one this save does not have: a part marked later, or a version raised since, is then known to need a rebuild (summaryCurrent).
 * summarizeParts takes the parts a save is being written with (already the current version, no migration); summarize reads a stored save text, migrated by readSave
 * (the same checks and steps a load runs), so an old save lists in the shape the game reads now. A save that load() would refuse (corrupt, too new, a missing step)
 * lists with no parts; load() says why.
 * @param {Map<string, any>} providers
 * @param {Record<string, any>} parts  the save's parts, current versions
 * @returns {{ v: Record<string, number>, parts: Record<string, any> }}
 * @internal
 */
export function summarizeParts(providers, parts) {
  const out = { v: {}, parts: {} };
  for (const [k, p] of providers) if (p.summary) { out.v[k] = p.version; if (Object.hasOwn(parts, k)) out.parts[k] = parts[k]; }
  return out;
}

/** @param {string} json @param {Map<string, any>} providers @returns {{ v: Record<string, number>, parts: Record<string, any> }} @internal */
export function summarize(json, providers) {
  const marked = new Map([...providers].filter(([, p]) => p.summary));
  if (!marked.size) return { v: {}, parts: {} };
  const r = readSave(json, marked, 'list()');
  return summarizeParts(marked, r.reason ? {} : Object.fromEntries(r.list.map(([k, , data]) => [k, data])));
}

const hasSummaryTables = sum => isTable(sum?.v) && isTable(sum.parts);
/** Was this summary built for the parts marked now, at their current versions? A stored one that is not gets rebuilt from the save text (Saves._rebuildSummaries) @param {any} sum @param {Map<string, any>} providers @internal */
export const summaryCurrent = (sum, providers) => hasSummaryTables(sum) && [...providers].every(([k, p]) => !p.summary || sum.v[k] === p.version);

/** The part data list() shows: the marked parts of a current summary, else only those that are current (a stale one shows what it can until it is rebuilt) @internal */
export function summaryParts(sum, providers) {
  const out = {};
  if (hasSummaryTables(sum)) for (const [k, p] of providers) if (p.summary && sum.v[k] === p.version && Object.hasOwn(sum.parts, k)) out[k] = structuredClone(sum.parts[k]);
  return out;
}
