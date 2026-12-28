// From packages/native: node tools/ptcheck/bedroom.mjs <blender.exe> [samples]
// Compare the resulting linear RGB with a bin/shot.mjs bedroom --reference PFM:
// node tools/ptcheck/bedroom.mjs --compare out/verify-ref4k.pfm
import fs from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
const dest = resolve('out/cycles-bedroom');
const [action, arg] = process.argv.slice(2);
if (action === '--compare') {
  const raw = fs.readFileSync(dest + '/cycles.rgb');
  const pfm = fs.readFileSync(arg);
  const header = /^PF\n640 360\n-1(?:\.0+)?\n/.exec(pfm.toString('ascii',0,24));
  if (!header || raw.length !== 640*360*12 || pfm.length !== raw.length + header[0].length) throw Error('Need 640x360 linear RGB and little-endian PFM');
  function mean(x,y,w,h) {
    const sums = [0,0];
    for(let j=y;j<y+h;j++) for(let i=x;i<x+w;i++) {
      const offsets = [(j*640+i)*12,header[0].length+((359-j)*640+i)*12];
      [raw,pfm].forEach((b,k)=> {
        const o=offsets[k];
        sums[k] += .2126*b.readFloatLE(o)+.7152*b.readFloatLE(o+4)+.0722*b.readFloatLE(o+8);
      });
    }
    return sums.map(v=>v/(w*h));
  }
  console.log('region, Cycles Y, native PT Y');
  for(const [label,r] of Object.entries({frame:[0,0,640,360],wall:[360,79,30,60],desk:[146,277,5,4],floor:[146,284,5,4],chair:[203,268,6,5],wood:[174,279,6,5],bed:[242,310,6,4],rug:[222,310,6,4],sun:[319,238,15,6]})) console.log(label,...mean(...r).map(v=>v.toFixed(5)));
} else {
  await import('../../src/register.js');
  if (!process.env.THREEDOG_BEDROOM) throw Error('This GLB comparison requires THREEDOG_BEDROOM. For the built-in room run examples/ddgi-response-check.mjs.');
  const {build}=await import('../../scene/bedroom.js');
  const {scene:s,camera:c}=build(), l=s.children.find(o=>o.isDirectionalLight);
  const {DataUtils}=await import('three/webgpu');
  const sky=Array.from(s.background.image.data.slice(0,3),v=>DataUtils.fromHalfFloat(v));
  const cfg={file:resolve(process.env.THREEDOG_BEDROOM),pos:c.position.toArray(),quat:c.quaternion.toArray(),fov:c.fov,dir:l.position.clone().sub(l.target.position).normalize().toArray(),sun:l.color.toArray(),power:l.intensity,angle:s.userData.sunAngularSize,sky};
  fs.mkdirSync(dest,{recursive:true});
  fs.writeFileSync(dest+'/room.json',JSON.stringify(cfg));
  execFileSync(action||'blender',['-b','--factory-startup','--python-exit-code','1','-P',resolve(import.meta.dirname,'bedroom_cycles.py'),'--',dest+'/room.json',arg||'1024'],{stdio:'inherit'});
}
