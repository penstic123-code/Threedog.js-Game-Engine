// Syntax analysis only. Packing must not import or evaluate the project to discover its options.
import { bindings, selectedFeatures } from '../src/services.js';
import { parse } from 'acorn';

const unknown = Symbol('unknown');
const absent = Symbol('absent');
const defaulted = Symbol('defaulted');
const features = [...Object.keys(bindings), 'nodeAudio'];
const factoryNames = new Set(['createEngine', 'runGame']);
const metaUrl = n => n?.type === 'MemberExpression' && n.object.type === 'MetaProperty' && n.property.name === 'url';

function literalString(n) {
  if (n?.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n?.type === 'TemplateLiteral' && !n.expressions.length) return n.quasis[0].value.cooked;
  return null;
}

function walk(node, visit, parent, key) {
  if (!node || typeof node.type !== 'string') return;
  if (visit(node, parent, key) === false) return;
  for (const [name, child] of Object.entries(node)) {
    if (Array.isArray(child)) for (const item of child) walk(item, visit, node, name);
    else walk(child, visit, node, name);
  }
}

function optionValue(object, name) {
  if (!object || (object.type === 'UnaryExpression' && object.operator === 'void')) return absent;
  if (object.type !== 'ObjectExpression') return unknown;
  for (let i = object.properties.length - 1; i >= 0; i--) {
    const p = object.properties[i];
    if (p.type === 'SpreadElement') {
      const value = optionValue(p.argument, name);
      if (value !== absent) return value;
      continue;
    }
    const key = !p.computed && p.key.type === 'Identifier' ? p.key.name : literalString(p.key);
    if (key === null && p.computed) return unknown;
    if (key === '__proto__' && !p.computed && !p.shorthand && !p.method && p.kind === 'init') return unknown;
    if (key !== name) continue;
    if (p.kind === 'get' || p.kind === 'set') return unknown;
    if (p.value.type === 'UnaryExpression' && p.value.operator === 'void') return defaulted;
    if (p.value.type === 'Literal') return p.value.value;
    if (['ObjectExpression', 'ArrayExpression', 'ArrowFunctionExpression', 'FunctionExpression', 'ClassExpression'].includes(p.value.type)) return true;
    return unknown;
  }
  return absent;
}

function possibleOptions(options, explainOut = null) {
  const rawCache = new Map();
  const rawOf = name => {
    if (!rawCache.has(name)) rawCache.set(name, optionValue(options, name));
    return rawCache.get(name);
  };
  const canEnable = (name, fallback = false) => {
    const value = rawOf(name);
    return value === absent || value === defaulted ? fallback : value === unknown ? true : value;
  };
  const explain = explainOut ? {
    entries: [],
    meta: name => {
      const value = rawOf(name);
      return {
        explicit: value !== absent && value !== defaulted && value !== unknown,
        unknown: value === unknown,
      };
    },
  } : null;
  const enabled = selectedFeatures(canEnable, explain);
  if (explainOut && explain) {
    for (const row of explain.entries) {
      explainOut.push({ ...row, staticUnknown: row.reason === 'static-unknown', packOnly: false });
    }
  }
  const needNodeAudio = enabled.includes('audio') && rawOf('audioContext') !== true;
  if (needNodeAudio) enabled.push('nodeAudio');
  if (explainOut) {
    const audRaw = rawOf('audio');
    const ctxRaw = rawOf('audioContext');
    const isUnknown = audRaw === unknown || ctxRaw === unknown;
    explainOut.push({
      feature: 'nodeAudio',
      selected: needNodeAudio,
      reason: needNodeAudio ? (isUnknown ? 'static-unknown' : 'dependency') : 'default',
      dependsOn: needNodeAudio ? ['audio'] : [],
      staticUnknown: needNodeAudio && isUnknown,
      packOnly: true,
    });
  }
  return enabled;
}

/**
 * Read literal loader edges and infer optional services for calls through the public factories.
 * Unknown factory use selects every optional service. This analysis only removes edges
 * explicitly marked as optional by the packer.
 */
function optionNode(object, name) {
  if (!object || (object.type === 'UnaryExpression' && object.operator === 'void')) return null;
  if (object.type !== 'ObjectExpression') return unknown;
  for (let i = object.properties.length - 1; i >= 0; i--) {
    const p = object.properties[i];
    if (p.type === 'SpreadElement') {
      const value = optionNode(p.argument, name);
      if (value !== null) return value;
      continue;
    }
    const key = !p.computed && p.key.type === 'Identifier' ? p.key.name : literalString(p.key);
    if (key === null && p.computed) return unknown;
    if (key === '__proto__' && !p.computed && !p.shorthand && !p.method && p.kind === 'init') return unknown;
    if (key !== name) continue;
    if (p.kind === 'get' || p.kind === 'set') return unknown;
    return p.value;
  }
  return null;
}

