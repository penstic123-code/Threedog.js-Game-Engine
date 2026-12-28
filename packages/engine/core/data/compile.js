// Compile a per-entity system function `(compA, compB, ..., dt, h) => { ... }` using acorn AST.
// Helpers are called through the last argument, `h.lerp(a, b, t)`: a minifier renames the helper's own binding (`helpers: { lerp: e }`) but keeps the
// property name, so the compiler finds the helper by its key in the source as written and in a release build alike. Params and rand(k) are names the
// game's module never binds, which a minifier leaves as they are.
// Single AST validation + lowering pass (`lower`) produces a target-agnostic IR; the js printer lives here, the C++ printer in packages/native (native/src/data/cpp.js), the TSL one in tslCompiler.js.

import * as acorn from 'acorn';
import { NEW } from './mask.js';
import { codedError } from '../base/errorHints.js';

const MATH_UNARY_NAMES = new Set([
  'sqrt', 'abs', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan',
  'floor', 'ceil', 'round', 'trunc', 'exp', 'log', 'sign',
]);

const MATH_BINARY_NAMES = new Set(['atan2', 'pow', 'hypot', 'imul']);

const MATH_VARIADIC_NAMES = new Set(['min', 'max']);

export const MATH_CONSTS = {
  PI: '3.14159265358979323846',
  E: '2.71828182845904523536',
  SQRT2: '1.41421356237309504880',
  LN2: '0.69314618055994530942',
};

const BIT_OPS = new Set(['&', '|', '^', '<<', '>>', '>>>']);
const BIN_OPS = new Set(['+', '-', '*', '/', '%', '<', '<=', '>', '>=', '==', '!=', '===', '!==', ...BIT_OPS]);
const CMP_OPS = new Set(['<', '<=', '>', '>=', '==', '!=', '===', '!==']);
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=']);
const BIT_ASSIGN_OPS = new Set(['&=', '|=', '^=', '<<=', '>>=', '>>>=']);
const UNARY_OPS = new Set(['-', '+', '!', '~']);
const COL_T = { f32: 'f', f64: 'f', i32: 'i', u32: 'u', u8: 'u' };

function parseFn(fn) {
  const raw = fn.toString().trim();
  const wrapped = `(${raw})`;
  const ast = acorn.parse(wrapped, { ecmaVersion: 2022, locations: true });
  const fnNode = ast.body[0]?.expression;
  if (!fnNode || (fnNode.type !== 'FunctionExpression' && fnNode.type !== 'ArrowFunctionExpression')) {
    throw codedError('data-compile', `system: expected function, got: ${raw.slice(0, 60)}`);
  }
  return { wrapped, fnNode };
}

// Fallback JS rewriter used only when `lower()` rejects a system (outside the restricted subset).
function buildUnrestrictedJsBody(wrapped, fnNode, compParamFields) {
  const edits = [];

  function walk(node, shadowed, inNestedFn) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, shadowed, inNestedFn);
      return;
    }
    if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'FunctionDeclaration') {
      const nextShadow = new Set(shadowed);
      for (const p of node.params || []) {
        if (p.type === 'Identifier') nextShadow.add(p.name);
      }
      walk(node.body, nextShadow, true);
      return;
    }
    if (node.type === 'BlockStatement') {
      const nextShadow = new Set(shadowed);
      for (const st of node.body) {
        if (st.type === 'VariableDeclaration') {
          for (const d of st.declarations) {
            if (d.id.type === 'Identifier') nextShadow.add(d.id.name);
          }
        }
      }
      for (const st of node.body) walk(st, nextShadow, inNestedFn);
      return;
    }
    if (node.type === 'ReturnStatement' && !inNestedFn) {
      if (node.argument) {
        edits.push({ start: node.start, end: node.argument.start, text: '{ (' });
        walk(node.argument, shadowed, inNestedFn);
        edits.push({ start: node.argument.end, end: node.end, text: '); continue _ent; }' });
      } else {
        edits.push({ start: node.start, end: node.end, text: 'continue _ent;' });
      }
      return;
    }
    if (
      node.type === 'MemberExpression' &&
      !node.computed &&
      node.object.type === 'Identifier' &&
      !shadowed.has(node.object.name) &&
      node.property.type === 'Identifier'
    ) {
      const varName = compParamFields.get(node.object.name)?.get(node.property.name)?.varName;
      if (varName) {
        edits.push({ start: node.start, end: node.end, text: `${varName}[_i]` });
        return;
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      if (node.type === 'MemberExpression' && !node.computed && key === 'property') continue;
      if (node.type === 'Property' && !node.computed && key === 'key') continue;
      walk(node[key], shadowed, inNestedFn);
    }
  }

  const body = fnNode.body;
  walk(body, new Set(), false);
  const sliceStart = body.type === 'BlockStatement' ? body.start + 1 : body.start;
  const sliceEnd = body.type === 'BlockStatement' ? body.end - 1 : body.end;
  edits.sort((a, b) => a.start - b.start || a.end - b.end);
  let out = '';
  let cur = sliceStart;
  for (const e of edits) {
    out += wrapped.slice(cur, e.start) + e.text;
    cur = e.end;
  }
  out += wrapped.slice(cur, sliceEnd);
  return body.type === 'BlockStatement' ? out : `${out};`;
}

