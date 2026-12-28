// No real build folder is touched. Exercise rollback at the boundary between the two directory renames.
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { releaseLayout, stageRelease } from '../tools/packOutput.mjs';

const dir = mkdtempSync(join(tmpdir(), '3dog-publish-'));
const game = join(dir, 'source');
const file = join(game, 'main.mjs');
const dest = join(game, 'dist', 'release');
const stage = (to = dest) => stageRelease(to, [file]);
const entry = path => join(path, 'app', 'entry.txt');
const prepare = (build, text) => {
  mkdirSync(dirname(entry(build.path)), { recursive: true });
  writeFileSync(entry(build.path), text);
  return build;
};
try {
  mkdirSync(game);
  writeFileSync(file, 'untouched');
  assert.throws(() => stage(parse(game).root), /Unsafe/);
  assert.throws(() => stage(game), /contains source/);
  assert.throws(() => stage(dir), /contains source/);
  mkdirSync(dest, { recursive: true });
  symlinkSync(dest, join(dir,'alias'), 'junction');
  assert.throws(() => stage(join(dir,'alias')), /plain directory/);
  const protect = join(dir, 'unrelated');
  mkdirSync(protect);
  writeFileSync(join(protect,'data.txt'), 'anything');
  assert.throws(() => stage(protect), /not an engine release/);
  assert.equal(readFileSync(join(protect,'data.txt'),'utf8'), 'anything');
  prepare(stage(), 'one').commit();
  const failed = stage();
  assert.throws(() => failed.commit(), /Incomplete/);
  assert.equal(readFileSync(entry(dest),'utf8'), 'one');
  const build = prepare(stage(), 'two');
  const move = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (from === build.path && to === dest) throw Error('locked after staging');
      return move(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => build.commit(), /locked after staging/);
  } finally { fs.renameSync = move; syncBuiltinESMExports(); }
  assert.equal(readFileSync(entry(dest),'utf8'), 'one');
  build.commit();
  assert.equal(readFileSync(entry(dest),'utf8'), 'two');
  assert(!existsSync(dirname(build.path)));
  writeFileSync(join(dest,'custom.txt'), 'mine');
  const third = prepare(stage(), 'three');
  third.commit();
  assert.equal(readFileSync(join(dirname(third.path), 'previous', 'custom.txt'), 'utf8'), 'mine');
  assert.equal(readFileSync(file, 'utf8'), 'untouched');
  assert.equal(readFileSync(entry(dest),'utf8'), 'three');
  // Only cache entries next to the shipped addon may be discarded on repack.
  const runtime = join('app', 'runtime', 'packages', 'native', 'build');
  const publish = () => {
    const b = prepare(stageRelease(dest, [file], runtime), 'next');
    mkdirSync(join(b.path, runtime), { recursive: true });
    mkdirSync(join(b.path, 'app', 'project'), { recursive: true });
    writeFileSync(join(b.path, runtime, 'threedog_native.node'), 'fixture');
    b.commit();
    return join(dirname(b.path), 'previous');
  };
  publish();
  const cached = leaf => {
    const p = join(dest, leaf);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, 'mine');
  };
  cached(join(runtime, 'pso-cache', 'lib-1234567890abcdef.pipelib'));
  cached(join(runtime, 'shader-cache', 'a'.repeat(32) + '.dxil'));
  assert(!existsSync(publish()), 'generated caches alone do not force a backup');
  for (const leaf of [
    join('app', 'project', 'shader-cache', 'art.dat'),
    join('app', 'project', 'pso-cache', 'lib-1234567890abcdef.pipelib'),
    join(runtime, 'shader-cache', 'notes.txt'),
    join(runtime, 'pso-cache', 'experiments', '1.json'),
    join('crash.log', '1.json'),
  ]) {
    cached(leaf);
    const previous = publish();
    assert.equal(readFileSync(join(previous, leaf), 'utf8'), 'mine');
    assert.equal(readFileSync(entry(dest), 'utf8'), 'next');
  }
  // A legacy marker did not record the runtime. Keep a backup if its origin is uncertain.
  const marker = join(dest, '.threedog-release.json');
  const legacy = JSON.parse(readFileSync(marker, 'utf8'));
  delete legacy.build;
  writeFileSync(marker, JSON.stringify(legacy));
  const item = join(runtime, 'pso-cache', 'lib-1234567890abcdef.pipelib');
  cached(item);
  assert.equal(readFileSync(join(publish(), item), 'utf8'), 'mine');
  cached(item);
  assert(!existsSync(publish()), 'the next release identifies its own runtime again');
  assert.equal(releaseLayout([file, dest]).path(file), 'main.mjs');
  if (process.platform === 'win32') {
    const f = ['C:/root/engine.js','D:/source/main.js'];
    assert.equal(releaseLayout(f).path(f[1]), join('D','source','main.js'));
    const sdk = 'C:/vendor/sdk';
    const files = [join(sdk, 'runtime.js'), 'D:/source/game/main.mjs', 'D:/source/images/a.png'];
    const split = releaseLayout(files, sdk);
    assert.equal(split.path(files[0]), join('runtime','runtime.js'));
    assert.equal(split.path(files[1]), join('project','game','main.mjs'));
    assert.equal(split.path(files[2]), join('project','images','a.png'));
    assert.equal(releaseLayout([f[0], 'C:/game/main.js']).path(f[0]), join('root','engine.js'));
  }
  console.log('OK release staging, output guards, previous output, rollback and layout');
} finally { rmSync(dir, { recursive: true, force: true }); }
