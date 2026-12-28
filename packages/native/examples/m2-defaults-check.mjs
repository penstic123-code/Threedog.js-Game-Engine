import assert from 'node:assert/strict';
import { runGame, THREE as T } from 'threedog-native/core';
const choice = process.argv[2] || 'ao';
const modes = { ao:{ao:false}, fixed:{autoExposure:false}, partial:{renderProfile:{exposure:'fixed',ao:false}}, mixed:{ao:false}, fill:{autoExposure:false}, dark:{lights:false}, raw:{renderProfile:'unlit-flat'} };
const quality = { preset:'medium', rt:false, ddgi:false, upscaler:'off', log:false };
await runGame({width:320,height:180,quality,...modes[choice]}, e => {
  const {scene, camera, gfx, onFixed} = e;
  if (choice==='mixed') scene.add(new T.DirectionalLight(0xffcdad,3));
  if (choice==='fill') scene.add(new T.HemisphereLight(0xaaaaff,0x555555,1));
  const box=new T.Mesh(new T.BoxGeometry(), new (choice==='raw'?T.MeshBasicMaterial:T.MeshStandardMaterial)({color:0xe87b42}));
  scene.add(box); camera.position.set(2,1.4,3); camera.lookAt(0,0,0);
  let checked=false;
  const h=onFixed(()=>{
    h.remove();
    const p=e._renderProfile;
    const actual={sun:!!gfx.lights.sun.parent,env:!!scene.environment,exposure:p.exposure,tone:p.toneMapping,ao:p.ao};
    console.log(choice,actual);
    const off=['dark','raw'].includes(choice);
    assert.deepEqual(actual,{sun:!off && choice!=='mixed',env:!off && choice!=='fill',
      exposure:['fixed','partial','fill','raw'].includes(choice)?'fixed':'auto',
      tone:choice==='raw'?'none':'aces',ao:!['ao','partial','mixed','raw'].includes(choice)});
    checked=true;
  });
  process.once('exit',()=>assert.ok(checked,'frame assertion did not finish'));
});
