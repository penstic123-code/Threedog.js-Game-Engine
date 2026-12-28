#!/usr/bin/env node
// A ray that leaves the scene sees the sky by direction (src/sky.js, one owner for every ray effect and the path tracer).
// scene/skygradient.js is a white sphere under a directional sky and no lights; this draws it at tier high and with the path-traced reference, and compares
// patches of the sphere: top vs bottom (zenith bright, nadir dark), right (+X, red sky) vs left, and the front (+Z, green sky) vs the back-lit rim.
// A flat sky colour (the old ray uniform) gives top = bottom. Pass: both images match the projected Lambertian gradient, exceed 3 on the outer pair, red on the +X side, and the realtime ratios stay within 35 % of the reference's.
// Usage: node examples/sky-check.mjs
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const HERE = import.meta.dirname, sharp = createRequire(import.meta.url)('sharp');
const run = (out, ...flags) => {
  const r = spawnSync(process.execPath, [resolve(HERE, '../bin/shot.mjs'), 'skygradient', out, ...flags], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`shot failed: ${r.stderr || r.stdout}`);
  return { stdout: r.stdout || '', stderr: r.stderr || '' };
};
// patch mean in linear light (the PNG is sRGB)
const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
async function patches(file) {
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
  const at = (cx, cy) => { let s = [0, 0, 0], n = 0; for (let y = cy - 6; y <= cy + 6; y++) for (let x = cx - 6; x <= cx + 6; x++) { const i = (y * info.width + x) * info.channels; for (let c = 0; c < 3; c++) s[c] += lin(data[i + c]); n++; } return s.map(v => v / n); };
  const L = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const top = at(320, 105), bottom = at(320, 255), right = at(385, 180), left = at(255, 180);
  return { outer: L(at(320,90)) / L(at(320,270)), topBottom: L(top) / L(bottom), redRight: right[0] / right[1], redLeft: left[0] / left[1], front: at(320, 180) };
}
// An independent cosine integral of scene/skygradient.js over the actual sphere patches.
// The inner normals do not point straight up/down. A ratio >3 there rejects even an
// ideal diffuse sphere. Keep those samples and check a second, steeper pair as well.
function diffusePatch(row) {
  const smooth = x => (x<=0 ? 0 : x>=1 ? 1 : x*x*(3-2*x));
  const luma = (r,g,b) => .2126*r+.7152*g+.0722*b;
  const directions = Array.from({length:4096}, (_,i)=>{
    const y=(i+.5)/2048-1, r=Math.sqrt(1-y*y), x=r*Math.cos(i*2.39996323), z=r*Math.sin(i*2.39996323);
    const k=smooth((y+.6)/1.4);
    const L=(1-k)*luma(.02,.03,.06)+k*luma(2,1.7,1.2)+.5*(
      luma(1.5,.2,.1)*smooth((x-.3)/.7)+luma(.1,1.2,.2)*smooth((z-.4)/.6));
    return {x,y,z,L};
  });
  let sum=0;
  const scale=Math.tan(Math.PI/9)/180;
  for (let v=row-6;v<=row+6;v++) for(let u=314;u<=326;u++) {
    const dx=(u+.5-320)*scale, dy=(180-v-.5)*scale, a=dx*dx+dy*dy;
    const t=(5-Math.sqrt(1-24*a))/(1+a);
    for(const {x,y,z,L} of directions) sum+=L*Math.max(0,t*dx*x+t*dy*y+(5-t)*z);
  }
  return sum;
}
const expected=diffusePatch(105)/diffusePatch(255);
console.log('inner projected Lambertian ratio',expected);
const EXPOSURE = '0.12';   // AgX and the dielectric specular lobe can shift display ratios.
async function check(dir) {
  const rt = join(dir, 'rt.png'), ref = join(dir, 'ref.png');
  const rtRun = run(rt, '--quality', 'high', '--rt-quality', '--skip-unsupported', '--frames', '60', '--exposure', EXPOSURE);
  const skipLine = rtRun.stdout.split(/\r?\n/).find(l => l.startsWith('skip:'));
  if (skipLine) { console.log(skipLine); return 0; }
  if (!existsSync(rt)) throw new Error('missing realtime screenshot rt.png');
  run(ref, '--reference', '256', '--exposure', EXPOSURE);
  if (!existsSync(ref)) throw new Error('missing reference screenshot ref.png');
  const a = await patches(rt), b = await patches(ref);
  console.log('realtime  ', JSON.stringify(a));
  console.log('reference ', JSON.stringify(b));
  const fails = [];
  for (const [n, p] of [['realtime', a], ['reference', b]]) {
    if (!(Math.abs(p.topBottom/expected-1)<.08)) fails.push(n + ': inner gradient disagrees with independent sphere integral');
    if (!(p.outer>3)) fails.push(n + ': outer gradient too flat');
    if (!(p.redRight > p.redLeft * 1.1)) fails.push(`${n}: +X side not redder than -X (${p.redRight.toFixed(2)} vs ${p.redLeft.toFixed(2)})`);
  }
  if (Math.abs(a.topBottom / b.topBottom - 1) > 0.35) fails.push(`top/bottom: realtime ${a.topBottom.toFixed(2)} vs reference ${b.topBottom.toFixed(2)}`);
  console.log(fails.length ? `FAIL\n${fails.join('\n')}` : 'sky-check: ok');
  return fails.length ? 1 : 0;
}
const dir = mkdtempSync(join(tmpdir(), 'sky-check-'));
try { process.exitCode = await check(dir); }
finally { rmSync(dir, { recursive: true, force: true }); }
