// Morph targets and skins use one output stream for raster passes and ray queries.
// JS publishes only the changed palettes/weights. Dispatch and AS ordering belong to SceneFrames.
import { native } from '../addon.js';
import { DEFORM_HLSL, rtMorphDeltas } from '../ray/blas.js';

export function frameDeformations(assets) {
  const jobs=new Map(), dependencies=new Map(), palettes=new Map(), dirty=new Set(), ids=[];
  const keep=id=>{ids.push(id);return id;};
  const upload=array=>{
    const id=keep(native.createBuffer(array.byteLength,'vertex'));
    native.writeBuffer(id,0,array);
    return id;
  };
  function link(o,job) {
    if(!dependencies.has(o)) dependencies.set(o,new Set());
    dependencies.get(o).add(job);
  }
  function add(o,base) {
    const g=o.geometry, skin=o.isSkinnedMesh ? o.skeleton:null, count=base.vertices;
    const {position:mp,normal:mn}=g.morphAttributes, targets=mp?.length || mn?.length || 0;
    if(!skin && !targets) return base;
    if(!base.rest || [mp,mn].some(a=>a && (a.length!==targets || a.some(t=>t.count!==count))) ||
        (targets && o.morphTargetInfluences?.length!==targets)) throw Error('Invalid native morph stream');
    const motion=!!(assets.mode===2 || assets.temporal?.mode || assets.temporal?.fg);
    const key=motion?'motionDeformer':'deformer';
    if(!assets[key]) {
      const shader=assets.keep(native.createShader('#define FRAME_VERTEX 1\n#define FRAME_PREVIOUS '+Number(motion)+'\n'+DEFORM_HLSL,'main','compute'));
      assets[key]=assets.keep(native.createComputePipeline(shader));
    }
    const slots=Array(10).fill(base.vertex);
    const out=keep(native.createStorageBuffer(count*48,false));
    native.writeBuffer(out,0,base.rest);
    slots[0]=keep(native.createBuffer(160,'uniform'));
    slots[6]=keep(native.createStorageView(out,true,0));
    const vertex=keep(native.createStorageView(out,false,0));
    let previous=0;
    if (motion) {
      const history=keep(native.createStorageBuffer(count*12,false));
      slots[7]=keep(native.createStorageView(history,true,0));
      previous=keep(native.createStorageView(history,false,0));
    }
    const x=Math.min(65535,Math.ceil(count/64)), u=new Uint32Array(40);
    u.set([count,1,skin?.bones.length??0,targets,0,Number(!!mp),Number(!!mn),x*64]);
    const job={o,skin,slots,vertex,previous,pipeline:assets[key],x,y:Math.ceil(count/(64*x)),u,f:new Float32Array(u.buffer),weights:new Float32Array(targets)};
    if(skin) {
      const {skinIndex:indices,skinWeight:weights}=g.attributes;
      if(!skin.bones.length || indices?.count!==count || weights?.count!==count ||
        indices.itemSize!==4 || weights.itemSize!==4) throw Error('Invalid native skin stream');
      for(const bone of skin.bones) {
        if(!assets.slots.has(bone)) throw Error('Native skin requires the skeleton in the scene');
        link(bone,job);
      }
      for(const [slot,attr,array] of [[3,indices,new Uint32Array(count*4)],[4,weights,new Float32Array(count*4)]]) {
        for(let i=0;i<count;++i) for(let k=0;k<4;++k) array[4*i+k]=attr.getComponent(i,k);
        slots[slot]=upload(array);
      }
      if(!palettes.has(skin)) palettes.set(skin,keep(native.createBuffer(64*skin.bones.length,'structured',64)));
      slots[5]=palettes.get(skin);
    }
    if(targets) {
      slots[8]=keep(native.createBuffer(4*targets,'structured',4));
      slots[9]=upload(rtMorphDeltas(mp,mn,count).array);
    }
    link(o,job);
    jobs.set(o,job);
    dirty.add(job);
    return {...base,vertex,dynamic:true,ids,blas:new Map()};
  }
  function publish(packet) {
    packet.push(dirty.size);
    if(!dirty.size) return;
    const uploaded=new Set();
    for(const {o,skin,slots,vertex,previous,pipeline,x,y,u,f,weights} of dirty) {
      if(skin) {
        if(!uploaded.has(skin)) {
          skin.update();
          native.writeBuffer(slots[5],0,skin.boneMatrices.subarray(0,skin.bones.length*16));
          uploaded.add(skin);
        }
        f.set(o.bindMatrix.elements,8);
        f.set(o.bindMatrixInverse.elements,24);
      }
      if(weights.length) {
        weights.set(o.morphTargetInfluences);
        f[4]=o.geometry.morphTargetsRelative?1:1-weights.reduce((a,b)=>a+b,0);
        native.writeBuffer(slots[8],0,weights);
      }
      native.writeBuffer(slots[0],0,u);
      packet.push(pipeline,vertex,x,y,previous,...slots);
    }
  }
  return {jobs,add,publish,changed(o){dependencies.get(o)?.forEach(job=>dirty.add(job));},
    commit(){dirty.clear();},dispose(){while(ids.length) native.release(ids.pop());}};
}