function possibleGraphics(options) {
  // Conservatively analyze rt / frameGen / upscaler requests without executing project code.
  if (!options || (options.type === 'UnaryExpression' && options.operator === 'void')) {
    return { rt: false, frameGen: false, dlss: true, fsr3: true, upscalerUnknown: false };
  }
  if (options.type !== 'ObjectExpression') {
    return { rt: true, frameGen: true, dlss: true, fsr3: true, upscalerUnknown: true };
  }
  const fgRaw = optionValue(options, 'frameGen');
  const frameGen = fgRaw === true || fgRaw === unknown;
  const drawRaw = optionValue(options, 'draw');
  const qNode = optionNode(options, 'quality');
  if (drawRaw === true && qNode === null) {
    return { rt: false, frameGen, dlss: false, fsr3: false, upscalerUnknown: false };
  }
  if (qNode === null || (qNode.type === 'UnaryExpression' && qNode.operator === 'void')) {
    return { rt: false, frameGen, dlss: true, fsr3: true, upscalerUnknown: false };
  }
  if (qNode === unknown) {
    return { rt: true, frameGen, dlss: true, fsr3: true, upscalerUnknown: true };
  }
  const qStr = literalString(qNode);
  if (qStr !== null) {
    // Preset string ('low' | 'medium' | 'high' | 'ultra' | 'auto'): defaultRays() === false, upscaler === 'auto'
    return { rt: false, frameGen, dlss: true, fsr3: true, upscalerUnknown: false };
  }
  if (qNode.type !== 'ObjectExpression') {
    return { rt: true, frameGen, dlss: true, fsr3: true, upscalerUnknown: true };
  }
  const rtRaw = optionValue(qNode, 'rt');
  const upRaw = optionValue(qNode, 'upscaler');
  const restirRaw = optionValue(qNode, 'restir');
  const giPassRaw = optionValue(qNode, 'giPass');
  const rt = rtRaw === true || rtRaw === 'pathtrace' || rtRaw === unknown
    || upRaw === 'dlss-rr'
    || restirRaw === 'on' || restirRaw === 'reference' || restirRaw === unknown
    || giPassRaw === 'rtgi' || giPassRaw === 'restir' || giPassRaw === unknown;
  let dlss = true, fsr3 = true, upscalerUnknown = false;
  if (upRaw === 'off') { dlss = false; fsr3 = false; }
  else if (upRaw === 'fsr3') { dlss = false; fsr3 = true; }
  else if (upRaw === 'dlss' || upRaw === 'dlss-rr') { dlss = true; fsr3 = false; }
  else if (upRaw === unknown) { dlss = true; fsr3 = true; upscalerUnknown = true; }
  return { rt, frameGen, dlss, fsr3, upscalerUnknown };
}

/**
 * @param {string} source
 * @param {boolean | undefined} module
 * @param {(specifier: string) => 'factory' | 'host' | null} [entryKind]
 */
