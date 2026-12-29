// threedog how --browse [category] and --card <id>: the layered way to what exists, for when the words to search with are the problem. A few categories, then one short line per
// capability, then a card by stable id. Why cards are built here and not written: a second text about each system would drift. The facts come from the metadata (install, dependencies,
// time, saves, option guards, what hand-written code it replaces), the docs (read, example) and how-tasks.mjs (task words, category, the few hand-written "does not fit" lines). Rule R64 proves every
// capability has a category and a card; nothing here proves an AI picks the right one, that has not been measured.
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { metadata } from 'threedog/metadata';
import { entriesForHost, clip, TASKS_TEST } from './how.mjs';
import { MODULES, GROUPS, RECIPES, CATEGORIES, NOT_FOR } from './how-tasks.mjs';
import { esc } from './lib/text.mjs';
import { factoryTargetOf, formatGuard, normalizeEntry } from './capability-contract.mjs';

const idsOf = c => c.ids.trim().split(/\s+/);
/** The first category a capability is listed in; a capability may sit in two, an AI browsing either should meet it */
const categoryOf = id => Object.entries(CATEGORIES).find(([, c]) => idsOf(c).includes(id))?.[0];
const names = (call, id) => new RegExp(`\\b${esc(call)}\\(|\\bengine\\.(?:(?:gfx|audio)\\.)?${esc(id)}\\b`);

/** The "go down a layer" column of the CONVENTIONS.md row that names this entry, or the section's own "When it does not fit" */
function notFor(id, re, entries, section) {
  const row = entries.find(e => e.src === 'entry' && re.test(e.title + ' ' + e.use));
  return NOT_FOR[id] ?? row?.nofit ?? section?.nofit;
}
/** A task section that uses it (a test runs those), else the first short recipe section that does */
function exampleOf(re, entries) {
  const sections = entries.filter(e => e.src === 'recipe' && e.blocks?.[0] && re.test(e.blocks[0]));
  return sections.find(e => e.task) ?? sections.find(e => e.blocks[0].split('\n').length <= 20);
}
const verifiedBy = s => !s ? 'no example' : s.task ? `run by the test "${TASKS_TEST}"` : 'type-checked by rule R13, not run';
const example = s => s && { at: s.at, code: s.blocks[0], verified: verifiedBy(s) };

/** Canonical package import target for a module metadata entry (shared with capability-contract). */
export function importTarget(m) {
  return factoryTargetOf(m);
}

/** The module that gives a required slot, by its call */
const giver = (cap, meta = metadata) => Object.entries(meta.modules).find(([k, x]) => k === cap || x.provides.includes(cap))?.[1].call;
/** A module's install and requires lines, the same on its own card and on the card of a group it brings */
function installOf(m, meta = metadata) {
  const { from, name: call } = importTarget(m);
  return {
    install: `import { ${call} } from '${from}'; engine.use(${call}(${m.needs.length ? `{ ${m.needs.join(', ')} }` : ''}))`,
    requires: [...new Set(m.requires.map(c => giver(c, meta)).filter(c => c && c !== call))].map(c => c + '()').join(', ') || 'none',
  };
}

function paramConfidence(spec) {
  if (spec.type && spec.type !== 'any') return { type: spec.type, confidence: 'schema' };
  if (spec.docType) return { type: spec.docType, confidence: 'jsdoc' };
  return { type: 'any', confidence: 'keys-only' };
}

function formatFullParam(key, spec) {
  const { type, confidence } = paramConfidence(spec);
  const parts = [`${type} (${confidence})`];
  if ('default' in spec) parts.push(`default ${JSON.stringify(spec.default)}`);
  if (spec.min !== undefined) parts.push(`min ${spec.min}`);
  if (spec.max !== undefined) parts.push(`max ${spec.max}`);
  const desc = spec.desc ? ` — ${spec.desc}` : '';
  return `  - ${key}: ${parts.join(', ')}${desc}`;
}