// ---- Types -------------------------------------------------------------------------------
// Every expression carries a static type `t`: 'f' number, 'i' int32, 'u' uint32, 'b' boolean.
// JS only has doubles, so int/uint appear only where JS itself produces an exact 32-bit integer:
// bit ops (`&|^~<<>>` give int32, `>>>` gives uint32), Math.imul, and i32/u32/u8 column reads.
// + - * / % and Math.* always compute on numbers (operands are converted), exactly like JS.
// Locals take the type of what is assigned to them (see `join`), so a hash kept in a local stays a 32-bit integer.

const INT_LIT = { n: ['i', 'u'], ni: ['i'], nu: ['u'] }; // integer literal kinds and the int types that can hold them

function litKind(v) {
  if (!Number.isInteger(v) || Object.is(v, -0)) return 'f';
  if (v >= 0 && v <= 2147483647) return 'n';
  if (v < 0 && v >= -2147483648) return 'ni';
  if (v > 2147483647 && v <= 4294967295) return 'nu';
  return 'f';
}

const isLitKind = k => k === 'n' || k === 'ni' || k === 'nu';

function join(a, b) {
  if (a === b) return a;
  if (isLitKind(a) && isLitKind(b)) {
    if (a === 'n') return b;
    if (b === 'n') return a;
    return 'f';
  }
  if (isLitKind(a) && (b === 'i' || b === 'u')) return INT_LIT[a].includes(b) ? b : 'f';
  if (isLitKind(b) && (a === 'i' || a === 'u')) return INT_LIT[b].includes(a) ? a : 'f';
  return 'f';
}

const typeKey = node => (node.op === 'num' ? litKind(node.value) : node.t);

// A plain integer literal takes the integer type of the other operand so `h & 255` or `n === 3` stay integer ops.
function foldLit(node, to) {
  if (node.op === 'num' && node.t === 'f' && litKind(node.value) !== 'f') {
    return { op: 'num', value: to === 'u' ? node.value >>> 0 : node.value | 0, t: to };
  }
  return node;
}

function unifyInt(l, r) {
  if ((l.t === 'i' || l.t === 'u') && r.op === 'num' && r.t === 'f' && INT_LIT[litKind(r.value)]?.includes(l.t)) return [l, foldLit(r, l.t)];
  if ((r.t === 'i' || r.t === 'u') && l.op === 'num' && l.t === 'f' && INT_LIT[litKind(l.value)]?.includes(r.t)) return [foldLit(l, r.t), r];
  return [l, r];
}

export const hasEffect = n => !!n && typeof n === 'object'
  && (n.op === 'assign' || n.op === 'update' || Object.values(n).some(v => (Array.isArray(v) ? v.some(hasEffect) : hasEffect(v))));

// Single-pass AST validation and lowering into target-agnostic IR (iterated until local types settle).
// ctx: { paramIdx: Map(name -> index), helpers: Map(name -> { params, body } | { error }), helpersParam: the system's helpers argument name or null }
/**
 * An expression whose value is dropped, as the statements it stands for. A minifier writes statements as expressions (a vite / rolldown build of the page):
 * `a, b` for two statements, `c ? (a, b) : d` for if / else, `c && a` and `c || a` for if (c) / if (!c), `return a, void 0` for a statement and a return.
 * Where the value is dropped these mean exactly those statements (sequence and short-circuit evaluation order), so the rule is general, not one per minifier form:
 * the lowering below sees the plain statements whatever wrote the source.
 * @param {any} e an acorn expression node in statement position
 */
function dropped(e) {
  const at = { start: e.start, end: e.end, loc: e.loc };
  switch (e.type) {
    case 'SequenceExpression': return { type: 'BlockStatement', body: e.expressions.map(dropped), ...at };
    case 'ConditionalExpression': return { type: 'IfStatement', test: e.test, consequent: dropped(e.consequent), alternate: dropped(e.alternate), ...at };
    case 'LogicalExpression':
      if (e.operator === '&&') return { type: 'IfStatement', test: e.left, consequent: dropped(e.right), alternate: null, ...at };
      if (e.operator === '||') return { type: 'IfStatement', test: e.left, consequent: { type: 'BlockStatement', body: [], ...at }, alternate: dropped(e.right), ...at };
      break;
    case 'UnaryExpression':
      if (e.operator === 'void' || e.operator === '!') return dropped(e.argument);   // `void 0`, `!a()`: only the operand's effects remain
      break;
    case 'Literal': case 'Identifier':
      return { type: 'EmptyStatement', ...at };   // no effect (the `0` of `void 0`)
  }
  return { type: 'ExpressionStatement', expression: e, ...at };
}

