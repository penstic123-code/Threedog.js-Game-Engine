// R80 engine code asks engine.host, it does not read browser globals
// Why: engine code (packages/engine/{core,render,ui,modules} plus index.js / presets.js) has to run where there is no page: a test in plain Node, a native window. A `document` or `location` read inside it puts the
// browser back under every service, and the day another host is passed in, that read still goes to the browser (or fails) while the rest of the engine follows the host.
// So under packages/engine/{core,render,ui,modules}, `document`, `window`, `navigator`, `location`, `requestAnimationFrame`, `localStorage`, `indexedDB`, `matchMedia`,
// `devicePixelRatio`, `innerWidth`, `innerHeight`, `getComputedStyle`, `fetch`, `BroadcastChannel`, `AudioContext`, `webkitAudioContext`, `FontFace`, `createImageBitmap`, `OffscreenCanvas` and a bare `addEventListener(...)` belong in core/engine/browserHost.js, or in a file whose header says
// `Browser side:` (the input's DOM device layer, genuine DOM UI view files). Found in the syntax tree: comments, strings and `x.location` do not count.
// Scope: core/, render/, ui/, modules/, index.js and presets.js (all engine runtime code). Examples and the game templates run on the native host too, where there is no address bar:
// they may not read `location` or `history` (before createEngine: pageParams(); after it: engine.host.params() / setParams()), and a file that is browser-only by nature starts with `Browser side:`.
import { ts, parse, visit, walk, read, lineOf, P } from './_lib.mjs';

const GLOBALS = new Set(['history', 'document', 'window', 'navigator', 'location', 'requestAnimationFrame', 'cancelAnimationFrame', 'localStorage', 'indexedDB', 'matchMedia',
  'devicePixelRatio', 'innerWidth', 'innerHeight', 'getComputedStyle', 'ResizeObserver', 'fetch', 'BroadcastChannel', 'AudioContext', 'webkitAudioContext',
  'FontFace', 'createImageBitmap', 'OffscreenCanvas']);
const PAGE_ADDRESS = new Set(['location', 'history']);
const MARK = 'Browser side:';
const GAME_SIDE_DIRS = [P.EXAMPLES_REL, `${P.TOOLS_REL}/templates`];
const HOST_FILE = `${P.ENGINE_REL}/core/engine/browserHost.js`;

/** Browser-global reads in one source text: [{ name, node }] */
function reads(sf) {
  const out = [];
  visit(sf, n => {
    if (ts.isIdentifier(n) && (GLOBALS.has(n.text) || n.text === 'addEventListener')) {
      const p = n.parent;
      if (p && ts.isTypeReferenceNode(p)) return;                                                           // type-only reference
      if (p && ts.isPropertyAccessExpression(p) && p.name === n) return;                                   // x.location
      if (p && p.name === n && (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p)
        || ts.isPropertyDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p))) return;
      if (p && ts.isBindingElement(p) && p.propertyName === n) return;   // { fetch: doFetch } reads the host's property
      if (p && (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === n) return;   // a local named document
      if (n.text === 'addEventListener' && !(p && ts.isCallExpression(p) && p.expression === n)) return;   // only the bare call is the window's
      out.push({ name: n.text, node: n });
    }
    // globalThis.navigator, globalThis.document: the same read by another spelling
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'globalThis' && GLOBALS.has(n.name.text)) out.push({ name: `globalThis.${n.name.text}`, node: n });
  });
  return out;
}
/** Same on a text (the rule test) */
export const scanText = (text, file = 'mod.js') => reads(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)).map(r => r.name);

export default {
  id: 'R80', title: 'engine code reads a browser global instead of asking engine.host',
  run() {
    const out = [];
    let n = 0, marked = 0;
    const files = [
      ...['core', 'render', 'ui', 'modules'].flatMap(d => walk(`${P.ENGINE_REL}/${d}`)),
      `${P.ENGINE_REL}/index.js`,
      `${P.ENGINE_REL}/core-entry.js`,
      `${P.ENGINE_REL}/kits-rpg-internal.js`,
      `${P.ENGINE_REL}/kits-open-world-internal.js`,
      `${P.ENGINE_REL}/kits-photo-internal.js`,
      `${P.ENGINE_REL}/kits-presets-internal.js`,
      `${P.ENGINE_REL}/presets.js`,
    ];
    for (const f of files) {
      if (f === HOST_FILE || f.endsWith('metadata.generated.js')) continue;
      if (read(f).slice(0, 400).includes(MARK)) { marked++; continue; }
      for (const x of reads(parse(f))) {
        n++;
        out.push({ level: 'error', file: f, line: lineOf(x.node), msg: `\`${x.name}\` in engine code: the browser's, so another host (a Node test, a native window) cannot stand in`,
          fix: 'ask engine.host (core/engine/browserHost.js, types EngineHost; recipes/01-start.md §5 "The host"): add the member there if it is missing. A file that is browser-side by nature starts with `// Browser side:`' });
      }
    }
    for (const f of GAME_SIDE_DIRS.flatMap(d => walk(d))) {
      if (read(f).slice(0, 400).includes(MARK)) continue;
      for (const x of reads(parse(f)).filter(r => PAGE_ADDRESS.has(r.name.replace('globalThis.', '')))) {
        n++;
        out.push({ level: 'error', file: f, line: lineOf(x.node), msg: `\`${x.name}\` in example / template code: the browser's address, which a native run does not have`,
          fix: 'before createEngine read pageParams() (from threedog), after it engine.host.params() / engine.host.setParams(q) (recipes/01-start.md §5 "The host"). A browser-only file starts with `// Browser side:`' });
      }
    }
    out.note = `${n} reads, ${marked} files marked ${MARK}`;
    return out;
  },
};
