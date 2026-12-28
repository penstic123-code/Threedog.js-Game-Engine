import assert from "node:assert/strict";
import {createEngine,THREE,runFrames} from 'threedog-native/core';
import {managedScene,settleDaylight} from '../src/picturePolicy.js';
const {sky}=await import('@threedog/kits/open-world');

const e=createEngine({headless:true,warp:!process.argv.includes("--hardware"),argv:[],width:224,height:126,near:.12,far:1100,fov:62,[managedScene]:true,quality:{preset:'high',rt:false,ddgi:false,upscaler:'off',log:false},renderProfile:{ao:true,fog:{near:170,far:840}}});
const {scene,camera,gfx}=e;
try{
scene.add(gfx.mesh(new THREE.BoxGeometry(),{color:0xffffff}));
gfx.terms.overrideDiffuseResponse({bands:3,shade:0x6f9ca6,strength:.24},{root:scene});
e.use(sky({time:'16:00'}));
settleDaylight(e);
camera.position.set(-2,80,117);camera.lookAt(0,15,-35);camera.updateMatrixWorld();
await e.start();
for(const hour of [16,17.5,17.51,17.52,18.5,20]){
 gfx.sky.fixedTime=hour/24;e.quality.resetExposure();
 await runFrames(e,1);assert.ok(scene.fog.color.equals(gfx.uniforms.uSkyHorizon.value));
 console.log(hour,gfx.lights.sun.color.getHexString(),gfx.lights.sun.intensity,scene.fog?.color.getHexString(),gfx.uniforms.uSkyHorizon.value.getHexString(),scene.environment?.name);

}
scene.fog.color.set(0xff00cc);gfx.sky.fixedTime=.4;await runFrames(e,3);
assert.equal(scene.fog.color.getHex(),0xff00cc);
scene.fog=new THREE.Fog(0,10,20);gfx.sky.fixedTime=.7;await runFrames(e,3);
assert.equal(scene.fog.color.getHex(),0);
console.log('PASS follow and takeover');
}finally{await e.dispose()}
