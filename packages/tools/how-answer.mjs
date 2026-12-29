// threedog how "<effect or task>" [-w game] [--full], --read <pointer>, --browse [category], --card <id>: one answer to a task, the same from the command line and the MCP tool `how`.
// It leads with one recommended route, then says whether that route is installed in this project, which dependency is missing, a minimal example, and
// what to do when it does not fit. --full adds the other routes with their paragraphs. A recommendation is a first read, never the only allowed way.
// Sources: the docs search (how.mjs), the game's renderer and code, the connected page's catalog when one is attached, and the asset library.
import { metadata } from 'threedog/metadata';
import { command, findNativeDir } from './paths.mjs';
import { nativeCommands, nativeProject, projectPlatform } from './project.mjs';
import { isEntry } from './lib/cli-args.mjs';
import { search, format, tryNext, libraryHits, metadataHits, gameRenderer, queryTokens, conceptHit, readSection, domainLines, firstRoute, DOCS, docPath } from './how.mjs';
import { englishTask } from './how-words.mjs';
import { closest } from './lib/text.mjs';
import { CATEGORIES } from './how-tasks.mjs';
import { docReadCommand } from 'threedog/error-hints';
import { routeSignatures } from './how-field.mjs';
import { capabilityCards, categoryLines, categoryCards, cardLine, cardText } from './how-browse.mjs';
import { shouldQuerySemantic, querySemanticCandidates, formatSemanticLines } from './lib/semantic-how-adapter.mjs';
import { nativeLookup, nativeDirectory } from './lib/native-discovery.mjs';
import { projectFacts, liveFacts, buildObservations, installState, installLines, pageModules, routeModules, exampleLines, customAlternativeOf, routeLayer, nextRoute } from './how-project.mjs';
import { ANSWER_MAX, ANSWER_LINES, readDoc, incidentalRecipe, nativeReference, nativeTopicLines, exampleReferences } from './how-reference.mjs';

export { routeModules, installState, exampleLines, readDoc };

const startHere = () => `Search words are English: try English task words, threedog how --browse, or ${docPath('AI.md')}.`;
/** No words matched: AI.md's domains, so the next try is a domain's words or its row, not another guess */
const domains = () => ['Domains (AI.md "What exists"; pick one, then threedog how "<its task words>"):', ...domainLines(DOCS).map(l => '  ' + l)];

/** The layered way in, for when the words are the problem: no category gives the first screen, a category its capabilities */
export function browse(category, dir) {
  const platform = dir && projectPlatform(dir), project = platform === 'native';
  const tools = project ? nativeCommands(dir).tools : 'threedog ';
  if (!category) {
    const lines = categoryLines(DOCS, { platform });
    const index = project ? nativeDirectory(dir) : [];
    const native = index.length ? ['Native index. Inspect an owner.topic or standalone name offline (omit *).',
      '* can change game or session state or advance time.', nativeCommands(dir).schema + '<name>', ...index, 'Shared references (verify Native setup):']
      : project ? ['Native index unavailable. Shared references only.'] : [];
    return { ok: true, text: [...native, ...lines, `Next: ${tools}how --browse <category>, ${tools}how --card <id>, or ${tools}how "<task words>".`].join('\n'),
      data: { categories: lines, ...(index.length && { native: index }) } };
  }
  const cards = categoryCards(DOCS, category, platform);
  if (!cards) return unknownChoice(dir, 'category', category, Object.keys(CATEGORIES));
  return { ok: true, text: [...cards.map(cardLine), `Next: ${tools}how --card <id>.`].join('\n'), data: { category, ids: cards.map(c => c.id) } };
}

function unknownChoice(dir, kind, value, ids) {
  const tools = dir && nativeProject(dir) ? nativeCommands(dir).tools : 'threedog ';
  const near = closest(value, ids);
  const suggestion = near ? ` Try ${tools}how --${kind === 'category' ? 'browse' : 'card'} ${near}.` : '';
  return { ok: false, text: `No ${kind} "${value}".${suggestion} ${tools}how --browse lists them.`, data: null };
}

