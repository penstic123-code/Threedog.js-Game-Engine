#!/usr/bin/env node
// 4.0 AST import migration tool:
//   node packages/tools/migrate-4.0.mjs [--check|--write] <dir>
// Splits named `import { ... } from 'threedog'` statements into 'threedog/core' and
// '@threedog/kits/{rpg,open-world,photo,presets}' using the TypeScript AST.
// Supports dry-run checking (--check, exits 1 if changes are needed) and idempotent in-place rewrites (--write).
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { isEntry, parseOptions } from './lib/cli-args.mjs';
import { classifyEngineSymbol } from './lib/engine-symbols.mjs';
export { classifyEngineSymbol };

const TARGET_ORDER = [
  'threedog/core',
  '@threedog/kits/rpg',
  '@threedog/kits/open-world',
  '@threedog/kits/photo',
  '@threedog/kits/presets',
];

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.threedog', 'public', 'shots']);
const SOURCE_EXT = /\.(?:m?js|m?ts)$/;

function scriptKindOf(filename) {
  if (/\.m?ts$/i.test(filename)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

/**
 * Split named `import { ... } from 'threedog'` statements in source text into 4.0 layered imports.
 * Idempotent: running twice produces no changes on the second pass.
 * @param {string} code
 * @param {string} [filename]
 */
export function transformSource(code, filename = 'file.js') {
  const sf = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true, scriptKindOf(filename));
  const eol = code.includes('\r\n') ? '\r\n' : '\n';
  const replacements = [];
  const warnings = [];
  const targetsUsed = new Set();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== 'threedog') continue;

    const clause = stmt.importClause;
    if (!clause) continue;
    const named = clause.namedBindings;
    if (clause.name || !named || !ts.isNamedImports(named)) {
      const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
      warnings.push(`${filename}:${line}: skipped non-named import from 'threedog' (split manually)`);
      continue;
    }

    const rawText = stmt.getText(sf);
    const quote = stmt.moduleSpecifier.getText(sf).startsWith('"') ? '"' : "'";
    const semi = rawText.trimEnd().endsWith(';') ? ';' : '';
    const lineStart = code.lastIndexOf('\n', stmt.getStart(sf)) + 1;
    const indent = code.slice(lineStart, stmt.getStart(sf)).match(/^[ \t]*/)?.[0] ?? '';
    const declTypeOnly = !!clause.isTypeOnly;

    const groups = new Map();
    for (const el of named.elements) {
      const imported = (el.propertyName ?? el.name).text;
      const target = classifyEngineSymbol(imported);
      targetsUsed.add(target);
      const specText = `${el.isTypeOnly ? 'type ' : ''}${el.propertyName ? `${el.propertyName.text} as ${el.name.text}` : el.name.text}`;
      if (!groups.has(target)) groups.set(target, []);
      groups.get(target).push(specText);
    }

    const lines = [];
    for (const target of TARGET_ORDER) {
      const specs = groups.get(target);
      if (!specs?.length) continue;
      const kw = declTypeOnly ? 'import type' : 'import';
      lines.push(`${kw} { ${specs.join(', ')} } from ${quote}${target}${quote}${semi}`);
    }

    const replacement = lines.join(eol + indent);
    replacements.push({ start: stmt.getStart(sf), end: stmt.getEnd(), text: replacement });
  }

  if (!replacements.length) {
    return { code, changed: false, imports: [], warnings };
  }

  let next = code;
  for (let i = replacements.length - 1; i >= 0; i--) {
    const r = replacements[i];
    next = next.slice(0, r.start) + r.text + next.slice(r.end);
  }
  return {
    code: next,
    changed: next !== code,
    imports: TARGET_ORDER.filter(t => targetsUsed.has(t)),
    warnings,
  };
}

function collectFiles(entry) {
  const out = [];
  const walk = cur => {
    const st = statSync(cur);
    if (st.isFile()) {
      if (SOURCE_EXT.test(cur)) out.push(cur);
      return;
    }
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(join(cur, e.name));
      } else if (e.isFile() && SOURCE_EXT.test(e.name)) {
        out.push(join(cur, e.name));
      }
    }
  };
  walk(entry);
  return out.sort();
}

/**
 * Scan or rewrite a directory (or single source file) for 4.0 layered imports.
 * @param {string} targetPath
 * @param {{ write?: boolean }} [opts]
 */
export function migrateDir(targetPath, { write = false } = {}) {
  const absTarget = resolve(targetPath);
  if (!existsSync(absTarget)) throw new Error(`path not found: ${targetPath}`);
  const files = collectFiles(absTarget);
  const changedFiles = [];
  const warnings = [];

  for (const file of files) {
    const original = readFileSync(file, 'utf8');
    const res = transformSource(original, file);
    warnings.push(...res.warnings);
    if (!res.changed) continue;
    if (write) writeFileSync(file, res.code, 'utf8');
    changedFiles.push({ file, targets: res.imports });
  }

  return { filesScanned: files.length, changedFiles, warnings, wrote: !!write };
}

if (isEntry(import.meta.url)) {
  const parsed = parseOptions(process.argv.slice(2), { flags: ['check', 'write'], positional: true });
  if (parsed.opt.check && parsed.opt.write) {
    console.error('✗ migrate-4.0: pass either --check or --write, not both');
    process.exit(1);
  }
  const dir = parsed.rest[0];
  if (!dir) {
    console.error('Usage: node packages/tools/migrate-4.0.mjs [--check|--write] <dir>');
    process.exit(1);
  }
  const write = !!parsed.opt.write;
  try {
    const res = migrateDir(dir, { write });
    for (const w of res.warnings) console.warn(`! ${w}`);
    if (write) {
      console.log(`✓ migrate-4.0: scanned ${res.filesScanned} file(s), updated ${res.changedFiles.length} file(s)`);
      for (const c of res.changedFiles) console.log(`  ~ ${c.file} -> ${c.targets.join(', ')}`);
      process.exit(0);
    }
    if (res.changedFiles.length) {
      console.log(`✗ migrate-4.0 (--check): ${res.changedFiles.length} of ${res.filesScanned} file(s) still import from 'threedog'`);
      for (const c of res.changedFiles) console.log(`  - ${c.file} -> ${c.targets.join(', ')}`);
      process.exit(1);
    }
    console.log(`✓ migrate-4.0 (--check): ${res.filesScanned} file(s) clean`);
    process.exit(0);
  } catch (e) {
    console.error(`✗ ${e.message}`);
    process.exit(1);
  }
}
