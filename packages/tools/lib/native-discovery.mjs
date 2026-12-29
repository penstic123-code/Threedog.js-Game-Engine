// Offline task lookup does not require the editor watcher, code scanning rules or TypeScript.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { metadata } from 'threedog/metadata';
import { findNativeDir } from '../paths.mjs';
import { nativeCommands } from '../project.mjs';
import { conceptHit, queryTokens } from '../how.mjs';
import { englishTask } from '../how-words.mjs';

// Read data only. A tools-only installation or an older checkout without an
// index still has the complete general documentation search.
function nativeTopics(project) {
  const dir = findNativeDir(undefined, project);
  if (!dir) return [];
  try {
    const { methods, topics, guides = {} } = JSON.parse(readFileSync(join(dir, 'bin', 'control.generated.json'), 'utf8'));
    return [
      ...Object.entries(guides).map(([topic, summary]) => ({ topic, summary, host: 'project CLI' })),
      ...methods.map(({ name, summary, mutates, advances, params }) => ({ topic: name, summary, mutates, advances, params, host: 'dev session' })),
      ...Object.entries(topics).filter(([, summary]) => typeof summary === 'string')
        .map(([topic, summary]) => ({ topic, summary,
          host: topic.startsWith('ecosystem.') ? 'optional package'
            : topic.startsWith('handoff.') && topic !== 'handoff.photo' ? 'project CLI' : 'game code' })),
    ].filter(card => typeof card.topic === 'string' && typeof card.summary === 'string');
  } catch { return []; }
}

// Browsing is explicit and offline. Group paths from this project's schema,
// not a second catalogue. Mark methods that can change session state or advance time.
export function nativeDirectory(dir) {
  const groups = new Map();
  for (const card of nativeTopics(dir)) {
    const [scope, ...path] = card.topic.split('.');
    const group = path.length ? scope : 'standalone';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push((path.length ? path.join('.') : scope) + (card.mutates || card.advances ? '*' : ''));
  }
  return [...groups].map(([owner, names]) => `${owner}: ${names.join(' ')}`);
}

