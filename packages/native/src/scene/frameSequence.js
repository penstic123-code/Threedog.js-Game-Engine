// One publisher for native game frames and deterministic camera sequences.
// Only scene/resource changes cross this boundary. Draw order, matrices,
// visibility, instancing and pass execution live in scene_frame.cpp.
import * as T from 'three/webgpu';
import { RESERVED_LAYERS } from '../../../engine/render/layers.js';
import { RAY_EFFECTS } from '../quality/options.js';
import { native } from '../addon.js';
import { ignoresProbeCamera, lensScale, viewDistance } from '../../../engine/core/assets/assetLod.js';
import { displaySource, displayShader } from './frameDisplay.js';
import { probeSource, trace, update } from './frameProbes.js';
import { DDGI_GRID, DDGI_SPACINGS, DDGI_PROBES_PER_CASCADE,
  DDGI_TOTAL_PROBES, DDGI_RAYS_PER_PROBE, DDGI_DIST_TEXELS } from '../wheels/ddgiHlsl.js';
import { QUALITY_RATIOS } from '../upscale/UpscaleNode.js';
import { displayInputs, frameAttachments, makeScreen, surfaceView, temporalInputs } from './framePicture.js';
import { frameDeformations } from './frameDeform.js';
import { admitBakedLevel } from './detail.js';
import { wallFaces } from './visibleOpaque.js';
import { surfaceGraph, displayExpression } from './frameGraph.js';
import { frameSurface, surfaceSource } from './frameMaterial.js';
import { watchFrameInputs, observeGraph, surfaceMaps as maps } from './frameInputs.js';

function requireInput(ok, owner, feature) {
  if (!ok) throw new Error('Resident frame input ' + (owner?.name || owner?.type || 'scene') + ': ' + feature);
}

// Indexed by PassKind and face winding in scene_frame_data.h. Only create
// shaders here, never during drawing. The VS is shared between color variants.
const comparison=['never','always','less','less-equal','equal','greater-equal','greater','not-equal'];
function framePipelines(keep, game, topology='triangle-list', sourceCode=frameSurface, material=null, queue=null, targets=null) {
  const blend={
    color:{operation:'add',srcFactor:'src-alpha',dstFactor:'one-minus-src-alpha'},
    alpha:{operation:'add',srcFactor:'one',dstFactor:'one-minus-src-alpha'}
  };
  const passes=[];
  const vertexBuffers=[{ arrayStride:48, attributes:[
    {shaderLocation:0,offset:0,format:'float32x3'},
    {shaderLocation:1,offset:12,format:'float32x3'},
    {shaderLocation:2,offset:24,format:'float32x2'},
    {shaderLocation:3,offset:32,format:'float32x4'}
  ] }];
  const shader=(stage,shadow,mirror,masked,depthOnly=false)=>{
    const source='#define SHADOW '+Number(shadow)+'\n#define HOST '+Number(!!game)+
      '\n#define MIRROR '+Number(mirror)+'\n#define MASKED '+Number(masked)+'\n#define DEPTH_ONLY '+Number(depthOnly)+'\n'+sourceCode;
    return keep(native.createShader(source,stage==='vertex'?'vertex':'pixel',stage));
  };
  function add(vs,fs,formats,alpha=false) {
    const state=formats.length?material:null;
    const targets=formats.map((format,i)=>({format,writeMask:state?.colorWrite===false || (alpha && i>1)?0:15,blend:alpha && i<2?blend:undefined}));
    for(const cullMode of ['back','front','none']) {
      const desc={vs,fs,vertexBuffers,
        primitive:{topology,cullMode,frontFace:'ccw'},targets,
        depthFormat:'depth32float',depthCompare:state?.depthTest===false?'always':comparison[state?.depthFunc]??'less-equal',
        depthWrite:state?state.depthTest && state.depthWrite:!alpha};
      if (queue) {
        const index=passes.push(0)-1;
        queue.push(async()=>{
          const id=await game.renderer.backend._residentPipeline(desc,true);
          passes[index]=keep(id);
        });
      } else passes.push(keep(game?game.renderer.backend._residentPipeline(desc):native.createPipeline(desc)));
    }
  }
  const vs=shader('vertex',false,false,false);
  add(shader('vertex',true,false,false,true),undefined,[]);
  // Secondary passes do not bind main-view velocity or history.
  const auxiliary=targets?.motion?shader('vertex',false,true,false):vs;
  add(shader('vertex',true,false,true),shader('fragment',true,false,true),[]);
  for(const mirror of game?[false,true]:[false]) {
    const formats=!game?['rgba8unorm']:mirror?['rgba16float']:['rgba16float','rgba16float'];
    if(!mirror && targets) formats.push(...targets.formats);
    const masked=shader('fragment',false,mirror,true);
    const vertex=mirror?auxiliary:vs;
    add(vertex,shader('fragment',false,mirror,false),formats);
    add(vertex,masked,formats);
    add(vertex,masked,formats,true);
  }
  return passes;
}

function displayPipelines(keep,accumulate=false,source=displaySource,format='rgba8unorm') {
  const vs=keep(native.createShader(displaySource,'screenVertex','vertex'));
  const make=(entry,format)=>{
    const fs=keep(native.createShader(source,entry,'fragment'));
    return keep(native.createPipeline({vs,fs,vertexBuffers:[],primitive:{topology:'triangle-list',cullMode:'none'},
      targets:[{format,writeMask:15}]}));
  };
  const sampler={addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge',
    addressModeW:'clamp-to-edge',minFilter:'linear',magFilter:'linear',mipmapFilter:'nearest',maxAnisotropy:1};
  if(source!==displaySource) return make('outputColor',format);
  if(accumulate) return make('accumulate','rgba16float');
  return [make('meter','r32float'),make('outputColor','rgba8unorm'),make('antialias','bgra8unorm'),
    keep(native.createBuffer(96,'uniform')),keep(native.createSampler(sampler))];
}