function moduleCard(id, m, task, entries, docsDir, meta = metadata) {
  // three facts, never one guessed from another: the module's name is the code member (engine.<name>), a slot is what replaces: names
  const slots = m.provides.filter(s => s !== id);
  const re = names(m.call, id), section = exampleOf(re, entries), kinds = Array.isArray(m.handRolled) ? m.handRolled : [];
  const allParamKeys = Object.keys(m.params ?? {});
  const shown = allParamKeys.slice(0, 4);
  const moreCount = Math.max(0, allParamKeys.length - shown.length);
  const optionsSummary = moreCount > 0 ? `${shown.join(', ')} (+${moreCount} more)` : shown.join(', ');
  const guards = Array.isArray(m.guards) ? m.guards : [];
  const guardLines = guards.map(g => formatGuard(g, m.call, meta.modules));
  const card = {
    id, kind: 'module', title: m.label ?? id, solves: task, replaces: meta.hints[kinds[0]]?.seen, notFor: notFor(id, re, entries, section),
    ...installOf(m, meta), options: optionsSummary, optionKeys: allParamKeys, params: m.params ?? null,
    services: m.requires.filter(k => k.startsWith('@')).map(k => k.slice(1)).join(', '),
    guards, limits: guardLines.join('; '),
    slots: slots.join(', '),
    optional: m.optional.join(', '), time: `${m.time.hooks.length ? `runs in ${m.time.hooks.join(', ')}; ` : ''}time skip: ${m.time.kind ?? 'none'}${m.time.noSkip ? ` (${m.time.noSkip})` : ''}`,
    saves: m.saves?.length ? `saved with the game as ${m.saves.join(', ')}` : 'no save part of its own',
    use: `engine.${m.mount ?? id}`, read: existsSync(join(docsDir, 'api', `${id}.md`)) ? `api/${id}.md` : undefined, example: example(section),
  };
  card.entry = normalizeEntry(card, meta);
  return card;
}
/** A title that belongs to a module mounted on a group (gfx.sky.dome): that module has its own card */
const mountedTitle = (t, meta = metadata) => Object.values(meta.modules).some(m => m.mount && t.startsWith(m.mount + '.'));
function groupCard(id, task, entries, docsDir, meta = metadata) {
  const re = names(id, id), section = exampleOf(re, entries), calls = entries.filter(e => e.src === 'api' && e.title.startsWith(id + '.') && !mountedTitle(e.title, meta) && !/^(\(experimental\) )?Optional\b/.test(e.use)).slice(0, 6).map(e => e.title.replace(/\(.*$/, '()'));
  const made = meta.members[id], owner = made && meta.modules[made.module], later = made && made.by !== 'install' && (owner.names.includes(made.by) ? `engine.${made.module}.${made.by}()` : `${made.by}()`);
  const card = {
    id, kind: 'group', title: `engine.${id}`, solves: task, notFor: notFor(id, re, entries, section), ...(owner ? installOf(owner, meta) : { install: 'in every engine, nothing to install' }),
    create: later ? `engine.${id} is null until ${later} runs` : undefined, use: calls.join(', ') || `engine.${id}`,
    read: existsSync(join(docsDir, 'api', `${id}.md`)) ? `api/${id}.md` : undefined, example: example(section),
  };
  card.entry = normalizeEntry(card, meta);
  return card;
}
function recipeCard(id, task, entries, meta = metadata) {
  const own = entries.filter(e => e.src === 'recipe' && e.at.startsWith(`recipes/${id}.md`)), top = own[0], section = own.find(e => e.blocks?.[0]);
  const card = {
    id, kind: 'recipe', title: top?.title ?? id, solves: top?.para ? `${task}. ${clip(top.para, 150)}` : task, notFor: NOT_FOR[id], read: `recipes/${id}.md`, example: example(section),
    sections: own.slice(1, 7).map(e => e.name).join('; '),
  };
  card.entry = normalizeEntry(card, meta);
  return card;
}

/** Every capability as a card: [{ id, kind, category, title, solves, entry, ... }], one per task line. Rule R64 reads this very list */
export function capabilityCards(docsDir, meta = metadata, platform) {
  const scoped = entriesForHost(docsDir, platform), out = [];
  // Shared recipes can include browser bootstraps. Never offer a DOM snippet
  // as game code on Native. Its WebView runs in a separate environment.
  const entries = platform === 'native' ? scoped.map(e =>
    !e.host && e.blocks?.some(code => /\b(?:document\.|window\.|Object\.assign\(window\b)/.test(code))
      ? { ...e, blocks: [] } : e) : scoped;
  for (const [id, m] of Object.entries(meta.modules)) {
    out.push(moduleCard(id, m, MODULES[id], entries, docsDir, meta));
  }
  for (const [g, task] of Object.entries(GROUPS)) out.push(groupCard(g, task, entries, docsDir, meta));
  for (const f of readdirSync(join(docsDir, 'recipes')).filter(x => x.endsWith('.md')).sort()) {
    if (platform && !entries.some(e => e.at === 'recipes/' + f)) continue;
    out.push(recipeCard(f.slice(0, -3), RECIPES[f.slice(0, -3)], entries, meta));
  }
  return out.map(c => ({ ...c, category: categoryOf(c.id) }));
}

/** The first screen: one line per category */
export function categoryLines(docsDir, { compact = false, platform } = {}) {
  if (compact) return Object.entries(CATEGORIES).map(([id, c]) => `${id}: ${c.title}`);
  const cards = capabilityCards(docsDir, metadata, platform);
  return Object.entries(CATEGORIES).map(([id, c]) => {
    const listed = idsOf(c).filter(x => cards.some(k => k.id === x));
    return `${id}: ${c.title} (${listed.length}), e.g. ${listed.slice(0, 3).join(', ')}`;
  });
}
/** One category: "id: task words", the systems first, then the recipes. null for an unknown category */
export function categoryCards(docsDir, category, platform) {
  if (!Object.hasOwn(CATEGORIES, category)) return null;
  const ids = idsOf(CATEGORIES[category]), cards = capabilityCards(docsDir, metadata, platform).filter(c => ids.includes(c.id));
  return [...cards.filter(c => c.kind !== 'recipe'), ...cards.filter(c => c.kind === 'recipe')];
}
export const cardLine = c => `${c.id}: ${clip(c.solves ?? '', 70)}`;

/** A card as printed; every line a card has no fact for is left out */
export function cardText(c, { full = false, installed = [], nativeSchema } = {}) {
  const row = (k, v) => v ? [`${k}: ${v}`] : [];
  const fullOptions = full && c.params && Object.keys(c.params).length
    ? [`Options (create-time, from ${c.entry?.sourceRef || 'metadata'}):`, ...Object.entries(c.params).map(([k, spec]) => formatFullParam(k, spec))]
    : row('Options', c.options);
  return [
    `${c.id} (${c.kind}, ${c.category}): ${c.title}`,
    ...row('Solves', clip(c.solves ?? '', 210)),
    ...row('Replaces', c.replaces),
    ...row('Does not fit', clip(c.notFor ?? '', 210)),
    ...row('Install', c.install),
    ...row('Create', c.create),
    ...fullOptions,
    ...row('Limits', c.limits),
    ...installed,
    ...row('Slot', c.slots),
    ...row(nativeSchema ? 'Other required module calls' : 'Requires', c.requires),
    ...row('Required services', c.services),
    ...(nativeSchema ? ['Check Native startup options and prerequisites:', nativeSchema] : []),
    ...row('Optional', c.optional),
    ...row('Time', c.time),
    ...row('Saves', c.saves),
    ...row('Use', c.use),
    ...row('Sections', c.sections),
    ...row('Read', c.read),
    ...(c.example ? [`Example: ${c.example.at} (${c.example.verified})`, ...(full ? c.example.code.split('\n').map(l => '  ' + l) : [])] : ['Example: none yet']),
    ...(full || !c.example ? [] : ['The example itself: ask again with --full.']),
  ].join('\n');
}
