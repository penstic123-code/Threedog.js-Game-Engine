// Read a reference and rank shared documentation for a Native query.
import { nativeCommands, projectPlatform } from './project.mjs';
import { nativeLookup } from './lib/native-discovery.mjs';
import { openSection, search, queryTokens, conceptHit, readSection, entriesForHost, firstRoute, clip, rankLibrary, recipeForHost, DOCS } from './how.mjs';
import { listExamples } from './examples.mjs';
import { docReadCommand } from 'threedog/error-hints';
import { readField } from './how-field.mjs';
import { categoryLines } from './how-browse.mjs';
import { MODULES as moduleTasks } from './how-tasks.mjs';
import { MODULES, fileOf, routeModules } from './how-project.mjs';

/** The whole answer stays within the output-length rule (docs/testing/tool-output-sizes.md): the section text gets what the other lines leave of it */
export const ANSWER_MAX = 4000, ANSWER_LINES = 40;

export function nativeTopicLines(card) {
  const lines = [`Native (${card.host}) · ${card.topic} — ${card.summary}`];
  const effects = [card.mutates && 'change game or session state', card.advances && 'advance simulation time'].filter(Boolean);
  if (effects.length) lines.push('Calling this method can ' + effects.join(' and ') + '.');
  return lines;
}

/** threedog how --read <pointer>: one section of the docs, cut to the output rule unless full; a name with no .md (InteractPart.once) is one API entry (how-field.mjs) */
export function readDoc(ref, { full = false, dir = null, platform = dir && projectPlatform(dir) } = {}) {
  const project = dir && platform === 'native', tools = project ? nativeCommands(dir).tools : 'threedog ';
  const notice = project ? 'Shared reference. Verify Native setup with ' + nativeCommands(dir).schema + 'services.\n' : '';
  if (ref && !/\.md\b/i.test(ref) && /^[\w$.()]+$/.test(ref.trim())) {
    const f = readField(DOCS, ref);
    if (project && 'near' in f) {
      const card = nativeLookup(ref, dir).hint;
      if (card && card.topic.toLowerCase() === ref.trim().toLowerCase()) {
        return { ok: true, text: [...nativeTopicLines(card), 'Offline schema: ' + card.schemaCommand].join('\n'),
          data: { ref: card.topic, native: card, cut: false } };
      }
    }
    if ('near' in f) return { ok: false, text: `No API name "${ref}".${f.near.length ? ` Close: ${f.near.join(', ')}.` : ''} Try ${tools}how "<task words>", or a page: ${tools}how --read api/<module>.md`, data: null };
    return { ok: true, text: notice + [f.text, f.more.replace(/\bthreedog how /, tools + 'how ')].join('\n'), data: { ref: f.ref, cut: false } };
  }
  const r = ref && readSection(DOCS, ref, full ? { platform, max: Infinity } : { platform, max: ANSWER_MAX - 200 - Buffer.byteLength(notice), maxLines: ANSWER_LINES - (project ? 2 : 1) });   // 200: room for the line that gives the full command
  if (!r) return { ok: false, text: `No section "${ref}". A pointer is a docs path, optionally with §<number> or §"<heading start>" (threedog how prints them), or an API name (InteractPart.once).`, data: null };
  return { ok: true, text: notice + [r.text, ...(full ? [] : [r.more.replace(/\bthreedog how /, tools + 'how ')])].join('\n'), data: { ref: r.ref, cut: r.more.startsWith('…') } };
}

// The same purpose printed on a shared module card is a useful lead when
// a Native topic doesn't own the task. Neither a card nor a package name
// proves that a module is present, mounted, or covers the entire request.
function moduleLead(concepts) {
  if (concepts.length < 2) return;
  const candidates = [];
  for (const [id, { label }] of MODULES) {
    const purpose = moduleTasks[id];
    if (!purpose) continue;
    const subject = id + ' ' + (label ?? '');
    const matched = concepts.filter(c => conceptHit(subject + ' ' + purpose, c) >= .9);
    if (matched.length < 2) continue;
    const named = matched.some(c => conceptHit(subject, c) >= .9);
    if (matched.length < 3 && matched.length + 1 < concepts.length && !(named && conceptHit(purpose, concepts[0]) >= .9)) {
      const pair = matched.map(c => c.word).join(' ');
      if (matched.length * 2 < concepts.length || !purpose.toLowerCase().includes(pair)) continue;
    }
    // Scattered incidental words in different clauses are not a task.
    if (!purpose.split(',').some(part => matched.every(c => conceptHit(subject + ' ' + part, c) >= .9))) continue;
    candidates.push({ id, purpose, matched, score: matched.length + Number(named) / 2 });
  }
  const [best, other] = candidates.sort((a, b) => b.score - a.score);
  if (best && best.score !== other?.score) return best;
}