/** One capability by its stable id, with what this project already has */
export async function card(dir, id, { full = false } = {}) {
  const cards = capabilityCards(DOCS, metadata, dir && projectPlatform(dir)), c = cards.find(x => x.id === id);
  if (!c) return unknownChoice(dir, 'capability', id, cards.map(x => x.id));
  const project = projectFacts(dir), module = c.kind === 'module' && metadata.modules[c.id] ? c.id : undefined;
  const observations = module
    ? buildObservations([module], project, null)
    : [{ id: c.id, source: 'metadata', field: 'kind', value: c.kind }, { id: c.id, source: 'runtime', field: 'mounted', value: null }];
  const installed = module && project ? installLines(installState([module], '', project)) : [];
  const nativeSchema = module && project?.native ? nativeCommands(dir).schema + 'modules.' + module : undefined;
  return { ok: true, text: cardText(c, { full, installed, nativeSchema }), data: { ...c, observations } };
}

/**
 * General documentation for Web and explicit Native reference searches.
 * @param {string} dir game folder  @param {string} q the task  @param {{ full?: boolean, reference?: boolean, platform?: string|null }} [o]
 */
async function baseAnswer(dir, q, { full = false, reference = false, platform } = {}) {
  if (!q) return browse(null, dir);
  const native = platform === 'native';
  // Both products use TSL. This hint ranks shader examples only.
  const hits = search(DOCS, q, 5, { platform, renderer: native ? 'webgpu' : gameRenderer(dir), evidence: true }), modules = metadataHits(q), live = native ? null : await liveFacts(dir, q);
  // the user's library, read last: a missing or broken library is no reason to fail a docs search
  let lib = [];
  try { const L = await import('./lib.mjs'); lib = libraryHits(L.entries(L.libraryDir()), q); } catch { /* no library */ }
  const extra = [...(live?.hits ?? []).map(l => `in this game · ${l}`), ...lib];
  if (!hits.length && !modules.length && !extra.length) return { ok: true, text: [`No match for "${q}". ${startHere()}`, ...domains()].join('\n'), data: { query: q, recommended: null, observations: [], routes: [] } };
  const tail = [...modules, ...extra];
  if (hits.weak || !hits.length && !modules.length) {   // nothing to stand behind: the closest hits, said to be that
    // not sure: the closest three, one line each (no section text, no paragraph under them): a long list of half-matches reads like an answer
    const lines = hits.weak ? [...hits.slice(0, 3).map((h, i) => `${i + 1}. ${h.line}${h.ref && !h.line.includes(h.ref.split(/[# §]/)[0]) ? ` → ${h.ref}` : ''}`), ...tail.slice(0, Math.max(0, 3 - hits.length)).map((l, i) => `${hits.length + i + 1}. ${l}`)] : [...hits.map(format), ...tail.map((l, i) => `${hits.length + i + 1}. ${l}`)];
    const weak = hits.weak ? `No good match for "${q}": the closest hits below cover under half of it. ${tryNext(hits)}\n\n` : '';
    return { ok: true, text: weak + [...lines, ...(hits.weak ? domains() : [])].join('\n'), data: { query: q, weak: !!hits.weak, recommended: null, observations: [], routes: [...hits.map(h => h.line), ...tail] } };
  }
  // a game that runs needs the lines to add, not a whole new file; the first three hits only, further down it is a different task
  const project = projectFacts(dir), concepts = queryTokens(q).concepts;
  const first = firstRoute(hits, !!project) ?? { line: modules[0], at: '', para: '', blocks: [] };
  // A passage matching scattered terms can tie a section devoted to the
  // whole task. Check that tie before telling the user to rephrase.
  const route = incidentalRecipe(first, concepts)
    ? hits.find(h => h.coverage === first.coverage && h.title && concepts.every(c => conceptHit(h.title, c) > .8)) : first;
  if (!route) {
    const tools = native ? nativeCommands(dir).tools : 'threedog ';
    return { ok: true, text: `No single recipe covers this task. Try one action and its subject, or ${tools}how --browse.`,
      data: { query: q, weak: true, recommended: null, observations: [], routes: [] } };
  }
  // the hit's own section, printed whole up to the size rule: the AI reads the answer here instead of opening a 30 KB page. A task section of recipe 01 keeps its
  // complete-example print (its two blocks and the check line); a route with no section of its own (a THREE.md row) keeps the borrowed example
  const section = !route.task && !route.plain && /^recipes\//.test(route.ref ?? '') ? readSection(DOCS, route.ref, { platform, max: full ? Infinity : ANSWER_MAX }) : null;
  const example = section && route.ref.includes('§') ? { lines: [], code: route.blocks ?? [] } : exampleLines(route, hits, full), code = example.code.join('\n');
  const ids = route.plain ? [] : routeModules(route.task ? code : [route.line, pageModules(route), code].join('\n'));
  const state = installState(ids, code, project, live), next = nextRoute(route, hits), others = hits.filter(h => h !== route), more = others.length + tail.length;
  const signatures = route.plain ? [] : routeSignatures(DOCS, [route.line, route.para, code, section?.text ?? ''].join('\n'), 3);
  const sigLine = signatures.length ? `Signatures: ${signatures.join(' · ')}` : '';
  const layer = routeLayer(route);
  const customAlt = layer === 'L3 Optional Preset' ? customAlternativeOf(route, ids, q) : '';
  const label = reference ? 'General match (task fit unverified)' : `Recommended ([${layer}] a good first route, not the only allowed one)`;
  const head = [`${label}: ${route.line}`, ...(route.ref ? [`  read: ${route.ref}`] : []), ...(full && route.para && !section ? [`  ${route.para}`] : []),
    ...installLines(state), ...(state?.native ? ['Check runtime prerequisites with --schema modules.'] : []), ...(sigLine ? [sigLine] : []), ...(customAlt ? [customAlt] : []), ...example.lines];
  const foot = [`When it does not fit: ${next}`, ...(full ? [] : extra.slice(0, 1).map(l => `Also: ${l}`)),
    ...(!more ? [] : full ? ['Other routes:', ...others.map(format), ...tail.map((l, i) => `${others.length + i + 1}. ${l}`)] : [`Other routes: ${more} more, ask again with --full.`])];
  // the section gets what the final text leaves: every other line (its title line and the longest form of its "more" line included) is counted first,
  // in bytes and in lines, and the body's own lines are counted with their indent
  const title = section && `The section (${section.ref}):`, moreMax = section && `… 9999 more lines: ${docReadCommand(section.ref)}`;
  const fixed = [...head, ...foot, ...(section ? [title, moreMax] : [])];
  const body = section && (full ? section : readSection(DOCS, route.ref, { platform, max: ANSWER_MAX - Buffer.byteLength(fixed.join('\n')) - 1, maxLines: ANSWER_LINES - fixed.length, indent: 2 }));
  const text = [...head, ...(body ? [title, ...(body.text ? body.text.split('\n').map(l => '  ' + l) : []), body.more] : []), ...foot].join('\n');
  const observations = buildObservations(ids, project, live);
  return { ok: true, text, data: { query: q, ref: route.ref ?? '', signatures, recommended: { line: route.line, at: route.at, ref: route.ref ?? '' }, install: state, observations, example: example.code, next, routes: [...others.map(h => h.line), ...tail] } };
}


