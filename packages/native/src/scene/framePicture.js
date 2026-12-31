import { QUALITY_RATIOS,renderSizeOf } from '../upscale/UpscaleNode.js';
import { haltonSequence } from 'three/addons/math/Halton.js';
import { slFrameConstants } from '../slCamera.js';
// Compiled and allocated only on admission, surface replacement or resize.
// Scheduling, history and pass dependencies belong to the native frame.
import { native } from '../addon.js';
import { SUN_MAP } from '../../../engine/render/shadows.js';
import { AUTO_EXPOSURE as defaults } from '../../../engine/render/exposureCore.js';
import { TONE_MAP } from '../../../engine/render/pictureOptions.js';
import * as T from 'three/webgpu';
import { frameReflection } from './reflection.js';
import { rayObjectEligible, rayModeOf, instanceFlagsOf, isSeeThrough } from '../raySceneRules.js';

export function surfaceView(assets,o,m,g,start,count) {
  const view=m.isNodeMaterial && frameReflection(m.colorNode,assets.game.scene,assets.slots);
  let mirror=0, blas=0;
  // Keep the authored mix color when no secondary view is requested.
  // A negative weight marks this constant for the shared material program.
  if(view && !assets.planar) return [0,0,0,...view.mix.slice(0,3),-1];
  if (view) {
    let entry=assets.mirrors.get(view.key);
    if (!entry) {
      entry={...view,id:assets.mirrors.size+1};
      assets.mirrors.set(view.key,entry);
    }
    mirror=entry.id;
    if(Object.keys(m).some(k=>k!=='colorNode' && k.endsWith('Node') && m[k]?.isNode))
      throw Error('planar reflector cannot also replace material stages');
  }
  let flags=0;
  // rayModeOf may legitimately return undefined (the default policy). A
  // missing Three type flag must never be mistaken for that default.
  const modifiedGeometry=!!(m.positionNode || m.vertexNode);
  if(assets.game.quality.usesRays && m.isNodeMaterial && !mirror && !m.isMeshBasicNodeMaterial && Object.keys(m).some(k=>k.endsWith('Node') && m[k]?.isNode)) {
    if(modifiedGeometry) assets.limit('vertex graph omitted from ray geometry');
    else assets.limit('secondary ray hits use base material properties');
  }
  const eligible=!modifiedGeometry && o.isMesh===true && count%3===0 && assets.game.quality.usesRays &&
    !mirror && !m.isMeshBasicMaterial && !m.isMeshBasicNodeMaterial &&
    !isSeeThrough(m) && rayObjectEligible(o);
  const mode=eligible?rayModeOf(o,m):false;
  const diagnostics=assets.game.quality.rayDiagnostics;
  const alpha=mode==='alpha' && m.alphaTest>0;
  if (mode!==false && m.alphaTest>0 && mode!=='opaque' && !alpha) diagnostics.excludedCutouts++;
  if (mode!==false && (m.alphaTest<=0 || mode==='opaque' || alpha)) {
    diagnostics.meshCount++;
    if (alpha) diagnostics.alphaCutouts++;
    else if (m.alphaTest>0) {
      diagnostics.opaqueCutoutCount++;
      diagnostics.opaqueCutoutTriangles+=count/3;
    }
    if (o.instanceColor) diagnostics.ignoredInstanceColors++;
    if (m.map?.channel===1 || m.alphaMap?.channel===1) assets.limit('secondary ray hits use the first UV channel');
    diagnostics.triangleCount+=count/3;
    flags=instanceFlagsOf(o,alpha,mode??true);
    const key=start+'/'+count+'/'+Number(alpha);
    const entries=g.blas??=new Map();
    blas=entries.get(key);
    if (!blas) {
      blas=native.createBLAS({nonOpaque:alpha,vertexBuffer:g.vertex,vertexCount:g.vertices,vertexStride:48,dynamic:!!g.dynamic,
        indexBuffer:g.index,indexCount:count,indexOffset:start*4,indexFormat:'uint32'});
      entries.set(key,blas);
      g.ids.push(blas);
    }
    ++assets.rays;
  }
  return [blas,flags,mirror,...(view?.mix??[0,0,0,0])];
}

