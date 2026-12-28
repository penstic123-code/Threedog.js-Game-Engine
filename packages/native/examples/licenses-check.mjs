// The licence check must catch a missing licence, otherwise it guards nothing: (1) an npm package without a LICENSE file,
// (2) a component whose vendored text (thirdparty/licenses/*) is gone, e.g. after a version bump. Then the real set must pass.
import fs, { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { collectLicenses, renderLicenses } from '../tools/licenses.mjs';

const nativeRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const fail = m => { throw new Error(`✗ ${m}`); };
const throwsWith = (fn, needle) => { try { fn(); } catch (e) { return e.message.includes(needle); } return false; };

// Simulate the missing file only in this check process. Moving the actual licence
// races other builds and can overwrite a .hidden file or leave the checkout broken.
function checkMissing(file, files) {
  const exists = fs.existsSync;
  if (!exists(file)) fail(`expected licence is missing: ${file}`);
  try {
    fs.existsSync = path => path !== file && exists(path);
    syncBuiltinESMExports();
    if (!throwsWith(() => collectLicenses({ files, nativeRoot }), `licence text missing: ${file}`)) fail(`missing licence was not reported: ${file}`);
  } finally {
    fs.existsSync = exists;
    syncBuiltinESMExports();
  }
}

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
  const other = join(tmp, 'nested/node_modules/nolicense-pkg');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'package.json'), JSON.stringify({ name: 'nolicense-pkg', version: '2.0.0', license: 'MIT' }));
  writeFileSync(join(other, 'LICENSE'), 'new MIT text');
  writeFileSync(join(other, 'index.js'), '');
  const outputs = new Map();
  const files = [pkg, other].map(dir => join(dir, 'index.js'));
  renderLicenses(collectLicenses({ files, nativeRoot }), (path, text) => outputs.set(path, text));
  if (outputs.get('licenses/nolicense-pkg@1.2.3/LICENSE') !== 'MIT text'
    || outputs.get('licenses/nolicense-pkg@2.0.0/LICENSE') !== 'new MIT text') fail('different versions must keep separate licences');
} finally { rmSync(tmp, { recursive: true, force: true }); }

// (3) node-web-audio-api in the pack needs its Rust dependency list (symphonia is MPL-2.0); without the pack containing it the entry is not asked for
const awa = join(nativeRoot, 'node_modules/node-web-audio-api/index.js');
const awaVersion = JSON.parse(readFileSync(join(nativeRoot, 'node_modules/node-web-audio-api/package.json'), 'utf8')).version;
const rust = join(nativeRoot, `thirdparty/licenses/node-web-audio-api-${awaVersion}/LICENSE`);
const withAwa = collectLicenses({ files: [awa], nativeRoot }).find(c => c.name === 'node-web-audio-api Rust dependencies');
if (!withAwa?.texts[0]?.text.includes('Mozilla Public License Version 2.0') || !withAwa.texts[0].text.includes('github.com/pdeljanov/Symphonia')) fail('Rust list lacks the MPL-2.0 text or the symphonia source address');
if (collectLicenses({ files: [], nativeRoot }).some(c => c.name.startsWith('node-web-audio-api'))) fail('Rust list asked for although node-web-audio-api is not in the pack');
checkMissing(rust, [awa]);

// (2) missing vendored text
checkMissing(join(nativeRoot, 'thirdparty/licenses/FidelityFX-SDK-v1.1.4/LICENSE'), []);

console.log('✓ licence check catches missing npm licence, missing vendored text and a missing Rust licence list');