function lower(fnNode, dtParam, compParamFields, ctx = {}) {
  const paramIdx = ctx.paramIdx ?? new Map();
  const helpers = ctx.helpers ?? new Map();
  const helpersParam = ctx.helpersParam ?? null;

  function fail(node, msg) {
    const line = node?.loc?.start?.line ?? 1;
    const err = new Error(`line ${line}: ${msg}`);
    err._unsupported = true;
    throw err;
  }

  function lowerPass(prev) {
    const next = [];
    let nextId = 0;
    let loopDepth = 0;
    let inHelper = false;

    const readT = id => (prev[id] === 'i' || prev[id] === 'u' || prev[id] === 'b' ? prev[id] : 'f');
    const note = (id, t) => { next[id] = next[id] === undefined ? t : join(next[id], t); };

    function localNode(name, entry) {
      return { op: 'local', name, t: entry.loop ? 'i' : readT(entry.id) };
    }

    function colNode(compVar) {
      return { op: 'col', varName: compVar.varName, t: COL_T[compVar.type] };
    }

    function findCol(node, scope) {
      if (inHelper || node.computed || node.object.type !== 'Identifier' || node.property.type !== 'Identifier') return null;
      if (scope.has(node.object.name)) return null;
      return compParamFields.get(node.object.name)?.get(node.property.name) ?? null;
    }

    function lowerLValue(node, scope) {
      if (node.type === 'Identifier') {
        const entry = scope.get(node.name);
        if (entry?.kind === 'local') {
          if (entry.loop) fail(node, `cannot assign to loop variable '${node.name}'`);
          return { ...localNode(node.name, entry), id: entry.id };
        }
        fail(node, `cannot assign to non-local identifier '${node.name}'`);
      }
      if (node.type === 'MemberExpression') {
        const col = findCol(node, scope);
        if (col) return colNode(col);
      }
      fail(node, 'unsupported assignment target');
    }

    function bitNode(op, l, r) {
      if (op === '|' && r.op === 'num' && r.value === 0 && l.op === 'binary' && l.operator === '/'
        && l.left.t === l.right.t && (l.left.t === 'i' || l.left.t === 'u')) {
        return { op: 'idiv', left: l.left, right: l.right, t: 'i' }; // (a / b) | 0 on ints: JS result, no float round trip
      }
      const lt = op === '>>>' ? 'u' : 'i';
      return { op: 'binary', operator: op, left: foldLit(l, lt), right: foldLit(r, 'i'), t: lt };
    }

    function inlineHelper(name, node, scope) {
      const h = helpers.get(name);
      if (h.error) fail(node, h.error);
      if (node.arguments.length !== h.params.length) fail(node, `helper '${name}' expects ${h.params.length} arguments`);
      const hs = new Map();
      node.arguments.forEach((a, i) => {
        const ir = lowerExpr(a, scope);
        if (hasEffect(ir)) fail(a, `helper '${name}' argument has a side effect (assignment or ++/--); inlining would repeat it`);
        hs.set(h.params[i], { kind: 'sub', ir });
      });
      const saved = inHelper;
      inHelper = true;
      const out = lowerExpr(h.body, hs);
      inHelper = saved;
      return out;
    }

    function lowerExpr(node, scope) {
      switch (node.type) {
        case 'Literal': {
          if (typeof node.value === 'number') return { op: 'num', value: node.value, t: 'f' };
          if (typeof node.value === 'boolean') return { op: 'bool', value: node.value, t: 'b' };
          fail(node, `unsupported literal type '${typeof node.value}'`);
        }
        case 'Identifier': {
          const entry = scope.get(node.name);
          if (entry?.kind === 'sub') return entry.ir;
          if (entry?.kind === 'local') return localNode(node.name, entry);
          if (!inHelper && node.name === dtParam) return { op: 'dt', t: 'f' };
          if (paramIdx.has(node.name)) return { op: 'param', name: node.name, t: 'f' };
          if (!inHelper && node.name === helpersParam) fail(node, `the helpers argument '${node.name}' can only be called, as ${node.name}.<helper>(...)`);
          fail(node, `outer-scope identifier '${node.name}' is not supported; declare it in the system's params: { ${node.name}: <default> } (a function goes in helpers and is called as h.<name>(...))`);
        }
        case 'MemberExpression': {
          if (node.computed) fail(node, 'computed member access is not supported');
          if (node.object.type === 'Identifier' && node.property.type === 'Identifier') {
            if (node.object.name === 'Math') {
              if (MATH_CONSTS[node.property.name]) return { op: 'const', name: node.property.name, t: 'f' };
              fail(node, `unsupported Math constant 'Math.${node.property.name}'`);
            }
            const col = findCol(node, scope);
            if (col) return colNode(col);
          }
          fail(node, 'unsupported member access');
        }
        case 'UnaryExpression': {
          if (!UNARY_OPS.has(node.operator)) fail(node, `unsupported unary operator '${node.operator}'`);
          const arg = lowerExpr(node.argument, scope);
          if (node.operator === '-' && arg.op === 'num' && arg.value !== 0) return { op: 'num', value: -arg.value, t: 'f' };
          const t = node.operator === '!' ? 'b' : node.operator === '~' ? 'i' : 'f';
          return { op: 'unary', operator: node.operator, arg: node.operator === '~' ? foldLit(arg, 'i') : arg, t };
        }
        case 'UpdateExpression': {
          const arg = lowerLValue(node.argument, scope);
          if (arg.op === 'local') note(arg.id, 'f');
          return { op: 'update', operator: node.operator, prefix: node.prefix, arg, t: 'f' };
        }
        case 'BinaryExpression': {
          if (!BIN_OPS.has(node.operator)) fail(node, `unsupported binary operator '${node.operator}'`);
          let l = lowerExpr(node.left, scope);
          let r = lowerExpr(node.right, scope);
          if (BIT_OPS.has(node.operator)) return bitNode(node.operator, l, r);
          if (CMP_OPS.has(node.operator)) {
            [l, r] = unifyInt(l, r);
            return { op: 'binary', operator: node.operator, left: l, right: r, t: 'b' };
          }
          if (node.operator === '/') [l, r] = unifyInt(l, r);
          return { op: 'binary', operator: node.operator, left: l, right: r, t: 'f' };
        }
        case 'LogicalExpression': {
          if (node.operator !== '&&' && node.operator !== '||') fail(node, `unsupported logical operator '${node.operator}'`);
          const [left, right] = unifyInt(lowerExpr(node.left, scope), lowerExpr(node.right, scope));
          return { op: 'logical', operator: node.operator, left, right, t: left.t === right.t ? left.t : 'f' };
        }
        case 'ConditionalExpression': {
          const test = lowerExpr(node.test, scope);
          const [cons, alt] = unifyInt(lowerExpr(node.consequent, scope), lowerExpr(node.alternate, scope));
          return { op: 'cond', test, cons, alt, t: cons.t === alt.t ? cons.t : 'f' };
        }
        case 'AssignmentExpression': {
          const bit = BIT_ASSIGN_OPS.has(node.operator);
          if (!bit && !ASSIGN_OPS.has(node.operator)) fail(node, `unsupported assignment operator '${node.operator}'`);
          const left = lowerLValue(node.left, scope);
          let right = lowerExpr(node.right, scope);
          let operator = node.operator;
          if (bit) {
            right = bitNode(operator.slice(0, -1), { ...left, id: undefined }, right);
            operator = '=';
          }
          if (left.op === 'local') note(left.id, operator === '=' ? typeKey(right) : 'f');
          return { op: 'assign', operator, left, right, t: left.t };
        }
        case 'CallExpression': {
          const cal = node.callee;
          if (cal.type === 'Identifier' && !scope.has(cal.name)) {
            if (cal.name === 'rand') {
              if (node.arguments.length !== 1) fail(node, 'rand(k) expects 1 argument');
              return { op: 'rand', arg: lowerExpr(node.arguments[0], scope), t: 'f' };
            }
          }
          // h.name(...): inside a helper the system's helpers argument is out of scope, so a helper calls no helper and inlining cannot recurse
          if (cal.type === 'MemberExpression' && !cal.computed && !inHelper && cal.object.type === 'Identifier' && cal.object.name === helpersParam
            && !scope.has(helpersParam) && cal.property.type === 'Identifier') {
            if (!helpers.has(cal.property.name)) fail(node, `no helper '${cal.property.name}' in the system's helpers`);
            return inlineHelper(cal.property.name, node, scope);
          }
          if (cal.type !== 'MemberExpression' || cal.computed || cal.object.type !== 'Identifier' || cal.object.name !== 'Math' || cal.property.type !== 'Identifier') {
            fail(node, 'only Math.*, rand(k) and helpers (h.<name>(...) through the system\'s last argument) can be called');
          }
          const mName = cal.property.name;
          const args = node.arguments.map(a => lowerExpr(a, scope));
          const t = mName === 'imul' ? 'i' : 'f';
          if (MATH_UNARY_NAMES.has(mName)) {
            if (args.length !== 1) fail(node, `Math.${mName} expects 1 argument`);
            return { op: 'math', name: mName, args, t };
          }
          if (MATH_BINARY_NAMES.has(mName)) {
            if (args.length !== 2) fail(node, `Math.${mName} expects 2 arguments`);
            return { op: 'math', name: mName, args: mName === 'imul' ? args.map(a => foldLit(a, 'i')) : args, t };
          }
          if (MATH_VARIADIC_NAMES.has(mName)) {
            if (args.length < 2) fail(node, `Math.${mName} expects at least 2 arguments`);
            return { op: 'math', name: mName, args, t };
          }
          fail(node, `unsupported Math function 'Math.${mName}'`);
        }
        default:
          fail(node, `unsupported expression '${node.type}'`);
      }
    }

    function lowerBody(node, scope) {
      const inner = new Map(scope);
      return node.type === 'BlockStatement' ? node.body.map(st => lowerStmt(st, inner)) : [lowerStmt(node, inner)];
    }

    // for (let i = <int literal>; i < <literal | param>; i++ | i += <int literal>): trip count is fixed once the params are.
    function lowerFor(node, scope) {
      const form = 'for loops must look like for (let i = 0; i < N; i++) with N a number literal or a system param';
      const d = node.init?.type === 'VariableDeclaration' && node.init.kind === 'let' && node.init.declarations.length === 1 ? node.init.declarations[0] : null;
      if (!d || d.id.type !== 'Identifier' || d.init?.type !== 'Literal' || !Number.isInteger(d.init.value)) fail(node, form);
      const name = d.id.name;
      const t = node.test;
      if (t?.type !== 'BinaryExpression' || (t.operator !== '<' && t.operator !== '<=') || t.left.type !== 'Identifier' || t.left.name !== name) fail(node, form);
      let bound;
      if (t.right.type === 'Literal' && typeof t.right.value === 'number') bound = { op: 'num', value: t.right.value, t: 'f' };
      else if (t.right.type === 'Identifier' && !scope.has(t.right.name) && paramIdx.has(t.right.name)) bound = { op: 'param', name: t.right.name, t: 'f' };
      else fail(t.right, 'loop bound must be a number literal or a system param; unbounded or data-dependent loops are not supported');
      const u = node.update;
      let step = null;
      if (u?.type === 'UpdateExpression' && u.operator === '++' && u.argument.type === 'Identifier' && u.argument.name === name) step = 1;
      else if (u?.type === 'AssignmentExpression' && u.operator === '+=' && u.left.type === 'Identifier' && u.left.name === name
        && u.right.type === 'Literal' && Number.isInteger(u.right.value) && u.right.value > 0) step = u.right.value;
      if (step === null) fail(node, form);
      const inner = new Map(scope);
      inner.set(name, { kind: 'local', loop: true });
      loopDepth++;
      const body = lowerBody(node.body, inner);
      loopDepth--;
      return { op: 'for', name, start: d.init.value, cmp: t.operator, bound, step, body };
    }

    function lowerStmt(node, scope) {
      switch (node.type) {
        case 'EmptyStatement':
          return { op: 'empty' };
        case 'ExpressionStatement': {
          const st = dropped(node.expression);
          return st.type === 'ExpressionStatement' ? { op: 'expr', expr: lowerExpr(st.expression, scope) } : lowerStmt(st, scope);
        }
        case 'VariableDeclaration': {
          if (node.kind !== 'let' && node.kind !== 'const') {
            fail(node, `only let/const declarations are supported, got '${node.kind}'`);
          }
          const decls = [];
          for (const d of node.declarations) {
            if (d.id.type !== 'Identifier') fail(node, 'destructuring declarations are not supported');
            const init = d.init ? lowerExpr(d.init, scope) : null;
            const id = nextId++;
            note(id, init ? typeKey(init) : 'n');
            scope.set(d.id.name, { kind: 'local', id });
            decls.push({ kind: node.kind, t: readT(id), name: d.id.name, init });
          }
          return { op: 'decls', decls };
        }
        case 'BlockStatement':
          return { op: 'block', body: lowerBody(node, scope) };
        case 'IfStatement': {
          if (node.test.type === 'SequenceExpression') {   // `if (a(), b)`: a is a statement before the if
            const ex = node.test.expressions;
            return lowerStmt({ type: 'BlockStatement', body: [dropped({ ...node.test, expressions: ex.slice(0, -1) }), { ...node, test: ex[ex.length - 1] }], loc: node.loc }, scope);
          }
          const test = lowerExpr(node.test, scope);
          const cons = lowerBody(node.consequent, scope);
          let alt = null;
          if (node.alternate) alt = node.alternate.type === 'IfStatement' ? lowerStmt(node.alternate, new Map(scope)) : lowerBody(node.alternate, scope);
          return { op: 'if', test, cons, alt };
        }
        case 'ForStatement':
          return lowerFor(node, scope);
        case 'BreakStatement':
        case 'ContinueStatement':
          if (node.label) fail(node, 'labeled break/continue is not supported');
          if (loopDepth === 0) fail(node, `'${node.type === 'BreakStatement' ? 'break' : 'continue'}' is only supported inside a for loop`);
          return { op: node.type === 'BreakStatement' ? 'break' : 'continue' };
        case 'WhileStatement':
        case 'DoWhileStatement':
        case 'ForInStatement':
        case 'ForOfStatement':
          fail(node, 'unbounded loops are not supported; use for (let i = 0; i < N; i++) with N a number literal or a system param');
        case 'ReturnStatement': {
          // a system's return value is never read, so `return x` is `x; return` (a minifier folds a statement into the return: `return a = 1, void 0`)
          if (node.argument) return { op: 'block', body: [lowerStmt(dropped(node.argument), scope), { op: 'return' }] };
          return { op: 'return' };
        }
        default:
          fail(node, `unsupported statement '${node.type}'`);
      }
    }

    for (const p of fnNode.params) {
      if (p.type !== 'Identifier') fail(p, 'only simple identifier parameters are supported');
    }
    const scope = new Map();
    const stmts = fnNode.body.type === 'BlockStatement'
      ? fnNode.body.body.map(st => lowerStmt(st, scope))
      : [{ op: 'expr', expr: lowerExpr(fnNode.body, scope) }];
    return { stmts, next };
  }

  try {
    let prev = [];
    for (let pass = 0; pass < 8; pass++) {
      const { stmts, next } = lowerPass(prev);
      if (next.length === prev.length && next.every((t, i) => t === prev[i])) return { ok: true, stmts };
      prev = next;
    }
    return { ok: false, reason: 'local variable types did not settle (mixed int32/uint32/number assignments)' };
  } catch (err) {
    if (err._unsupported) return { ok: false, reason: err.message };
    throw err;
  }
}