// Reuse the ordered PostFX graph. Inline arithmetic until a texture sample
// needs an intermediate. One producer per RTT identity, in dependency order.
function displayGraph(a,view) {
  const chain=a.game.gfx.post._pipe;
  if(a.chain===chain && a.screen===view && a.postSampler===a.samplerGeneration) {
    for(const g of a.postGraphs) if(g.dynamic || g.dirty) {
      g.update(true);
      g.dirty=false;
    }
    return a.post;
  }
  const ids=[],graphs=[],steps=[],targets=new Map(),active=new Set(),undo=[],images=new Map();
  const keep=id=>{ids.push(id);return id;};
  const dispose=()=>{
    for(const off of undo) off();
    for(const g of graphs) g.dispose();
    for(const tex of images.keys()) {
      if(!a.images.has(tex) && !a.postImages?.has(tex) && a.owned.delete(tex)) a.game.renderer._textures._destroyTexture(tex);
    }
    release(ids);
  };
  const packet=[Number(!!(view.attachments&1)) | (view.extras.length<<2),...view.extras,0];
  try {
    if(chain?.input) {
      const output=chain.stages.find(s=>typeof s.e==='string')?.out;
      const guides=new Map();
      const channels={normal:view.guides.viewNormal,diffuse:view.guides.diffuse,metalRough:view.guides.metalRough,velocity:view.velocity};
      if(chain.guides.has('previous')) {
        channels.previous=keep(native.createTexture(view.dw,view.dh,'rgba16float',true,1,{external:true}));
        packet[0]|=2;
      }
      for(const [key,node] of chain.guides) guides.set(node.value,channels[key]);
      const display={
        texture(node) {
          const base=node.getBase(),tex=base.value;
          if(guides.has(tex)) return [guides.get(tex),a.display[4]];
          if(!base.isRTTNode) return a.image(tex,images);
          if(active.has(base)) throw Error('cyclic post texture');
          if(!targets.has(base)) {
            active.add(base);
            const scale=base.getResolutionScale();
            const w=Math.max(1,Math.floor((base.width??view.dw)*scale));
            const h=Math.max(1,Math.floor((base.height??view.dh)*scale));
            const id=keep(native.createTexture(w,h,'rgba16float',true,1,{external:true}));
            let encoded=false;
            if(output) base.node.traverse(n=>{if(n===output) encoded=true;});
            add(id,w,h,encoded?chain.hdrNode:base.node,encoded?base.node:null,!encoded);
            targets.set(base,id);
            active.delete(base);
          }
          return [targets.get(base),a.display[4]];
        }
      };
      function add(target,w,h,hdr,ldr,linear) {
        const g=displayExpression(a,display,hdr,ldr,output,chain.input);
        g.linear=linear;
        graphs.push(g);
        g.bind();
        observeGraph(g,()=>{g.dirty=true;},()=>{a.screen=null;},undo);
        g.update(true);
        const shader=displayShader(g,w,h);
        const id=displayPipelines(keep,false,shader,target?'rgba16float':'rgba8unorm');
        steps.push([target,id,g.handles.length,...g.handles]);
      }
      if(channels.previous) add(channels.previous,view.dw,view.dh,chain.input,null,true);
      if(chain.outputNode && !output) add(0,view.dw,view.dh,chain.outputNode,null,true);
      else if(chain.hdrNode!==chain.input || chain.outputNode!==output)
        add(0,view.dw,view.dh,chain.hdrNode,chain.outputNode,false);
    }
    packet[packet.length-1]=steps.length;
    for(const step of steps) packet.push(...step);
  } catch(error) {
    dispose();
    throw Error('Native post graph: '+error.message,{cause:error});
  }
  a.postImages=images;
  a.releasePost?.();
  a.releasePost=dispose;
  a.postGraphs=graphs;
  a.chain=chain;
  a.screen=view;
  a.postSampler=a.samplerGeneration;
  const picture=a.game.quality.picture;
  picture.pipeline={builds:(picture.pipeline?.builds??0)+1,sceneColor:a.game.quality.sceneColor?'custom':'default',
    projection:a.game.camera.isOrthographicCamera?'orthographic':'perspective',postBuffers:chain?.buffers??[],
    displayPasses:steps.length,previousColor:!!(packet[0]&2),surfaceGraphs:a.layouts.size};
  a.post=packet;
  return packet;
}

function probeProgram(keep) {
  const kernel=(body,entry)=>{
    const shader=keep(native.createShader(probeSource + body,entry,'compute'));
    return keep(native.createComputePipeline(shader));
  };
  const pair=(n,stride)=>{
    const buffer=keep(native.createStorageBuffer(n*stride,false));
    return [false,true].map(w=>keep(native.createStorageView(buffer,w,stride)));
  };
  const n=DDGI_TOTAL_PROBES;
  return [kernel(trace,'runTrace'),kernel(update,'runUpdate'),keep(native.createBuffer(11*16,'uniform')),
    ...DDGI_GRID,...DDGI_SPACINGS,DDGI_PROBES_PER_CASCADE,
    ...pair(n*8,16),...pair(n*DDGI_DIST_TEXELS,8),...pair(n,16),...pair(n,16),
    ...pair(DDGI_PROBES_PER_CASCADE*DDGI_RAYS_PER_PROBE,16)];
}

function pictureDescriptor(a) {
  const out=[...a.display];
  if(a.rays>0) {
    if(a.ddgi) a.probe??=probeProgram(a.keep);
    if(!a.table || a.capacity<a.rays) {
      const next=native.createBuffer(a.rays*128,'structured',128);
      if(a.table) native.release(a.table);
      a.table=next;
      a.capacity=a.rays;
    }
    out.push(a.table,a.mode,Number(a.ddgi));
    if(a.ddgi) out.push(...a.probe);
    if(a.mode===2) out.push(a.accumulate??=displayPipelines(a.keep,true));
  } else {
    if(a.mode) a.limit('no eligible opaque ray geometry');
    out.push(0);
  }
  out.push(a.mirrors.size);
  for (const m of a.mirrors.values()) {
    const omit=[];
    for (const o of m.exclude??[]) if(a.slots.has(o)) omit.push(a.slots.get(o));
    out.push(m.slot,Number(m.mask==null),m.mask??0,omit.length,...omit);
  }
  return out;
}

function sameStreams(g,entry) {
  const a=g.attributes, x=entry.streams;
  return x[0]===g.index && x[1]===a.position && x[2]===a.normal && x[3]===a.uv && x[4]===a.color && x[5]===a.uv1;
}

function geometryInputs(g, keep, game, prior=null) {
  const { position, normal, uv, color } = g.attributes;
  const n = position?.count, count = g.index?.count ?? n;
  requireInput(n && (!normal || normal.count===n) && (!uv || uv.count===n) && (!color || color.count===n) &&
    !g.isInstancedBufferGeometry && (game || !g.morphAttributes.position) && count>0,g,'expected triangle geometry');
  const vertices = new Float32Array(n*12);
  const p = new T.Vector3(), d = new T.Vector3(0,0,1), tex = new T.Vector2();
  const tint = new T.Vector3(1,1,1);
  const box = new T.Box3();
  for (let j=0;j<n;j++) {
    p.fromBufferAttribute(position,j).toArray(vertices,j*12);
    box.expandByPoint(p);
    if (normal) d.fromBufferAttribute(normal,j);
    d.toArray(vertices,j*12+3);
    if (uv) tex.fromBufferAttribute(uv,j).toArray(vertices,j*12+6);
    if (color) tint.fromBufferAttribute(color,j);
    tint.toArray(vertices,j*12+8);
    vertices[j*12+11] = color?.itemSize===4 ? color.getW(j) : 1;
  }
  const indices = new Uint32Array(count);
  for (let i=0;i<count;i++) indices[i] = g.index ? g.index.getX(i) : i;
  requireInput(indices.every(i=>i<n) && vertices.every(Number.isFinite),g,'invalid geometry');
  const vertex = prior?.vertex ?? keep(native.createBuffer(vertices.byteLength,'vertex'));
  const index = prior?.index ?? keep(native.createBuffer(indices.byteLength,'index'));
  native.writeBuffer(vertex,0,vertices);
  native.writeBuffer(index,0,indices);
  let secondary=0;
  if(game && g.attributes.uv1) {
    const second=g.attributes.uv1;
    requireInput(second.count===n && second.itemSize>=2,g,'invalid secondary UV stream');
    const values=new Float32Array(n*2);
    for(let i=0;i<n;i++) tex.fromBufferAttribute(second,i).toArray(values,2*i);
    secondary=prior?.secondary ?? keep(native.createBuffer(values.byteLength,'vertex'));
    native.writeBuffer(secondary,0,values);
  }
  return { vertex,index,secondary,count,vertices:n,rest:game && (g.attributes.skinIndex || g.morphAttributes.position || g.morphAttributes.normal) ? vertices:null,streams:[g.index,position,normal,uv,color,g.attributes.uv1],bounds:[...box.min,...box.max] };
}