export function scanModule(source, module, entryKind = () => null) {
  const read = esm => parse(source, { ecmaVersion: 'latest', sourceType: esm ? 'module' : 'script', allowHashBang: true, allowReturnOutsideFunction: !esm });
  let ast;
  try { ast = read(module); }
  catch (err) {
    if (module !== undefined) throw err;
    // A standalone .js with ESM-only syntax is runnable on Node 22 without a package boundary.
    module = true;
    ast = read(true);
  }
  const edges = [], selected = new Set(), named = new Map(), namespaces = new Map();
  const explain = [];
  const graphics = { seen: false, rt: false, frameGen: false, dlss: false, fsr3: false, upscalerUnknown: false };
  const mergeGraphics = g => {
    graphics.seen = true;
    graphics.rt ||= g.rt;
    graphics.frameGen ||= g.frameGen;
    graphics.dlss ||= g.dlss;
    graphics.fsr3 ||= g.fsr3;
    graphics.upscalerUnknown ||= g.upscalerUnknown;
  };
  const requireNames = new Set(module ? [] : ['require']);
  const createRequireNames = new Set();
  const selectAll = (why = 'dynamic-factory-use') => {
    mergeGraphics({ rt: true, frameGen: true, dlss: true, fsr3: true, upscalerUnknown: true });
    for (const feature of features) {
      selected.add(feature);
      explain.push({
        feature,
        selected: true,
        reason: 'static-unknown',
        dependsOn: [],
        staticUnknown: true,
        packOnly: feature === 'nodeAudio',
        why,
      });
    }
  };
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration') continue;
    const spec = literalString(node.source);
    const kind = entryKind(spec);
    const nodeModule = spec === 'node:module' || spec === 'module';
    if (!kind && !nodeModule) continue;
    for (const s of node.specifiers) {
      if (kind && s.type === 'ImportNamespaceSpecifier') namespaces.set(s.local.name, kind);
      if (s.type !== 'ImportSpecifier') continue;
      // Both { runGame as boot } and { "runGame" as boot } bind the same export.
      const name = s.imported.type === 'Identifier' ? s.imported.name : literalString(s.imported);
      if (nodeModule && name === 'createRequire') createRequireNames.add(s.local.name);
      if (kind === 'factory' && factoryNames.has(name)) named.set(s.local.name, kind);
      if (kind === 'host' && name === 'createNativeHost') selected.add('nodeAudio');
    }
  }

  // A single-use, module-local const object has exactly the same service closure
  // as an inline literal. Any other reference, shadow, export or mutation falls back.
  const counts = new Map(), configs = new Map();
  for (const stmt of ast.body) if (stmt.type === 'VariableDeclaration' && stmt.kind === 'const')
    for (const { id, init } of stmt.declarations)
      if (id.type === 'Identifier' && init?.type === 'ObjectExpression') configs.set(id.name, init);
  const isCreateRequire = n => n?.type === 'CallExpression' && createRequireNames.has(n.callee.name) && metaUrl(n.arguments[0]);
  walk(ast, n => {
    if (n.type === 'Identifier' && configs.has(n.name)) counts.set(n.name, (counts.get(n.name) ?? 0) + 1);
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isCreateRequire(n.init)) requireNames.add(n.id.name);
  });
  const add = (spec, kind) => { if (spec !== null) edges.push({ spec, kind }); };
  const unknownImport = spec => {
    const kind = entryKind(spec);
    if (kind === 'factory') selectAll();
    if (kind === 'host') selected.add('nodeAudio');
  };
  const addCall = call => {
    const arg = call.arguments[0];
    const options = arg?.type === 'Identifier' && counts.get(arg.name) === 2 && !source.includes('eval') ? configs.get(arg.name) : arg;
    const callExplain = [];
    for (const feature of possibleOptions(options, callExplain)) selected.add(feature);
    explain.push(...callExplain);
    mergeGraphics(possibleGraphics(options));
  };
  const namespaceUse = (kind, parent, key, use) => {
    if (parent?.type !== 'MemberExpression' || key !== 'object') {
      if (kind === 'host') selected.add('nodeAudio');
      else selectAll();
      return;
    }
    const prop = parent.computed ? literalString(parent.property) : parent.property.name;
    if (kind === 'host' && (prop === null || prop === 'createNativeHost')) selected.add('nodeAudio');
    if (kind === 'factory') {
      if (prop === null) selectAll();
      else if (factoryNames.has(prop)) {
        if (use?.type === 'CallExpression' && use.callee === parent) addCall(use);
        else selectAll();
      }
    }
  };
  const rawModels = new Set();
  const parents = new WeakMap();
  walk(ast, (n, parent, key) => {
    if (parent) parents.set(n, parent);
    if (n.type==='CallExpression' && n.callee.type==='MemberExpression' &&
        (n.callee.computed ? literalString(n.callee.property) : n.callee.property.name)==='model') {
      const raw = optionValue(n.arguments[1], 'raw');
      if (raw===true || raw===unknown) rawModels.add(literalString(n.arguments[0]));
    }
    if ((n.type === 'ImportDeclaration' || n.type === 'ExportAllDeclaration' || n.type === 'ExportNamedDeclaration') && n.source) {
      add(n.source.value, 'esm');
      if (n.type !== 'ImportDeclaration') unknownImport(n.source.value);
      return false;
    }
    if (n.type === 'CallExpression' && (requireNames.has(n.callee.name) || isCreateRequire(n.callee))) {
      const spec = literalString(n.arguments[0]);
      add(spec, 'cjs');
      if (spec !== null) unknownImport(spec);
    } else if (n.type === 'ImportExpression') {
      const spec = literalString(n.source);
      add(spec, 'dynamic');
      if (spec !== null) unknownImport(spec);
    } else if (n.type === 'NewExpression' && n.callee.name === 'URL' && metaUrl(n.arguments[1])) {
      const spec = literalString(n.arguments[0]);
      if (spec?.startsWith('.')) add(spec, 'url');
    }
    if (n.type !== 'Identifier' || (key === 'property' && !parent.computed) || (key === 'key' && !parent.computed)) return;
    if (named.has(n.name)) {
      if (parent.type === 'CallExpression' && key === 'callee') addCall(parent);
      else if (parent.type !== 'BinaryExpression' || !['===', '!=='].includes(parent.operator)) selectAll();
    }
    if (namespaces.has(n.name)) namespaceUse(namespaces.get(n.name), parent, key, parents.get(parent));
  });
  return { edges, selected, explain, graphics, rawModels };
}
