// Pure syntax tests. No project execution, packing or device initialization.
import assert from 'node:assert/strict';
import test from 'node:test';
import { scanModule } from '../tools/pack-scan.mjs';

function scan(source) {
  return scanModule(source, true, spec => spec === 'threedog-native/core' ? 'factory' : spec === 'threedog-native/host' ? 'host' : null);
}

for (const [name, source] of [
  ['runGame', "import { NAME as start } from 'threedog-native/core'; start({ state: true, gameplay: true });"],
  ['createEngine', "import { NAME as start } from 'threedog-native/core'; start({ state: true, streaming: true });"],
  ['createNativeHost', "import { NAME as init } from 'threedog-native/host'; init();"],
  ['createRequire', "import { NAME as makeRequire } from 'node:module'; const load = makeRequire(import.meta.url); load('./local.cjs');"],
]) {
  test(name + ' keeps its selected services and dependencies when imported by string', () => {
    const normal = scan(source.replace('NAME', name));
    const quoted = scan(source.replace('NAME', JSON.stringify(name)));
    if (name === 'createRequire') assert.ok(normal.edges.some(e => e.spec === './local.cjs' && e.kind === 'cjs'));
    else assert.ok(normal.selected.has(name === 'createNativeHost' ? 'nodeAudio' : 'state'));
    assert.deepEqual(quoted, normal);
  });
}

test('unrelated aliases never become Native factories', () => {
  assert.equal(scan("import { 'runGame' as start } from 'other'; start({ state: true });").selected.size, 0);
  assert.equal(scan("import { 'other' as runGame } from 'threedog-native/core'; runGame({ state: true });").selected.size, 0);
  assert.ok(scan("import * as core from 'threedog-native/core'; core.runGame({ state: true });").selected.has('state'));
});

test('preserve only requested raw sources, including computed paths and options', () => {
  const r=scan("a.model('a.glb'); a.model('b.glb',{raw:false}); a.model('c.glb',{raw:true}); a.model('d.glb',options);");
  assert.deepEqual([...r.rawModels],['c.glb','d.glb']);
  assert.deepEqual([...scan('e.assets.model(path,{raw:true})').rawModels],[null]);
});

test('pathtrace selects ray support even with the upscaler disabled', () => {
  const r=scan("import {runGame} from 'threedog-native/core'; runGame({quality:{rt:'pathtrace',upscaler:'off'}})");
  assert.equal(r.graphics.rt,true);
  assert.equal(r.graphics.dlss,false);
});
