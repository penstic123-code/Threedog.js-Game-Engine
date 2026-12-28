import assert from 'node:assert/strict';
import { water } from '../../engine/modules/water/Water.js';

export async function waterSun({ T, shot, report }) {
  const width=480, height=270;
  const camera=new T.PerspectiveCamera(46,width/height,.1,100);
  camera.position.set(0,2,5);
  camera.lookAt(0,0,0);
  camera.updateMatrixWorld();
  const scene=new T.Scene();
  const sky=new T.Color(0x537bad);
  const sun=new T.DirectionalLight(0xff8040,2.5);
  scene.add(sun,sun.target);
  const rows={}, surfaces=[];
  async function capture(name,side,{mode='managed',wave=0,frames=6,dark=false}={}) {
    scene.background=dark ? new T.Color(0) : sky;
    sun.position.set(side*.25,.4,-1);
    sun.intensity=dark?0:2.5;
    const options={antialias:false};
    let plain, custom;
    if(mode==='plain'){
      plain=new T.Mesh(new T.PlaneGeometry(16,16,128,128).rotateX(-Math.PI/2),
        new T.MeshPhysicalMaterial({color:0x383838,ior:1.333,roughness:.18,transparent:true,opacity:.85,depthWrite:false}));
      scene.add(plain);
    }
    try {
      const pixels=await shot('05-water-'+name,{scene,camera,options,frames,
        before(e) { if(!plain) e.use(water({sea:false,size:16,segments:128,ripples:false})); },
        after(e) {
          if(plain)return;
          const w=e.gfx.water;
          e.ground.addWater({position:[0,0,0],level:.1,halfWidth:8,halfDepth:8});
          w.uniforms.uWave.value=wave;
          w.material.color.set(0x383838);
          if(mode==='project') w.material=custom=new T.MeshBasicMaterial({color:0x25485f});
          surfaces.push(w.material.type);
        }});
      // Reflect the directional source about the horizontal plane and intersect the eye ray with y=0.
      const uv=new T.Vector3(side*1.25,0,0).project(camera);
      const x=Math.round((1+uv.x)*width/2), y=Math.round((1-uv.y)*height/2);
      function mean(cx,cy){
        const sum=[0,0,0];
        for(let j=cy-3;j<=cy+3;j++) for(let i=cx-3;i<=cx+3;i++) for(let c=0;c<3;c++)sum[c]+=pixels[4*(j*width+i)+c]/49;
        return sum.map(Math.round);
      }
      rows[name]={x,y,hit:mean(x,y),opposite:mean(width-x,y),grazing:mean(240,72)};
      return pixels;
    }finally{
      if(plain){plain.removeFromParent();plain.geometry.dispose();plain.material.dispose();}
      custom?.dispose();
    }
  }
  await capture('plain',1,{mode:'plain'});
  await capture('right',1);
  await capture('left',-1);
  const a=await capture('wave',1,{wave:1});
  const b=await capture('later',1,{wave:1,frames:28});
  await capture('dark',1,{dark:true});
  await capture('authored',1,{mode:'project'});
  await capture('restored',1);
  const moved=a.reduce((n,p,i)=>n+Number(Math.abs(p-b[i])>5),0);
  report('water-sun',{rows,surfaces,moved});
  for(const k of ['plain','right','left']){
    const {hit,opposite}=rows[k];
    assert.ok(hit[0]>opposite[0]+30 && hit[0]>hit[2]+8,'warm highlight follows reflected sun: '+k);
  }
  assert.ok(moved>100,'moving normal field');
  assert.ok(Math.max(...rows.dark.grazing)<3,'no phantom ambient source');
  assert.deepEqual(rows.authored.hit,rows.authored.opposite);
  assert.deepEqual(rows.restored,rows.right);
}