function slot(out,o,first=0,end=o.count) {
  out.push(o.layers.mask>>>0,Number(o.visible),Number(!!(o.isInstancedMesh || o.isBatchedMesh)));
  if(o.isBatchedMesh) {
    const matrix=new T.Matrix4(),color=new T.Color();
    const size=out.length;
    out.push(0);
    for(const [i,info] of o._instanceInfo.entries()) if(info.active && info.visible) {
      out[size]++;
      o.getMatrixAt(i,matrix);
      if(o._colorsTexture) o.getColorAt(i,color);
      out.push(...matrix.elements,...color,1);
    }
    return;
  }
  if (!o.isInstancedMesh) return;
  const a = o.instanceMatrix, c = o.instanceColor;
  requireInput(o.count>=0 && o.count<=a.count && (!c || o.count<=c.count),o,'invalid instance count');
  out.push(end-first);
  for (let i=first;i<end;i++) {
    for (let j=0;j<16;j++) out.push(a.array[i*16+j]);
    if (c) out.push(c.getX(i),c.getY(i),c.getZ(i),1);
    else out.push(1,1,1,1);
  }
}

// Mirror the projection consumed by scene_frame_data.h. The standalone
// Three renderer may use reversed depth while this target uses normal Z.
function captureProjection(c, data, t) {
  const [ortho,x,y,n,f]=data;
  const p=new T.Matrix4().fromArray([1/x,0,0,0,0,1/y,0,0,0,0,(ortho?1:f)/(n-f),ortho?0:-1,
    data[14],data[15],(ortho?n:n*f)/(n-f),ortho?1:0]);
  const layers=new T.Layers();
  layers.mask=c.layers.mask;
  const matrixWorld=c.matrixWorld.clone();
  return {matrixWorld,matrixWorldInverse:matrixWorld.clone().invert(),layers,
    projectionMatrix:p,projectionMatrixInverse:p.clone().invert(),coordinateSystem:T.WebGPUCoordinateSystem,
    isPerspectiveCamera:!!c.isPerspectiveCamera,isOrthographicCamera:!!ortho,
    reversedDepth:false,width:t.w,height:t.h,viewport:[0,0,t.w,t.h],depthId:t.depth};
}

const identity = new T.Matrix3().elements;
export function validateFrameMaterial(m,o) {
  requireInput(m?.isMaterial && (m.isMeshBasicMaterial || m.isMeshBasicNodeMaterial ||
    m.isMeshStandardMaterial || m.isMeshStandardNodeMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial ||
    m.isLineBasicMaterial || m.isPointsMaterial || m.isSpriteMaterial) &&
    !m.alphaHash && !m.wireframe && [T.FrontSide,T.BackSide,T.DoubleSide].includes(m.side),
    o,'unsupported geometry, callback or standard material variant');
}

function materialGraph(o,m,assets) {
  if(!m.isNodeMaterial) return null;
  let byGeometry=assets.graphs.get(m);
  if(!byGeometry) assets.graphs.set(m,byGeometry=new Map());
  if(!byGeometry.has(o.geometry)) {
    const graph=surfaceGraph(assets,o,m);
    if(graph) {
      graph.source=surfaceSource(graph);
      graph.bind();
      assets.layouts.add(graph);
    }
    byGeometry.set(o.geometry,graph);
  }
  return byGeometry.get(o.geometry);
}

function topologyFor(o) {
  return o.isLine?(o.isLineSegments?'line-list':'line-strip'):o.isPoints?'point-list':'triangle-list';
}

// Both hot admission and ordinary scene publication use the exact live
// variants. A dry run owns no material, texture or persistent graph handles.
function variantFor(assets,topology,m,graph) {
  const customState=!m.depthTest || !m.colorWrite || m.depthFunc!==T.LessEqualDepth || m.depthWrite===m.transparent;
  if (!customState && topology==='triangle-list' && !graph) return null;
  const state=customState?[m.depthTest,m.depthFunc,m.depthWrite,m.colorWrite].join('/'):'';
  const key=assets.shaderKey+'|'+topology+'|'+state+'|'+(graph?.source??'');
  if (!assets.variants.has(key)) {
    const code=graph ? assets.defines+graph.source : assets.shader;
    const ids=[];
    try {
      const program=framePipelines(id=>{ids.push(id);return id;},assets.game,topology,code,customState?m:null,null,assets.targets);
      assets.variants.set(key,{ids,program,key});
    } catch(error) {release(ids); throw error;}
  }
  return assets.variants.get(key);
}

function writeCoverage(out,g,eligible) {
  const faces=eligible?wallFaces(g):null;
  out.push(faces?.length??0);
  if(!faces) return;
  const p=g.attributes.position;
  for(const face of faces) for(const j of face.vertices) out.push(p.getX(j),p.getY(j),p.getZ(j));
}