// Print lowered IR using a target table (see makeJsTarget / generateCpp). `cast(code, from, to)` converts between types.
export function emitIR(stmts, target, baseIndent = '    ') {
  const cv = (node, to) => target.cast(emitExpr(node), node.t, to);

  function emitExpr(e) {
    switch (e.op) {
      case 'num': return e.t === 'i' ? target.intLit(e.value) : e.t === 'u' ? target.uintLit(e.value) : target.numLit(e.value);
      case 'bool': return e.value ? 'true' : 'false';
      case 'dt': return target.dtExpr;
      case 'param': return target.param(e.name);
      case 'local': return e.name;
      case 'col': return target.colAccess(e.varName);
      case 'const': return target.mathConst(e.name);
      case 'unary': {
        if (e.operator === '~') return `(~${cv(e.arg, 'i')})`;
        if (e.operator === '!') return `(!${emitExpr(e.arg)})`;
        return `(${e.operator}${cv(e.arg, 'f')})`;
      }
      case 'update': {
        const a = emitExpr(e.arg);
        return e.prefix ? `(${e.operator}${a})` : `(${a}${e.operator})`;
      }
      case 'binary': {
        const op = e.operator;
        if (BIT_OPS.has(op)) return target.bitop(op, cv(e.left, e.t), cv(e.right, 'i'));
        const intCmp = CMP_OPS.has(op) && e.left.t === e.right.t && (e.left.t === 'i' || e.left.t === 'u');
        const ot = intCmp ? e.left.t : 'f';
        const l = cv(e.left, ot);
        const r = cv(e.right, ot);
        if (op === '%') return target.mod(l, r);
        return `(${l} ${target.eqOp(op)} ${r})`;
      }
      case 'logical': return target.logical(e.operator, cv(e.left, e.t), cv(e.right, e.t), e.t);
      case 'cond': return `(${emitExpr(e.test)} ? ${cv(e.cons, e.t)} : ${cv(e.alt, e.t)})`;
      case 'assign': {
        const right = e.operator === '=' ? (e.left.op === 'local' ? cv(e.right, e.left.t) : emitExpr(e.right)) : cv(e.right, 'f');
        return `(${emitExpr(e.left)} ${e.operator} ${right})`;
      }
      case 'math': {
        if (e.name === 'imul') return target.imul(cv(e.args[0], 'i'), cv(e.args[1], 'i'));
        return target.mathCall(e.name, e.args.map(a => cv(a, 'f')));
      }
      case 'rand': return target.rand(cv(e.arg, 'u'));
      case 'idiv': return target.idiv(emitExpr(e.left), emitExpr(e.right));
    }
  }

  function emitStmt(st, indent) {
    switch (st.op) {
      case 'empty': return '';
      case 'expr': return `${indent}${emitExpr(st.expr)};\n`;
      case 'decls':
        return st.decls.map(d => `${indent}${target.decl(d.kind, d.t, d.name, d.init ? cv(d.init, d.t) : null)}\n`).join('');
      case 'block':
        return `${indent}{\n${st.body.map(s => emitStmt(s, indent + '  ')).join('')}${indent}}\n`;
      case 'if': {
        let out = `${indent}if (${emitExpr(st.test)}) {\n`;
        for (const s of st.cons) out += emitStmt(s, indent + '  ');
        out += `${indent}}`;
        if (st.alt) {
          if (!Array.isArray(st.alt)) {
            out += ` else ${emitStmt(st.alt, indent).trimStart()}`;
          } else {
            out += ` else {\n`;
            for (const s of st.alt) out += emitStmt(s, indent + '  ');
            out += `${indent}}\n`;
          }
        } else {
          out += '\n';
        }
        return out;
      }
      case 'for': {
        const head = `for (${target.intDecl} ${st.name} = ${st.start}; ${target.cast(st.name, 'i', 'f')} ${st.cmp} ${cv(st.bound, 'f')}; ${st.name} += ${st.step})`;
        return `${indent}${head} {\n${st.body.map(s => emitStmt(s, indent + '  ')).join('')}${indent}}\n`;
      }
      case 'break': return `${indent}break;\n`;
      case 'continue': return `${indent}continue;\n`;
      case 'return': return `${indent}${target.returnStmt}\n`;
    }
  }

  return stmts.map(s => emitStmt(s, baseIndent)).join('');
}