const cascadeCounts={low:2,medium:3,high:4,ultra:4};
const jitter=haltonSequence(2,3,32);
export function temporalInputs(game,screen,capture,frame,reset) {
  const {mode,fg,w,h}=screen;
  if(!mode && !fg) return;
  const {renderer,camera}=game;
  const now=game.time.now('ambient');
  const frameTimeMs=reset?1000/60:Math.max(1,Math.min(100,1000*(now-(screen.clock??now))));
  screen.clock=now;
  const step=mode?jitter[frame%jitter.length]:[.5,.5];
  const sl=slFrameConstants(renderer,camera,capture.projectionMatrix,[.5-step[0],.5-step[1]],reset || game.frameGen._reset && fg);
  if(fg && (game.frameGen._mvecW!==w || game.frameGen._mvecH!==h))
    game.frameGen._applyOptions(game.width,game.height,w,h);
  const {velocity,albedo,specularAlbedo,normalRoughness,output,exposure}=screen;
  return {...sl,depthInverted:false,worldToCameraView:camera.matrixWorldInverse.elements,
    cameraViewToWorld:camera.matrixWorld.elements,owner:(screen.owner | 0x80000000)>>>0,mode,fg,
    width:game.width,height:game.height,displayWidth:game.width,displayHeight:game.height,
    renderWidth:w,renderHeight:h,mvecWidth:w,mvecHeight:h,depth:screen.depth,
    color:screen.raw,velocity,albedo,specularAlbedo,normalRoughness,output,exposure,
    hudless:renderer.backend._frame.color,frameTimeMs};
}

// One ordered layout drives PSO formats, shader semantics and actual targets.
// RR uses world-space normals and lighting albedos. Never alias those with
// post's view-space normals and raw material channels.
export function frameAttachments(mask) {
  const motion=!!(mask&1), rr=!!(mask&16);
  const names=[],formats=[];
  let defines=motion?'#define FRAME_MOTION 1\n':'';
  if(motion) formats.push('rg16float');
  function add(name) {
    if(formats.length>=6) throw Error('Native main pass exceeds 8 color targets. DLSS-RR allows two additional material buffers.');
    defines+='#define TARGET_'+name+' SV_Target'+(formats.length+2)+'\n';
    names.push(name);
    formats.push('rgba16float');
  }
  if(rr) { add('albedo'); add('specular'); add('normal'); }
  if(mask&2) add('diffuse');
  if(mask&4) add('metalRough');
  if(mask&8) add('viewNormal');
  return {mask,motion,rr,names,formats,defines};
}

