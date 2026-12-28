// Native integration of an optional offline model authoring tool. No external assets, no game session.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findScultaBin, runBuildSculta, isValidGlbFile } from '../packages/tools/assets-build-sculta.mjs';
import { THREE as T, createEngine, runFrames } from '../packages/native/src/core.js';

if (!findScultaBin()) { console.log('SKIP optional offline modeling tool unavailable'); process.exit(0); }
const root = mkdtempSync(join(tmpdir(), 'r13-model-'));
const input = join(root,'art/sculta/plate.sculta'), model = join(root,'art/models/plate.glb');
const out = resolve(import.meta.dirname, '../packages/native/out/R13');
mkdirSync(out,{recursive:true});
const bake = resolve(import.meta.dirname,'../packages/native/bin/bake.mjs');
const size = o => new T.Box3().setFromObject(o).getSize(new T.Vector3());
const shape = width => 'plate = box('+width+', 1.4, 0.3) | cut(cyl(0.3, 1))';
const build = async source => {
  writeFileSync(input,source);
  assert.equal(await runBuildSculta(root),0);
  assert(isValidGlbFile(model));
};
const e=createEngine({headless:true,width:480,height:270,warp:true,saveDir:root,assets:{root},
  renderProfile:'unlit-flat',quality:{preset:'low',rt:false,ddgi:false,upscaler:'off',log:false}});
try {
  mkdirSync(join(root,'assets')); // extra unrelated assets must not hide art/models
  mkdirSync(join(root,'art/sculta'),{recursive:true});
  await build(shape(2));
  const before = statSync(model).mtimeMs;
  assert.equal(await runBuildSculta(root),0);
  assert.equal(before,statSync(model).mtimeMs);
  const r=spawnSync(process.execPath,[bake,root],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/1\/1 model/);
  await e.start();
  const plate=await e.assets.model('art/models/plate.glb');
  await e.assets.settle();
  assert.equal(Object.values(e.assets.describe())[0].state,'baked');
  const first=size(plate);
  e.scene.background=new T.Color(0x182838);e.scene.add(plate);
  e.camera.position.set(2,2,5);e.camera.lookAt(0,0,0);
  e.scene.add(new T.HemisphereLight(0xf0f6ff,0x556064,1.5));
  const light=new T.DirectionalLight(0xffffff,2.2);light.position.set(2,5,3);e.scene.add(light);
  await runFrames(e,2);
  e.writePng(join(out,'model-a.png'));
  await build(shape(3));
  assert.equal(await e.assets.reload(model),true);
  await e.assets.settle();
  const second=size(plate);
  assert.ok(Math.abs(second.x/first.x-1.5)<0.01);
  await runFrames(e,2);e.writePng(join(out,'model-b.png'));
  const valid=readFileSync(model);
  writeFileSync(input,'not_an_expression(');
  assert.equal(await runBuildSculta(root),1);
  assert(valid.equals(readFileSync(model)));
  e.assets.release(plate);
  assert.equal(e.assets.tasks().length,0);
  console.log('PASS offline solid, skip, bake, import, same object reload, failed export preserved',first.toArray(),second.toArray());
} finally { await e.dispose(); rmSync(root,{recursive:true,force:true}); }