const clauses = text => text.split(/; |(?<=[a-z0-9)])\. (?=[A-Z])/);
// Full sections can collect unrelated terms across paragraphs. When the
// heading says nothing about the task, require evidence in one clause.
export function incidentalRecipe(route, concepts) {
  if (!route?.title || !route.ref?.startsWith('recipes/') || route.task || concepts.length < 3
      || concepts.some(c => conceptHit(route.title, c) > .8)) return false;
  const direct = concepts.filter(c => conceptHit(route.text, c) > .8);
  // Sparse symbol matches have separate API evidence. This guard only
  // catches the inflated coverage of many words in a long introduction.
  return direct.length >= 3 && !clauses(route.text).some(part =>
    direct.filter(c => conceptHit(part, c) > .8).length >= Math.max(3, concepts.length / 2));
}
function proseLines(text) {
  return text.replace(/\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)/g, '\n').replace(/\r?\n[ \t]*(?=[a-z])/g, ' ')
    .split(/\r?\n/).filter(l => l && !/^(?:\s|#|>|…|\x60\x60|npm |npx |\/\/|import |export |let |var |const |return )/.test(l));
}

// Some recipes describe the author's task in a sentence or a table row,
// while the heading names the technique. The words must be together both
// in the request and in one visible passage. Skip code and CLI examples.
function recipeLead(route, excerpt, concepts) {
  if (!route?.ref?.startsWith('recipes/') || route.coverage < .45 || concepts.length < 2) return;
  const rows = proseLines(excerpt);
  let best;
  for (const line of rows) {
    const text = clip(line, 280);
    if (/\b(?:browser|WebGLRenderer|playwright|dev server)\b/i.test(text)) continue;
    const words = queryTokens(text).concepts;
    const matches = concepts.filter(c => conceptHit(text, c) > .8);
    if (matches.length < 2 || (matches.length * 2 < concepts.length && route.coverage < .5)) continue;
    const pair = concepts.some((c, i) => i > 0 && matches.includes(c) && matches.includes(concepts[i - 1])
      && words.some((w, j) => j > 0 && conceptHit(w.word, c) > .8 && conceptHit(words[j - 1].word, concepts[i - 1]) > .8));
    if (pair && clauses(text).some(part => matches.every(c => conceptHit(part, c) > .8)) && matches.length > (best?.matches.length ?? 0)) best = { text, matches };
  }
  return best;
}

// An introduction is a reading lead only when the heading and its own
// paragraph support the same subject. Keep executable and web examples
// behind the explicit read command.
function recipeIntro(route) {
  if (!route?.ref?.startsWith('recipes/') || !route.para) return;
  const text = clip(route.para, 300);
  if (!/^(?:import |export |const |let |npm |node |await |#|\x60\x60)/.test(text)
    && !/\b(?:browser|WebGLRenderer|playwright|dev server)\b/i.test(text)) return text;
}

// Use the evidence available from the first screen of the printed pointer.
// A topic's index row may point at a much broader page.
function docLead(route, concepts, primary) {
  if (!route?.title || route.coverage < .45 || incidentalRecipe(route, concepts)) return;
  const opening = recipeIntro(route);
  if (!primary && !opening) return;
  const section = route.ref && readDoc(route.ref, { platform: 'native' });
  const excerpt = route.plain ? route.line : section?.ok ? section.text : '';
  if (/^recipes\//.test(route.ref) && /\b(?:npm run dev|dev server|localhost:\d+)\b/i.test(excerpt.slice(0, 400))) return;
  const direct = concepts.filter(c => conceptHit(route.text, c) > .8 && conceptHit(excerpt, c) > .8);
  const inTitle = direct.filter(c => conceptHit(route.title, c) > .8);
  const wholeTask = concepts.length > 1 && direct.length === concepts.length;
  const named = inTitle.some(c => conceptHit(route.title, c) === 1 && (primary || conceptHit(opening, c) > .8));
  const heading = (named || inTitle.length > 1 || wholeTask) && direct.length >= Math.min(2, concepts.length);
  const passage = primary ? recipeLead(route, excerpt, concepts) : null;
  if (!heading && !passage) return;
  if (!wholeTask && opening && /^[\w.]+\(/.test(opening) && !passage) return;
  // Lower rows can only offer a reading lead. Require a literal subject
  // plus another fact in the same paragraph, never borrow another heading.
  if (!primary && (!named || direct.filter(c => conceptHit(opening, c) > .8).length < 2)) return;
  return { route, section, direct, inTitle, wholeTask, passage, opening };
}


// A user can name one subtask in an otherwise unfamiliar sentence. A
// document index, an API description or an explicit definition can answer
// that part. Never upgrade such a passage to a recommendation or control.
function indexLead(task) {
  const { concepts } = task;
  if (concepts.length < 2) return;
  const rows = entriesForHost(DOCS, 'native').filter(e => ['recipe', 'api', 'AI.md'].includes(e.src) || e.plain);
  const sections = rows.filter(e => e.src === 'recipe');
  const terms = concepts.map(c => {
    // Same IDF idea as general search, but only literal terms and inflections,
    // here counting occurrences inside sections as well as their headings.
    const own = { ...c, alts: c.alts.filter(a => a.k > .8) };
    const hit = text => conceptHit(text, own) > .8;
    const count = rows.filter(e => hit(e.text) || e.body && hit(e.body)).length;
    const titles = sections.filter(e => hit(e.title));
    return { c, own, hit, titles, rare: count < rows.length / 50, common: count >= rows.length / 10,
      weight: Math.log((rows.length + 1) / (count + 1)) };
  });
  const methods = new Set(rows.filter(e => e.src === 'api').map(e => e.title.split('(')[0].split('.').at(-1)));
  let best;
  for (const row of rows) {
    const api = row.src === 'api', recipe = row.src === 'recipe';
    const title = api ? row.title.split('(')[0] : row.title;
    const head = terms.filter(t => t.hit(title));
    if (!head.some(t => !t.common)) continue;
    // A whole entry in an authored list is stronger than a word in prose.
    const fields = title.toLowerCase().split(/[,·:()/]/).map(s => s.trim());
    const index = !api && !recipe && head.find(t => t.rare && !t.titles.length && fields.includes(t.c.word));
    if (!index && !api && !recipe) continue;
    if (api && !head.some(t => t.hit(title.split('.').at(-1)))) continue;
    if (recipe && !head.some(t => t.hit(row.body))) continue;
    const open = row.src === 'AI.md' ? openSection(sections, row.where, task) : row;
    const symbol = row.plain && /\bengine(?:\.\w+)+(?=\()/.exec(row.use)?.[0];
    const ref = symbol || (api ? title : open?.ref ?? row.where);
    const section = readDoc(ref, { platform: 'native' });
    if (!section?.ok || (index && !index.hit(section.text))) continue;
    const lines = recipe ? proseLines(section.text).flatMap(clauses) : [row.use];
    for (const line of lines) {
      let text = clip(line, 300);
      if (text.length < 8 || /\b(?:browser|playwright|WebGLRenderer|dev server|npx|npm|node \S+\.mjs)\b/i.test(text)) continue;
      const hits = terms.filter(t => t.hit(text));
      const both = head.filter(t => hits.includes(t));
      // Require two facts in one passage, including an uncommon term.
      // Unstructured prose also needs the request's opening term. A
      // coincidental phrase later in the task can refer to another object.
      // A command buried in a symptom plus a generic word ("game") does
      // not identify the setting or object that the command would change.
      const pair = (api ? head.includes(terms[0]) || head.includes(terms.at(-1)) || hits.some(t => !t.common && !head.includes(t))
        : text.startsWith('|') || hits.includes(terms[0])) && both.some(t => !t.common)
        && hits.length >= 2 && hits.some(t => t.rare && (api || !head.includes(t)))
        && hits.some(t => conceptHit(text, t.own) === 1);
      // Or one explicitly defined term in a single guide, corroborated by
      // a public method or more than one heading in that same guide.
      const mark = /^(?:- )?\*\*(\w+)\*\*:/i.exec(text)?.[1]?.toLowerCase();
      const definition = recipe && mark && both.some(t => t.titles.every(e => fileOf(e.at) === fileOf(row.at))
        && t.own.alts.some(({ a }) => (mark === a || mark === a + 's') && (t.titles.length > 1 || methods.has(a))));
      if (!index && !pair && !definition) continue;
      if (index && !row.plain) {
        const excerpt = proseLines(section.text).find(l => index.hit(clip(l, 250)));
        if (excerpt) text += ' · ' + clip(excerpt, 250);
      }
      const matched = [...new Set([...head, ...hits])];
      const score = matched.reduce((sum, t) => sum + t.weight, 0) + (index?.weight || 0);
      if (!best || score > best.score) best = { score, title, ref, text, matched: matched.map(t => t.c), api: !!(symbol || api) };
    }
  }
  return best;
}

// Copyable source is a reading lead only. Neither a matching topic nor a
// recipe implies the example is installed or verified on Native.
export function exampleReferences(dir, q, topic) {
  let list;
  try { list = listExamples(undefined, { topic }); } catch { return []; } // Older installations may lack the example catalog.
  if (!list.length) return [];
  // A placement topic covers many tasks, e.g. board games as well as buildings.
  const candidates = topic ? list.filter(e => queryTokens(q).concepts.some(c => conceptHit(e.name, c) > .8))
    : rankLibrary(list, q, { examples: true });
  const { tools } = nativeCommands(dir), refs = [];
  for (const e of candidates.slice(0, 2)) {
    refs.push({ line: `Engine example (verify Native compatibility) · ${e.name} — ${clip(e.summary, 160)}`,
      command: tools + 'lib pull ' + e.name + ' --examples --dry' });
    const ref = e.related?.recipe, section = ref && readSection(DOCS, ref);
    if (section) {
      const heading = section.text.split('\n', 1)[0].replace(/^#+\s*/, '');
      if (!recipeForHost(heading, 'native')) continue;
      refs.push({ line: 'Shared recipe (verify Native prerequisites) · ' + heading, command: tools + 'how --read ' + ref });
    }
  }
  return refs.slice(0, 2);
}

// General docs are useful on Native too, but separate hits cannot vouch for
// one another. Keep web starter code and installation guesses out of that
// first screen. --full still provides the original general search.
export function nativeReference(dir, q, { unavailable, constrained, related, unconfirmed, lead, guide, choices, mentions, targets, limit }, hasExamples = false) {
  const data = { query: q, weak: true, recommended: null, observations: [], routes: [] };
  const { schema, tools } = nativeCommands(dir);
  if (targets) {
    data.targets = targets;
    if (limit) data.limit = limit;
    data.routes = targets.map(t => t.topic).filter(Boolean);
    const lines = ['Dev session references only (no state change or time advance). Combined result unverified.'];
    if (limit) lines.push('Shared constraint: ' + limit);
    for (const { task, topic } of targets) lines.push(topic ? task + ' → ' + schema + topic : 'Not confirmed: ' + task);
    return { ok: true, text: lines.join('\n'), data };
  }
  if (mentions) {
    data.routes = mentions;
    const lines = mentions.map(topic => schema + topic);
    return { ok: true, text: ['Indexed Native references only. A mention does not establish task fit.', ...lines].join('\n'), data };
  }
  if (choices) {
    data.routes = choices.map(c => c.topic + ' — ' + c.purpose);
    const lines = choices.flatMap((c, i) => [data.routes[i], schema + c.topic]);
    return { ok: true, text: ['Different options. No single recommendation.', ...lines].join('\n'), data };
  }
  if (related) {
    const line = 'Related Native topic (task fit unverified) · ' + related;
    data.routes.push(line);
    const lines = [line, ...(unconfirmed ? ['Not confirmed here: ' + unconfirmed] : []), schema + related];
    return { ok: true, text: lines.join('\n'), data };
  }
  const task = guide?.task ?? q;
  const hits = !unavailable && (!constrained || guide) && search(DOCS, task, 5, { platform: 'native', renderer: 'webgpu', evidence: true });
  const tokens = queryTokens(task), { concepts } = tokens;
  const main = hits && firstRoute(hits, false);
  // An indexed API identifier can occur well below the excerpt cutoff.
  // Link to the owning chapter without treating it as a Native capability.
  if (!constrained && main?.ref?.startsWith('recipes/') && /^[\w$.]+$/.test(task)
      && main.text.includes('`' + task + '`') && readDoc(main.ref).ok) {
    data.routes.push(main.line);
    const command = docReadCommand(main.ref).replace(/^threedog /, tools);
    return { ok: true, text: 'Shared reference (verify Native setup) · ' + main.line + '\n' + command, data };
  }
  let match = docLead(main, concepts, true);
  if (!match && main && !constrained && !lead) {
    for (const hit of hits.slice(1)) {
      match = docLead(hit, concepts, false);
      if (match) break;
    }
  }
  if (!match) {
    if (lead) {
      const lines = [], remaining = new Set(concepts.map(c => c.word));
      for (const part of [lead, lead.also].filter(Boolean)) {
        const line = 'Related Native topic · ' + part.owner + ' (' + part.words.join(', ') + ' only, task fit unverified)';
        data.routes.push(line);
        lines.push(line, part.purpose, schema + part.owner);
        for (const word of part.words) remaining.delete(word);
      }
      if (!lead.also && lead.words.length >= 3 && remaining.size >= 2) {
        const entry = indexLead(tokens);
        if (entry && entry.matched.every(c => remaining.has(c.word))) {
          lines.push(...indexLines(entry));
          for (const c of entry.matched) remaining.delete(c.word);
        }
      }
      if (data.routes.length > 1 && remaining.size) lines.push('Not confirmed here: ' + [...remaining].join(', ') + '.');
      lines.push('Other topics: ' + tools + 'how --browse');
      return { ok: true, text: lines.join('\n'), data };
    }
    const module = !unavailable && !constrained && moduleLead(concepts);
    if (module) {
      const { id, matched, purpose } = module;
      const missing = concepts.filter(c => !matched.includes(c)).map(c => c.word);
      const line = `Related module · ${id} — ${purpose}`;
      data.routes.push(line);
      return { ok: true, text: [line, ...(missing.length ? ['Not confirmed here: ' + missing.join(', ') + '.'] : []),
        'Check prerequisites and local availability:', schema + 'modules.' + id, tools + 'how --card ' + id].join('\n'), data };
    }
    const entry = !unavailable && !constrained && indexLead(tokens);
    if (entry) {
      const missing = concepts.filter(c => !entry.matched.includes(c)).map(c => c.word);
      const lines = indexLines(entry);
      if (missing.length) lines.splice(2, 0, 'Not confirmed here: ' + missing.join(', ') + '.');
      return { ok: true, text: lines.join('\n'), data };
    }
    function indexLines({ title, ref, text, api }) {
      const line = 'Index match only (check Native compatibility) · ' + title;
      data.routes.push(line);
      const read = api ? tools + 'how --read ' + ref : docReadCommand(ref).replace(/^threedog /, tools).replace(/ --full$/, '');
      return [line, text, read];
    }
    const miss = `No reliable Native recommendation for "${q}".`;
    if (hasExamples) return { ok: true, text: miss, data };
    return { ok: true, text: [
      miss,
      ...(unavailable ? ['Native index unavailable. Check THREEDOG_NATIVE_DIR.'] : []),
      'Browse by purpose without launching the game:', tools + 'how --browse <category>', ...categoryLines(DOCS, { compact: true }),
      'All topics and API names: ' + tools + 'how --browse',
    ].join('\n'), data };
  }
  const { route, section, direct, inTitle, wholeTask, passage, opening } = match;
  const ids = routeModules([route.line, ...(route.blocks ?? [])].join('\n'));
  const strong = route === main && !constrained && inTitle.length === concepts.length && (wholeTask || q.trim().toLowerCase() === concepts[0].word);
  const lines = [`General reference (verify Native prerequisites) · ${route.plain && strong ? route.line : route.line.split(/ — | → /, 1)[0]}`];
  if (passage) lines.push(passage.text);
  else if (opening && direct.some(c => conceptHit(opening, c) > .8)) lines.push(opening);
  const missing = concepts.filter(c => !direct.includes(c) && !passage?.matches.includes(c)).map(c => c.word);
  if (guide) missing.push(guide.condition);
  if (missing.length) lines.push('Not confirmed here: ' + missing.join(', ') + '.');
  if (section?.ok) {
    lines.push(docReadCommand(route.ref).replace(/^threedog /, tools).replace(/ --full$/, ''));
  }
  if (ids.length && !unavailable) lines.push('Check module options and prerequisites:', schema + (ids.length === 1 ? 'modules.' + ids[0] : 'modules'));
  // A precise Web heading still cannot verify a Native installation.
  data.routes.push(lines[0]);
  return { ok: true, text: lines.join('\n'), data };
}