/**
 * The one answer behind the CLI and MCP `how`: { ok, text, data }.
 * A configured offline component can supplement weak Native matches.
 * @param {string} dir game folder  @param {string} q the task  @param {{ full?: boolean, platform?: string, reuseWorker?: boolean }} [o]
 */
export async function answer(dir, q, { full = false, platform = null, reuseWorker = false } = {}) {
  const targetPlatform = platform ?? projectPlatform(dir);
  if (!englishTask(q)) return { ok: false, text: targetPlatform === 'native'
    ? 'Search words are English. Try ' + nativeCommands(dir).tools + 'how --browse.' : startHere(), data: {
    query: q, reason: 'english-only', recommended: null, observations: [], routes: [],
  } };
  if (!q) return browse(null, dir);
  // Outside a game, keep named topics and session discovery available. A match
  // for a generic task alone gives no evidence that a Native session exists.
  const lookup = targetPlatform !== 'web' && nativeLookup(q, dir);
  const hint = lookup?.hint;
  const scoped = targetPlatform === 'native' || (!targetPlatform && hint &&
    (hint.topic.toLowerCase() === q.trim().toLowerCase() || /\b(?:native|sessions?)\b/i.test(q)));
  const native = scoped && hint;
  const general = (!scoped || full) && await baseAnswer(dir, q, { full, reference: scoped, platform: scoped ? 'native' : targetPlatform });
  const examples = scoped && !lookup.constrained && !lookup.unavailable
    ? exampleReferences(dir, q, native?.topic) : [];
  let base;
  if (native) {
    const lines = nativeTopicLines(native);
    lines.push(native.schemaCommand);
    if (native.host === 'optional package') lines.push('Check the package in this project before importing. The index does not prove installation.');
    let session;
    if (native.host === 'dev session' || native.topic === 'live') {
      const { ctl } = nativeCommands(dir, findNativeDir(undefined, dir));
      session = { sessions: ctl + 'sessions', inspect: ctl + 'status' };
      lines.push('In the game project, look for an existing session first:', session.sessions,
        'If present, verify PID and loaded code. For multiple sessions append --pid N:', session.inspect);
    }
    if (native.host === 'dev session') lines.push('Check engine.capabilities in a matching --dev session for availability.');
    const recommended = { line: lines[0], at: native.topic, ref: native.topic };
    base = { ok: true, text: lines.join('\n'), data: { query: q, recommended, observations: [], routes: [], native: { ...native, ...session } } };
  } else base = scoped ? nativeReference(dir, q, lookup, examples.length > 0) : general;
  if (scoped) {
    for (const { line, command } of examples) {
      if (base.text.includes(command)) continue;
      base.data.routes.push(line);
      base.text += '\n' + line + '\n' + command;
    }
    if (full) {
      base.text += '\nGeneral documentation, ranked separately (check Native compatibility):\n' + general.text;
      base.data.general = general.data;
    } else base.text += '\nGeneral documentation and alternatives: repeat with --full.';
  }
  if (native || lookup?.constrained || lookup?.unavailable) return base;
  if (!shouldQuerySemantic(q, base, { platform: targetPlatform, mode: 'answer' })) return base;
  const sem = await querySemanticCandidates(q, base, { platform: targetPlatform, reuseWorker, dir });
  if (sem.reason === 'stale-index') {
    base.text += '\nOffline semantic index is stale. Local catalog search still works. Inspect a capability with '
      + nativeCommands(dir).tools + 'how --card <id>. Rebuild the optional index against this engine before use.';
    base.data.semanticStatus = sem.reason;
  }
  if (!sem.ok || !sem.candidates.length) return base;
  const semLines = formatSemanticLines(sem.candidates, dir);
  return {
    ...base,
    text: `${base.text}\n${semLines.join('\n')}`,
    data: { ...(base.data ?? {}), semantic: sem.candidates },
  };
}

