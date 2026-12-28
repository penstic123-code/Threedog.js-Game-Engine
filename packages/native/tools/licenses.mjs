// Third-party licence set of a packed game: which components ship, their version, licence type and the original text.
// pack.mjs calls collectLicenses() and writes licenses/ + THIRD-PARTY-LICENSES.txt from the result; `pack --check-licenses`
// runs the same collection without packing, so a new dependency without a licence text fails the check (native test) instead of shipping silently.
//
// Two kinds of components:
//   - npm packages: found from the JS files the pack tracer copied (no list to keep): name, version, licence field, LICENSE/NOTICE files come from the package itself.
//   - binaries and compiled-in sources (node.exe, the addon's static libs, dlls): STATIC below. Version always comes from the same place the build/pack takes it from
//     (process.version, CMake tags, headers, nuspec), never typed twice; texts come from the real source tree or from thirdparty/licenses/<name>-<version>/LICENSE
//     (the upstream file at exactly that version). A version bump without the matching file fails here, which is the point.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

const read = p => readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const LICENSE_FILE = /^(licen[cs]e|licence|copying|notice)(\.|$|-)/i;

// ---- npm packages shipped as traced JS -----------------------------------------------------------------------------------------
// The package dir of a file under node_modules/: <...>/node_modules/<name | @scope/name>
export function npmPackageDir(file) {
  const parts = file.split(sep), i = parts.lastIndexOf('node_modules');
  if (i < 0 || i + 1 >= parts.length) return null;
  const n = parts[i + 1].startsWith('@') ? 2 : 1;
  return parts.slice(0, i + 1 + n).join(sep);
}
export function npmComponents(files) {
  const dirs = new Set();
  for (const f of files) { const d = npmPackageDir(f); if (d) dirs.add(d); }
  const out = [], seen = new Set();   // the same package can be reached through several node_modules copies
  for (const dir of [...dirs].sort()) {
    const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    if (pj.name === 'threedog' || pj.name?.startsWith('@threedog/')) continue;   // the engine itself: covered by the threedog licence
    if (seen.has(`${pj.name}@${pj.version}`)) continue;
    seen.add(`${pj.name}@${pj.version}`);
    const texts = readdirSync(dir).filter(f => LICENSE_FILE.test(f)).map(f => ({ label: f, text: read(join(dir, f)) }));
    const license = typeof pj.license === 'string' ? pj.license : pj.license?.type ?? pj.licenses?.map(l => l.type).join(' OR ');
    out.push({ name: pj.name, version: pj.version, license: license || '(none declared)', use: 'JS shipped under app/', texts });
  }
  return out;
}

// ---- binaries and compiled-in sources ------------------------------------------------------------------------------------------
const field = (text, re, what) => { const m = text.match(re); if (!m) throw new Error(`cannot read ${what}`); return m[1]; };
const lit = (nativeRoot, name, version) => ({ label: 'LICENSE', path: join(nativeRoot, 'thirdparty/licenses', `${name}-${version}`, 'LICENSE') });

