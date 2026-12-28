import assert from 'node:assert/strict';
import { runGame, THREE as T } from 'threedog-native/core';
const authored = process.argv.includes('--authored');
const options = {width:160,height:120,quality:{upscaler:'off',rt:false,ddgi:false}};
await runGame(options, engine => {
  const {scene,camera,input,onFixed,onFrame,gfx} = engine;
  if (authored) scene.add(new T.DirectionalLight(), new T.AmbientLight());
  assert.ok(!engine.players && !engine.ops && !engine.saves);
  camera.position.set(2,1.6,4); camera.lookAt(0,0,0);
  scene.add(new T.Mesh(new T.BoxGeometry(),new T.MeshStandardMaterial({color:0xdd8844})));
  input.bind({brake:['KeyB']});
  let ticks = 0;
  const fixed=onFixed(()=>{console.log('running',!!gfx.lights.sun.parent,!!scene.environment);assert.equal(!!gfx.lights.sun.parent,!authored);assert.equal(!!scene.environment,!authored);ticks++;fixed.remove()});
  const frame=onFrame(()=>{frame.remove()});
  process.once('exit',()=>assert.equal(ticks,1));
});
