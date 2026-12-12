// Pre-push guard for the public copy (../threedog-push): internal records and personal details must never reach the public GitHub repo.
// Usage: node scripts/check-public-export.mjs [dir]   (dir defaults to the current folder; exits 1 and names each offending path)
// It checks the files git tracks there (what a push sends), not the folder on disk. The lists below are the one place that says what stays private.
// The contributor documents (CLAUDE.md, .claude/rules/, docs/design.md, docs/architecture.md) are public on purpose: the README sends engine contributors to them.
// packages/native is public since 3.2.0 / native 0.1.0 (owner's decision 2026-12-12); its design notes live in docs/plans/native/ (private), and the NVIDIA SDK
// files and build outputs must never be tracked (they are git-ignored; the entries below catch a forced add).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

export const PRIVATE = ['HANDOFF.md', 'docs/README.md', 'docs/workflow.md', 'docs/plans/', 'docs/research/', 'experiments/', 'games/', 'docs/testing/', 'docs/superpowers/',
  'packages/native/thirdparty/nvidia/streamline/', 'packages/native/thirdparty/three-examples/', 'packages/native/out/', 'packages/native/build/', 'packages/native/build-bc/', 'packages/native/build-data/',
  'packages/engine/tests/world/', '.tmp-ktx/', '.threedog/',
  'shots/'];   // root shots/: measurement pictures (qset-lookshots QP_SHOTS readings), maintainer evidence like docs/testing/
/** Inside a private entry, what is public: the testing evidence and perf numbers the README cites, and the empty games folder marker */
export const PUBLIC = ['games/.gitkeep', 'docs/testing/README.md', 'docs/testing/perf.md', 'docs/testing/capability/', 'docs/testing/field/2026-11-05-city/'];

const under = (f, p) => p.endsWith('/') ? f.startsWith(p) : f === p;
/** Offending tracked paths among files (repo-relative, forward slashes) */
export const offending = files => files.filter(f => PRIVATE.some(p => under(f, p)) && !PUBLIC.some(p => under(f, p)));

/**
 * Personal details of whoever runs the check: git user.name / user.email of dir, the OS account name and home folder, and any absolute path into a
 * Windows user folder. Read from this machine at run time, so the script itself names nobody. Returns ['path:line: what', ...] for tracked text files.
 */
export function personal(dir, files) {
  const git = k => { try { return execFileSync('git', ['-C', dir, 'config', k], { encoding: 'utf8' }).trim(); } catch { return ''; } };
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const home = homedir();
  const words = [git('user.name'), git('user.email'), userInfo().username, home, home.replace(/\\/g, '/')].filter(w => w && w.length >= 4);
  const name = git('user.name').split(/\s+/).filter(Boolean);
  if (name.length === 2) words.push(`${name[1]} ${name[0]}`);   // family name first, as some files write it
  const res = [...new Set(words)].map(w => [w, new RegExp(esc(w), 'i')]);
  // a path into a real user folder (C:\Users\<name>\ or C:/Users/<name>/); placeholders like <you>, %USERNAME%, $env:USERNAME are fine
  const localPath = /\b[A-Za-z]:(?:\\\\?|\/)Users(?:\\\\?|\/)(?![<%$`{]|you\b|me\b|name\b|user\b|username\b|Public\b|Default\b)[^\\/\s"'`]+/i;
  const out = [];
  for (const f of files) {
    let text;
    try { text = readFileSync(join(dir, f)); } catch { continue; }   // a submodule pointer or a deleted file
    if (text.includes(0)) continue;   // binary
    const lines = text.toString('utf8').split('\n');
    lines.forEach((l, i) => {
      for (const [w, re] of res) if (re.test(l)) out.push(`${f}:${i + 1}: names "${w}"`);
      const m = l.match(localPath);
      if (m) out.push(`${f}:${i + 1}: local path "${m[0]}"`);
    });
  }
  return out;
}

if (process.argv[1]?.endsWith('check-public-export.mjs')) {
  const dir = resolve(process.argv[2] ?? '.');
  const files = execFileSync('git', ['-C', dir, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
  let failed = false;
  const bad = offending(files);
  if (bad.length) {
    failed = true;
    console.error(`✗ ${bad.length} internal file(s) tracked in the public copy ${dir}:\n${bad.slice(0, 20).map(f => '  ' + f).join('\n')}${bad.length > 20 ? `\n  … (+${bad.length - 20})` : ''}\nRemove them (git rm) and commit again before pushing. The lists are PRIVATE / PUBLIC in scripts/check-public-export.mjs`);
  }
  const who = personal(dir, files);
  if (who.length) {
    failed = true;
    console.error(`✗ ${who.length} line(s) with personal details in the public copy ${dir}:\n${who.slice(0, 30).map(f => '  ' + f).join('\n')}${who.length > 30 ? `\n  … (+${who.length - 30})` : ''}\nReplace them in the private repo (a placeholder such as <you> or a relative path) and export again.`);
  }
  if (failed) process.exit(1);
  console.log(`✓ no internal files and no personal details tracked in ${dir} (${files.length} files)`);
}
