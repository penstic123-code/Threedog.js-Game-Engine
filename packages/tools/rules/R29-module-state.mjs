// Detection: R29 no mutable module-level state. A top-level `let` or `var` (including indented or `export let`) in an engine file is shared by every engine on the page
// (tests and editor previews run several): one engine's setting silently changes another's. State belongs on the engine or the instance.
// Flags top-level `let` / `var` variable statements in packages/engine/{core,modules,render,ui}. Level: error in core, warn elsewhere.
// Allowlist tags: // r29-ignore, // page-wide (or add the file to ALLOW).
// Known limits: a top-level const holding a mutable object (const cache = new Map()) is not flagged; page-wide state written that way is a design choice to document.
import { ts, engineFiles, parse, lineOf, lineTag, P } from './_lib.mjs';

const TAGS = ['r29-ignore', 'page-wide'];
// [file under packages/engine, reason]
const ALLOW = [
  ['core/base/validate.js', 'page-wide by design and documented there: one validate switch and one warn-once set per page'],
  ['modules/timeline/Tween.js', 'tweenId: owner names for the page-wide allowOwned set must be unique across engines'],
  ['render/patches.js', 'deriving: re-entrancy flag around one synchronous patchMaterial call, always cleared in finally'],
  ['core/scene/gameLights.js', 'areaTables: three keeps the RectAreaLight tables in page-wide statics, so loading them is once per page'],
];
const R29_FIX = 'keep it on the engine or the instance that owns it; if it must be page-wide, say so at the declaration and add it to ALLOW in R29';

export default {
  id: 'R29', title: 'No mutable module-level state (top-level let)',
  run() {
    const out = [];
    for (const f of engineFiles()) {
      const base = f.slice(P.ENGINE_REL.length + 1);
      if (ALLOW.some(([file]) => file === base)) continue;
      const sf = parse(f), level = base.startsWith('core/') ? 'error' : 'warn';
      for (const st of sf.statements) {
        if (!ts.isVariableStatement(st)) continue;
        const flags = st.declarationList.flags;
        if ((flags & (ts.NodeFlags.Const | ts.NodeFlags.Using | ts.NodeFlags.AwaitUsing)) !== 0) continue;
        const line = lineOf(st);
        if (lineTag(f, line, TAGS)) continue;
        const kind = (flags & ts.NodeFlags.Let) !== 0 ? 'let' : 'var';
        out.push({ level, file: f, line, msg: `top-level ${kind}: ${st.getText(sf).replace(/\s+/g, ' ').slice(0, 60)}`, fix: R29_FIX });
      }
    }
    return out;
  },
};