function surface(out,o,m,g,range,index,assets,batch=0) {
  const start = Math.max(range.start, g.drawRange.start);
  const end = Math.min(index.count,range.start+range.count,g.drawRange.start+g.drawRange.count);
  if (!m?.visible || start>=end) return;
  validateFrameMaterial(m,o);
  const topology=topologyFor(o);
  if(topology==='triangle-list') requireInput((end-start)%3===0,o,'incomplete triangle range');
  else if(o.isLineLoop || (o.isPoints && m.size!==1) || m.isLineDashedMaterial) assets.limit('line strips and single-pixel points only');
  const view=assets.game && surfaceView(assets,o,m,index,start,end-start);
  const graph=assets.game && !view[2] && view[6]>=0 ? materialGraph(o,m,assets) : null;
  if(graph?.attributes.size) index.customStreams=true;
  if(graph?.vertexNode && assets.temporal?.mode) assets.limit('custom clip coordinates do not supply previous-frame motion');
  if(view) out.push(...view);
  if (m.isMeshPhysicalMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial) assets.limit('material converted to standard surface');
  if (m.transparent && m.blending!==T.NormalBlending) assets.limit('transparent surfaces use normal alpha blending');
  if (m.stencilWrite || m.polygonOffset) assets.limit('custom stencil and polygon offset unavailable');
  out.push(index.vertex,index.index,end-start,start,Number(o.castShadow),Number(m.transparent),Number(o.frustumCulled && !index.dynamic && !o.isSprite && !graph?.displaced));
  for (const key of maps) out.push(...assets.image(m[key]));
  materialValues(out,o,m,graph);
  out.push(...index.bounds);
  if(assets.game) {
    const variant=variantFor(assets,topology,m,graph);
    out.push(o.renderOrder,batch);
    if(graph?.handles.length && !graph.bindingIndex) {
      graph.bindingIndex=++assets.bindingCount;
      out.push(graph.bindingIndex,graph.handles.length,...graph.handles);
    } else out.push(graph?.bindingIndex??0);
    out.push(index.secondary,Number(!!variant));
    if (variant) {
      assets.active.add(variant.key);
      out.push(...variant.program);
    }
    // Only proven solid, complete triangle pairs can stamp a visibility tile.
    const p=g.attributes.position;
    const coverage=o.isMesh && !m.transparent && !m.alphaTest && !m.isNodeMaterial && !m.displacementMap &&
      !o.isSkinnedMesh && !o.morphTargetInfluences && !o.isBatchedMesh &&
      (!o.isInstancedMesh || (p.usage===T.StaticDrawUsage && (!g.index || g.index.usage===T.StaticDrawUsage))) &&
      p.itemSize===3 && p.array instanceof Float32Array && !p.isInterleavedBufferAttribute &&
      !start && end===index.count && m.side===T.FrontSide && m.depthTest && m.depthWrite && m.depthFunc===T.LessEqualDepth && p.count<=8192;
    writeCoverage(out,g,coverage);
    return !!coverage;
  }
  return false;
}

function materialValues(out,o,m,graph) {
  const basic = m.isMeshBasicMaterial || m.isMeshBasicNodeMaterial || o.isSprite || o.isLine || o.isPoints;
  const glow = m.emissive?.clone().multiplyScalar(m.emissiveIntensity) ?? new T.Color(0);
  const map = m.map;
  // Low eight bits select built-in maps. TSL can read uv1 independently.
  let channels=graph?.uv1 && o.geometry.attributes.uv1 ? 256 : 0;
  if (o.geometry.attributes.uv1)
    for (let i=0;i<maps.length;i++) if (m[maps[i]]?.channel===1) channels|=1<<i;
  if (map?.matrixAutoUpdate) map.updateMatrix();
  const uv = map?.matrix.elements ?? identity;
  if(o.isSprite) glow.setRGB(o.center.x,o.center.y,m.rotation);
  const flags=(o.isSprite?32:0) | (!!m.aoMap<<6) | (!!m.lightMap<<7) | Number(!!m.normalMap) | (!!m.map<<1) | (!!m.roughnessMap<<2) |
    (!!m.metalnessMap<<3) | (!!m.emissiveMap<<4);
  const sides=2*m.side+Number(o.receiveShadow)+8*(m.shadowSide??m.side);
  out.push(...m.color,m.opacity,m.roughness??.8,m.metalness??0,m.alphaTestNode?1:m.alphaTest,sides,
    ...glow,Number(!!basic),uv[0],uv[3],uv[6],Number(m.vertexColors),uv[1],uv[4],uv[7],Number(!!m.alphaMap),
    m.normalScale?.x??1,m.normalScale?.y??1,flags,Number(m.fog!==false),
    m.aoMapIntensity??1,m.lightMapIntensity??1,channels,0);
  for (let i=1;i<maps.length;i++) {
    const texture=m[maps[i]];
    if (texture?.matrixAutoUpdate) texture.updateMatrix();
    const a=texture?.matrix.elements??identity;
    out.push(a[0],a[3],a[6],0,a[1],a[4],a[7],0);
  }
}