// Deterministic rand(k): PCG hash of (world seed, entity index, tick, k) -> top 24 bits / 2^24, in [0, 1).
// Same u32 math in jsRand, td_rand (C++ prelude below) and tslRand (tslCompiler.js): results are bit-identical.
function pcg(x) {
  const s = (Math.imul(x, 747796405) + 2891336453) >>> 0;
  const w = Math.imul((s >>> ((s >>> 28) + 4)) ^ s, 277803737) >>> 0;
  return ((w >>> 22) ^ w) >>> 0;
}

function jsRand(seed, ent, tick, k) {
  let h = pcg((seed ^ Math.imul(ent, 0x9E3779B1)) >>> 0);
  h = pcg((h ^ tick) >>> 0);
  h = pcg((h ^ Math.imul(k >>> 0, 0x85EBCA6B)) >>> 0);
  return (h >>> 8) / 16777216;
}

function makeJsTarget(dtParam) {
  return {
    numLit: v => String(v),
    intLit: v => String(v),
    uintLit: v => String(v),
    dtExpr: dtParam,
    param: n => `_p_${n}`,
    colAccess: v => `${v}[_i]`,
    mathConst: n => `Math.${n}`,
    mod: (l, r) => `(${l} % ${r})`,
    eqOp: op => op,
    logical: (op, l, r) => '(' + l + ' ' + op + ' ' + r + ')',
    cast: code => code, // JS operators already apply ToInt32/ToUint32/ToNumber themselves
    bitop: (op, l, r) => `(${l} ${op} ${r})`,
    imul: (a, b) => `Math.imul(${a}, ${b})`,
    idiv: (a, b) => `((${a} / ${b}) | 0)`,
    rand: k => `_rand(_seed, _i, _tick, ${k})`,
    mathCall: (n, args) => `Math.${n}(${args.join(', ')})`,
    intDecl: 'let',
    decl: (kind, _t, name, init) => `${kind} ${name}${init !== null ? ` = ${init}` : ''};`,
    returnStmt: 'continue _ent;',
  };
}

