// Offline only. Follow project imports without evaluating the entry, config files or plugins.
import ts from 'typescript';
import { readFileSync, realpathSync, existsSync, statSync } from 'node:fs';
import { dirname, relative, resolve, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { observed, observedV2 } from './compareObservation.mjs';
import { validation } from './iteration.mjs';

const literal = n => n && ts.isStringLiteralLike(n) ? n.text : null;
function project(entry) {
  const main = realpathSync(entry), root = dirname(main), files = new Map(), imports = [], gaps = [], external = new Set();
  const label = f => relative(root, f).split(sep).join('/');
  const at = n => {
    const f = n.getSourceFile(), p = f.getLineAndCharacterOfPosition(n.getStart());
    return label(f.fileName) + ':' + (p.line + 1) + ':' + (p.character + 1);
  };
  const digest = createHash('sha256');
  const queue = new Set([main]), links = new Map();
  for (const file of queue) {
    const text = readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    if (sf.parseDiagnostics.length) {
      const d = sf.parseDiagnostics[0];
      throw Error(label(file) + ':' + (sf.getLineAndCharacterOfPosition(d.start).line + 1) + ' ' + ts.flattenDiagnosticMessageText(d.messageText, ' '));
    }
    files.set(file, sf);
    digest.update(JSON.stringify([label(file), text]));
    const dirs = new Set(['import.meta.dirname']);
    for (const s of sf.statements) if (ts.isVariableStatement(s) && s.declarationList.flags & ts.NodeFlags.Const) {
      for (const decl of s.declarationList.declarations)
        if (decl.initializer?.getText() === 'import.meta.dirname') dirs.add(decl.name.getText());
    }
    function scan(n) {
      const hot = ts.isCallExpression(n) && /(?:^|\.)hot\.(loadModule|loadMaterial)$/.test(n.expression.getText(sf));
      const spec = hot ? n.arguments[0] : ts.isImportDeclaration(n) || ts.isExportDeclaration(n) ? n.moduleSpecifier :
        ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText(sf) === 'require') ? n.arguments[0] : null;
      if (spec) {
        let key = literal(spec);
        if (hot && ts.isCallExpression(spec) && /(?:^|\.)(resolve|join)$/.test(spec.expression.getText()) &&
            dirs.has(spec.arguments[0]?.getText()) && spec.arguments.length > 1 && spec.arguments.slice(1).every(a=>literal(a) !== null))
          key = './' + spec.arguments.slice(1).map(literal).join('/');
        const gap = reason => gaps.push({ at: at(n), reason, key });
        if (!key) gap('dynamic import');
        else if (!key.startsWith('.')) hot ? gap('unresolved hot path') : external.add(key);
        else {
          const path = resolve(dirname(file), key);
          if (label(path).startsWith('../') || isAbsolute(label(path))) gap('outside source scope');
          else if (!existsSync(path) || !statSync(path).isFile()) gap('unresolved import');
          else {
            const target = realpathSync(path), name = label(target);
            if (name.startsWith('../') || isAbsolute(name) || name.split('/').includes('node_modules') || !/\.[cm]?[jt]sx?$/.test(name)) gap('outside source scope');
            else {
              queue.add(target);
              links.set(file + '\0' + key, target);
              imports.push({ at: at(n), to: name, ...(hot && { via: 'hot path candidate' }) });
            }
          }
        }
      }
      ts.forEachChild(n, scan);
    }
    scan(sf);
  }
  const opts = { noLib: true, types: [], allowJs: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext };
  const host = ts.createCompilerHost(opts);
  host.getSourceFile = file => files.get(resolve(file));
  host.resolveModuleNames = (keys, from) => keys.map(key => {
    const resolvedFileName = links.get(resolve(from) + '\0' + key)?.split(sep).join('/');
    return resolvedFileName ? { resolvedFileName } : undefined;
  });
  const checker = ts.createProgram([...files.keys()], opts, host).getTypeChecker();
  return { at, files, label, imports, gaps, checker, external: [...external], revision: digest.digest('hex') };
}