function publish(r,transforms,moving,assets,scene) {
  const { nodes } = transforms.tree, lights = [], images = new Map();
  const { buffer,program,bgra,white,geometry,limit } = assets;
  assets.images=images;
  assets.image = (map,cache=images) => {
    if (!map) return white;
    if (cache.has(map)) return cache.get(map);
    requireInput(!map.isRenderTargetTexture && !map.isCubeTexture && !map.isVideoTexture,map,'expected a 2D surface texture');
    if (!r._textures.has(map)) assets.owned.add(map);
    r.initTexture(map);
    const binding = {texture:map};
    r.backend._resolveSampler(binding,false,assets.samplers);
    const pair = [r.backend.get(map).id,r.backend.get(binding).sampler];
    cache.set(map,pair);
    return pair;
  };
  const env = scene.environment;
  const useEnv = !!(env?.isDataTexture && !env.isRenderTargetTexture && env.mapping===T.EquirectangularReflectionMapping);
  if (env && !useEnv) limit('environment represented by diffuse ambient');
  assets.slots=transforms.slots;
  assets.mirrors=new Map();
  assets.rays=0;
  const header = [buffer,Number(bgra),...program,...assets.image(useEnv ? env : null),assets.compare];
  const out = [moving.length];
  for (const o of moving) {
    requireInput(o.isGroup && transforms.slots.has(o),o,'expected a resident group');
    out.push(transforms.slots.get(o));
  }
  const lods = [], paired=new Set(), pinned=new Set();
  const counts = assets.game?.quality._authoredLods;
  if (counts) {
    for (const k of Object.keys(counts)) counts[k]=0;
    assets.game.quality.rayDiagnostics={opaqueCutoutCount:0,opaqueCutoutTriangles:0,alphaCutouts:0,excludedCutouts:0,ignoredInstanceColors:0,triangleCount:0,meshCount:0};
  }
  let uncullable=0, example, modelRows=nodes.length;
  for (const o of nodes) {
    if (o.isLOD) {
      if (counts) counts.observed++;
      if (!o.autoUpdate) { if (counts) counts.manual++; }
      else if (!o.levels.length) { if (counts) counts.excluded++; }
      else {
        if (counts && o.isBakedLOD && o.levels.length>1 && !admitBakedLevel(assets.game,o,paired)) {
          pinned.add(o);
          counts.incompatible++;
          limit('edited or incompatible baked LOD kept its complete model');
        }
        lods.push(o);
      }
    }
    if (o.isMesh && !o.frustumCulled) {
      uncullable+=o.isInstancedMesh?o.count:1;
      example??=o.name || o.geometry.name || o.type;
    }
    slot(out,o);
    if(o.isInstancedMesh || o.isBatchedMesh) {
      // Keep indices stable when count changes within an existing allocation.
      const capacity=o.isBatchedMesh ? o._instanceInfo.length : o.instanceMatrix.count;
      out.push(capacity);
      modelRows+=capacity;
    }
  }
  if (counts) {
    assets.game.quality.culling={disabled:uncullable,example};
    if (uncullable>=128) limit('frustum culling disabled on at least 128 objects or instances. See profiler.optimizations.culling');
  }
  out.push(lods.length);
  for (const lod of lods) {
    if (lod.transition) limit('LOD transitions use discrete levels');
    out.push(transforms.slots.get(lod), pinned.has(lod) ? 3 : lod.isBakedLOD ? 2 : Number(ignoresProbeCamera(lod)), lod.levels.length);
    for (const level of lod.levels) out.push(transforms.slots.get(level.object),level.distance,level.hysteresis);
  }
  for(const graph of assets.layouts) graph.dispose();
  assets.graphs.clear();
  assets.bindingCount=0;
  assets.layouts.clear();
  assets.active.clear();
  assets.deformations?.dispose();
  const deformations=assets.deformations=frameDeformations(assets);
  assets.previous=null;
  const used = new Set(), materials = new Map(), byGeometry=new Map();
  let nextSurface=0;
  for (const [i,o] of nodes.entries()) {
    if (o.isLight) lights.push(o);
    if (!o.isMesh && !o.isLine && !o.isPoints && !o.isSprite) continue;
    requireInput((assets.game || (o.isMesh && !o.isBatchedMesh && !o.isSkinnedMesh)) && !o.customDepthMaterial &&
      (o.onBeforeRender===T.Object3D.prototype.onBeforeRender ||
        (o.isBatchedMesh && o.onBeforeRender===T.BatchedMesh.prototype.onBeforeRender && !o.customSort)) &&
      o.onAfterRender===T.Object3D.prototype.onAfterRender,o,'unsupported geometry, callback or standard material variant');
    const g = o.geometry;
    let index = geometry.get(g);
    // setAttribute / setIndex can replace the stream without advancing
    // the previous attribute's version. Only compare identities on publish.
    if (index && !sameStreams(g,index)) {
      release(index.ids);
      geometry.delete(g);
      index=null;
    }
    if (!index) {
      const ids = [];
      try {
        index = geometryInputs(g,id=>{ids.push(id);return id;},!!assets.game);
        index.ids = ids;
        geometry.set(g,index);
      } catch (error) { release(ids); throw error; }
    }
    used.add(g);
    if (paired.has(o)) index.paired=true;
    if(assets.game && (o.isSkinnedMesh || o.morphTargetInfluences)) index=deformations.add(o,index);
    const add = (m,range,batch) => {
      out.push(i);
      const coverage=surface(out,o,m,g,range,index,assets,batch);
      if (coverage===undefined) { out.pop(); return; }
      let refs=materials.get(m);
      if (!refs) materials.set(m,refs=[]);
      const id=nextSurface++;
      refs.push({o,id});
      let uses=byGeometry.get(g);
      if (!uses) byGeometry.set(g,uses=[]);
      uses.push({id,coverage});
    };
    if(o.isBatchedMesh) {
      let batch=0;
      for(const info of o._instanceInfo) if(info.active && info.visible) {
        add(o.material,o.getGeometryRangeAt(info.geometryIndex),++batch);
      }
    } else if (Array.isArray(o.material)) for (const group of g.groups) add(o.material[group.materialIndex],group);
    else add(o.material,g.drawRange);
  }
  // One table for raster, ray hits and probes. Only changes upload.
  const capacity=lights.filter(o=>o.isPointLight || o.isSpotLight).length;
  if (capacity>(assets.pointCapacity??0)) {
    const table=native.createBuffer(capacity*64,'structured',16);
    if (assets.pointTable) native.release(assets.pointTable);
    assets.pointTable=table;
    assets.pointCapacity=capacity;
  }
  // Same lifetime as the light table. FrameProgram owns offsets and writes.
  for (const [key,rows,stride] of [['models',modelRows,96],['surfaces',nextSurface,352]]) {
    if (!assets[key] || assets[key].rows<rows) {
      const id=native.createBuffer(Math.max(1,rows)*stride,'structured',stride);
      if(assets[key]) native.release(assets[key].id);
      assets[key]={id,rows};
    }
  }
  header.push(assets.pointTable??0,assets.models.id,assets.surfaces.id);
  if (assets.game) header.push(...pictureDescriptor(assets));
  const packet=new Float64Array(header.length+out.length);
  packet.set(header);
  packet.set(out,header.length);
  native.sceneFrames(transforms.db.handle,packet,buffer);
  for(const [key,variant] of assets.variants) if(!assets.active.has(key)) {
    release(variant.ids);
    assets.variants.delete(key);
  }
  for (const [g,entry] of geometry) if (!used.has(g)) { release(entry.ids); geometry.delete(g); }
  for (const map of assets.owned) if (!images.has(map) && !assets.postImages?.has(map)) {
    r._textures._destroyTexture(map);
    assets.owned.delete(map);
  }
  const dynamicGraphs=Array.from(assets.layouts).filter(graph=>graph.dynamic);
  if (assets.game?.quality.picture.pipeline) assets.game.quality.picture.pipeline.surfaceGraphs=assets.layouts.size;
  const retired=new Set();
  return { lights, lightRevision:0, useEnv, materials, byGeometry, paired, heavyWrites:0, dynamicGraphs, graphs:assets.graphs, deformations, lodCount:lods.length, mirrors:assets.mirrors,images,
    retireImage(tex) {
      if(tex===env) return;
      images.delete(tex);
      retired.add(tex);
    },
    collect() {
      for(const tex of retired) if(!images.has(tex) && !assets.postImages?.has(tex) && assets.owned.delete(tex)) r._textures._destroyTexture(tex);
      retired.clear();
    }
  };
}

function release(ids) {
  while (ids.length) native.release(ids.pop());
}

function readDepth(id,w,h) {
  const bytes = native.readTexture(id,w,h,{raw:true});
  return new Float32Array(bytes.buffer, bytes.byteOffset, w*h);
}

function route(keys, count) {
  const data = [];
  let length = 0;
  for (const {steps = 1, eye, target, offsets = []} of keys) {
    requireInput(Number.isInteger(steps) && steps > 0 && steps + length <= 4096 && offsets.length === count,
      null,'invalid steps or moving group count');
    length += steps;
    data.push(steps);
    for (const v of [eye,target,...offsets]) {
      const xyz = [...v];
      requireInput(xyz.length === 3 && xyz.every(Number.isFinite), null, 'expected finite xyz');
      data.push(...xyz);
    }
  }
  requireInput(length, null, 'empty camera route');
  return { poses:Float64Array.from(data), length };
}


// Light and lens inputs are per-view data. This touches the published light
// list, never the surface list. All projections and draw decisions are native.
const origin = new T.Vector3(), right = new T.Vector3(), aim = new T.Vector3();
const direction = new T.Vector3(), v = new T.Vector3(), radiance = new T.Color();
const upper = new T.Color(), lower = new T.Color(), color = new T.Color();
function lightVisible(o,camera) {
  if (!camera.layers.test(o.layers)) return false;
  for (let p=o;p;p=p.parent) if (!p.visible) return false;
  return true;
}

