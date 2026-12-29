// Compile lowered data-world IR to a three.js TSL ComputeNode using an injected `three/tsl` module.
// The data world never imports three directly; callers inject `{ renderer, tsl }` via `world.setGpu(...)`.

import { NEW } from './mask.js';
import { hasEffect } from './compile.js';
import { codedError } from '../base/errorHints.js';

export const TSL_COL_TYPES = { f32: 'float', i32: 'int', u32: 'uint' };

const TSL_T = { f: 'float', i: 'int', u: 'uint', b: 'bool' };

/** The column variables the IR reads or writes: only these become storage buffers of the compute shader (a listed column the code never touches binds nothing). */
export function usedColumns(ir) {
  const used = new Set(), written = new Set();
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) walk(x); return; }
    if (n.op === 'col') used.add(n.varName);
    const dest = n.op === 'assign' ? n.left : n.op === 'update' ? n.arg : null;
    if (dest?.op === 'col') written.add(dest.varName);
    for (const v of Object.values(n)) walk(v);
  })(ir);
  return { used, written };
}

/** high: [{ node, req }] for each mask word above word 0 the system needs (core/data/world.js): one more storage buffer and one more test per word */
export function buildTslCompute(name, ir, colSpecs, maskNode, getColNode, tsl, paramNames = [], high = []) {
  const {
    Fn, If, Loop, Break, Continue, Return, instanceIndex, uniform,
    float, int, uint, bool, select, sqrt, atan, min, max, ceil, floor,
  } = tsl;

  const colNodes = new Map();

  for (const c of colSpecs) {
    if (!TSL_COL_TYPES[c.type]) throw codedError('data-world-gpu', `system '${name}' gpu target: unsupported column type '${c.type}' on ${c.compName}.${c.field}`);
    colNodes.set(c.varName, getColNode(c.compName, c.field));
  }

  const uReq = uniform(0, 'int');
  const uDt = uniform(0, 'float');
  const uSeed = uniform(0, 'uint');
  const uTick = uniform(0, 'uint');
  const uParams = paramNames.map(() => uniform(0, 'float'));
  const paramNode = new Map(paramNames.map((n, i) => [n, uParams[i]]));

  // Same u32 math as jsRand / td_rand (compile.js): bit-identical results.
  function pcg(x) {
    const s = x.mul(uint(747796405)).add(uint(2891336453)).toVar();
    const w = s.shiftRight(s.shiftRight(uint(28)).add(uint(4))).bitXor(s).mul(uint(277803737)).toVar();
    return w.shiftRight(uint(22)).bitXor(w);
  }
  function tslRand(k) {
    let h = pcg(uSeed.bitXor(uint(instanceIndex).mul(uint(0x9E3779B1))));
    h = pcg(h.bitXor(uTick));
    h = pcg(h.bitXor(k.mul(uint(0x85EBCA6B))));
    return float(h.shiftRight(uint(8))).mul(float(1 / 16777216));
  }

  const CTOR = { float, int, uint, bool };
  function convert(node, from, to) {
    if (from === to) return node;
    if (to === 'b') return node.notEqual(CTOR[TSL_T[from]](0));
    return CTOR[TSL_T[to]](node);
  }

  const shiftCount = r => uint(r).bitAnd(uint(31));

  function emitExpr(e, locals) {
    const cv = (n, to) => convert(emitExpr(n, locals), n.t, to);
    switch (e.op) {
      case 'num': return e.t === 'i' ? int(e.value) : e.t === 'u' ? uint(e.value) : float(e.value);
      case 'bool': return bool(e.value);
      case 'dt': return uDt;
      case 'param': return paramNode.get(e.name);
      case 'local': return locals.get(e.name);
      case 'col': return colNodes.get(e.varName).element(instanceIndex);
      case 'const': return float(Math[e.name]);   // lowered Math.PI, E, SQRT2, LN2
      case 'unary': {
        if (e.operator === '~') return cv(e.arg, 'i').bitNot();
        if (e.operator === '!') return cv(e.arg, 'b').not();
        const a = cv(e.arg, 'f');
        return e.operator === '-' ? a.negate() : a;
      }
      case 'update': {
        const node = emitExpr(e.arg, locals);
        const one = CTOR[TSL_T[e.arg.t]](1);
        if (e.prefix) {
          if (e.operator === '++') node.addAssign(one);
          else node.subAssign(one);
          return node;
        }
        const prev = node.toVar();
        if (e.operator === '++') node.addAssign(one);
        else node.subAssign(one);
        return prev;
      }
      case 'binary': {
        const op = e.operator;
        if (op === '&') return cv(e.left, 'i').bitAnd(cv(e.right, 'i'));
        if (op === '|') return cv(e.left, 'i').bitOr(cv(e.right, 'i'));
        if (op === '^') return cv(e.left, 'i').bitXor(cv(e.right, 'i'));
        if (op === '<<') return cv(e.left, 'i').shiftLeft(shiftCount(cv(e.right, 'i')));
        if (op === '>>') return cv(e.left, 'i').shiftRight(shiftCount(cv(e.right, 'i')));
        if (op === '>>>') return cv(e.left, 'u').shiftRight(shiftCount(cv(e.right, 'i')));
        const intCmp = e.t === 'b' && e.left.t === e.right.t && (e.left.t === 'i' || e.left.t === 'u');
        const ot = intCmp ? e.left.t : 'f';
        const l = cv(e.left, ot);
        const r = cv(e.right, ot);
        switch (op) {
          case '+': return l.add(r);
          case '-': return l.sub(r);
          case '*': return l.mul(r);
          case '/': return l.div(r);
          case '%': {
            // Three's float mod floors the quotient. JS and std::fmod truncate it.
            const x = l.toVar(), y = r.toVar();
            const rem = x.abs().mod(y.abs());
            return select(x.lessThan(0), rem.negate(), rem);
          }
          case '<': return l.lessThan(r);
          case '<=': return l.lessThanEqual(r);
          case '>': return l.greaterThan(r);
          case '>=': return l.greaterThanEqual(r);
          case '==': case '===': return l.equal(r);
          case '!=': case '!==': return l.notEqual(r);
          default: throw codedError('data-world-gpu', `system '${name}' gpu target: unsupported binary '${op}'`);
        }
      }
      case 'logical': {
        const out = cv(e.left, e.t).toVar();
        const truth = e.t === 'f' ? out.abs().greaterThan(0) : convert(out, e.t, 'b');
        const useRight = e.operator === '&&' ? truth : truth.not();
        if (!hasEffect(e.right)) return select(useRight, cv(e.right, e.t), out);
        If(useRight, () => { out.assign(cv(e.right, e.t)); });
        return out;
      }
      case 'cond': {
        const test = cv(e.test, 'b');
        if (!hasEffect(e.cons) && !hasEffect(e.alt)) {
          return select(test, cv(e.cons, e.t), cv(e.alt, e.t));
        }
        const out = CTOR[TSL_T[e.t]](e.t === 'b' ? false : 0).toVar();
        If(test, () => { out.assign(cv(e.cons, e.t)); }).Else(() => { out.assign(cv(e.alt, e.t)); });
        return out;
      }
      case 'assign': {
        const node = emitExpr(e.left, locals);
        const lt = e.left.t;
        if (e.operator === '=') { node.assign(cv(e.right, lt)); return node; }
        const r = cv(e.right, 'f');
        if (lt === 'f') {
          switch (e.operator) {
            case '+=': node.addAssign(r); return node;
            case '-=': node.subAssign(r); return node;
            case '*=': node.mulAssign(r); return node;
            case '/=': node.divAssign(r); return node;
          }
        } else {
          // int/uint column: compute on numbers like JS, then truncate on store
          const l = convert(node, lt, 'f');
          const v = { '+=': l.add(r), '-=': l.sub(r), '*=': l.mul(r), '/=': l.div(r) }[e.operator];
          if (v) { node.assign(convert(v, 'f', lt)); return node; }
        }
        throw codedError('data-world-gpu', `system '${name}' gpu target: unsupported assign '${e.operator}'`);
      }
      case 'math': {
        if (e.name === 'imul') return cv(e.args[0], 'i').mul(cv(e.args[1], 'i'));
        const args = e.args.map(a => cv(a, 'f'));
        if (e.name === 'round') {
          // JS ties go toward positive infinity. Do not add 0.5 before rounding (f32 can lose the low bit).
          const x = args[0].toVar(), lo = floor(x);
          return select(x.sub(lo).greaterThanEqual(0.5), ceil(x), lo);
        }
        if (e.name === 'atan2') return atan(args[0], args[1]);
        if (e.name === 'hypot') return sqrt(args[0].mul(args[0]).add(args[1].mul(args[1])));
        if (e.name === 'min') return args.reduce((acc, a) => min(acc, a));
        if (e.name === 'max') return args.reduce((acc, a) => max(acc, a));
        const fn = tsl[e.name];
        if (typeof fn !== 'function') throw codedError('data-world-gpu', `system '${name}' gpu target: unsupported Math.${e.name}`);
        return fn(...args);
      }
      case 'rand': return tslRand(cv(e.arg, 'u'));
      case 'idiv': {
        // JS (a / b) | 0 on same-typed ints: 0 when b == 0, otherwise the truncated quotient wrapped to int32.
        const t = e.left.t;
        const a = emitExpr(e.left, locals);
        const b = emitExpr(e.right, locals);
        return select(b.equal(CTOR[TSL_T[t]](0)), int(0), convert(a.div(b), t, 'i'));
      }
      default:
        throw codedError('data-world-gpu', `system '${name}' gpu target: unsupported expr '${e.op}'`);
    }
  }

  function emitBlock(stmts, locals) {
    for (const st of stmts) {
      switch (st.op) {
        case 'empty': break;
        case 'expr':
          emitExpr(st.expr, locals);
          break;
        case 'decls':
          for (const d of st.decls) {
            const init = d.init ? convert(emitExpr(d.init, locals), d.init.t, d.t) : CTOR[TSL_T[d.t]](d.t === 'b' ? false : 0);
            locals.set(d.name, init.toVar(`_l_${d.name}`));
          }
          break;
        case 'block':
          emitBlock(st.body, new Map(locals));
          break;
        case 'if': {
          const chain = If(convert(emitExpr(st.test, locals), st.test.t, 'b'), () => { emitBlock(st.cons, new Map(locals)); });
          let alt = st.alt;
          while (alt) {
            if (alt.op === 'if') {
              const cur = alt;
              chain.ElseIf(convert(emitExpr(cur.test, locals), cur.test.t, 'b'), () => { emitBlock(cur.cons, new Map(locals)); });
              alt = cur.alt;
            } else {
              // A comma in an else-if condition lowers to a block with a prefix statement.
              const cur = Array.isArray(alt) ? alt : [alt];
              chain.Else(() => { emitBlock(cur, new Map(locals)); });
              alt = null;
            }
          }
          break;
        }
        case 'for': {
          // `i < b` -> end = ceil(b); `i <= b` -> end = floor(b) + 1 (the loop variable is an integer)
          const b = emitExpr(st.bound, locals);
          const end = st.cmp === '<' ? int(ceil(b)) : int(floor(b)).add(int(1));
          Loop({ start: st.start, end, type: 'int', condition: '<', update: st.step, name: st.name }, (inputs) => {
            const inner = new Map(locals);
            inner.set(st.name, inputs[st.name]);
            emitBlock(st.body, inner);
          });
          break;
        }
        case 'break': Break(); break;
        case 'continue': Continue(); break;
        case 'return':
          Return();
          break;
        default:
          throw codedError('data-world-gpu', `system '${name}' gpu target: unsupported stmt '${st.op}'`);
      }
    }
  }

  const computeNode = Fn(() => {
    // same rule as the js and C++ loops: all required bits set and not NEW (born this tick)
    If(maskNode.element(instanceIndex).bitAnd(uReq.bitOr(NEW)).notEqual(uReq), () => {
      Return();
    });
    for (const h of high) {
      If(h.node.element(instanceIndex).bitAnd(int(h.req)).notEqual(int(h.req)), () => {
        Return();
      });
    }
    emitBlock(ir, new Map());
  })().compute(maskNode.value.count, [256]);

  return {
    computeNode,
    uReq,
    uDt,
    uSeed,
    uTick,
    uParams,
  };
}