// each entry: (ctx) => { name, version, license, use, texts: [{label, path | text}] } or null when the component is not part of this pack
// (ctx.files = the traced JS files, ctx.npmDir(name) = the traced copy of an npm package or null)
const STATIC = [
  ({ repoRoot }) => ({
    name: 'threedog engine', license: 'MIT', use: 'engine and game runtime',
    version: JSON.parse(read(join(repoRoot, 'package.json'))).version ?? 'unversioned',
    texts: [{ label: 'LICENSE', path: join(repoRoot, 'LICENSE') }],
  }),
  // The launcher is a copy of the running node.exe (pack.mjs copyFileSync(process.execPath)), so its version is process.version.
  // The upstream LICENSE lists V8, OpenSSL, ICU, ... that are bundled inside node.exe.
  ({ nativeRoot }) => ({
    name: 'Node.js (with its bundled dependencies)', version: process.version, license: 'MIT, plus the third-party licences listed in the text', use: '<Game>.exe launcher (node.exe)',
    texts: [lit(nativeRoot, 'node', process.version)],
  }),
  ({ nativeRoot, hasDll }) => {
    if (hasDll && !hasDll('amd_fidelityfx_dx12.dll')) return null;
    const cmake = read(join(nativeRoot, 'addon/CMakeLists.txt'));
    const tag = field(cmake, /set\(FFX_SDK_TAG "([^"]+)"\)/, 'FFX_SDK_TAG');
    return { name: 'AMD FidelityFX SDK (FSR 3)', version: tag, license: 'MIT', use: 'amd_fidelityfx_dx12.dll', texts: [lit(nativeRoot, 'FidelityFX-SDK', tag)] };
  },
  ({ nativeRoot }) => {
    const tag = field(read(join(nativeRoot, 'addon/CMakeLists.txt')), /SDL3\s+GIT_REPOSITORY\s+\S+\s+GIT_TAG\s+(\S+)/, 'SDL3 GIT_TAG');
    return { name: 'SDL3', version: tag, license: 'zlib', use: 'statically linked in threedog_native.node (window, gamepad)', texts: [lit(nativeRoot, 'SDL', tag)] };
  },
  ({ nativeRoot }) => {
    const dir = join(nativeRoot, 'thirdparty/nvrhi');
    const g = spawnSync('git', ['ls-tree', '--full-tree', 'HEAD', 'packages/native/thirdparty/nvrhi'], { cwd: nativeRoot, encoding: 'utf8' });
    const rev = g.stdout?.match(/commit\s+([0-9a-f]{40})/)?.[1];
    return {
      name: 'NVRHI', version: rev ? `submodule commit ${rev.slice(0, 12)}` : 'submodule (commit unknown: no git)', license: 'MIT', use: 'statically linked in threedog_native.node (render hardware interface)',
      texts: [{ label: 'LICENSE.txt', path: join(dir, 'LICENSE.txt') }, { label: 'ThirdPartyLicenses.txt', path: join(dir, 'ThirdPartyLicenses.txt') }],
    };
  },
  // RTXMU and DirectX-Headers are fetched by NVRHI's own CMake at the tags it names.
  ({ nativeRoot }) => {
    const tag = field(read(join(nativeRoot, 'thirdparty/nvrhi/CMakeLists.txt')), /set\(NVRHI_RTXMU_GIT_TAG "([^"]+)"/, 'NVRHI_RTXMU_GIT_TAG');
    return { name: 'NVIDIA RTXMU', version: tag, license: 'MIT', use: 'statically linked in threedog_native.node (acceleration structure memory)', texts: [lit(nativeRoot, 'RTXMU', tag)] };
  },
  ({ nativeRoot }) => {
    const tag = field(read(join(nativeRoot, 'thirdparty/nvrhi/CMakeLists.txt')), /set\(NVRHI_DIRECTX_HEADERS_GIT_TAG "([^"]+)"/, 'NVRHI_DIRECTX_HEADERS_GIT_TAG');
    return { name: 'Microsoft DirectX-Headers', version: tag, license: 'MIT', use: 'statically linked in threedog_native.node', texts: [lit(nativeRoot, 'DirectX-Headers', tag)] };
  },
  // node-web-audio-api ships one prebuilt .node per platform with a whole Rust dependency tree linked in (npm package licence = BSD-3 only covers the binding).
  // That tree includes MPL-2.0 code (symphonia): MPL requires the licence text and the source location to travel with the binary.
  // The list is generated, see tools/audio-licenses/README.md; the file is named by the exact npm version, so an upgrade without regenerating fails here.
  ({ nativeRoot, npmDir }) => {
    const dir = npmDir('node-web-audio-api');
    if (!dir) return null;
    const version = JSON.parse(read(join(dir, 'package.json'))).version;
    return {
      name: 'node-web-audio-api Rust dependencies', version, license: 'MIT, Apache-2.0, MPL-2.0 (symphonia: source https://github.com/pdeljanov/Symphonia), BSD-3-Clause, ISC, CC0-1.0, Unicode-3.0',
      use: 'statically linked in node-web-audio-api.<platform>.node (WebAudio for native audio); also the Ircam LISTEN HRTF data, see text',
      texts: [{ label: 'rust-dependencies.txt', path: join(nativeRoot, 'thirdparty/licenses', `node-web-audio-api-${version}`, 'LICENSE') }],
    };
  },
  ({ nativeRoot }) => {
    const d = join(nativeRoot, 'build/dxc');
    return {
      name: 'Microsoft DirectX Shader Compiler', version: field(read(join(d, 'Microsoft.Direct3D.DXC.nuspec')), /<version>([^<]+)</, 'DXC nuspec version'),
      license: 'Microsoft redistribution terms; LLVM Apache-2.0 with LLVM exceptions', use: 'dxcompiler.dll, dxil.dll',
      texts: ['LICENSE-MS.txt', 'LICENSE-LLVM.txt', 'LICENCE-MIT.txt'].map(f => ({ label: f, path: join(d, f) })),
    };
  },
  ({ nativeRoot }) => {
    const d = join(nativeRoot, 'build/webview2');
    return {
      name: 'Microsoft WebView2 loader', version: field(read(join(d, 'Microsoft.Web.WebView2.nuspec')), /<version>([^<]+)</, 'WebView2 nuspec version'),
      license: 'Microsoft redistribution terms', use: 'WebView2Loader.dll (the player needs the Evergreen WebView2 Runtime, included in Windows 11)',
      texts: ['LICENSE.txt', 'NOTICE.txt'].map(f => ({ label: f, path: join(d, f) })),
    };
  },
  ({ nativeRoot, hasDllPrefix }) => {
    if (hasDllPrefix && !hasDllPrefix('sl.')) return null;
    const f = read(join(nativeRoot, 'tools/fetch-nvidia.mjs'));
    const m = f.match(/MAJOR = (\d+), MINOR = (\d+), PATCH = (\d+)/);
    if (!m) throw new Error('cannot read the Streamline version from tools/fetch-nvidia.mjs');
    const v = m.slice(1).join('.');
    const bin = join(nativeRoot, 'thirdparty/nvidia/streamline');
    return {
      name: 'NVIDIA Streamline', version: v, license: 'MIT (Reflex part: NVIDIA Reflex licence)', use: 'sl.*.dll (DLSS / frame generation / Reflex interface)',
      texts: [{ label: 'license.txt', path: join(bin, 'license.txt') }, { label: 'reflex.license.txt', path: join(bin, 'bin/x64/reflex.license.txt') }],
    };
  },
  // Closed-source runtimes: redistributable only under the NVIDIA RTX SDKs LICENSE, which forces the downstream terms (see EULA template).
  ({ nativeRoot, hasDllPrefix }) => {
    if (hasDllPrefix && !hasDllPrefix('nvngx_')) return null;
    return {
      name: 'NVIDIA DLSS and DLSS Frame Generation runtimes', version: 'as shipped with the Streamline SDK above', license: 'NVIDIA RTX SDKs LICENSE (v. March 14, 2024) + RTX supplement; proprietary',
      use: 'nvngx_dlss.dll, nvngx_dlssg.dll (redistribution needs an EULA with NVIDIA terms: licenses/EULA-NVIDIA-terms-template.txt)',
      texts: [{ label: 'nvngx_dlss.license.txt', path: join(nativeRoot, 'thirdparty/nvidia/streamline/bin/x64/nvngx_dlss.license.txt') }],
    };
  },
];

