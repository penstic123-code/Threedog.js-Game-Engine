// Pre-push guard for the public copy (../threedog-push): internal records and personal details must never reach the public GitHub repo.
// Usage: node scripts/check-public-export.mjs [dir] [--index]   (dir defaults to the current folder; exits 1 and names each offending path)
// Default: HEAD tree. Use --index before committing a staged export. History is outside this snapshot check. The lists below are the one place that says what stays private.
// The contributor documents (AGENTS.md, .claude/rules/, docs/design.md, docs/architecture.md) are public on purpose: the README sends engine contributors to them.
// packages/native is public since 3.2.0 / native 0.1.0 (owner's decision 2026-12-12); its design notes live in docs/plans/native/ (private), and the NVIDIA SDK
// files and build outputs must never be tracked (they are git-ignored; the entries below catch a forced add).
import { execFileSync } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { resolve } from 'node:path';

export const PRIVATE = ['HANDOFF.md', 'docs/README.md', 'docs/workflow.md', 'docs/plans/', 'docs/research/', 'experiments/', 'games/', 'docs/testing/', 'docs/superpowers/',
  'packages/native/thirdparty/nvidia/streamline/', 'packages/native/thirdparty/three-examples/', 'packages/native/out/', 'packages/native/build/', 'packages/native/build-bc/', 'packages/native/build-data/',
  'packages/native/Grove.html', 'packages/native/grove.mjs',
  'packages/native/Sun.png', 'packages/native/Sun-small.png', 'packages/native/Moon.png', 'packages/native/Moon-small.png',
  'out/', '.tmp-ktx/', '.threedog/',
  'shots/'];   // root shots/: measurement pictures (qset-lookshots QP_SHOTS readings), maintainer evidence like docs/testing/
/** Inside a private entry, what is public: the testing evidence and perf numbers the README cites, and the empty games folder marker */
export const PUBLIC = ['games/.gitkeep', 'docs/testing/README.md', 'docs/testing/perf.md', 'docs/testing/capability/', 'docs/testing/field/2026-11-05-city/'];

const under = (f, p) => p.endsWith('/') ? f.startsWith(p) : f === p;
/** Offending tracked paths among files (repo-relative, forward slashes) */
export const offending = files => files.filter(f => PRIVATE.some(p => under(f, p)) && !PUBLIC.some(p => under(f, p)));

// Resolve paths and contents against the same immutable tree. A gitlink names a commit, not a file.
function snapshot(dir, index) {
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const tree = (index ? git('write-tree') : git('rev-parse', '--verify', 'HEAD^{tree}')).trim();
  const entries = git('ls-tree', '-rlz', tree).split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t');
    const [, type, oid, size] = row.slice(0, tab).split(/\s+/);
    if (tab < 0 || !(type === 'commit' || (type === 'blob' && /^\d+$/.test(size)))) throw new Error('Invalid Git tree entry');
    return { path: row.slice(tab + 1), type, oid, size: Number(size) };
  });
  return { tree, entries };
}

// Batch small objects together. Never ignore missing or unreadable blobs.
function* contents(dir, entries) {
  const blobs = entries.filter(e => e.type === 'blob');
  for (let i = 0; i < blobs.length;) {
    const begin = i;
    let bytes = 0;
    while (i < blobs.length && bytes < 8 * 1024 * 1024) bytes += blobs[i++].size + 128;
    const batch = blobs.slice(begin, i);
    let data;
    try {
      data = execFileSync('git', ['-C', dir, 'cat-file', '--batch'], {
        input: batch.map(e => e.oid + '\n').join(''), maxBuffer: bytes, stdio: 'pipe',
      });
    } catch { throw new Error('Cannot read export blobs'); }
    let pos = 0;
    for (const { path, oid, size } of batch) {
      const end = data.indexOf(10, pos);
      if (end < 0 || data.toString('ascii', pos, end) !== `${oid} blob ${size}` || data[end + 1 + size] !== 10)
        throw new Error('Cannot read export blob: ' + path);
      pos = end + 2 + size;
      yield [path, data.subarray(end + 1, pos - 1)];
    }
  }
}

/**
 * Personal details of whoever runs the check: git user.name / user.email of dir, the OS account name and home folder, and any absolute path into a
 * Windows user folder. Read from this machine at run time, so the script itself names nobody. Returns ['path:line: what', ...] for tracked text files.
 */
export function personal(dir, files) {
  const paths = new Set(files);
  const entries = snapshot(dir, false).entries.filter(e => paths.delete(e.path));
  if (paths.size) throw new Error('Requested paths are absent from HEAD');
  return inspectPersonal(dir, entries);
}

function inspectPersonal(dir, entries) {
  const git = k => { try { return execFileSync('git', ['-C', dir, 'config', k], { encoding: 'utf8' }).trim(); } catch { return ''; } };
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const home = homedir();
  const words = [git('user.name'), git('user.email'), userInfo().username, home, home.replace(/\\/g, '/')].filter(w => w && w.length >= 4);
  const name = git('user.name').split(/\s+/).filter(Boolean);
  if (name.length === 2) words.push(`${name[1]} ${name[0]}`);   // family name first, as some files write it
  const res = [...new Set(words)].map(w => new RegExp(esc(w), 'i'));
  // a path into a real user folder (C:\Users\<name>\ or C:/Users/<name>/); placeholders like <you>, %USERNAME%, $env:USERNAME are fine
  const localPath = /\b[A-Za-z]:(?:\\\\?|\/)Users(?:\\\\?|\/)(?![<%$`{]|you\b|me\b|name\b|user\b|username\b|Public\b|Default\b)[^\\/\s"'`]+/i;
  const out = [];
  for (const [f, text] of contents(dir, entries)) {
    if (text.includes(0)) continue;   // binary
    const lines = text.toString('utf8').split('\n');
    lines.forEach((l, i) => {
      if (res.some(re => re.test(l))) out.push(`${f}:${i + 1}: personal identifier`);
      if (localPath.test(l)) out.push(`${f}:${i + 1}: local path`);
    });
  }
  return out;
}

if (process.argv[1]?.endsWith('check-public-export.mjs')) {
  const args = process.argv.slice(2);
  const paths = args.filter(s => s !== '--index');
  if (paths.length > 1 || paths.some(s => s.startsWith('--'))) throw new Error('Usage: check-public-export.mjs [dir] [--index]');
  const dir = resolve(paths[0] ?? '.');
  const { tree, entries } = snapshot(dir, args.includes('--index'));
  const files = entries.map(e => e.path);
  let failed = false;
  const bad = offending(files);
  if (bad.length) {
    failed = true;
    console.error(`✗ ${bad.length} internal file(s) tracked in the export tree ${tree}:\n${bad.slice(0, 20).map(f => '  ' + f).join('\n')}${bad.length > 20 ? `\n  … (+${bad.length - 20})` : ''}\nRemove them (git rm) and commit again before pushing. The lists are PRIVATE / PUBLIC in scripts/check-public-export.mjs`);
  }
  const who = inspectPersonal(dir, entries);
  if (who.length) {
    failed = true;
    console.error(`✗ ${who.length} line(s) with personal details in the export tree ${tree}:\n${who.slice(0, 30).map(f => '  ' + f).join('\n')}${who.length > 30 ? `\n  … (+${who.length - 30})` : ''}\nReplace them in the private repo (a placeholder such as <you> or a relative path) and export again.`);
  }
  if (failed) process.exit(1);
  console.log(`✓ no internal files and no personal details in tree ${tree} (${files.length} files)`);
}
