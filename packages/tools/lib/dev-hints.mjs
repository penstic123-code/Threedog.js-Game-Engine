// Budgeted dev-time hints for interactive `dev` sessions (§2.7 M4).
// Reads only project-owned changed .js/.mjs files; detects high-confidence world-clock -> setTimeout replacements;
// respects // hint-off(...), // hint-off-file(...), package.json threedog.hints, THREEDOG_HINTS=off, THREEDOG_NATIVE_GUIDE=0.
// Emits at most 1 hint per save batch on interactive stderr; never mutates source or exit codes.
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from 'acorn';
import { activeKinds, scanText } from '../rules/R40-bypass-hints.mjs';
import { isArtFile } from '../paths.mjs';

function walkAst(node, visit, scopeStack = [new Set()]) {
  if (!node || typeof node.type !== 'string') return;
  let pushed = false;
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'BlockStatement') {
    const next = new Set(scopeStack.at(-1));
    if (node.id?.type === 'Identifier') next.add(node.id.name);
    if (Array.isArray(node.params)) {
      for (const p of node.params) if (p.type === 'Identifier') next.add(p.name);
    }
    if (Array.isArray(node.body)) {
      for (const st of node.body) {
        if (st.type === 'VariableDeclaration') {
          for (const d of st.declarations) if (d.id?.type === 'Identifier') next.add(d.id.name);
        } else if (st.type === 'FunctionDeclaration' && st.id?.type === 'Identifier') {
          next.add(st.id.name);
        }
      }
    }
    scopeStack.push(next);
    pushed = true;
  } else if (node.type === 'Program') {
    const top = scopeStack[0];
    for (const st of node.body) {
      if (st.type === 'VariableDeclaration') {
        for (const d of st.declarations) if (d.id?.type === 'Identifier') top.add(d.id.name);
      } else if (st.type === 'FunctionDeclaration' && st.id?.type === 'Identifier') {
        top.add(st.id.name);
      } else if (st.type === 'ImportDeclaration') {
        for (const s of st.specifiers) if (s.local?.name) top.add(s.local.name);
      }
    }
  }
  visit(node, scopeStack.at(-1));
  for (const [k, v] of Object.entries(node)) {
    if (k === 'loc' || k === 'start' || k === 'end') continue;
    if (Array.isArray(v)) for (const item of v) walkAst(item, visit, scopeStack);
    else walkAst(v, visit, scopeStack);
  }
  if (pushed) scopeStack.pop();
}

function extractTimerCalls(source) {
  let ast;
  try {
    ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowHashBang: true });
  } catch {
    return null;
  }
  const worldTimers = [];
  const globalSetTimeouts = [];
  walkAst(ast, (node, locals) => {
    if (node.type !== 'CallExpression') return;
    // Direct world-clock call: <obj>.time.after(delay, callback, { channel: 'world' })
    if (
      node.callee?.type === 'MemberExpression' &&
      !node.callee.computed &&
      node.callee.property?.name === 'after' &&
      node.callee.object?.type === 'MemberExpression' &&
      node.callee.object.property?.name === 'time' &&
      node.arguments.length >= 3
    ) {
      const cb = node.arguments[1];
      const opts = node.arguments[2];
      if (cb?.type === 'Identifier' && opts?.type === 'ObjectExpression') {
        const ch = opts.properties.find(p =>
          p.type === 'Property' &&
          !p.computed &&
          (p.key?.name === 'channel' || p.key?.value === 'channel') &&
          p.value?.type === 'Literal' &&
          p.value.value === 'world',
        );
        if (ch) worldTimers.push({ callback: cb.name, line: node.loc.start.line });
      }
    }
    // Unshadowed global setTimeout(callback, delay)
    if (
      node.callee?.type === 'Identifier' &&
      node.callee.name === 'setTimeout' &&
      !locals.has('setTimeout') &&
      node.arguments.length >= 2 &&
      node.arguments[0]?.type === 'Identifier'
    ) {
      const delay = node.arguments[1];
      const delayMs = delay?.type === 'Literal' && typeof delay.value === 'number' ? delay.value : null;
      globalSetTimeouts.push({ callback: node.arguments[0].name, delayMs, line: node.loc.start.line });
    }
  });
  return { worldTimers, globalSetTimeouts };
}

function readPkgHints(projectDir) {
  try {
    const p = join(projectDir, 'package.json');
    if (!existsSync(p)) return undefined;
    return JSON.parse(readFileSync(p, 'utf8'))?.threedog?.hints;
  } catch {
    return undefined;
  }
}

/**
 * Create a per-dev-session budgeted hint watcher.
 * Call `onFileChanged(filePath, content)` when a project .js/.mjs file is first seen or saved.
 */
export function createDevHintSession({
  projectDir,
  env = process.env,
  interactive = true,
  writeStderr = msg => process.stderr.write(msg + '\n'),
} = {}) {
  const fileCache = new Map();     // relPath -> { worldCallbacks: Set<string> }
  const dedupShown = new Set();    // `${relPath}\0${kind}\0${normalizedSnippet}`

  const isEnabled = () => {
    if (!interactive) return false;
    if (env.THREEDOG_HINTS === 'off' || env.THREEDOG_NATIVE_GUIDE === '0') return false;
    return activeKinds(readPkgHints(projectDir), env.THREEDOG_HINTS).size > 0;
  };

  function inspectFile(filePath, content) {
    if (!isEnabled()) return [];
    const relPath = relative(projectDir, filePath).replaceAll('\\', '/');
    const active = activeKinds(readPkgHints(projectDir), env.THREEDOG_HINTS);
    const parsed = extractTimerCalls(content);
    if (!parsed) return []; // A partial save does not replace the last valid timer snapshot.
    const prev = fileCache.get(relPath) ?? null;

    const currentWorldCallbacks = new Set(parsed.worldTimers.map(t => t.callback));
    fileCache.set(relPath, { worldCallbacks: currentWorldCallbacks });

    if (!prev) return [];
    if (!active.has('timers')) return [];

    // Intersect AST-confirmed world-clock -> unshadowed setTimeout replacement with R40 scanText findings.
    const r40 = scanText(content, active, { art: isArtFile(relPath) });
    const timerFindings = r40.filter(f => f.kind === 'timers');
    if (!timerFindings.length) return [];

    const emitted = [];
    for (const st of parsed.globalSetTimeouts) {
      if (!prev.worldCallbacks.has(st.callback)) continue;
      if (currentWorldCallbacks.has(st.callback)) continue; // world timer still present: replacement ambiguous
      const hit = timerFindings.find(f => f.line === st.line);
      if (!hit) continue;
      const snippet = `setTimeout(${st.callback})`;
      const dedupKey = `${relPath}\0timers\0${snippet}`;
      if (dedupShown.has(dedupKey)) continue;
      dedupShown.add(dedupKey);
      const sec = st.delayMs != null ? +(st.delayMs / 1000).toFixed(3) : 0.5;
      const line = `! ${relPath}:${st.line}  Switched from world clock to real-time setTimeout(${st.callback}). To pause with the game, use engine.time.after(${sec}, ${st.callback}, { channel: 'world' }) (seconds, not ms; function timers are not restored from saves). Pause to verify; keep real time if intentional (// hint-off(timers)).`;
      emitted.push({ file: relPath, line: st.line, kind: 'timers', text: line });
      writeStderr(line);
      break; // Budget: at most 1 hint per save batch.
    }
    return emitted;
  }

  return { inspectFile, isEnabled };
}
