// The licence check must catch a missing licence, otherwise it guards nothing: (1) an npm package without a LICENSE file,
// (2) a component whose vendored text (thirdparty/licenses/*) is gone, e.g. after a version bump. Then the real set must pass.
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { collectLicenses } from '../tools/licenses.mjs';

const nativeRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const fail = m => { console.error(`✗ ${m}`); process.exit(1); };
const throwsWith = (fn, needle) => { try { fn(); } catch (e) { return e.message.includes(needle); } return false; };

// real set passes (no npm files: that part is covered by pack --check-licenses on a real game)
collectLicenses({ files: [], nativeRoot });

// (1) package without licence file
const tmp = mkdtempSync(join(tmpdir(), 'lic-'));
try {
  const pkg = join(tmp, 'node_modules/nolicense-pkg');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'nolicense-pkg', version: '1.2.3', license: 'MIT' }));
  writeFileSync(join(pkg, 'index.js'), '');
  if (!throwsWith(() => collectLicenses({ files: [join(pkg, 'index.js')], nativeRoot }), 'nolicense-pkg@1.2.3')) fail('package without LICENSE file was not reported');
  writeFileSync(join(pkg, 'LICENSE'), 'MIT text');
  collectLicenses({ files: [join(pkg, 'index.js')], nativeRoot });   // with the file it passes
} finally { rmSync(tmp, { recursive: true, force: true }); }

// (3) node-web-audio-api in the pack needs its Rust dependency list (symphonia is MPL-2.0); without the pack containing it the entry is not asked for
const awa = join(nativeRoot, 'node_modules/node-web-audio-api/index.js');
const awaVersion = JSON.parse(readFileSync(join(nativeRoot, 'node_modules/node-web-audio-api/package.json'), 'utf8')).version;
const rust = join(nativeRoot, `thirdparty/licenses/node-web-audio-api-${awaVersion}/LICENSE`), rustHidden = rust + '.hidden';
const withAwa = collectLicenses({ files: [awa], nativeRoot }).find(c => c.name === 'node-web-audio-api Rust dependencies');
if (!withAwa?.texts[0]?.text.includes('Mozilla Public License Version 2.0') || !withAwa.texts[0].text.includes('github.com/pdeljanov/Symphonia')) fail('Rust list lacks the MPL-2.0 text or the symphonia source address');
if (collectLicenses({ files: [], nativeRoot }).some(c => c.name.startsWith('node-web-audio-api'))) fail('Rust list asked for although node-web-audio-api is not in the pack');
renameSync(rust, rustHidden);
try { if (!throwsWith(() => collectLicenses({ files: [awa], nativeRoot }), 'node-web-audio-api')) fail('missing Rust licence list was not reported'); }
finally { renameSync(rustHidden, rust); }

// (2) vendored text removed (restored in finally)
const file = join(nativeRoot, 'thirdparty/licenses/FidelityFX-SDK-v1.1.4/LICENSE'), hidden = file + '.hidden';
if (!existsSync(file)) fail('expected vendored FidelityFX licence is missing');
renameSync(file, hidden);
try { if (!throwsWith(() => collectLicenses({ files: [], nativeRoot }), 'FidelityFX')) fail('missing AMD licence text was not reported'); }
finally { renameSync(hidden, file); }

console.log('✓ licence check catches missing npm licence, missing vendored text and a missing Rust licence list');