export function makeScreen() {
  const ids=[];
  let layout, parameters;
  function dispose() {
    while(ids.length) native.release(ids.pop());
    layout=parameters=null;
  }
  function prepare(game,mirrors,shadow,cast,{mode,fg,resolution},targets) {
    const tier=game.gfx.quality.running('gfx.shadows');
    const count=cast?(cascadeCounts[tier]??4):0;
    const authored=cast?Math.max(shadow.mapSize.x,shadow.mapSize.y):1;
    const size=authored===512?SUN_MAP[tier]??1024:Math.min(8192,authored);
    const {width:dw,height:dh}=game;
    const [w,h]=renderSizeOf(QUALITY_RATIOS[resolution],dw,dh);
    const path=game.quality.rayMode===2;
    const attachments=targets.mask;
    if(layout===mirrors && parameters.attachments===attachments && parameters.w===w && parameters.h===h &&
        parameters.dw===dw && parameters.dh===dh && parameters.mode===mode && parameters.fg===fg && parameters.path===path && parameters.count===count && parameters.size===size) return parameters;
    const signature=[w,h,dw,dh,mode,fg,path,attachments,count,size,...Array.from(mirrors.values(),m=>m.scale)].join('/');
    if(signature===parameters?.signature) {
      layout=mirrors;
      return parameters;
    }
    const next=[];
    const texture=(x,y,format)=>{
      const id=native.createTexture(x,y,format,true,1,{external:true});
      next.push(id);
      return id;
    };
    try {
      const depth=(x,y)=>texture(x,y,'depth32float'), hdr=(x,y)=>texture(x,y,'rgba16float');
      const motion=targets.motion?native.createBuffer(16,'uniform'):0;
      if(motion) next.push(motion);
      const velocity=motion?texture(w,h,'rg16float'):0;
      const guides={};
      for(const name of targets.names) guides[name]=hdr(w,h);
      const albedo=guides.albedo??guides.diffuse,specularAlbedo=guides.specular??guides.metalRough;
      const normalRoughness=guides.normal??guides.viewNormal;
      const extras=targets.rr?targets.names.slice(3).map(name=>guides[name]):[];
      const output=mode?hdr(dw,dh):0;
      const exposure=mode?texture(1,1,'r32float'):0;
      if(exposure) native.writeTexture(exposure,1,1,Float32Array.of(1));
      const sceneDepth=mode?depth(w,h):0;
      const shadows=[depth(size,size)];
      for(let i=1;i<count;i++) shadows.push(depth(size,size));
      const data=[count,...shadows.slice(1),hdr(w,h),hdr(w,h),texture(dw,dh,'rgba8unorm'),
        texture(1,1,'r32float'),texture(1,1,'r32float')];
      const accumulation=path?[hdr(w,h),hdr(w,h)]:[0,0];
      data.push(...accumulation,motion,velocity,albedo??0,specularAlbedo??0,normalRoughness??0,sceneDepth,output,mirrors.size);
      for (const m of mirrors.values()) {
        const x=Math.max(1,Math.round(w*m.scale)), y=Math.max(1,Math.round(h*m.scale));
        data.push(hdr(x,y),depth(x,y));
      }
      dispose();
      ids.push(...next);
      layout=mirrors;
      return parameters={dw,dh,mode,fg,attachments,guides,extras,sceneDepth,velocity,albedo,specularAlbedo,normalRoughness,output,exposure,path,accumulation,shadow:shadows[0],raw:data[shadows.length],hdr:data[shadows.length],data,count,size,w,h,signature};
    } catch(e) { while(next.length) native.release(next.pop()); throw e; }
  }
  return {prepare,dispose,get current(){return parameters;}};
}

const toneNames=new Map(Object.entries(TONE_MAP).map(([name,prop])=>[T[prop],name]));
export function displayInputs(game,view,limit) {
  const quality=game.quality, picture=quality.picture, post=game.gfx.post;
  const {fixed,ev100}=quality.exposureOpt;
  const ao=post.get('ao'), meter=post.get('autoExposure'), aa=post.get('fxaa');
  const active=!view.path && ao?.enabled && ao.params.radius>0 && ao.params.intensity>0;
  const auto=fixed==null && !!meter?.enabled;
  const p=auto?meter.params:defaults;
  // Publish the actual method before asking the registry whether it holds FXAA.
  picture.upscaler=view.mode;
  const fxaa=!view.mode && !!aa?.enabled;
  const now=game.time.now('ambient');
  const elapsed=Math.max(0,Math.min(.25,now-(picture.lastClock??now)));
  picture.lastClock=now;
  const trim=game.renderer.toneMappingExposure;
  const curve=game.renderer.toneMapping;
  if(!toneNames.has(curve)) limit('unknown tone operator uses AgX');
  const op=toneNames.has(curve)?curve:T.AgXToneMapping;
  picture.toneMapping=toneNames.get(op);
  if(!picture.exposure || auto!==(picture.exposure.mode==='auto') || picture.exposure.trim!==trim)
    picture.exposure=auto?{mode:'auto',trim}:{mode:fixed==null?'off':'fixed',value:fixed??1,ev100,trim};
  picture.fxaa=!!fxaa;
  picture.gtao=!!active;
  picture.cascades=view.count;
  picture.mapSize=view.size;
  return [...view.data, trim*(fixed??1),op,active?ao.params.intensity:0,active?ao.params.radius:1,
    p.key??defaults.key,p.compensation??0,p.min??defaults.min,p.max??defaults.max,
    p.pivot??defaults.pivot,p.keepDark??defaults.keepDark,p.keepBright??defaults.keepBright,p.maxLift??defaults.maxLift,
    p.speedUp??defaults.speedUp,p.speedDown??defaults.speedDown,Number(fxaa),Number(auto),
    elapsed];
}