// Collect the full set; throws one Error listing every problem (missing file, version without vendored text, package without a licence file).
export function collectLicenses({ files, nativeRoot, shippedDlls = null }) {
  const dirs = new Map();
  for (const f of files) { const d = npmPackageDir(f); if (d) dirs.set(JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')).name, d); }
  const dllSet = shippedDlls ? new Set([...shippedDlls].map(s => String(s).toLowerCase())) : null;
  const ctx = {
    nativeRoot,
    repoRoot: resolve(nativeRoot, '../..'),
    files,
    npmDir: name => dirs.get(name) ?? null,
    hasDll: dllSet ? name => dllSet.has(name.toLowerCase()) : null,
    hasDllPrefix: dllSet ? prefix => [...dllSet].some(d => d.startsWith(prefix.toLowerCase())) : null,
  };
  const problems = [], comps = [];
  for (const make of STATIC) {
    try {
      const c = make(ctx);
      if (!c) continue;
      for (const t of c.texts) {
        if (t.path) { if (existsSync(t.path)) t.text = read(t.path); else problems.push(`${c.name} ${c.version}: licence text missing: ${t.path}`); }
      }
      c.texts = c.texts.filter(t => t.text);
      comps.push(c);
    } catch (e) { problems.push(`static component: ${e.message}`); }
  }
  for (const c of npmComponents(files)) {
    if (!c.texts.length) problems.push(`npm package ${c.name}@${c.version} (${c.license}) has no LICENSE/NOTICE file`);
    comps.push(c);
  }
  if (problems.length) throw new Error(`licence check failed:\n  - ${problems.join('\n  - ')}`);
  return comps;
}

const slug = s => s.replace(/[^\w.@-]+/g, '_');

// licenses/<component>@<version>/<file> plus THIRD-PARTY-LICENSES.txt; `write(relPath, text)` is the caller's file writer.
export function renderLicenses(components, write) {
  const rule = '='.repeat(100);
  const out = ['THIRD-PARTY LICENSES', '',
    'This game contains the components below. Generated when the game was packed from the files that are actually in this folder;',
    'the same texts are also stored one file each under licenses/<component>@<version>/.', '',
    'Components', '----------'];
  for (const c of components) out.push(`- ${c.name} ${c.version}  [${c.license}]  ${c.use}`);
  for (const c of components) {
    out.push('', rule, `${c.name} ${c.version}`, `License: ${c.license}`, `Used for: ${c.use}`, rule);
    for (const t of c.texts) {
      out.push('', `--- ${t.label} ---`, '', t.text.trimEnd());
      write(`licenses/${slug(c.name)}@${slug(String(c.version))}/${slug(t.label)}`, t.text);
    }
  }
  write('THIRD-PARTY-LICENSES.txt', out.join('\n') + '\n');
}