function lightInputs(camera,inputs,game,limit) {
  if (inputs.lighting && inputs.lighting.layers===camera.layers.mask) return inputs.lighting;
  if(game) game.quality.limitations.delete('additional lights contribute ambient light');
  const ambient = game?._renderProfile;
  const points = [];
  let key,localCast=false;
  upper.setRGB(0,0,0);
  lower.setRGB(0,0,0);
  if (ambient?.addEnvironment && !inputs.useEnv) {
    const a = ambient.ambient;
    upper.set(a?.sky??0xc4dfff).multiplyScalar((a?.intensity??2.4)/Math.PI);
    lower.set(a?.ground??0x978a7d).multiplyScalar((a?.intensity??2.4)/Math.PI);
  }
  if (!game) { upper.setRGB(.04,.04,.04); lower.copy(upper); }
  for (const o of inputs.lights) {
    if (!lightVisible(o,camera) || !o.intensity) continue;
    if (o.isDirectionalLight && !key) { key=o; continue; }
    if (o.isPointLight || o.isSpotLight) {
      if(o.castShadow) localCast=true;
      points.push(...v.setFromMatrixPosition(o.matrixWorld),o.distance,...color.copy(o.color).multiplyScalar(o.intensity),o.decay);
      if(o.isSpotLight) {
        if(!o.target.parent) o.target.updateMatrixWorld();
        direction.setFromMatrixPosition(o.target.matrixWorld).sub(v).normalize();
        points.push(...direction,Math.cos(o.angle),Math.cos(o.angle*(1-o.penumbra)));
      } else points.push(0,0,0,-2,-2);
      points.push(Number(!!o.castShadow),0,0);
    } else if (o.color) {
      if (!o.isAmbientLight && !o.isHemisphereLight) limit('additional lights contribute ambient light');
      upper.add(color.copy(o.color).multiplyScalar(o.intensity/Math.PI));
      lower.add(color.copy(o.groundColor??o.color).multiplyScalar(o.intensity/Math.PI));
    }
  }
  direction.set(0,1,0);
  radiance.setRGB(0,0,0);
  if (key) {
    if (!key.target.parent) key.target.updateMatrixWorld();
    direction.setFromMatrixPosition(key.matrixWorld).sub(v.setFromMatrixPosition(key.target.matrixWorld)).normalize();
    if (!direction.lengthSq()) direction.y=1;
    radiance.copy(key.color).multiplyScalar(key.intensity);
  }
  inputs.lightUpdate=new Float32Array(points);
  requireInput(inputs.lightUpdate.every(Number.isFinite),key,'nonfinite local light');
  inputs.lightRevision++;
  if (game) game.quality.picture.localLights=points.length/16;
  return inputs.lighting = {
    key, points, localCast, layers:camera.layers.mask, sun:[...direction,...radiance], sky:[...upper], ground:[...lower]
  };
}

function viewInputs(camera,scene,inputs,game,limit) {
  const ortho = !!camera.isOrthographicCamera;
  requireInput((ortho || camera.isPerspectiveCamera) && !camera.view?.enabled && !camera.filmOffset && camera.zoom>0,
    camera,'expected perspective or orthographic camera without view offset');
  const half = ortho ? (camera.top-camera.bottom)*.5/camera.zoom : Math.tan(T.MathUtils.degToRad(camera.getEffectiveFOV())*.5);
  const aspect = ortho ? (camera.right-camera.left)*.5/camera.zoom : half*camera.aspect;
  const ambient = game?._renderProfile;
  const {key,points,localCast,sun:solar,sky,ground} = lightInputs(camera,inputs,game,limit);
  const shadow = key?.shadow, sun = shadow?.camera;
  const cast = !!(key?.castShadow && (!game || game.renderer.shadowMap.enabled));
  const effects=game?.quality.rayEffects??0;
  if(game) {
    const q=game.quality;
    q.sunShadow=cast;
    q.picture.sunCast=cast;
    q.picture.localCast=localCast;
    const missing=localCast && !(effects&RAY_EFFECTS.localShadows);
    if(inputs.missingLocal!==missing) {
      const note='local shadows require ray tracing';
      if(missing) limit(note);
      else q.limitations.delete(note);
      inputs.missingLocal=missing;
    }
  }
  const radius = sun ? Math.max(sun.right-sun.left,sun.top-sun.bottom)*.5/sun.zoom : 1;
  const fog = scene.fog;
  const bg = scene.background;
  if (bg && !bg.isColor) limit('non-color background uses clear color');
  color.set(bg?.isColor ? bg : ambient?.skyBackground ? 0x86a9cd : 0);
  const data = [Number(ortho),aspect,half,camera.near,camera.far,...solar,radius,sun?.near??.1,sun?.far??100,
    ortho ? -(camera.right+camera.left)*.5/aspect : 0,ortho ? -(camera.top+camera.bottom)*.5/half : 0,
    Number(game?.renderer._nativeDrawing.policy?.runs!==false), Number(game?.renderer._nativeDrawing.policy?.ranges!==false),
    game?.renderer.info.frame??0,camera.zoom,lensScale(camera)??-viewDistance(camera,origin),camera.layers.mask>>>0,Number(cast),...color,1,...sky,inputs.useEnv ? scene.environmentIntensity : 0,...ground,Number(!!game),
    ...(fog?.color??[0,0,0]),fog?.near??0,game?.quality?.exposureOpt?.fixed??1,effects,fog?.far??(fog?1:0),fog?.density??0,points.length/16];
  data.push(inputs.lightRevision,Number(!!game));
  let pose;
  if (game) {
    if (camera.matrixWorldAutoUpdate) camera.updateWorldMatrix(true,false);
    origin.setFromMatrixPosition(camera.matrixWorld);
    right.setFromMatrixColumn(camera.matrixWorld,0).normalize();
    aim.setFromMatrixColumn(camera.matrixWorld,2).normalize().multiplyScalar(-radius*.65).add(origin);
    const occ=game.gfx.occlusion;
    data.push(...right,Number(game.renderer._nativeDrawing.policy?.views!==false),Number(!!occ && !occ._manual && !occ.enabled),
      ((1<<RESERVED_LAYERS.batched)|(1<<RESERVED_LAYERS.occlusionBox))>>>0);
    pose = Float64Array.of(1,...origin,...aim);
  }
  if(!game) data.push(0); // No material edits in immutable capture sequences.
  const size = cast ? Math.min(8192,Math.max(shadow.mapSize.x,shadow.mapSize.y)) : 1;
  requireInput(Number.isInteger(size) && size>0, key,'invalid shadow map size');
  return { data, pose, size, shadow, cast, effects };
}

