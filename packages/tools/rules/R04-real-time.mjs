// R4 real time and randomness in game logic: setTimeout / setInterval / performance.now / Date.now / Math.random
//   in packages/engine/core or packages/engine/modules → error.
// Why: real time ignores pause, freeze and engine.dev.step fast-forward, so it cannot be tested or saved; Math.random makes step/test results non-reproducible.
// Fix: for timing use the hook's dt or engine.time (after / every); for gameplay randomness use the seeded engine.random (core/base/Random.js: next / range / int / pick / chance, saved with the game).
//
// Allowlist convention (written in the code, not here): a usage tag in a comment at the end of the line, or on the whole line above, lets it through:
//   // presentation   only affects visuals/sound, not gameplay (toast fade-out, loading-screen fade, music crossfade, ambient pitch jitter, particle jitter)
//   // measure   only measures elapsed time (profile, startup timing), or spreads presentation work over frames (building models, uploading meshes).
//            "measure" is not accepted inside a fixed step (fixed / _fixedStep methods, onFixed callbacks): truncating by real milliseconds there makes gameplay results depend on machine speed; use a per-count limit instead
//   // debug   dev tools
//   // wall-clock   records a real-world timestamp (save time, autosave by real minutes)
//   // main-loop   the main loop converts real time to game time (tick in core/engine/loop.js), and waits that yield to the browser while loading / setting up a scenario (startup.js, UrlState.js)
// A tag may be followed by an explanation, e.g. // presentation: bird-call pitch jitter.
// Example: src.playbackRate.value = 0.5 + Math.random() * 0.5;   // presentation
import { ts, engineFiles, parse, lines, lineOf, lineTag, reE } from './_lib.mjs';

export const TAGS = ['presentation', 'measure', 'debug', 'wall-clock', 'main-loop'];
// Whole file exempt: [path regex, reason]
const ALLOW_FILES = [
  [reE('modules\\/debug\\/'), 'the debug panel is a dev tool'],
];
// Gameplay or presentation? If the result affects anything in a save, events, quest/weather state → gameplay (use engine.random / game time);
// if it only changes this frame's visuals or sound and the player cannot tell a different value from the right one → presentation (add a tag).
const FIX = {
  setTimeout: 'use engine.time.after(seconds, fn) (game time) or accumulate dt in a fixed hook',
  setInterval: 'use engine.time.every(seconds, fn) or accumulate dt in a fixed hook',
  'performance.now': 'game logic uses the hook dt / engine.time.now("calendar"); if it only measures elapsed time, add // measure at the end of the line',
  'Date.now': 'game logic uses engine.time.now("calendar"); if it records a real-world timestamp, add // wall-clock at the end of the line',
  'Math.random': 'gameplay randomness uses engine.random (seeded, reproducible in step/tests, saved with the game); pure presentation (pitch, particle jitter) gets // presentation at the end of the line',
};
const FIX_FIXED = 'a gameplay-deciding branch in a fixed step must not look at real time: limit by count / steps instead (e.g. world.farMaxPerTick) so the result is independent of machine speed';

const GLOBALS = new Set(['window', 'globalThis', 'self']);
const FIXED_NAMES = new Set(['fixed', '_fixedStep']);
const FIXED_HOOKS = new Set(['onFixed', 'nextFixed']);

function propName(node, sf) {
  if (!node) return null;
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isStringLiteralLike(node)) return node.text;
  return node.getText(sf);
}

function isFixedFn(node, sf) {
  if (!ts.isFunctionLike(node)) return false;
  if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && FIXED_NAMES.has(propName(node.name, sf))) return true;
  const p = node.parent;
  if (p && ts.isPropertyAssignment(p) && p.initializer === node && FIXED_NAMES.has(propName(p.name, sf))) return true;
  if (p && ts.isCallExpression(p) && p.arguments.includes(node)) {
    const callee = p.expression;
    if (ts.isIdentifier(callee) && FIXED_HOOKS.has(callee.text)) return true;
    if (ts.isPropertyAccessExpression(callee) && FIXED_HOOKS.has(callee.name.text)) return true;
  }
  return false;
}

function isDeclName(node) {
  const p = node.parent;
  if (!p) return false;
  if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p)) && p.name === node) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return true;
  return false;
}

function matchRealTime(node) {
  if (ts.isIdentifier(node) && (node.text === 'setTimeout' || node.text === 'setInterval')) {
    return isDeclName(node) ? null : node.text;
  }
  if (!ts.isPropertyAccessExpression(node)) return null;
  const name = node.name.text, expr = node.expression;
  if ((name === 'setTimeout' || name === 'setInterval') && ts.isIdentifier(expr) && GLOBALS.has(expr.text)) return name;
  if (name === 'now') {
    if (ts.isIdentifier(expr) && (expr.text === 'performance' || expr.text === 'Date')) return `${expr.text}.now`;
    if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'performance' && ts.isIdentifier(expr.expression) && GLOBALS.has(expr.expression.text)) return 'performance.now';
  }
  if (name === 'random' && ts.isIdentifier(expr) && expr.text === 'Math') return 'Math.random';
  return null;
}

export default {
  id: 'R4', title: 'Real time and randomness in game logic',
  run() {
    const out = [];
    for (const f of engineFiles().filter(f => reE('(core|modules)\\/').test(f))) {
      if (ALLOW_FILES.some(([r]) => r.test(f))) continue;
      const sf = parse(f), fileLines = lines(f), byLine = new Map();
      const walkAst = (node, inFixed) => {
        const nextFixed = inFixed || isFixedFn(node, sf);
        const hit = matchRealTime(node);
        if (hit) {
          const line = lineOf(node);
          let entry = byLine.get(line);
          if (!entry) byLine.set(line, (entry = { inFixed: nextFixed, hits: new Set() }));
          entry.inFixed ||= nextFixed;
          entry.hits.add(hit);
        }
        ts.forEachChild(node, c => walkAst(c, nextFixed));
      };
      walkAst(sf, false);
      for (const [line, entry] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
        const tag = lineTag(f, line, TAGS);
        if (tag && !(tag === 'measure' && entry.inFixed)) continue;
        const hits = [...entry.hits], raw = (fileLines[line - 1] || '').trim().slice(0, 80);
        out.push({ level: 'error', file: f, line, msg: `${tag ? 'a fixed step allows real time through "measure"' : 'uses real time/randomness'}: ${hits.join(', ')}  ${raw}`,
          fix: tag ? FIX_FIXED : hits.map(h => FIX[h]).join('; ') });
      }
    }
    return out;
  },
};
