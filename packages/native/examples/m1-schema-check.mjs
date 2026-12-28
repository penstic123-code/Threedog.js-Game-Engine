// Real Native assembly. Only public CLI prerequisites and constructor options.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE as T } from 'threedog-native/core';
const cli = fileURLToPath(new URL('../bin/threedog-native.mjs', import.meta.url));
const { metadata:{ modules } } = await import('threedog/metadata');
const ids = process.argv.length > 2 ? process.argv.slice(2) :
  ['triggers','weather','level','inventory','interactions','pickups','dialogue','grids','content','hud','quests','flow','characters'];
const errors = [];
for (const id of ids) {
  const recipe = JSON.parse(execFileSync(process.execPath,[cli,'--schema','modules.'+id]));
  const e = createEngine({ headless:true, width:128, height:96, renderProfile:'unlit-flat',
    quality:{rt:false,ddgi:false,upscaler:'off',log:false}, ...recipe.options });
  const floor = new T.Mesh(new T.BoxGeometry(4,0.2,4),new T.MeshBasicMaterial());
  floor.name = 'walk_floor';
  const inputs = { weather:{ types:{ clear:{}, rain:{ rain:1 } }, start:'clear' }, interactions:{ pick:'nearest' }, level:{ scene:new T.Group().add(floor) } };
  try {
    for (const key of [...recipe.prerequisites,id]) {
      const {from,call} = modules[key];
      e.use((await import(from))[call](inputs[key]));
    }
    await e.start();
    await runFrames(e,2);
    if (id === 'inventory') assert.ok(e.inventory.of());
    if (id === 'level') {
      assert.ok(e.level.root);
      const next = new T.Group().add(floor.clone());
      await e.level.load(next);
      assert.equal(e.level.root, next);
    }
    if (id === 'flow') {
      let ran = false;
      await e.flow.transition(()=>{ran=true},{fade:0,music:false});
      assert.ok(ran);
    }
    if (id === 'quests') assert.ok(!e.ops);
    console.log('PASS',id,JSON.stringify(recipe.options));
  } catch (err) { console.error('FAIL',id,err.stack); errors.push(err); }
  finally { await e.dispose(); floor.geometry.dispose(); floor.material.dispose(); }
}
if (errors.length) throw new AggregateError(errors);
