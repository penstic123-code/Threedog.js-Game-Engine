import {THREE as T,createEngine,runFrames} from 'threedog-native/core';
import {managedScene,settleDaylight} from '../src/picturePolicy.js';
import assert from 'node:assert/strict';
const e=createEngine({headless:true,warp:true,width:384,height:216,argv:[],[managedScene]:true,renderProfile:{sun:{direction:[1,1,0],color:0xffffff},ambient:{sky:0xffffff,ground:0xffffff},exposure:'fixed'},quality:{rt:false,ddgi:false,upscaler:'off',log:false}});
for(let j=-1;j<=1;j++){
 const ball=new T.Mesh(new T.SphereGeometry(.78,48,32),new T.MeshStandardMaterial({metalness:j===1?0:1,roughness:j===0?.35:.09}));
 ball.position.x=1.8*j;e.scene.add(ball);
}
e.camera.position.set(0,.5,4);e.camera.lookAt(0,0,0);settleDaylight(e);
try{
 await e.start();await runFrames(e,18);
 const {data,width:w,height:h}=e._defaultEnv.panorama.image;
 const sample=(x,y)=>Array.from(data.slice((y*w+x)*4,(y*w+x)*4+3),v=>T.DataUtils.fromHalfFloat(v));
 const hot=sample(w/2,h*3/4),opp=sample(0,h*3/4);
 console.log(w,h,hot,opp);
 e.writePng(process.argv[2]??'out/white.png');
 assert.ok(hot[0]/hot[2]<1.3 && hot[0]/hot[2]>.8, 'white sun reflection is tinted twice');
 assert.ok(opp[2]>opp[0], 'retain blue sky away from sun');
}finally{await e.dispose()}