// Parse exclusions before stop-word removal drops "not" and "on". A constraint
// can corroborate an action, never introduce it. Descriptions can state effects
// ("also enables ...") that are not the action offered by that topic.
function splitTask(text) {
  return text.split(/\b(?:without|not|no|never|avoid(?:ing)?|except|instead of|rather than|\w+n['’]t)\b/i);
}
function constraintTerms(excluded) {
  // Several actions can share one "without". Keep coordinated objects
  // such as "light or shadow" with their own verb.
  return excluded.flatMap(s => s.split(/\b(?:and|or)\s+(?=\w+ing\b)/i))
    .map(s => queryTokens(s).concepts);
}
const toggle = /\b(?:disable|enable|(?:turn|switch) (?:on|off))\b/i;
const direction = text => !text ? 0 : /^disable|off$/i.test(text) ? -1 : 1;
const reads = /\b(?:get|read|inspect|query|list|lookup|show|check|diagnose)\b/i;

// Stop words and stemming erase the difference between a state and a command.
// Only an imperative or an explicit how-to can supply a literal leading action.
function leadingAction(text) {
  const request = text.replace(/^(?:how (?:to|(?:do|can) (?:I|we))|(?:I|we) (?:want|need) to)\s+/i, '');
  if (request === text && request.includes('?')) return null;
  const word = request.match(/^(?:please\s+)?([a-z]+)\b/i)?.[1].toLowerCase();
  return word && { word, alts: [{ a: word, k: 1 }] };
}

// Match an explicit reverse action in its own sentence, never the union of
// a setup example, a caveat and the instructions for undoing that change.
function purposeOf(card, mode) {
  const sentences = card.summary.replace(/^\/\*\s*/, '').split(/\.\s|\n/);
  if (!mode || card.host !== 'game code') return sentences[0].split(/[:,]\s*(?:await|const|import|new)\b/)[0];
  return sentences.find(s => {
    const verb = s.match(toggle);
    return verb?.index === 0 && direction(verb[0]) === mode;
  }) ?? '';
}

// Rank by the topic's own limits. A read-only session method can also
// guarantee no writes or advances, but those shared facts never boost its
// rank. They do not apply to a code example or to a mixed reader/writer.
function exclusionEvidence(card, purpose, exclusions, constraints, concepts) {
  if (!constraints.length) return { agreement: 0, confirmed: false };
  // "Without X by doing Y" guarantees X can be avoided, not Y.
  const limits = exclusions.map(s => s.trim().split(/\b(?:by|using|with|via|through)\b|[;,]/i, 1)[0]);
  const optional = p => p?.type === 'boolean' && !p.required;
  const disabled = [...purpose.matchAll(/\b(\w+):\s*false\b/g)].map(m => m[1])
    .filter(key => card.host !== 'dev session' || optional(card.params?.[key]));
  const alternative = /^\w+ or (\w+)\s+([^(),;.]+)/i.exec(purpose);
  const explicit = [...limits, ...disabled].join(' ');
  let agreement = 0, matched = 0;
  for (const terms of constraints) {
    if (!terms.length) continue;
    // A verb in one exclusion cannot establish a guarantee for another.
    const asks = verbs => terms.some(t => conceptHit(verbs, t) >= .9);
    const covers = text => terms.every(t => conceptHit(text, t) >= .9);
    const guarantees = [];
    if (card.mutates === false && card.advances === false) {
      if (asks('advance step change')) guarantees.push('advance step change simulation game time');
      if (asks('write mutate change move')) guarantees.push('write mutate change move game state', ...concepts.map(c => c.word));
      for (const [key, param] of Object.entries(card.params ?? {})) {
        if (/^with[A-Z]/.test(key) && optional(param)) guarantees.push(key.slice(4));
      }
    }
    // In "read or clear entries", clear:false covers clearing the entries.
    // Neither the object alone nor unrelated parameter names imply that action.
    const flag = disabled.some(key => asks(key) && covers(key === alternative?.[1] ? key + ' ' + alternative[2] : key));
    const stated = limits.some(limit => {
      const action = /^\w+ing\b/i.exec(limit)?.[0];
      return (!action || asks(action)) && covers(limit);
    });
    if (!flag && !stated && !covers(guarantees.join(' '))) continue;
    matched++;
    agreement = Math.max(agreement, ...terms.map(t => conceptHit(explicit, t)));
  }
  // A partial match can distinguish two reading leads. Only complete
  // agreement can provide evidence for a recommendation.
  return { agreement: agreement * matched / constraints.length, confirmed: matched === constraints.length };
}

// A code-only topic remains available by exact lookup. An example, limit
// or cross-reference is not an instruction.
function evidence(card, { read, mode, concepts, constraints, verb }) {
  const { topic, summary, host } = card, writes = card.mutates || card.advances;
  if (read && writes && (read !== 'property' || !/^(Read|Query)\b/.test(summary))) return null;
  const name = topic.replace(/^chain\./, '').replace(/^(?:services|engine|game|dev|handoff)\./, '').replaceAll('.', ' ');
  const first = purposeOf(card, mode);
  if (!first || /^(?:import |export |const |let |await |new |npm(?:\.cmd)? |node |[\w.]+(?:\(|\s*=))/.test(first)) return null;
  const [statement, ...exclusions] = splitTask(first.replace(/\b\w+(?:\.\w+)+\b/g, id => id.split('.').at(-1)));
  const purpose = statement.split(mode ? /\b(?:with|by|using|as|while|to)\b/i : /\b(?:as|while)\b/i, 1)[0];
  if (read === 'property' && (host === 'game code' || host === 'optional package') && !reads.test(name + ' ' + purpose)) return null;
  if (mode && direction(purpose.match(toggle)?.[0]) !== mode) return null;

  const owner = topic.split('.').at(-1);
  const verbs = (purpose.match(/^\w+(?: or \w+)?|\bto \w+/g) ?? []).join(' ').replace(/\b(?:or|to) /g, '');
  const actions = owner + ' ' + verbs;
  const action = concepts.some(term => conceptHit(actions, term) >= 0.9);
  const row = concepts.map(term => conceptHit(name + ' ' + purpose, term));
  // Sharing the verb "read" and one noun is insufficient evidence for a
  // control method. The requested object and property must also be present.
  if (read === 'property' && concepts.some((term, i) => !reads.test(term.word) && row[i] < 0.7)) return null;
  // A mixed reader such as a log with optional clearing must still be
  // discoverable by its documented read operation (guarded above).
  // A camelCase prefix or the object of the documented action (e.g. the
  // device that receives an input) cannot itself request that action.
  const object = purpose.match(/^\w+\s+(?:(?:a|an|the)\s+)?(\w+)/i)?.[1].toLowerCase();
  const leads = read === 'property' || !!verb && (conceptHit(verbs, verb) === 1 ||
    owner.toLowerCase() === verb.word && object !== verb.word);
  return { card, owner, action, row, writes, leads, ...exclusionEvidence(card, purpose, exclusions, constraints, concepts) };
}

function rank(cards, task) {
  const { concepts, mode } = task;
  const rows = cards.map(card => evidence(card, task)).filter(Boolean);
  const counts = concepts.map((_, i) => rows.filter(s => s.row[i] >= 0.7).length);
  const known = counts.filter(Boolean).length;
  return rows.map(({ card, owner, action, agreement, row, writes, leads, confirmed }) => {
    let hits = 0, direct = 0, score = 0;
    for (const [j, value] of row.entries()) {
      if (value < 0.7) continue;
      hits++;
      const term = concepts[j];
      // A stem can match an inflected owner. An indirect synonym scores
      // at most 0.8 and never meets the independent direct-evidence gate.
      const literal = value >= .9 || value > .8 && conceptHit(card.topic, term) > .8;
      if (term.word.length < 3 ? value === 1 : literal) direct++;
      score += (value + (conceptHit(owner, term) >= 0.9 ? 0.35 : 0)) * Math.log((1 + cards.length) / counts[j]);
    }
    // An explicit direction or compatible exclusion supplies a second
    // independent fact. Object names absent from the index may surround
    // a matched owner or verb, but cannot rescue a loose prefix.
    const supported = direct >= 1 && (mode && hits === concepts.length && (direct >= 2 || action)
      || confirmed && agreement >= 0.9 && hits * 2 >= known);
    const covered = hits * 4 >= concepts.length * 3 ||
      (task.read || row.at(-1) >= .9 || action && row[0] >= .9) && (hits === known || action && hits * 3 >= known * 2) && hits * 2 >= concepts.length;
    // A title such as "release" may be a later step in a different task.
    // Do not issue a write hint unless the stated action leads that task.
    const requested = !writes || leads && action && row[0] >= .9 && hits === concepts.length;
    const example = card.host === 'game code' && !task.read && !mode && !task.constraints.length && card.summary.startsWith('/*');
    const named = example && row[0] < .7 && concepts.some(c => c.word === owner.toLowerCase());
    return { card, row, direct, named, example, score: score * (1 + agreement), agreement, writes, action, requested, confirmed,
      eligible: supported || direct >= 2 && covered };
  }).sort((a, b) => b.score - a.score);
}

// The CLI's static schema also accepts module paths and public symbols.
// Merely mentioning a symbol can give a pointer, never a recommendation.
const symbols = text => text.match(/\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\b/g) ?? [];
function namedTopic(cards, text) {
  const module = /^modules\.(\w+)$/.exec(text)?.[1];
  if (module && Object.hasOwn(metadata.modules, module)) return text;
  // A public engine field can also be the suffix of an unrelated topic.
  // Use the mounted name. An explicit engine.foo means the module, while
  // bare foo must preserve other documented meanings.
  const field = /^(?:engine\.)?(\w+)$/.exec(text)?.[1];
  if (field) {
    const id = Object.keys(metadata.modules).find(k => (metadata.modules[k].mount ?? k) === field);
    if (id) {
      const path = 'modules.' + id;
      if (text !== field) return path;
      const topics = cards.filter(c => c.host === 'game code' && c.topic.endsWith('.' + field));
      return topics.length ? [path, ...topics.map(c => c.topic)] : path;
    }
  }
  const group = module || text.trim();
  if (/^\w+$/.test(group)) {
    const api = cards.filter(c => c.host === 'game code');
    if (api.some(c => c.topic.startsWith(group + '.'))) return group;
    if (module) {
      const found = api.filter(c => c.topic.endsWith('.' + module));
      if (found.length === 1) return found[0].topic;
    }
  }
  const terms = symbols(text);
  const named = terms.filter(w => w.includes('.') || /[A-Z]/.test(w.slice(1)) || terms.length === 1);
  for (const word of named) {
    const key = word.toLowerCase();
    const api = cards.filter(c => c.host === 'game code' || c.host === 'optional package');
    const owners = api.filter(c => c.topic.split('.').at(-1).toLowerCase() === key);
    if (owners.length === 1) return owners[0].topic;
    // A bare code identifier can have several uses. Match the same case-sensitive
    // names and dotted suffixes as Native --schema. A topic namespace
    // takes precedence there, even if the rest of its path does not exist.
    if (word === text && /[a-z]/.test(word) && /[A-Z]/.test(word.slice(1))
      && !api.some(c => word.startsWith(c.topic.split('.')[0] + '.'))) {
      const mentions = api.filter(c => c.host === 'game code' && symbols(c.summary)
        .some(name => name === word || name.endsWith('.' + word)));
      if (mentions.length === 1) return mentions[0].topic;
      if (mentions.length > 1) return mentions.map(c => c.topic);
    }
    const symbol = { alts: [{ a: key, k: 1 }] };
    const found = api.filter(c => conceptHit(c.summary, symbol) === 1);
    if (found.length === 1) return found[0].topic;
  }
  return null;
}

// A narrower search lead can use the rest of an owner's own description.
// It never promotes an example to an instruction or exposes a mutating RPC.
// Prefer the actual subject ("memory" in profiler.memory) over a bare verb.
function nearby(cards, concepts, read) {
  const terms = concepts.filter(c => !reads.test(c.word));
  if (!terms.length) return;
  const candidates = [];
  for (const c of cards) {
    if (c.mutates || c.advances) continue;
    const purpose = purposeOf(c, 0).split(/\s*\(/)[0];
    if (/^(?:npm(?:\.cmd)?|node) /.test(purpose)) continue;
    if (read === 'property' && c.host !== 'dev session' && !reads.test(c.topic + ' ' + purpose)) continue;
    const owner = c.topic.split('.').at(-1);
    const named = terms.filter(t => conceptHit(owner, t) >= .9);
    const head = terms.filter(t => conceptHit(purpose, t) >= .9);
    if (!head.length && !named.length) continue;
    const body = (c.host === 'dev session' ? purpose : c.summary).replace(/\b\w+(?:\.\w+)+\b/g, '');
    const match = terms.filter(t => named.includes(t) || conceptHit(body, t) >= .9);
    const objects = purpose.toLowerCase().split(/[^a-z0-9]+/).slice(1);
    const exact = named.some(t => t.word === owner.toLowerCase() && objects.includes(t.word));
    if (!exact && (match.length < 2 || !named.length && head.filter(t => objects.includes(t.word)).length < 2)
      && !(c.host === 'optional package' && head.length)) continue;
    if (!head.length && named.length < 2) continue;
    // The implementation or a later caveat alone cannot establish a second fact.
    if (terms.length >= 3 && !exact && new Set([...head, ...named]).size < Math.max(2, terms.length / 4)) continue;
    // A word late in a general request can describe the game rather than a dev command.
    if (c.host === 'dev session' && (!named.length || match.length === 1 && !read && !named.includes(terms[0]))) continue;
    if (match.length === 1 && (terms.length >= 3 || read) && c.host !== 'dev session') continue;
    // A repeated word should count once. Extra body text is a tiebreaker.
    const score = Math.min(2, match.length) + head.length + Number(exact) * 2;
    candidates.push({ owner: c.topic, score, words: match.map(m => m.word), purpose });
  }
  const [first, second] = candidates.sort((a, b) => b.score - a.score);
  if (first && first.score > (second?.score ?? 0)) return first;
}

export function nativeLookup(query, dir) {
  const text = String(query ?? '').trim();
  if (!text || !englishTask(text)) return { hint: null };
  const cards = nativeTopics(dir);
  if (!cards.length) return { hint: null, unavailable: true };
  const whole = lookupTask(text, dir, cards);
  if (whole.hint || !/\band\b|;/i.test(text)) return whole;

  // Keep a shared limit on every lookup. Don't split lists of objects,
  // exclusions or code, or infer a sequence of calls from separate results.
  const request = text.replace(/^read[- ]only:\s*/i, '').replace(/[;,]\s*read[- ]only$/i, '');
  const [head, ...excluded] = splitTask(request);
  const wanted = excluded.length ? head.replace(/(?:\s+do)?\s*$/i, '').replace(/[,;]$/, '') : head;
  const parts = wanted.trim().split(/\s+and\s+|\s*;\s*/i);
  if (parts.length < 2) return whole;
  const limit = request.slice(wanted.length).replace(/^[,;]\s*/, '').trim();
  const constraints = constraintTerms(excluded);
  const targets = [];
  for (const task of parts) {
    const named = cards.find(c => c.host === 'dev session' && c.topic === task);
    if (!named && task.search(reads) !== 0) return whole;
    // An exact name alone is no proof of compliance with a shared limit.
    const hint = named ? (!limit || exclusionEvidence(named, '', [], constraints, []).confirmed) && named
      : lookupTask((task + ' ' + limit).trim(), dir, cards).hint;
    const reader = hint?.host === 'dev session' && hint.mutates === false && hint.advances === false;
    targets.push({ task, topic: reader ? hint.topic : null });
  }
  if (!targets.some(t => t.topic) && request === text && !limit) return whole;
  return { hint: null, constrained: true, targets, limit };
}

function lookupTask(text, dir, cards) {
  const withCommand = ({ params, ...card }) => ({ hint: { ...card, related: [], schemaCommand: nativeCommands(dir).schema + card.topic } });
  const exact = cards.find(c => c.topic.toLowerCase() === text.toLowerCase()
    || c.host === 'optional package' && c.topic.split('.').at(-1) === text);
  if (exact) return withCommand(exact);
  // Resolve a fully qualified game symbol only when the installed card
  // actually uses that symbol. A module name still opens its own setup.
  const member = /^engine\.(\w+(?:\.\w+)*)$/.exec(text)?.[1];
  if (member && !Object.hasOwn(metadata.modules, member)) {
    const card = cards.find(c => c.host === 'game code' &&
      (c.topic === member || c.topic === 'services.' + member) &&
      symbols(c.summary).some(name => name === text || name.startsWith(text + '.')));
    if (card) return withCommand(card);
  }
  // "use" is dropped as a stop word. A literal request for a named service
  // can open its local setup, never an RPC or a qualified task.
  const service = /^(?:how to )?use (\w+)\??$/i.exec(text)?.[1];
  if (service) {
    const local = cards.find(c => c.topic.toLowerCase() === 'services.' + service.toLowerCase());
    if (local) return withCommand(local);
  }

  const [wanted, ...excluded] = splitTask(text);
  const constraints = constraintTerms(excluded);
  const avoid = constraints.length > 0;
  const read = reads.test(wanted) ? 'property' : /\b(?:what|why|which|where|who|how (?:much|many))\b/i.test(wanted) ? 'question' : null;
  const mode = direction(wanted.match(toggle)?.[0]);
  const request = wanted.replace(/^please\s+/i, '').replace(toggle, '');
  const { concepts } = queryTokens(request);
  // An affirmative request with a qualifier can still have a useful
  // read-only guide. Never use the excluded words to choose an operation.
  const guide = !mode && !read && avoid && /^without\b/i.test(text.slice(wanted.length)) && concepts.length >= 2
    ? { task: wanted.trim(), condition: text.slice(wanted.length) } : null;
  const uncertain = { hint: null, constrained: !!(mode || avoid), guide };
  // A leading exclusion never requests an operation. Point only to a unique
  // documented mitigation of the entire symptom, never to a session action.
  if (!concepts.length && /^avoid\s/i.test(text) && constraints.length === 1 && constraints[0].length >= 2) {
    const help = cards.filter(c => c.host === 'game code' && c.summary.split(/\.\s|\n/).some(s =>
      /^(reduce|prevent) /i.test(s) && constraints[0].every(t => conceptHit(s.split(/\b(?:by|with|using)\b/i)[0], t) >= .9)));
    if (help.length === 1) return { ...uncertain, related: help[0].topic };
  }
  if (!concepts.length) return uncertain;
  if (mode || concepts.length + constraints.length >= 2) {
    const ranked = rank(cards, { read, mode, concepts, constraints, verb: leadingAction(text) });
    const eligible = ranked.filter(r => r.eligible);
    // A verb alone cannot outrank a named property and its complete object.
    const exactObject = eligible.some(r => r.named && r.direct === concepts.length - 1);
    const candidates = !exactObject ? eligible : eligible.filter(r => r.card.host !== 'game code'
      || r.row.slice(1).every(v => v >= .7) || conceptHit(r.card.topic, concepts[0]) >= .9);
    // Do not advance time or write state for an action the same host can
    // perform read-only with equally good evidence for every word.
    const [first, second] = candidates.filter(r => !(r.writes && r.requested && candidates.some(other =>
      !other.writes && other.card.host === r.card.host && other.agreement >= r.agreement
      && other.row.every((hit, i) => hit >= r.row[i]))));
    if (first) {
      // A blocked write can still tie a read. Without an action the pair
      // is ambiguous, even though we would only ever suggest the reader.
      if (!first.requested) return uncertain;
      // In “detach a part from a model”, the model is the source. A matching
      // source alone cannot turn a secondary verb into the card's main action.
      const from = request.search(/\bfrom\b/i);
      if (!first.action && from > 0 && first.row[0] >= .9 && first.row[1] < .7) {
        const head = queryTokens(request.slice(0, from)).concepts;
        if (head.length > 1 && first.row.slice(1, head.length).every(hit => hit < .7)) return uncertain;
      }
      // Do not turn a different property in this family into a code example.
      if (first.example && first.row.at(-1) < .7 && ranked.some(r => r.card.host === 'game code'
        && r.card.topic.split('.')[0] === first.card.topic.split('.')[0] && r.row.slice(1).every(v => v >= .9))) return uncertain;
      if (first.named) {
        // Only instructions in this example's prose can confirm an action
        // omitted by the opening sentence. Never borrow a verb from another card.
        const note = first.card.summary.split('*/', 1)[0];
        if (first.direct !== concepts.length - 1 || !note.split(/\.\s|\n/).some(s =>
          s.split(' ')[0].toLowerCase() === concepts[0].word)) return uncertain;
      }
      if (second?.score >= first.score * 0.95 && second.agreement >= first.agreement) {
        // If two authoring topics describe different ways to reach the
        // same result, let the user choose instead of borrowing a third.
        if (!uncertain.constrained && [first, second].every(r => r.card.host === 'game code' && r.direct === concepts.length)) {
          return { ...uncertain, choices: [first, second].map(r => ({ topic: r.card.topic, purpose: purposeOf(r.card, 0) })) };
        }
        return uncertain;
      }
      // A qualifier cannot replace a missing part of the request. All
      // hosts must support every exclusion before we recommend a route.
      // When a CLI guide and a session write share part of the request,
      // do not imply that the guide covers the remaining target.
      if (avoid || (first.card.host === 'project CLI' && ranked.some(r => r.writes && r.action && r.direct >= 2))) {
        // Property reads already required all object terms in evidence().
        const missing = read === 'property' ? [] : concepts.filter((_, i) => first.row[i] < .7).map(c => c.word);
        if ((avoid && !first.confirmed) || missing.length) {
          if (first.writes) return uncertain;
          return { ...uncertain, related: first.card.topic, unconfirmed: [...missing, text.slice(wanted.length)].join(' ').trim() };
        }
      }
      if (read === 'question' && first.card.host !== 'dev session' && !reads.test(purposeOf(first.card, 0))) {
        return { ...uncertain, related: first.card.topic };
      }
      return withCommand(first.card);
    }
    const [top, next] = ranked;
    // A question can name a symptom without naming what caused it. Offer a
    // unique diagnostic term as a lead. A verb such as "show" is insufficient.
    if (!uncertain.constrained && top?.direct) {
      // A tied, incidental verb need not displace a unique diagnostic in a question.
      const checks = read === 'question' && top.direct === 1
        ? ranked.filter(r => !r.action && r.direct && r.score >= top.score && r.card.host === 'game code' && reads.test(purposeOf(r.card, 0))) : [];
      const describe = (r, other) => ({
        owner: r.card.topic, purpose: purposeOf(r.card, 0),
        words: concepts.filter((c, i) => r.row[i] >= .9 && (!other || r.row[i] > other.row[i])).map(c => c.word),
      });
      if (checks.length === 1) return { ...uncertain, lead: describe(checks[0]) };
      if (top.direct >= 2 && top.direct * 4 >= concepts.length && top.card.host === 'game code') {
        if (top.score > (next?.score ?? 0) * 1.4) return { ...uncertain, lead: describe(top) };
        // A tie can name two separate tasks. Each owner must supply two
        // independent facts. Never combine methods that change or inspect state.
        if (!read && next?.card.host === 'game code' && next.direct >= 2) {
          const lead = describe(top, next), also = describe(next, top);
          if (lead.words.length >= 2 && also.words.length >= 2) return { ...uncertain, lead: { ...lead, also } };
        }
      }
    }
  }
  const symbol = namedTopic(cards, wanted);
  if (Array.isArray(symbol)) return uncertain.constrained ? uncertain : { ...uncertain, mentions: symbol };
  if (symbol || uncertain.constrained) return { ...uncertain, related: symbol };
  const lead = concepts.length >= 2 && nearby(cards, concepts, read);
  return lead ? { ...uncertain, lead } : uncertain;
}

export function nativeFirstScreenHint(query, dir) {
  return nativeLookup(query, dir).hint;
}