// A helper is a pure function with an expression body (or one `return expr`), inlined at every call site. It reads its own arguments, params and Math;
// it calls no other helper (the helpers argument is the system's, not the helper's).
function parseHelper(name, fn) {
  const { fnNode } = parseFn(fn);
  const params = fnNode.params.map(p => (p.type === 'Identifier' ? p.name : null));
  if (params.includes(null)) return { error: `helper '${name}': only simple identifier parameters are supported` };
  let body = fnNode.body;
  if (body.type === 'BlockStatement') {
    body = body.body.length === 1 && body.body[0].type === 'ReturnStatement' ? body.body[0].argument : null;
  }
  if (!body) return { error: `helper '${name}' must be an expression or a block with a single 'return <expr>'` };
  return { params, body };
}

/**
 * high: the mask words above word 0 this system needs, [{ arr, req }] (core/data/world.js). Each adds one `(word[i] & req) === req` test after the word-0
 * test; with none the loop source is the same as for a world that has only word 0.
 */
export function compileSystem(fn, compNames, components, { paramNames = [], helpers = {}, high = [] } = {}) {
  const { wrapped, fnNode } = parseFn(fn);
  const params = fnNode.params.map(p => (p.type === 'Identifier' ? p.name : null));
  const dtParam = params[compNames.length] || '_dt';
  const helpersParam = params[compNames.length + 1] ?? null;

  const colSpecs = [];
  const compParamFields = new Map();

  for (let c = 0; c < compNames.length; c++) {
    const pName = params[c];
    const comp = components.get(compNames[c]);
    const fieldMap = new Map();
    if (pName) compParamFields.set(pName, fieldMap);
    for (const [field, arr] of Object.entries(comp.columns)) {
      const varName = `_c${c}_${field}`;
      colSpecs.push({
        compName: compNames[c],
        field,
        varName,
        type: comp.schema[field],
        arr,
      });
      fieldMap.set(field, { varName, type: comp.schema[field] });
    }
  }

  const helperIR = new Map(Object.entries(helpers).map(([n, f]) => [n, parseHelper(n, f)]));
  const paramIdx = new Map(paramNames.map((n, i) => [n, i]));
  const lowered = lower(fnNode, dtParam, compParamFields, { paramIdx, helpers: helperIR, helpersParam });
  // Outside the restricted subset the original body runs as-is (params by name, the helpers object as the system's own last argument); describe() says why.
  const jsBody = lowered.ok
    ? emitIR(lowered.stmts, makeJsTarget(dtParam), '  ')
    : buildUnrestrictedJsBody(wrapped, fnNode, compParamFields);
  const prelude = paramNames.map((n, i) => `const ${lowered.ok ? `_p_${n}` : n} = _p[${i}];`).join('\n');

  const colNames = colSpecs.map(c => c.varName);
  const colArrays = colSpecs.map(c => c.arr);
  // the loop declares the system's helpers argument under the system's own name for it, so the unrestricted body's h.lerp(...) reads the object
  const helperNames = helpersParam ? [helpersParam] : [];
  const helperArgs = helpersParam ? [helpers] : [];

  const highNames = high.flatMap((_, k) => [`_hm${k}`, `_hr${k}`]);
  const highTests = high.map((_, k) => `\n  if ((_hm${k}[_i] & _hr${k}) !== _hr${k}) continue;`).join('');
  const header = `"use strict";\n${prelude}\n_ent: `;
  const body = `\n  if ((_mask[_i] & (_req | ${NEW})) !== _req) continue;${highTests}\n${jsBody}\n}`;
  const source = header + 'for (let _i = 0; _i < _n; _i++) {' + body;
  const args = ['_mask', '_req', '_n', dtParam, '_p', '_seed', '_tick', '_rand', ...colNames, ...helperNames, ...highNames];
  const loop = new Function(...args, source);
  const highArgs = high.flatMap(h => [h.arr, h.req]);
  // two closures, not one with an empty spread: a system without higher words calls its loop with no extra arguments
  const runJs = high.length === 0
    ? (mask, req, n, dt, p, seed, tick) => loop(mask, req, n, dt, p, seed, tick, jsRand, ...colArrays, ...helperArgs)
    : (mask, req, n, dt, p, seed, tick) => loop(mask, req, n, dt, p, seed, tick, jsRand, ...colArrays, ...helperArgs, ...highArgs);

  // Only build the indexed version if a large world actually becomes sparse. _i stays the original slot (including rand).
  let sparse;
  function runSparse(mask, req, n, dt, p, seed, tick, slots) {
    if (!sparse) {
      let key = '$live';
      while (source.includes(key) || args.some(n => n.includes(key))) key += '$';
      const scan = `for (let ${key}K = 0; ${key}K < _n; ${key}K++) { const _i = ${key}[${key}K];`;
      sparse = new Function(...args, key, header + scan + body);
    }
    sparse(mask, req, n, dt, p, seed, tick, jsRand, ...colArrays, ...helperArgs, ...highArgs, slots);
  }

  return {
    runJs,
    runSparse,
    // Restricted code never calls project callbacks. A short timing run writes only the supplied scratch columns.
    trialJs: lowered.ok ? (cols, mask, req, n, dt, p, seed, tick) =>
      loop(mask, req, n, dt, p, seed, tick, jsRand, ...cols, ...helperArgs, ...highArgs) : null,
    source,
    colArrays,
    colSpecs,
    ir: lowered.ok ? lowered.stmts : null,
    nativeReason: lowered.ok ? null : lowered.reason,
  };
}
