import assert from 'node:assert/strict';
import { Vector2, Vector3 } from 'three/webgpu';
import { loft } from '../packages/engine/render/modeling.js';

const square = [[-1,-1],[1,-1],[1,1],[-1,1]];
const rows = points => [{z:-1,points},{z:1,points}];
const vec = (a,i) => new Vector3().fromBufferAttribute(a,i);
for (const axis of ['x','y','z']) for (const mirror of [1,-1]) {
  const points = square.map(([u,v]) => new Vector2(mirror*u,v));
  const g = loft([-1,1].map(t => ({[axis]:t,points})), {axis});
  const {position,normal,uv} = g.attributes;
  assert.equal(g.index.count,36);
  for (let i=0;i<36;i+=3) {
    const [a,b,c] = [0,1,2].map(j => vec(position,g.index.getX(i+j)));
    assert.ok(b.sub(a).cross(c.sub(a)).dot(a)>0);
  }
  for (const i of [0,5]) {
    assert.deepEqual(vec(normal,i),vec(normal,i+4));
    assert.equal(uv.getY(i),0);
    assert.equal(uv.getY(i+4),1);
  }
  for (let i=10;i<18;i++) {
    assert.equal(vec(normal,i)[axis],i<14?-1:1);
    assert.ok([0,1].includes(uv.getX(i)) && [0,1].includes(uv.getY(i)));
  }
}
const defaults = loft([{z:0,width:2,height:1},{z:2,width:1,height:1}]);
assert.equal(defaults.attributes.position.count,98);
assert.deepEqual(vec(defaults.attributes.position,0).toArray(),[1,0,0]);
assert.deepEqual([...loft(rows(square)).index.array.slice(0,6)],[0,1,5,1,6,5]);
for (const [axis,expected] of [['x',[0,4,5]],['y',[3,0,5]],['z',[3,3,0]]]) {
  const g = loft([0,1].map(t=>({x:2,y:3,z:5,[axis]:t,width:2,height:4})),{axis});
  assert.deepEqual(vec(g.attributes.position,0).toArray(),expected);
}

// A project keeps its profile formula and row offsets. No project-side index,
// winding, cap triangulation, normal or UV bookkeeping.
const data = [[0,0,0,1,.7],[.5,.2,0,1.2,.9],[2,.1,.3,.8,.6]];
const soft = x => Math.sign(x)*Math.abs(x)**.7;
let calls = 0;
const folded = loft(data.map(([y,x,z,w,d]) => ({y, points:(a,i) => {
  assert.equal(calls++%40,i);
  const r = 1+.04*Math.sin(7*a+y*17);
  return [x+w*soft(Math.cos(a))*r,z+d*soft(Math.sin(a))*r];
}})), {axis:'y',segments:40});
assert.equal(calls,120);
const {position,uv,normal} = folded.attributes;
assert.equal(position.count,203);
assert.equal(folded.type,'LoftGeometry');
assert.ok(uv.getX(41)>0 && uv.getX(41)<1);
assert.equal(uv.getY(41),0);
assert.ok(Math.abs(position.getX(41)-(.2+1.2*(1+.04*Math.sin(8.5))))<1e-6);
assert.equal(position.getY(41),.5);
assert.ok(Math.abs(position.getZ(82)-.3)<1e-6);
for (let i=0;i<position.count;i++) assert.ok(Math.abs(vec(normal,i).length()-1)<1e-6);

// Prior Z-only route for the same Y-axis shape needed manual sampling, a
// sign change and a final rotation. Compare every output position and normal.
const prior = loft(data.map(([y,x,z,w,d]) => ({z:y, points:Array.from({length:40},(_,i)=>{
  const a = 2*Math.PI*i/40;
  const r = 1+.04*Math.sin(7*a+y*17);
  return [x+w*soft(Math.cos(a))*r,-(z+d*soft(Math.sin(a))*r)];
})}))).rotateX(-Math.PI/2);
for (let i=0;i<position.count;i++) {
  assert.ok(vec(position,i).distanceTo(vec(prior.attributes.position,i))<1e-6);
  assert.ok(vec(normal,i).distanceTo(vec(prior.attributes.normal,i))<1e-6);
}

const concave = [[0,0],[3,0],[3,1],[1,1],[1,3],[0,3]];
const cap = loft(rows(concave));
let area = 0;
for (let i=36;i<48;i+=3) {
  const [a,b,c] = [0,1,2].map(j=>vec(cap.attributes.position,cap.index.getX(i+j)));
  area += b.sub(a).cross(c.sub(a)).length()/2;
}
assert.equal(area,5);
const mixed = loft([{z:0,points:square},{z:1,points:(_,i)=>new Vector2(...square[i])}],{segments:4,caps:false});
assert.equal(mixed.index.count,24);
const [first,end] = rows(square);
for (const [sections,options] of [
  [[end,first]],[[first,first]],[[first,{...end,points:[...square].reverse()}]],
  [[first,{...end,points:square.slice(1)}]], [[first,{...end,points:null}]],
  [rows([...square,square[0]])], [rows([[1,1],[2,2],[3,3]])],
  [rows(()=>[NaN,0])], [rows(()=>[1])], [rows(()=>[0,0])],
  [rows(square),{axis:'y'}], [rows(square),{axis:'bad'}], [rows(square),{segments:2}],
  [[first,{z:1,width:1,height:1}]], [[{z:0,width:-1,height:2},end]]
]) assert.throws(()=>loft(sections,options),/loft:/);
console.log('loft passed: mirrored XYZ, caps, seams, defaults, folded profiles, invalid inputs');
