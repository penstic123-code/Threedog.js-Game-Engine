import { createEngine, THREE as T, untilDisposed } from 'threedog-native/core';
import { pathToFileURL } from 'node:url';
const { house } = await import('./house.mjs');
import { meadow } from './meadow.mjs';
import { horizon } from './horizon.mjs';
const {water} = await import('@threedog/kits/open-world');

export function view(camera, shot, progress=0) {
  const z=2.7-10.7*progress, y=1.55-.34*T.MathUtils.smoothstep(progress,.84,1);
  const [eye,target,fov]={
    window:[[-2,1.55,2.4],[.18,1.38,-4.85],55],
    lounge:[[.36,1.62,-3.25],[-.34,1.06,1.45],64],
    garden:[[-10,3,-14],[0,1.87,-.65],37],
    lake:[[3,1.2,-13],[-4,1,-42],44],
    walk:[[0,y,z],[0,y-.26,z-9],55]
  }[shot];
  camera.position.set(...eye);
  camera.lookAt(...target);
  camera.fov=fov;
  camera.updateProjectionMatrix();
}

export async function startLake(options={}, setup, depth='scene') {
  const scene=new T.Scene(), camera=new T.PerspectiveCamera(55,16/9,.07,450);
  view(camera,'window');
  const sun=new T.DirectionalLight(0xffe0af,5.6);
  sun.position.set(-.53,.58,-.78).normalize();
  scene.environment=scene.background=horizon(T,sun.position);
  scene.fog=new T.FogExp2(0xbed6e5,.008);
  sun.position.multiplyScalar(36);
  sun.castShadow=true;
  sun.shadow.mapSize.set(2048,2048);
  Object.assign(sun.shadow.camera,{left:-19,right:19,top:19,bottom:-19,near:.5,far:72});
  sun.shadow.camera.updateProjectionMatrix();
  sun.shadow.normalBias=.019;
  scene.add(sun,sun.target);
  house(T,scene);
  const plants=meadow(T,scene);
  const e=createEngine({scene,camera,width:1600,height:900,renderProfile:'pbr-daylight',autoExposure:true,...options,
    quality:{...options.quality,rt:false}});
  async function dispose(){
    await e.dispose();
    const resources=new Set([scene.environment,sun.shadow]);
    scene.traverse(o=>{if(o.isMesh){
      resources.add(o.geometry);resources.add(o.material);resources.add(o.material.map);
    }});
    for(const r of resources)r?.dispose();
  }
  try{
    const wind=plants.before(e);
    e.use(water({level:-.8,size:400,segments:360,flat:false}));
    await e.start();
    const lake=e.gfx.water;
    lake.setShader({depthColor:{by:depth,...(depth==='scene'&&{maxDistance:3}),shallow:0x439a86,deep:0x063546}});
    lake.material.roughness=.14;
    lake.material.opacity=.96;
    lake.uniforms.uWave.value=.21;
    lake.uniforms.uWaveScale.value=2.1;
    const restore=setup?.(e,wind);
    return {e,dispose:async()=>{try{restore?.();}finally{await dispose();}}};
  }catch(err){await dispose();throw err;}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const {e,dispose}=await startLake();
  let time=0, previous;
  e.onFrame(dt=>{
    time=(time+dt)%28;
    const shot=['window','lounge','garden','lake','walk'][Math.min(4,Math.floor(time/5))];
    view(e.camera,shot,Math.max(0,(time-20)/8));
    if(shot!==previous)e.quality.resetHistory();
    previous=shot;
  });
  try{await untilDisposed(e);}finally{await dispose();}
}