export function prepareFrameSequence(r,scene,camera,{width,height,moving=[],game=null,warmup=false}) {
  const world = r.renderWorld;
  requireInput(world?.scene===scene && (game || [width,height].every(n=>Number.isInteger(n)&&n>0&&n<=16384)),
    scene,'resident scene and valid dimensions required');
  const transforms = r._nativeDrawing.worldFor(scene);
  const ids = [], output = [], keep = id=>{ids.push(id);return id;};
  const screen=game?makeScreen():null;
  const geometry = new Map(), owned = new Set(), samplers = new Map();
  const geometryWrites=new Set();
  function changeGeometry(g,stream=false) {
    const entry=geometry.get(g);
    // Changing a static BLAS, deform source or layout also
    // changes derived resources. Retire and republish that descriptor safely.
    if (stream && entry && !entry.customStreams && !entry.paired && !entry.rest && !entry.blas?.size &&
        sameStreams(g,entry) && g.attributes.position?.count===entry.vertices &&
        (g.index?.count??entry.vertices)===entry.count) {
      geometryWrites.add(g);
      return;
    }
    geometryWrites.delete(g);
    if (entry) { release(entry.ids); geometry.delete(g); }
    invalid=true;
  }
  let inputs, revision=-1, registration=-1, content=-1, invalid=true, observer, shadowSize;
  const limit = s => game?.quality?.limit(s);
  const handle = transforms.db.handle;
  let assets;
  function dispose() {
    if (!ids.length) return;
    observer?.dispose();
    try { if (inputs) native.sceneFrames(handle,assets.buffer,null); }
    finally {
      if(transforms.derived===inputs?.deformations.changed) transforms.derived=null;
      assets?.deformations?.dispose();
      assets?.releasePost?.();
      if(assets?.hasVendor) native.releaseUpscaleOwner((assets.buffer | 0x80000000)>>>0);
      if(assets) for(const graph of assets.layouts) graph.dispose();
      if(assets) for(const v of assets.variants.values()) release(v.ids);
      for (const entry of geometry.values()) release(entry.ids);
      geometry.clear();
      for (const map of owned) r._textures._destroyTexture(map);
      owned.clear();
      for (const id of samplers.values()) native.release(id);
      samplers.clear();
      if (assets?.pointTable) native.release(assets.pointTable);
      if (assets?.models) native.release(assets.models.id);
      if (assets?.surfaces) native.release(assets.surfaces.id);
      if (game) {
        screen.dispose();
        if (assets?.table) native.release(assets.table);
        if (game.quality.picture.owner===handle) {
          delete game.quality.picture.readExposure;
          delete game.quality.picture.targets;
          delete game.quality.picture.owner;
        }
      }
      release(output);
      release(ids);
    }
  }
  function selectProgram(queue=null) {
    if(game) {
      const t=assets.temporal=game.quality.temporal();
      r.backend.textureLodBias=t.mode && t.resolution!=='native' ? -Math.log2(QUALITY_RATIOS[t.resolution])-1 : 0;
      const mode=game.quality.rayMode;
      const ddgi=game.quality.ddgiOn, planar=game.quality.planarReflections;
      if(assets.ddgi!==ddgi || assets.planar!==planar) {
        assets.ddgi=ddgi;
        assets.planar=planar;
        invalid=true;
      }
      const mask=(game.gfx.post._pipe?.attachments??0) | Number(!!(t.fg || t.mode || mode===2)) |
        (t.mode==='dlss-rr'?16:0);
      const key=mode*32+mask;
      if(assets.shaderKey!==key) {
        const targets=frameAttachments(mask);
        assets.targets=targets;
        assets.motion=targets.motion;
        assets.mode=mode;
        assets.shaderKey=key;
        assets.defines=(mode?'#define FRAME_RAYS 1\n':'')+targets.defines;
        assets.shader=assets.defines+frameSurface;
        if(!assets.programs.has(key)) assets.programs.set(key,framePipelines(keep,game,'triangle-list',assets.shader,null,queue,targets));
        assets.program=assets.programs.get(key);
        invalid=true;
      }
    }
  }
  async function warm() {
    const queue=[];
    try {
      selectProgram(queue);
      const budget=game._runtime.workBudget;
      for(let i=0;i<queue.length;) {
        const end=i+(budget?.pipelineLimit??1);
        const results=await Promise.allSettled(queue.slice(i,end).map(start=>start()));
        const failure=results.find(row=>row.status==='rejected');
        if(failure) throw failure.reason;
        if (budget?.closed) throw Error('Native frame retired during preparation');
        i=end;
      }
      sync();
    } catch(error) {
      dispose();
      throw error;
    }
  }
  function sync() {
    world.beginFrame();
    if (!transforms.update(scene)) throw new Error('Unsupported native scene transform');
    requireInput(!world.fallback,scene,'scene transform contract '+world.fallback);
    if (world.pending) {
      world.publish();
      if (!transforms.update(scene)) throw new Error('Unsupported late scene transform');
    }
    selectProgram();
    if(assets.samplerGeneration!==r.backend._samplerGeneration) {
      if(assets.samplerGeneration!==undefined) observer?.samplersChanged();
      assets.samplerGeneration=r.backend._samplerGeneration;
    }
    const republish=registration!==transforms.slots || invalid || (content!==world.content && !world.instanceOnly);
    for (const g of geometryWrites) {
      const prior=geometry.get(g);
      if (!prior || !sameStreams(g,prior)) { changeGeometry(g); continue; }
      const updated=geometryInputs(g,null,true,prior);
      prior.bounds=updated.bounds;
    }
    if (republish || invalid) {
      geometryWrites.clear();
      invalid=true;
      observer?.dispose();
      observer=null;
      world.stats.rasterReads += transforms.tree.nodes.length;
      if(game) {
        const q=game.quality;
        q.limitations.clear();
        for(const note of q.defaults) q.limitations.add(note);
      }
      inputs = publish(r,transforms,moving,assets,scene);
      transforms.derived=inputs.deformations.jobs.size ? inputs.deformations.changed : null;
      world.stats.framePublications = (world.stats.framePublications??0)+1;
      if (game) observer = watchFrameInputs(transforms.tree.nodes,world,inputs,() => {invalid=true;},changeGeometry);
      registration=transforms.slots;
      r._worldViews.stamps.slots = registration;
      invalid=false;
    }
    content=world.content;
    revision=world.revision;
  }
  function targets(list,w,h,size) {
    list.push(native.createTexture(w,h,'rgba8unorm',true));
    list.push(native.createTexture(w,h,'depth32float',true));
    list.push(native.createTexture(size,size,'depth32float',true));
  }
  try {
    const buffer = keep(native.createBuffer(736,'uniform'));
    const white = keep(native.createTexture(1,1,'rgba8unorm',false));
    native.writeTexture(white,1,1,Uint8Array.of(255,255,255,255));
    const sampler = keep(native.createSampler({addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge',addressModeW:'clamp-to-edge',
      minFilter:'nearest',magFilter:'nearest',mipmapFilter:'nearest',maxAnisotropy:1}));
    const compare=keep(native.createSampler({addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge',addressModeW:'clamp-to-edge',
      minFilter:'linear',magFilter:'linear',mipmapFilter:'nearest',maxAnisotropy:1,compare:'less-equal'}));
    assets = {buffer,compare,variants:new Map(),active:new Set(),graphs:new Map(),layouts:new Set(),shader:frameSurface,program:game?null:framePipelines(keep,game),game,keep,display:game?displayPipelines(keep):null,
      bgra:!!game,white:[white,sampler],geometry,limit,owned,samplers};
    assets.mode=0;
    assets.shaderKey=game?-1:0;
    assets.programs=new Map();
    assets.frames=0;
    if(!warmup) sync();
    const fixedView = game ? null : viewInputs(camera,scene,inputs,null,limit);
    return {
      warm,
      verifyMaterial(o,m) {
        validateFrameMaterial(m,o);
        const graph=surfaceGraph(assets,o,m);
        if(graph) graph.source=surfaceSource(graph);
        variantFor(assets,topologyFor(o),m,graph);
      },
      // Internal resource identity for lifecycle diagnostics (no GPU readback).
      geometry,
      render(keys,{capture=false}={}) {
        requireInput(ids.length && (game || (world.revision===revision && !world.pending)),scene,'stale frame program');
        if (game) sync();
        const view=fixedView ?? viewInputs(game.camera,scene,inputs,game,limit);
        const {data,pose,size}=view;
        const {poses,length} = game ? {poses:pose,length:1} : route(keys,moving.length);
        const temp = [];
        try {
          let target,vendor;
          if (game) {
            if(inputs.dynamicGraphs.length || game.gfx.post._pipe?.input) ++r._nodes.nodeFrame.renderId;
            const backend = r.backend;
            backend._target({width:game.width,height:game.height,textures:null,depth:true,stencil:false});
            const outputView=screen.prepare(game,assets.mirrors,view.shadow,view.cast,assets.temporal,assets.targets);
            outputView.owner=assets.buffer;
            outputView.depth=outputView.sceneDepth || backend._frame.depth;
            if(outputView.mode || outputView.fg) {
              const reset=assets.previous!==outputView;
              vendor=temporalInputs(game,outputView,captureProjection(game.camera,data,outputView),assets.frames,reset);
              if(outputView.mode) assets.hasVendor=true;
            }
            target = [backend._frame.color,backend._frame.depth,outputView.shadow];
            data.push(...displayInputs(game,outputView,limit),...displayGraph(assets,outputView),0);
            const count = data.length-1;
            for (const m of observer.bindings) observer.bind(m);
            for (const m of observer.materials) for (const ref of inputs.materials.get(m) ?? []) {
              ++data[count];
              data.push(ref.id);
              materialValues(data,ref.o,m,inputs.graphs.get(m)?.get(ref.o.geometry));
              const patch=observer.bindings.has(m);
              data.push(Number(patch));
              if(patch) for(const k of maps) data.push(...assets.image(m[k]));
            }
            for (const graph of inputs.dynamicGraphs) observer.graphs.add(graph);
            // Low bits describe shading / depth impact. The remaining words
            // are changed (layout, slot, texture, sampler) tuples only.
            const edits=data.push(0)-1;
            let changed=0;
            for(const graph of observer.graphs) {
              if(observer.bindings.has(graph)) graph.patchTextures(data);
              changed=Math.max(changed,graph.update(true));
            }
            data[edits]=data.length-edits-1+changed;
            inputs.deformations.publish(data);
            const geometryCount=data.push(0)-1;
            for (const g of geometryWrites) for (const {id,coverage} of inputs.byGeometry.get(g)??[]) {
              data.push(id,...geometry.get(g).bounds);
              writeCoverage(data,g,coverage);
              data[geometryCount]++;
            }
            world.stats.geometryWrites=geometryWrites.size;
            world.stats.materialWrites = data[count];
            world.stats.slotWrites = observer.dirty.size;
            let instanceWrites=0;
            for (const o of observer.dirty) {
              const i=transforms.slots.get(o);
              if (i===undefined) continue;
              // 0 replaces a slot. first+1 patches a range or just its flags.
              const span=o.isInstancedMesh ? observer.intervals.get(o) : null;
              if (span===null) {
                data.push(i,0);
                slot(data,o);
                if (o.isInstancedMesh) instanceWrites+=o.count;
              } else {
                const first=span?.first??0,end=Math.max(first,span?.end??0);
                data.push(i,first+1);
                slot(data,o,first,end);
                instanceWrites+=end-first;
              }
            }
            world.stats.instanceWrites=instanceWrites;
            if (instanceWrites>=128 && ++inputs.heavyWrites===4)
              limit('repeated large instance uploads. Use BufferAttribute.addUpdateRange for sparse edits');
          } else {
            if (capture || !output.length || size!==shadowSize) {
              for (let i=0;i<(capture?length:1);i++) targets(temp,width,height,size);
              if (!capture) { release(output); output.push(...temp.splice(0)); shadowSize=size; }
            }
            target = capture ? temp:output;
          }
          const stats = native.sceneFrames(handle,buffer,poses,Uint32Array.from(target),Float64Array.from(data),!!game,vendor,inputs.lightUpdate);
          inputs.lightUpdate=null;
          geometryWrites.clear();
          observer?.commit();
          inputs.deformations.commit();
          inputs.collect();
          if (game) {
            const counts = game.quality._authoredLods;
            counts.selected = inputs.lodCount;
            counts.reduced = stats[11];
            const picture=game.quality.picture;
            picture.targets=screen.current;
            assets.previous=screen.current;
            assets.frames++;
            if(vendor?.fg) game.frameGen._reset=false;
            picture.scale=screen.current.w/screen.current.dw;
            if (game._lastScreen?.observe) game._lastScreen.sample=captureProjection(game.camera,view.data,picture.targets);
            picture.mounted=assets.ddgi && assets.rays>0;
            picture.planar=assets.planar;
            picture.rayEffects=stats[21]?view.effects:0;
            picture.rayMode=stats[21]?assets.mode:0;
            picture.samples=stats[39];
            picture.reproject=!!stats[52];
            picture.cascades=stats[22];
            picture.targets.hdr=stats[39]?picture.targets.accumulation[stats[48]]:picture.targets.raw;
            picture.probes=stats[12];
            picture.mirrors=stats[13];
            picture.owner=handle;
            picture.exposureId=stats[14];
            picture.readExposure??=()=>{
              if (!picture.exposureId) return game.quality.exposureOpt.fixed??1;
              const bytes=native.readTexture(picture.exposureId,1,1,{raw:true});
              return new DataView(bytes.buffer,bytes.byteOffset,4).getFloat32(0,true);
            };
            for (let i=66;i<stats.length;i+=2) {
              const lod=transforms.tree.nodes[stats[i]];
              lod._currentLevel=stats[i+1];
              for (let j=0;j<lod.levels.length;j++) {
                const o=lod.levels[j].object;
                o.visible=j===stats[i+1];
                observer.dirty.delete(o);
              }
            }
          }
          if (!capture) return {color:target[0],depth:target[1],shadow:target[2],stats};
          return Array.from({length},(_,i)=>({
            width,height,visible:stats[4*i],casters:stats[4*i+1],mainDraws:stats[4*i+2],shadowDraws:stats[4*i+3],
            color:native.readTexture(target[3*i],width,height,{raw:true}),
            depth:readDepth(target[3*i+1],width,height),shadow:readDepth(target[3*i+2],size,size)
          }));
        } catch(error) {
          // A rejected packet must not leave JS caches ahead of native state.
          invalid=true;
          throw error;
        } finally { release(temp); }
      },
      dispose
    };
  } catch (e) { dispose(); throw e; }
}
