// R81 native boundary & lifetime invariants (monorepo-only)
// Why: native host code must respect 3.x ownership boundaries so bugs fixed in step 5 cannot regress:
//   1. core/engine/page.js owns all `page:*` events; native input/window code dispatches via nativeHost listeners, never `events.emit('page:...')`.
//   2. Importing a module under packages/native/src/ must not mutate `globalThis` at module top level (only nodePolyfills.js owns Node polyfills).
//   3. Dead `setHitRects` / `webviewSetHitRects` shims stay deleted (offscreen WebView2 uses per-pixel alpha hit-testing).
//   4. Every `createShader` under packages/native/src/ has a matching `release` in the same file, and `raytracing.js` exports `disposeRaytracing` called by `NativeBackend.js`.
//   5. Template code under packages/tools/templates/ must not branch on `engine.quality` (Quality vs game ownership is resolved inside `gfx.shadows` / `gfx.post`).
//   6. ray/lightingModel.js must cover every lit node-material family (LIT_MATERIALS: Standard, Physical, Lambert, Phong, Toon) and ray/materials.js must check `isMeshStandardNodeMaterial`, so TSL node materials get native GI/reflections.
import { existsSync } from 'node:fs';
import { ts, parse, visit, walk, strValue, lineOf, abs } from './_lib.mjs';

const NATIVE_DIR = 'packages/native';
const NATIVE_SRC = 'packages/native/src';
const TEMPLATES_DIR = 'packages/tools/templates';
const POLYFILL_FILE = 'packages/native/src/nodePolyfills.js';
const RT_FILE = 'packages/native/src/raytracing.js';
const RT_LIGHTING_FILE = 'packages/native/src/ray/lightingModel.js';
const RT_MATERIALS_FILE = 'packages/native/src/ray/materials.js';
const BACKEND_FILE = 'packages/native/src/NativeBackend.js';

function isModuleTopLevel(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p)) return false;
  }
  return true;
}

function hasExportedName(sf, name) {
  let found = false;
  visit(sf, n => {
    if (found) return;
    const isExported = n.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (isExported && ts.isFunctionDeclaration(n) && n.name?.text === name) { found = true; return; }
    if (isExported && ts.isVariableStatement(n)) {
      for (const d of n.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === name) { found = true; return; }
      }
    }
    if (ts.isExportDeclaration(n) && n.exportClause && ts.isNamedExports(n.exportClause)) {
      for (const s of n.exportClause.elements) {
        if (s.name.text === name) { found = true; return; }
      }
    }
  });
  return found;
}