/** CLI body */
export async function main(argv) {
  let dir, rest, opt;
  // --read=x / --card=x / --browse=x work alongside `--read x`, bare `--browse`, and empty `--browse=` (normalize before parseOptions, stopping at `--`)
  const norm = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { norm.push(...argv.slice(i)); break; }
    norm.push(a === '--browse=' || (a === '--browse' && (!argv[i + 1] || argv[i + 1].startsWith('-'))) ? '--browse=categories' : a);
  }
  try {
    ({ dir, rest, opt } = command(norm, { positional: true, flags: ['full'], values: ['browse', 'card', 'read'],
      conflicts: [['browse', 'card', 'pick one mode'], ['browse', 'read', 'pick one mode'], ['card', 'read', 'pick one mode']] }));
  } catch (e) {
    console.log('✗ ' + e.message); return 1;
  }
  const tail = rest.join(' ').trim(), pick = v => [v === 'categories' ? '' : v, tail].filter(Boolean).join(' ').trim();
  const r = 'read' in opt ? readDoc(pick(opt.read), { dir, full: !!opt.full })
    : 'browse' in opt ? browse(pick(opt.browse), dir)
    : 'card' in opt ? await card(dir, pick(opt.card), { full: !!opt.full })
    : await answer(dir, tail, { full: !!opt.full });
  await new Promise(done => process.stdout.write(r.text + '\n', done));
  return r.ok ? 0 : 1;
}

if (isEntry(import.meta.url)) process.exit(await main(process.argv.slice(2)));