// The edges describe possible data or control flow. Never infer causality from source order.
const rules = {
  'ops.define': ['op','defines'], 'ops.run': ['op','calls'], 'ops.can': ['op','checks'],
  'events.on': ['event','listens'], 'events.once': ['event','listens'], 'events.emit': ['event','emits'],
  'vars.get': ['var','reads'], 'vars.set': ['var','writes'], 'vars.change': ['var','changes'],
  'saves.define': ['save','persists'], 'describe.add': ['state','reports'],
  'input.pressed': ['input','reads'], 'input.down': ['input','reads'], 'input.released': ['input','reads'],
  'input.pressedRaw': ['input','reads'], 'input.axis': ['input','reads'],
  'data.system': ['system','defines'], 'define.component': ['component','defines'],
  'assets.model': ['asset','reads'], 'assets.texture': ['asset','reads'], 'post.add': ['post','defines'],
  'mod.get': ['point','reads'], 'engine.mod': ['point','writes'], 'engine.thing': ['thing','reads'],
  'engine.add': ['thing','creates'], 'input.bind': ['input','binds'],
};
const prop = (obj, key) => obj && ts.isObjectLiteralExpression(obj) ? obj.properties.find(p => p.name?.getText() === key)?.initializer : null;
function declaration(checker, n) {
  if (ts.isShorthandPropertyAssignment(n.parent)) return checker.getShorthandAssignmentValueSymbol(n.parent)?.valueDeclaration;
  let sym = checker.getSymbolAtLocation(n);
  if (sym?.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  return sym?.valueDeclaration;
}
function callable(n) {
  if (n && (ts.isVariableDeclaration(n) || ts.isPropertyAssignment(n))) n = n.initializer;
  return n && ts.isFunctionLike(n) && n.body ? n : null;
}
function facts(p) {
  const { checker, at, gaps } = p, edges = [], notes = [], keys = new Set(), seen = new Set(), symbols = new Set();
  function link(from, via, to, site) {
    if (from === to) return;
    const row = { from, via, to, at: at(site) }, k = JSON.stringify(row);
    if (!seen.has(k)) { seen.add(k); edges.push(row); }
  }
  const fn = n => 'fn:' + at(n) + '/' + (n.name?.getText() ?? n.parent.name?.getText() ?? 'callback');
  const column = n => {
    if (!n || !ts.isPropertyAccessExpression(n) || !n.expression.getText().endsWith('.data.columns')) return null;
    const key = 'component:' + n.name.text;
    keys.add(key);
    return key;
  };
  // Resolve immutable string aliases, including imports, without running project code.
  function staticKey(n, seen = new Set()) {
    if (!n || !ts.isIdentifier(n)) return literal(n);
    const d = declaration(checker, n);
    if (!d || seen.has(d) || !ts.isVariableDeclaration(d) || !(d.parent.flags & ts.NodeFlags.Const)) return null;
    seen.add(d);
    return staticKey(d.initializer, seen);
  }
  const ref = n => callable(n) ?? (n && callable(declaration(checker, n)));
  function receiver(n) {
    if (!n) return '';
    if (ts.isPropertyAccessExpression(n)) return n.name.text;
    const d = declaration(checker, n);
    if (d && ts.isBindingElement(d)) return d.propertyName?.getText() ?? n.getText();
    if (d && ts.isVariableDeclaration(d) && d.initializer && ts.isPropertyAccessExpression(d.initializer)) return d.initializer.name.text;
    const name = n.getText();
    return ['e','engine'].includes(name) ? 'engine' : name;
  }
  function call(n, owner) {
    const exp = n.expression, a = n.arguments;
    const target = ref(exp);
    if (target) {
      link(owner, 'calls', fn(target), n);
      if (!ts.isExpressionStatement(n.parent)) link(fn(target), 'result', owner, n);
    }
    if (!ts.isPropertyAccessExpression(exp)) return;
    const api = receiver(exp.expression) + '.' + exp.name.text;
    if (api === 'scene.add') for (const obj of a) {
      const d = declaration(checker, obj);
      if (d && ts.isVariableDeclaration(d)) {
        const local = 'local:' + at(d) + '/' + d.name.getText();
        symbols.add(local);
        link(local, 'added to scene', owner, obj);
      }
    }
    const rule = rules[api];
    if (!rule) return;
    const [kind, role] = rule;
    const keyNode = kind === 'thing' && role === 'creates' ? prop(a[1], 'id') : kind === 'post' ? prop(a[0], 'name') : a[0];
    const names = role === 'binds' && a[0] && ts.isObjectLiteralExpression(a[0])
      ? a[0].properties.map(x => literal(x.name) ?? x.name?.getText()) : [staticKey(keyNode)];
    for (const name of names) {
      if (!name) { gaps.push({ at: at(n), reason: 'dynamic key', api }); continue; }
      const key = kind + ':' + name;
      keys.add(key);
      const handler = (node, type, reverse = false) => {
        const cb = ref(node);
        if (cb) link(reverse ? fn(cb) : key, type, reverse ? key : fn(cb), node);
        else if (node) gaps.push({ at: at(n), reason: 'unresolved callback', key });
      };
      if (['reads','checks'].includes(role)) link(key, role, owner, n);
      else link(owner, role, key, n);
      if (role === 'changes') link(key, 'reads', owner, n);
      if (role === 'listens') handler(a[1], 'dispatch');
      if (role === 'reports') handler(a[1], 'snapshot', true);
      if (kind === 'system') {
        handler(a[2], 'runs');
        for (const field of ['reads','writes']) {
          const list = prop(a[1], field);
          if (list && ts.isArrayLiteralExpression(list) && list.elements.every(v=>literal(v) !== null)) {
            for (const el of list.elements) {
              const cell = 'component:' + el.text;
              keys.add(cell);
              if (field === 'reads') link(cell,field,key,el);
              else link(key,field,cell,el);
            }
          } else if (list || !a[1] || !ts.isObjectLiteralExpression(a[1])) gaps.push({at:at(n),reason:'unknown system '+field,key});
        }
      }
      if (['op','post','save'].includes(kind) && ['defines','persists'].includes(role)) {
        const obj = a[kind === 'post' ? 0 : 1];
        if (!obj || !ts.isObjectLiteralExpression(obj)) gaps.push({ at: at(n), reason: 'indirect definition', key });
        else for (const field of obj.properties) {
          const action = field.name?.getText();
          if (['run','can','save','load','node'].includes(action)) handler(field.initializer ?? field, action, action === 'save');
        }
      }
    }
  }
  // Connect ordinary JS initializers directly to their inputs, even at module scope
  // where traversing through the entire file would import unrelated siblings.
  function visit(n, owner, initializer) {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && !callable(n)) {
      visit(n.name, owner);
      const target = column(n.initializer) ?? 'local:' + at(n) + '/' + n.name.text;
      visit(n.initializer, owner, target);
      return;
    }
    if (callable(n) === n) {
      owner = fn(n);
      initializer = undefined;
      if (n.name || ts.isVariableDeclaration(n.parent)) symbols.add(owner);
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(n.left) && n.left.name.text === 'name' && literal(n.right)) {
      const key = 'name:' + n.right.text;
      keys.add(key);
      link(owner, 'names', key, n);
      const d = declaration(checker,n.left.expression);
      if (d && ts.isVariableDeclaration(d)) link('local:' + at(d) + '/' + d.name.getText(), 'named', key, n);
    }
    if (ts.isCallExpression(n)) call(n, owner);
    if (ts.isIdentifier(n)) {
      const d = declaration(checker, n);
      if (d && ts.isVariableDeclaration(d) && !callable(d) && ts.isIdentifier(d.name)) {
        // Use the declaration location, never a bare identifier shared across scopes.
        const component = column(d.initializer);
        if (component && d.name === n) return;
        const local = component ?? 'local:' + at(d) + '/' + d.name.text;

        let root = n;
        while ((ts.isPropertyAccessExpression(root.parent) || ts.isElementAccessExpression(root.parent)) && root.parent.expression === root) root = root.parent;
        const up = root.parent;
        const assignment = ts.isBinaryExpression(up) && up.left === root && ts.isAssignmentOperator(up.operatorToken.kind);
        const update = (ts.isPrefixUnaryExpression(up) || ts.isPostfixUnaryExpression(up)) &&
          [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(up.operator);
        const mutates = ts.isCallExpression(up) && up.expression === root && ts.isPropertyAccessExpression(root)
          && /^(?:set|setXYZ|setScalar|copy|push|pop|splice|shift|unshift|clear|delete|setHex|setRGB|translate[XYZ]|rotate[XYZ]|lookAt)$/.test(root.name.text);
        const read = d.name !== n && !(assignment && up.operatorToken.kind === ts.SyntaxKind.EqualsToken);
        const creates = d.initializer && (ts.isNewExpression(d.initializer) || ts.isCallExpression(d.initializer));
        if (!(d.parent.flags & ts.NodeFlags.Const) || creates || assignment || update || mutates) symbols.add(local);
        if (read && initializer && initializer !== local) {
          link(local, 'initializes', initializer, n);
          // Keep arithmetic temporaries out of the index. Full edges retain them.
        }
        if (d.name === n || assignment || update) link(owner, 'writes', local, n);
        else if (mutates) link(owner, 'possible mutation', local, n);
        if (read) link(local, 'reads', owner, n);
      }
    }
    ts.forEachChild(n, child => visit(child, owner, initializer));
  }
  for (const sf of p.files.values()) {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, sf.text);
    for (let t = scanner.scan(); t !== ts.SyntaxKind.EndOfFileToken; t = scanner.scan()) {
      if (t !== ts.SyntaxKind.SingleLineCommentTrivia && t !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
      for (const m of scanner.getTokenText().matchAll(/@(intent|verify|preserve)\s+(\S+)\s+([^\r\n*]+)/g)) {
        notes.push({ at: p.label(sf.fileName) + ':' + (sf.getLineAndCharacterOfPosition(scanner.getTokenPos() + m.index).line + 1), kind: m[1], key: m[2], text: m[3].trim() });
      }
    }
    visit(sf, 'file:' + p.label(sf.fileName));
  }
  return { keys: [...keys].sort(), edges, notes, symbols: [...symbols] };
}

// A record is input, never authority to read arbitrary paths outside the entry tree.
function checkSources(files, p) {
  if (files === undefined) return 'Static revision only. Loaded files were not recorded. Re-run --observe to check dynamic imports.';
  const main = p.files.keys().next().value, root = dirname(main);
  const stale = () => { throw Error('Stale or invalid loaded source evidence. Re-run --observe against this source.'); };
  if (!Array.isArray(files) || !files.some(f => f?.file === p.label(main))) stale();
  for (const item of files) {
    const file = item?.file;
    if (typeof file !== 'string' || !/\.m?js$/.test(file) || /[\\:\0]/.test(file) ||
        file.split('/').some(part => !part || ['.', '..', 'node_modules', '.threedog'].includes(part))) stale();
    try {
      const path = realpathSync(resolve(root, file));
      if (p.label(path) !== file || !statSync(path).isFile() ||
          createHash('sha256').update(readFileSync(path)).digest('hex') !== item.digest) stale();
    } catch { stale(); }
  }
  return `Checked ${files.length} local .js/.mjs files at first resolution. Packages, assets and unexecuted paths are outside this check.`;
}

function live(record, p, keys, relevant) {
  const { revision } = p;
  if (!record) return undefined;
  const raw = JSON.parse(readFileSync(record, 'utf8').replace(/^\uFEFF/, ''));
  let data = raw;
  let sampling = null;
  if (raw?.version === 2) {
    observedV2(raw);
    if (!raw.revision || raw.revision !== revision) throw Error('Stale or unbound evidence. Re-run --observe against this source.');
    const lastSample = raw.samples.at(-1);
    data = lastSample.record;
    sampling = { version: 2, frames: raw.frames, steps: raw.steps, shownStep: lastSample.step };
  } else if (raw?.version !== 1 || !raw.revision || raw.revision !== revision) {
    throw Error('Stale or unbound evidence. Re-run --observe against this source.');
  } else observed(raw);
  const match = k => !relevant || relevant.has(k);
  const sections = Object.fromEntries(Object.entries(data.state).filter(([k]) => k !== 'vars' && match('state:' + k)));
  const vars = Object.fromEntries(Object.entries(data.state.vars ?? {}).filter(([k]) => match('var:' + k)));
  const unobserved = keys.filter(k => match(k) && (k.startsWith('state:') && !Object.hasOwn(data.state, k.slice(6)) ||
    k.startsWith('var:') && !Object.hasOwn(vars, k.slice(4))));
  const links = hit => [hit.thing?.key, hit.nameKey ?? (hit.name ? 'name:' + hit.name : null)].filter(Boolean);
  const candidates = (data.pixel?.candidates ?? []).filter(hit => !relevant || links(hit).some(match));
  let pixel;
  if (data.pixel && (candidates.length || !relevant)) {
    const { x, y, rgba, attribution, scope, missing, current } = data.pixel;
    const sourceKeys = [...new Set(candidates.flatMap(links).filter(k => keys.includes(k)))];
    pixel = { x, y, rgba, attribution: attribution ?? { kind: 'unknown', verified: false }, scope, missing,
      current: { owner: current.owner, exposure: current.exposure, gpuExposure: current.gpuExposure, exposureReadError: current.exposureReadError,
        priority: current.lighting?.exposurePriority, rayUse: current.lighting?.path?.rayUse, toneMapping: current.toneMapping, effects: current.effects },
      candidates, sourceKeys };
  }
  return { sourceScope: checkSources(raw.sourceFiles, p), ...(sampling ? { sampling } : {}), meta: data.meta, observed: sections, vars, unobserved, scope: data.recent.scope,
    ops: data.recent.ops.filter(row => match(row.key)), trace: data.recent.trace.filter(row => match(row.key)),
    pixel };
}

function summarize(result, full) {
  if (full) return result;
  const omitted = {};
  const brief = result.format === 'threedog.handoff.brief.v1';
  for (const [key,limit] of Object.entries({ inputs:10, impact:12, check:32, notes:10, gaps:10, symbols:36, files:brief ? 12 : 40, imports:24, keys:48, external:24, writers:12, invariants:10, unknowns:10 })) {
    const rows = result[key];
    if (!rows || rows.length <= limit) continue;
    let short = rows;
    if (key === 'inputs' || key === 'impact') {
      const seen = new Set();
      // The traversal is breadth-first. Keep one shortest witness per reached node.
      short = rows.filter(row => {
        const id = key === 'inputs' ? row.from : row.to;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    }
    result[key] = short.slice(0,limit);
    omitted[key] = rows.length - result[key].length;
  }
  if (result.evidence) {
    const ev = result.evidence;
    if (ev.unobserved.length > 24) {
      omitted.unobserved = ev.unobserved.length - 24;
      ev.unobserved = ev.unobserved.slice(0,24);
    }
    if (brief && ev.pixel) {
      ev.pixel.candidates = ev.pixel.candidates.map(({ role, object, instance, batchId, name, thing }) => ({ role, object, instance, batchId, name, thing: thing?.key }));
    }
    for (const k of ['ops','trace']) if (ev[k].length > 8) {
      omitted[k] = ev[k].length - 8; ev[k] = ev[k].slice(-8);
    }
    for (const k of ['observed','vars']) if (JSON.stringify(ev[k]).length > 1200) {
      omitted[k] = Object.keys(ev[k]).length; ev[k] = { availableKeys:Object.keys(ev[k]).slice(0,24) };
    }
  }
  if (Object.keys(omitted).length) Object.assign(result, { omitted, expand:'Use file:<path> or use --full without --brief for retained evidence.' });
  return result;
}

// Both output sizes use the same graph traversal, evidence and uncertainty.
function analyze(entry, focus, record) {
  const p = project(entry), { keys, edges, notes, symbols } = facts(p);
  const out = { entry: p.label([...p.files.keys()][0]), revision: p.revision,
    scope: 'Static candidates under entry directory. Method names are hints. Dynamic dispatch, aliases, opaque calls, object mutations and external code may add effects. Confirm with --observe.',
    validation, gaps: p.gaps, notes };
  if (!focus) {
    const files = [...p.files.keys()].map(f => p.label(f));
    return { p, keys, edges, report: { ...out, files, imports: p.imports, external: p.external, keys, symbols, evidence:live(record,p,keys),
      next: 'Pass an exact key, file:<path>, fn:<location>/<name> or local:<location>/<name> as focus. See --schema verify for a focused check.' } };
  }
  const ids = new Set([...keys, ...symbols, ...[...p.files.keys()].map(f=>'file:'+p.label(f)), ...edges.flatMap(e => [e.from,e.to])]);
  if (focus.startsWith('file:') && ids.has(focus)) {
    const f = focus.slice(5), here = e => e.at.startsWith(f + ':');
    const sites = edges.filter(here);
    return { p, keys, edges: sites, report: { ...out, focus, notes: notes.filter(here), gaps:p.gaps.filter(here), imports:p.imports.filter(e=>here(e)||e.to===f),
      symbols:symbols.filter(k=>k.slice(k.indexOf(':')+1).startsWith(f + ':')),
      keys:keys.filter(k=>sites.some(e=>e.from===k||e.to===k)), evidence:live(record,p,keys,new Set(sites.flatMap(e=>[e.from,e.to]))) } };
  }
  if (!ids.has(focus)) throw Error('Unknown focus ' + focus + '. Read --handoff <entry> first.');
  // Traverse producers and consumers separately. Pulling every sibling of an input into
  // the impact set makes an event listener appear to write to its own trigger.
  function walk(src, dst) {
    const index = new Map(), visited = new Set([focus]), paths = [];
    for (const e of edges) { if (!index.has(e[src])) index.set(e[src], []); index.get(e[src]).push(e); }
    for (const id of visited) {
      for (const edge of index.get(id) ?? []) {
        paths.push(edge);
        if (!edge[dst].startsWith('file:')) visited.add(edge[dst]);
      }
    }
    return { visited, paths };
  }
  const up = walk('to','from'), down = walk('from','to');
  const related = new Set([...up.visited,...down.visited]);
  return { p, keys, edges: [...up.paths, ...down.paths], report: { ...out, focus, notes: notes.filter(n => related.has(n.key)), inputs: up.paths, impact: down.paths, evidence:live(record,p,keys,related),
    check: keys.filter(k => down.visited.has(k) && k !== focus), unknown: 'Unreached keys are not guaranteed invariant.' } };
}

export function handoff(entry, focus, record, full = false) {
  return summarize(analyze(entry, focus, record).report, full);
}

/**
 * High-SNR 1-page handoff brief: entry point, static writers, protected invariants,
 * unknowns/gaps, and a single reproducible verification command.
 */
export function handoffBrief(entry, focus, record) {
  const { p, keys, edges, report } = analyze(entry, focus, record);
  const entryLabel = report.entry;
  const writeRoles = new Set(['writes', 'changes', 'defines', 'creates', 'persists', 'possible mutation']);
  const writers = [];
  const seenW = new Set();
  for (const e of edges) {
    if (!writeRoles.has(e.via)) continue;
    const k = `${e.to}<-${e.from}@${e.at}`;
    if (seenW.has(k)) continue;
    seenW.add(k);
    writers.push({ target: e.to, by: e.from, via: e.via, at: e.at });
  }
  const invariants = report.notes.map(n => `[${n.kind}] ${n.key}: ${n.text} (${n.at})`);
  const unknowns = [
    ...report.gaps.map(g => `${g.reason}: ${g.key ?? g.api ?? ''} (${g.at})`.trim()),
    ...p.external.map(name => 'external import: ' + name),
  ];
  // A generated checkout project has a dispatcher but no installed npm binary.
  const root = dirname(realpathSync(entry));
  // Link to the author's own intent and check notes. Do not execute scripts,
  // treat prose as verified state, or bind documentation edits to a code hash.
  const guides = [];
  for (const file of ['README.md', 'HANDOFF.md']) {
    const path = resolve(root, file);
    if (!existsSync(path)) continue;
    const headings = [];
    try {
      if (dirname(realpathSync(path)) !== root || !statSync(path).isFile()) continue;
      if (statSync(path).size <= 256 * 1024) {
        const lines = readFileSync(path, 'utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length && headings.length < 5; i++) {
          const heading = /^#{1,3}\s+(.+)/.exec(lines[i]);
          if (heading) headings.push({ line: i + 1, title: heading[1].trim().slice(0, 100) });
        }
      }
      guides.push({ file, headings });
    } catch { unknowns.push('Cannot inspect author notes in ' + file); }
  }
  if (!report.notes.some(n => n.kind === 'intent')) unknowns.push('No explicit intent in this scope. Check the author’s requirements before changing the look or behavior.');
  const cwd = process.cwd();
  const fromCwd = file => relative(cwd, file).split(sep).join('/');
  const invocation = fromCwd(resolve(entry));
  const dispatcher = '.threedog/run.mjs';
  const local = existsSync(resolve(cwd, dispatcher)) ? dispatcher :
    existsSync(resolve(root, dispatcher)) ? '"' + fromCwd(resolve(root, dispatcher)) + '"' : null;
  let observation = '.threedog/obs.json';
  for (let i = 2; existsSync(resolve(cwd, observation)); i++) observation = `.threedog/obs-${i}.json`;
  const launcher = local ? 'node ' + local + ' native' : 'npx threedog-native';
  const hasState = keys.some(k => k.startsWith('var:') || k.startsWith('state:'));
  const verifyCmd = `${launcher} "${invocation}" --observe ${observation} --frames 4` + (hasState ? '' : ' --watch time,camera');
  return summarize({
    format: 'threedog.handoff.brief.v1',
    entry: entryLabel,
    revision: p.revision.slice(0, 12),
    focus: focus ?? null,
    ...(guides.length ? { authorNotes: { guides, scope: 'Project prose outside the code revision. Verify claims against a matching observation.' } } : {}),
    files: [...p.files.keys()].map(f => p.label(f)),
    writers,
    check: report.check,
    invariants,
    unknowns,
    keysCount: keys.length,
    evidence: report.evidence ?? null,
    services: launcher + ' --schema services',
    ...(local ? { sessions: launcher + ' --ctl sessions', inspect: launcher + ' --ctl status' } : {}),
    validation,
    verifyScope: hasState ? 'Registered sections only. Check watch keys and unobserved fields. Static writers are candidates.' :
      'Engine only. For game logic test a function directly or register engine.describe.add in setup and watch that section.',
    verify: verifyCmd,
  }, false);
}