export default {
  id: 'R81', title: 'Native host boundary & lifetime invariants', game: false,
  run() {
    if (!existsSync(abs(NATIVE_SRC))) return [];
    const out = [];
    const srcFiles = walk(NATIVE_SRC, ['.js', '.mjs']);

    for (const f of srcFiles) {
      const sf = parse(f);
      const createShaders = [];
      let hasRelease = false;

      visit(sf, n => {
        // 1. No scattered events.emit('page:*')
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'emit' && n.arguments.length >= 1) {
          const ev = strValue(n.arguments[0]);
          if (ev && ev.startsWith('page:')) {
            out.push({ level: 'error', file: f, line: lineOf(n), msg: `\`emit('${ev}')\` in native code bypasses core/engine/page.js`,
              fix: 'dispatch window/document events through nativeHost listeners so core/engine/page.js remains the single owner of page:* events' });
          }
        }

        // 2. No module-top-level globalThis.<x> = ... outside nodePolyfills.js
        if (f !== POLYFILL_FILE && isModuleTopLevel(n)) {
          if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
            const left = n.left;
            if ((ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) && ts.isIdentifier(left.expression) && left.expression.text === 'globalThis') {
              out.push({ level: 'error', file: f, line: lineOf(n), msg: 'module-top-level `globalThis` mutation outside nodePolyfills.js',
                fix: 'move polyfills to nodePolyfills.js or install inside an explicit setup function' });
            }
          }
          if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression)
            && n.expression.expression.text === 'Object' && n.expression.name.text === 'defineProperty'
            && n.arguments.length >= 1 && ts.isIdentifier(n.arguments[0]) && n.arguments[0].text === 'globalThis') {
            out.push({ level: 'error', file: f, line: lineOf(n), msg: 'module-top-level `Object.defineProperty(globalThis, ...)` outside nodePolyfills.js',
              fix: 'move polyfills to nodePolyfills.js or install inside an explicit setup function' });
          }
        }

        // 4a. Collect createShader / release calls per file
        if (ts.isCallExpression(n)) {
          const name = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text
            : ts.isIdentifier(n.expression) ? n.expression.text : null;
          if (name === 'createShader') createShaders.push(n);
          else if (name === 'release') hasRelease = true;
        }
      });

      if (createShaders.length > 0 && !hasRelease) {
        for (const call of createShaders) {
          out.push({ level: 'error', file: f, line: lineOf(call), msg: '`createShader` has no matching `release` in the same file',
            fix: 'release created shader/pipeline handles in a dispose path in the same module' });
        }
      }
    }

    // 3. No dead setHitRects / webviewSetHitRects shim anywhere in packages/native/
    for (const f of walk(NATIVE_DIR, ['.js', '.mjs'])) {
      visit(parse(f), n => {
        if (ts.isIdentifier(n) && (n.text === 'setHitRects' || n.text === 'webviewSetHitRects')) {
          out.push({ level: 'error', file: f, line: lineOf(n), msg: `dead \`${n.text}\` shim in packages/native`,
            fix: 'remove the dead hit-rect shim; offscreen WebView2 uses per-pixel alpha hit-testing (hitTestAlpha)' });
        }
      });
    }

    // 4b. raytracing.js must export disposeRaytracing, and NativeBackend.js must call it
    if (existsSync(abs(RT_FILE)) && !hasExportedName(parse(RT_FILE), 'disposeRaytracing')) {
      out.push({ level: 'error', file: RT_FILE, line: 1, msg: 'raytracing.js must export `disposeRaytracing`',
        fix: 'export disposeRaytracing to release raytracing GPU/native resources on backend shutdown' });
    }
    if (existsSync(abs(BACKEND_FILE))) {
      let called = false;
      visit(parse(BACKEND_FILE), n => {
        if (called || !ts.isCallExpression(n)) return;
        const name = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text
          : ts.isIdentifier(n.expression) ? n.expression.text : null;
        if (name === 'disposeRaytracing') called = true;
      });
      if (!called) {
        out.push({ level: 'error', file: BACKEND_FILE, line: 1, msg: 'NativeBackend.js does not call `disposeRaytracing`',
          fix: 'call disposeRaytracing(...) in NativeBackend.dispose() before native.shutdown()' });
      }
    }

    // 5. Template code must not branch on engine.quality so browser and native share identical templates.
    if (existsSync(abs(TEMPLATES_DIR))) {
      for (const f of walk(TEMPLATES_DIR, ['.js', '.mjs'])) {
        visit(parse(f), n => {
          if (ts.isPropertyAccessExpression(n) && n.name.text === 'quality'
            && ts.isIdentifier(n.expression) && (n.expression.text === 'engine' || n.expression.text === 'e')) {
            out.push({
              level: 'error', file: f, line: lineOf(n),
              msg: 'template code must not branch on a quality value read off the engine; decide Quality vs game ownership inside `gfx.shadows` / `gfx.post`',
              fix: 'remove the quality check from the template so browser and native run identical template code',
            });
          }
        });
      }
    }

    // 6. ray/lightingModel.js must hook every lit node-material family (LIT_MATERIALS) and ray/materials.js must check MeshStandardNodeMaterial alongside MeshStandardMaterial.
    if (existsSync(abs(RT_LIGHTING_FILE))) {
      const lmText = parse(RT_LIGHTING_FILE).text;
      const litFamilies = ['Standard', 'Physical', 'Lambert', 'Phong', 'Toon'];
      if (!litFamilies.every(f => lmText.includes(`[Mesh${f}NodeMaterial, `))) {
        out.push({
          level: 'error', file: RT_LIGHTING_FILE, line: 1,
          msg: 'ray/lightingModel.js must cover every lit node-material family in LIT_MATERIALS (Standard, Physical, Lambert, Phong, Toon)',
          fix: 'add the family to LIT_MATERIALS so installRaytracingLibrary hooks its setupLightingModel',
        });
      }
    }
    if (existsSync(abs(RT_MATERIALS_FILE)) && !parse(RT_MATERIALS_FILE).text.includes('isMeshStandardNodeMaterial')) {
      out.push({
        level: 'error', file: RT_MATERIALS_FILE, line: 1,
        msg: 'ray/materials.js must check `isMeshStandardNodeMaterial` in refreshMaterial',
        fix: 'check isMeshStandardNodeMaterial alongside isMeshStandardMaterial in refreshMaterial',
      });
    }

    return out;
  },
};
