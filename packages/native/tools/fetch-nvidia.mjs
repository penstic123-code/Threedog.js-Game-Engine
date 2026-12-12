// Downloads the pinned NVIDIA Streamline SDK (v2.14.16) from NVIDIA's official GitHub release
// and extracts include/, lib/x64/, bin/x64/ into thirdparty/nvidia/streamline/.
// Respects HTTPS_PROXY / HTTP_PROXY via curl.exe. Skips when local version and DLLs already match.
import { mkdirSync, existsSync, readFileSync, rmSync, cpSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAJOR = 2, MINOR = 14, PATCH = 16;
const VERSION = `${MAJOR}.${MINOR}.${PATCH}`;
const TAG = `v${VERSION}`;
const URL = `https://github.com/NVIDIAGameWorks/Streamline/releases/download/${TAG}/streamline-sdk-${TAG}.zip`;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'thirdparty/nvidia/streamline');
const requiredFiles = [
  'include/sl.h',
  'include/sl_version.h',
  'include/sl_dlss.h',
  'include/sl_dlss_d.h',
  'include/sl_dlss_g.h',
  'include/sl_reflex.h',
  'include/sl_pcl.h',
  'lib/x64/sl.interposer.lib',
  'bin/x64/sl.interposer.dll',
  'bin/x64/sl.common.dll',
  'bin/x64/sl.dlss.dll',
  'bin/x64/nvngx_dlss.dll',
  'bin/x64/sl.dlss_d.dll',
  'bin/x64/nvngx_dlssd.dll',
  'bin/x64/sl.dlss_g.dll',
  'bin/x64/nvngx_dlssg.dll',
  'bin/x64/sl.reflex.dll',
  'bin/x64/sl.pcl.dll',
];

function versionMatches() {
  const verPath = join(out, 'include/sl_version.h');
  if (!existsSync(verPath)) return false;
  const txt = readFileSync(verPath, 'utf8');
  return new RegExp(`#define\\s+SL_VERSION_MAJOR\\s+${MAJOR}\\b`).test(txt)
    && new RegExp(`#define\\s+SL_VERSION_MINOR\\s+${MINOR}\\b`).test(txt)
    && new RegExp(`#define\\s+SL_VERSION_PATCH\\s+${PATCH}\\b`).test(txt);
}

if (versionMatches() && requiredFiles.every(f => existsSync(join(out, f)))) {
  console.log(`[fetch-nvidia] Streamline ${TAG} already present in ${out}, skipping.`);
  process.exit(0);
}

const tmpDir = join(root, 'build/streamline-fetch');
const zipPath = join(tmpDir, `streamline-sdk-${TAG}.zip`);
const unpackDir = join(tmpDir, 'unpack');
mkdirSync(tmpDir, { recursive: true });
rmSync(unpackDir, { recursive: true, force: true });

console.log(`[fetch-nvidia] Downloading Streamline ${TAG} from ${URL} ...`);
// curl.exe respects HTTPS_PROXY / HTTP_PROXY automatically on Windows
execFileSync('curl.exe', ['-fL', '--progress-bar', '-C', '-', '--retry', '20', '--retry-all-errors', '--retry-delay', '2', '-o', zipPath, URL], { stdio: 'inherit' });

console.log(`[fetch-nvidia] Extracting ${zipPath} ...`);
mkdirSync(unpackDir, { recursive: true });
execFileSync('powershell', ['-NoProfile', '-Command', `Expand-Archive -Force '${zipPath}' '${unpackDir}'`], { stdio: 'inherit' });

// Handle either top-level include/bin/lib or a single nested folder inside the zip
let srcRoot = unpackDir;
if (!existsSync(join(srcRoot, 'include'))) {
  const entries = readdirSync(unpackDir, { withFileTypes: true }).filter(e => e.isDirectory());
  if (entries.length === 1 && existsSync(join(unpackDir, entries[0].name, 'include'))) {
    srcRoot = join(unpackDir, entries[0].name);
  }
}

mkdirSync(out, { recursive: true });
for (const sub of ['include', 'lib/x64', 'bin/x64']) {
  const src = join(srcRoot, sub);
  if (!existsSync(src)) throw new Error(`[fetch-nvidia] expected directory missing in archive: ${sub}`);
  cpSync(src, join(out, sub), { recursive: true, force: true });
}
for (const lic of ['license.txt', 'LICENSE.txt']) {
  const srcLic = join(srcRoot, lic);
  if (existsSync(srcLic)) cpSync(srcLic, join(out, 'license.txt'), { force: true });
}

rmSync(tmpDir, { recursive: true, force: true });

const missing = requiredFiles.filter(f => !existsSync(join(out, f)));
if (missing.length || !versionMatches()) {
  throw new Error(`[fetch-nvidia] verification failed after extract; missing: ${missing.join(', ')}`);
}
console.log(`[fetch-nvidia] Streamline ${TAG} installed to ${out}`);
