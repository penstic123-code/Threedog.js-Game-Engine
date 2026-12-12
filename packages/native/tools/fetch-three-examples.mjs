#!/usr/bin/env node
// Downloads three.js official webgpu_*.html examples + main.css for the exact version pinned in
// node_modules/three/package.json (e.g. 0.187.0 -> tag r187) into packages/native/thirdparty/three-examples/.
// Heavy binary assets (textures/, models/, etc.) are fetched and cached on demand into the same directory
// when examples request them, avoiding a ~600 MB full-repo tarball download.
// Respects HTTPS_PROXY (via curl.exe).
// shortcut: on-demand asset fetch instead of full examples/ tarball; upgrade if offline-first full mirror is needed.
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const threePkg = JSON.parse(readFileSync(join(root, 'node_modules/three/package.json'), 'utf8'));
const minor = threePkg.version.split('.')[1];
const tag = `r${minor}`;
const outDir = join(root, 'thirdparty/three-examples');
const tagFile = join(outDir, '.tag');

// Clean up any leftover temp files from aborted runs
rmSync(join(root, 'thirdparty/.three-examples-tmp'), { recursive: true, force: true });
rmSync(join(root, `thirdparty/.three-${tag}.tar.gz`), { force: true });

if (existsSync(tagFile) && readFileSync(tagFile, 'utf8').trim() === tag) {
  console.log(`three-examples ${tag} already present at ${outDir}`);
  process.exit(0);
}

mkdirSync(outDir, { recursive: true });

console.log(`Listing three.js ${tag} examples/ via GitHub API (HTTPS_PROXY=${process.env.HTTPS_PROXY || 'unset'})...`);
const listJson = execFileSync('curl.exe', [
  '-sfL',
  '-H', 'Accept: application/vnd.github+json',
  '-H', 'User-Agent: threedog-native-scoreboard',
  `https://api.github.com/repos/mrdoob/three.js/contents/examples?ref=${tag}`,
], { env: process.env, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' });

const items = JSON.parse(listJson);
const wanted = items.filter(it =>
  it.type === 'file' && (/^webgpu_.*\.html$/i.test(it.name) || it.name === 'main.css')
);
console.log(`Found ${wanted.length} files (webgpu_*.html + main.css) for ${tag}. Downloading...`);

function curlDownload(url, dest) {
  return new Promise((resolve, reject) => {
    execFile('curl.exe', ['-sfL', '--retry', '2', '-o', dest, url], { env: process.env }, err => {
      if (err) reject(err);
      else resolve();
    });
  });
}

let idx = 0;
let ok = 0;
const CONCURRENCY = 12;
async function worker() {
  while (idx < wanted.length) {
    const it = wanted[idx++];
    const dest = join(outDir, it.name);
    if (existsSync(dest)) { ok++; continue; }
    const rawUrl = `https://raw.githubusercontent.com/mrdoob/three.js/${tag}/examples/${it.name}`;
    const cdnUrl = `https://cdn.jsdelivr.net/gh/mrdoob/three.js@${tag}/examples/${it.name}`;
    try {
      await curlDownload(rawUrl, dest);
    } catch {
      await curlDownload(cdnUrl, dest);
    }
    ok++;
    if (ok % 25 === 0 || ok === wanted.length) {
      process.stderr.write(`\rDownloaded ${ok}/${wanted.length}`);
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
process.stderr.write('\n');
writeFileSync(tagFile, `${tag}\n`);
console.log(`three-examples ${tag} ready at ${outDir} (${ok} files)`);
