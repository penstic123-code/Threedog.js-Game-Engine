import * as tsl from 'three/tsl';
import { Vector4, Texture } from 'three/webgpu';
import { resolvePostBuffers } from './postBuffers.js';
import { attachViewSampling, externalPost } from '../../../engine/render/fx/postWebGPU.tsl.js';

// The post registry remains inspectable. It must not build a parallel TSL
// scene pass for a picture owned by the native frame or by an explicit tool.
export function nativePostDriver(engine, antialias, option) {
  const allowBuffers=resolvePostBuffers(option);
  const post=engine.gfx.post;
  const host = externalPost(post,['ao','exposure','fxaa']);
  const managed = engine.host.nativeFrames;
  host.attach({
    owner:managed ? 'native' : 'game-draw',
    // An external driver with no sync hook would let PostFX allocate its own
    // scene chain on each effect change. The C++ frame has no JS pipeline.
    sync:()=>{
      if(!managed || !engine.quality?.prepared || host.held()) return null;
      const input=tsl.uniform(new Vector4());
      const scene=engine.scene, camera=engine.camera;
      const plan=host.plan(allowBuffers);
      const guides=new Map();
      const buffer=name=>{
        if(!guides.has(name)) guides.set(name,tsl.texture(new Texture(),tsl.screenUV));
        return guides.get(name);
      };
      // Use the native projection of this view. Depth can be lower resolution
      // than the final display when a temporal method owns scene resolution.
      const viewZ=()=>tsl.expression('positionAt(location,float2(rw,rh)).z','float');
      let source;
      const scenePass={
        getViewZNode:viewZ,
        getLinearDepthNode:()=>tsl.viewZToOrthographicDepth(viewZ(),tsl.cameraNear,tsl.cameraFar),
        getPreviousTextureNode(name='output') {
          if(name!=='output') throw Error('Only the previous linear scene color is retained');
          return buffer('previous');
        },
        getTextureNode(name='output') {
          if(name==='output') return source??=tsl.convertToTexture(input);
          if(name==='depth') return tsl.expression('graphDepth(location)','float');
          if(!plan.buffers.includes(name)) throw Error('Declare needsBuffers for '+name);
          return buffer(name);
        }
      };
      const authored=engine.quality.sceneColor;
      const base=authored?authored(input,attachViewSampling({scene,camera,scenePass,tsl},()=>scenePass.getTextureNode())):input;
      if(!base?.isNode) throw Error('quality.sceneColor must return a TSL expression');
      const chain=plan.build(base,{scenePass,scene,camera,buffer:name=>name==='metalRough'?buffer(name).xy:buffer(name)});
      if(!chain && !authored) return null;
      // A declaration permits access. Only a referenced guide needs an MRT.
      const attachments=Number(guides.has('velocity')) | (Number(guides.has('diffuse'))<<1) |
        (Number(guides.has('metalRough'))<<2) | (Number(guides.has('normal'))<<3);
      return {input,hdrNode:base,stages:[],guides,attachments,buffers:plan.buffers,...chain};
    },
    antialias:managed && antialias==='taa'?'taa':managed && (antialias??engine._renderProfile.antialias??true)?'fxaa':'off',
    temporalAA:()=>!!engine.quality?.picture?.upscaler,
    antialiasReason:(asked,actual)=>asked===actual?null:'Temporal AA needs a supported active temporal method',
    held:role=>{
      if (!managed) return 'The standalone draw owns the picture';
      if (role==='ao' || role==='fxaa') return null;
      if (role==='exposure') return engine.quality?.exposureOpt?.fixed!=null?'Fixed EV100 owns exposure':null;
      if(!role || role==='color') return null;
      return 'The requested role needs a separate scene or rendering owner';
    },
    exposure:()=>engine.quality?.describe?.().exposure ?? {mode:'off',value:1}
  });
  // The C++ display owns the built-in resolve.
  const aa=post.get('fxaa');
  if (managed && aa) {
    aa._def={...aa._def,about:{...aa._def.about,acts:'fxaa'}};
    post._sync();
  }
  return { detach:()=>host.detach() };
}
