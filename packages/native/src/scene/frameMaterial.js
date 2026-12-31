// Native game surface. Slots and constants are shared by main and shadow in scene_frame.cpp.
import { HLSL_PREAMBLE } from '../HLSLNodeBuilder.js';

import { RAY_EFFECTS, ALL_RAY_EFFECTS } from '../quality/options.js';
import { surfaceRays } from './frameProbes.js';
import { probeKernels } from '../wheels/ddgiHlsl.js';

export function surfaceSource(g=null) {
  const vertex=g?.positionNode || g?.vertexNode || g?.write;
  return HLSL_PREAMBLE + `
#if HOST && !SHADOW
${probeKernels.sampleSrc}
#endif
struct SceneInputs {
    float4x4 camera, light;
    float4 eye, direction, radiance, ambientUp, ambientDown, fog, settings;
    float4x4 farLight[3];
    float4 shadowInfo[4];
    float4 probes[3], plane;
    float4 tileScale;
    uint4 lightMasks[10];
};
struct ModelRow { float4x4 model; float4 color; uint parent; float3 translation; };
struct MaterialRow {
    float4 tint, params, emission, uvx, uvy, extra, baked;
    float4 transforms[14];
    float4 mirror;
};
// The global instance row is stable across views. Only sparse draws need
// an ordered list, immediately after the regular descriptor arguments.
ModelRow modelAt(uint id) {
    StructuredBuffer<ModelRow> rows=ResourceDescriptorHeap[_args1.x];
    uint row=_args0.z+id;
    if((_args1.z&4u)!=0) row=_bidx((_args1.z>>16)+id);
    ModelRow item=rows[row];
    if((_args1.z&8u)!=0) {
        float3 d=rows[item.parent-1].translation;
        item.model[0].xyz+=d*item.model[0].w;
        item.model[1].xyz+=d*item.model[1].w;
        item.model[2].xyz+=d*item.model[2].w;
        item.model[3].xyz+=d*item.model[3].w;
    }
    if((_args1.z&16u)!=0) item.model=mul(item.model,rows[item.parent-1].model);
    return item;
}
MaterialRow materialAt() {
    StructuredBuffer<MaterialRow> rows=ResourceDescriptorHeap[_args1.y];
    return rows[_args0.w];
}
#if FRAME_RAYS && HOST && !MIRROR && !SHADOW
#define TRACE_RAYS 1
#define RAY_SUN ${RAY_EFFECTS.sunShadows}u
#define RAY_LOCAL ${RAY_EFFECTS.localShadows}u
#define RAY_REFLECTION ${RAY_EFFECTS.reflections}u
uint enabledRays(float4 plane) {
    return plane.w>0 ? (plane.z>0 ? uint(plane.z) : ${ALL_RAY_EFFECTS}u) : 0u;
}
${surfaceRays}
#endif
${g?.header??''}
#if DEPTH_ONLY && ${vertex?0:1}
float4 vertex(float3 pos:LOC0X,uint id:SV_InstanceID):SV_Position {
    ConstantBuffer<SceneInputs> c=ResourceDescriptorHeap[_bidx(0)];
    return mul(mul(float4(pos,1),modelAt(id).model),c.camera);
}
#else
#if FRAME_MOTION && HOST && !SHADOW && !MIRROR
#define VELOCITY 1
struct Motion { float4 jitter; };
float4 previousRow(uint i) {
    return asfloat(uint4(_bidx(i),_bidx(i+1),_bidx(i+2),_bidx(i+3)));
}
#endif
struct Vertex {
    float4 clipPos : SV_Position;
    float3 world : TEXCOORD0;
    float3 normal : TEXCOORD1;
    float2 uv : TEXCOORD2;
    float4 color : TEXCOORD3;
    float2 uv1 : TEXCOORD6;
    ${g?'float3 local:TEXCOORD7;':''}
    ${g?.fields??''}
#if VELOCITY
    float4 current : TEXCOORD4;
    float4 previous : TEXCOORD5;
#endif
};
Vertex vertex(float3 pos : LOC0X, float3 normal : LOC1X, float2 uv : LOC2X, float4 color : LOC3X, uint id : SV_InstanceID, uint vertexID : SV_VertexID) {
    ConstantBuffer<SceneInputs> c = ResourceDescriptorHeap[_bidx(0)];
    ModelRow item=modelAt(id);
    float4x4 m = item.model;
    Vertex o;
    o.uv=uv;
    o.uv1=uv;
#if HOST
    if((_args1.z&64u)!=0) {
        ByteAddressBuffer secondary=ResourceDescriptorHeap[_bidx(SHADOW ? (DEPTH_ONLY ? 1u : 5u) : 34u)];
        o.uv1=asfloat(secondary.Load2(vertexID*8));
    }
#endif
    ${vertex?g.load:''}
    ${g?.positionNode?'float3 priorInput=pos;':''}
    ${g?.positionNode??''}
    ${g?'o.local=pos;':''}
    ${g?.write??''}
    float4 world = mul(float4(pos,1),m);
    if((_args1.z&32u)!=0) {
        MaterialRow mat=materialAt();
        float2 xy=(pos.xy+.5-mat.emission.xy)*float2(length(m[0].xyz),length(m[1].xyz));
        float sn,cs;
        sincos(mat.emission.z,sn,cs);
        float3 right=normalize(float3(c.camera[0].x,c.camera[1].x,c.camera[2].x));
        float3 up=normalize(float3(c.camera[0].y,c.camera[1].y,c.camera[2].y));
        world.xyz=m[3].xyz+right*(cs*xy.x-sn*xy.y)+up*(sn*xy.x+cs*xy.y);
    }
    o.world = world.xyz;
    o.clipPos = mul(world, c.camera);
    ${g?.vertexNode??''}
#if VELOCITY
    ConstantBuffer<Motion> motion=ResourceDescriptorHeap[_bidx(29)];
    o.current=o.clipPos;
    float3 previousPosition=${g?.positionNode?'priorInput':'pos'};
    if((_args1.z&2u)!=0) {
        ByteAddressBuffer history=ResourceDescriptorHeap[_bidx(36)];
        previousPosition=asfloat(history.Load3(vertexID*12u));
    }
    ${g?.positionNode?`{
        ${g.loadPrevious}
        pos=previousPosition;
        ${g.positionNode}
        previousPosition=pos;
    }`:''}
    uint offset=_args1.w+id*16u;
    o.previous=mul(float4(previousPosition,1),float4x4(previousRow(offset),previousRow(offset+4),
        previousRow(offset+8),previousRow(offset+12)));
    ${g?.vertexNode?'o.previous=o.current;':''}
    o.clipPos.xy+=motion.jitter.xy*o.clipPos.w;
#endif
    float3 a = m[0].xyz, b = m[1].xyz, d = m[2].xyz;
    o.normal = normalize(normal.x*cross(b,d) + normal.y*cross(d,a) + normal.z*cross(a,b));
    o.color = item.color*((_args1.z&128u)!=0 ? color : float4(1,1,1,1));
    return o;
}
float2 surfaceUV(Vertex v,MaterialRow mat,uint i) {
    float3 uv=float3((uint(mat.baked.z)&(1u<<i))!=0?v.uv1:v.uv,1);
    if(i==0) return float2(dot(uv,mat.uvx.xyz),dot(uv,mat.uvy.xyz));
    uint row=2*(max(i,1u)-1);
    return float2(dot(uv,mat.transforms[row].xyz),dot(uv,mat.transforms[row+1].xyz));
}
float4 readMap(uint slot, float2 uv) {
    Texture2D<float4> image = ResourceDescriptorHeap[_bidx(slot)];
    SamplerState samp = SamplerDescriptorHeap[_bidx(slot+1)];
    return image.Sample(samp, uv);
}
float4 coverage(Vertex v,MaterialRow mat) {
    ${g?.load??''}
    float4 base=float4(mat.tint.rgb,1);
    ${g?.colorNode??''}
    float opacity=mat.tint.a;
    ${g?.opacityNode??''}
    base.a*=opacity;
    base*=v.color;
    ${g?.colorNode?'':'if ((uint(mat.extra.z)&2u)!=0) base*=readMap(1,surfaceUV(v,mat,0));'}
#if MASKED
    if (mat.uvy.w>0) base.a*=readMap(SHADOW ? 3u : 11u,surfaceUV(v,mat,5)).g;
    float cutoff=mat.params.z;
    ${g?.alphaTestNode??''}
    clip(base.a - cutoff);
#endif
    return base;
}
#if SHADOW
void pixel(Vertex v) { coverage(v,materialAt()); }
#else
// GGX distribution, height-correlated Smith visibility, Schlick Fresnel.
float3 direct(float3 albedo, float3 N, float3 V, float3 L, float rough, float metal) {
    float3 H = normalize(V + L);
    float nv = max(dot(N,V),1e-4), nl = saturate(dot(N,L)), nh = saturate(dot(N,H));
    float a2 = pow(max(.05,rough),4);
    float3 f0 = lerp(.04.xxx,albedo,metal);
    float3 fresnel = f0 + (1-f0)*pow(1-saturate(dot(V,H)),5);
    float denominator = nh*nh*(a2-1)+1;
    float D = a2/(3.14159265*denominator*denominator);
    float vis = .5/max(1e-5, nl*sqrt(nv*nv*(1-a2)+a2) + nv*sqrt(nl*nl*(1-a2)+a2));
    return nl*((1-fresnel)*(1-metal)*albedo/3.14159265 + D*vis*fresnel);
}
// Stabilize receiver bias in world texels. The last part of each
// cascade overlaps its successor so a camera move has no hard seam.
float visibility(float3 P,float3 geometricN,float side) {
    ConstantBuffer<SceneInputs> c=ResourceDescriptorHeap[_bidx(0)];
    if(c.direction.w<.5 || (uint(side)&1u)==0) return 1;
    float result=0, remaining=1;
    [loop] for (uint i=0;i<uint(c.direction.w);i++) {
        float4 opt=c.shadowInfo[i];
        float3 coord=mul(float4(P+geometricN*opt.x,1),i==0?c.light:c.farLight[max(i,1u)-1u]).xyz;
        float edge=max(abs(coord.x),abs(coord.y));
        if(edge>=1 || coord.z<=0 || coord.z>=1) continue;
        Texture2D<float> depth=ResourceDescriptorHeap[NonUniformResourceIndex(_bidx(16+i))];
        uint w,h;depth.GetDimensions(w,h);
        float2 at=(coord.xy*float2(.5,-.5)+.5)*float2(w,h)-.5;
        // Factor the same separable 3x3 tent into four bilinear PCF
        // comparisons. Each axis combines the left and center weights.
        SamplerComparisonState cmp=SamplerDescriptorHeap[_bidx(15)];
        float2 center=floor(at+.5), f=at-center;
        float2 left=.5-f, right=.5+f, pair=left+1.5-abs(f);
        float2 lo=(center+.5-left/pair)/float2(w,h);
        float2 hi=(center+1.5)/float2(w,h);
        float2 weight=right/(pair+right);
        float z=coord.z-opt.y;
        float lit=lerp(
            lerp(depth.SampleCmpLevelZero(cmp,lo,z),depth.SampleCmpLevelZero(cmp,float2(hi.x,lo.y),z),weight.x),
            lerp(depth.SampleCmpLevelZero(cmp,float2(lo.x,hi.y),z),depth.SampleCmpLevelZero(cmp,hi,z),weight.x),weight.y);
        float a=remaining*(1-smoothstep(.85,1,edge));
        result+=a*lit;
        remaining-=a;
        if(remaining<.001) break;
    }
    return result+remaining;
}
float3 environment(float3 d, float mip) {
    Texture2D<float4> img=ResourceDescriptorHeap[_bidx(13)];
    SamplerState smp=SamplerDescriptorHeap[_bidx(14)];
    float2 uv=float2(atan2(d.z,d.x)*.15915494+.5,asin(clamp(d.y,-1,1))*.31830989+.5);
    return max(0,img.SampleLevel(smp,uv,mip).rgb);
}
struct Output {
    float4 scene:SV_Target0;
#if HOST && !MIRROR
    float4 indirect:SV_Target1;
#if VELOCITY
    float2 motion:SV_Target2;
#endif
#ifdef TARGET_albedo
    float4 albedo:TARGET_albedo;
    float4 specular:TARGET_specular;
    float4 normal:TARGET_normal;
#endif
#ifdef TARGET_diffuse
    float4 diffuse:TARGET_diffuse;
#endif
#ifdef TARGET_metalRough
    float4 metalRough:TARGET_metalRough;
#endif
#ifdef TARGET_viewNormal
    float4 viewNormal:TARGET_viewNormal;
#endif
#endif
};
Output pixel(Vertex v, bool front : SV_IsFrontFace) {
    ConstantBuffer<SceneInputs> c = ResourceDescriptorHeap[_bidx(0)];
    MaterialRow mat=materialAt();
    float4 base = coverage(v,mat);
    if(mat.mirror.a<0) base.rgb=mat.mirror.rgb;
    ${g?.load??""}
#if MIRROR
    clip(dot(float4(v.world,1),c.plane)-.0002);
#endif
    float3 N = normalize(v.normal)*(front ? 1 : -1);
    float3 face=N, indirect=0;
    float3 V = normalize(c.eye.xyz-v.world);
    float3 rgb = base.rgb;
    float guideRough=1,guideMetal=0;
#if HOST && !MIRROR
    if((_args1.z&1u)!=0 && mat.mirror.a>0) {
        Texture2D<float4> tex=ResourceDescriptorHeap[_bidx(24)];
        SamplerState linearClamp=SamplerDescriptorHeap[_bidx(25)];
        float2 uv=v.clipPos.xy*float2(c.probes[1].w,c.probes[2].w);
        rgb=lerp(mat.mirror.rgb,tex.SampleLevel(linearClamp,float2(1-uv.x,uv.y),0).rgb,mat.mirror.a);
    } else
#endif
    ${g?.fragmentNode?`{
        float4 result;
        ${g.fragmentNode}
        rgb=result.rgb;
        base.a=result.a;
    }`:'if (mat.emission.w==0) {'}
    ${g?.fragmentNode?'#if 0':''}
        uint maps=uint(mat.extra.z);
        if ((maps&1u)!=0) {
            float2 normalUV=surfaceUV(v,mat,1);
            float3 n = readMap(3,normalUV).xyz*2-1;
            float3 a = cross(ddy(v.world),N), b = cross(N,ddx(v.world));
            float3 T = a*ddx(normalUV.x) + b*ddy(normalUV.x);
            float3 B = a*ddx(normalUV.y) + b*ddy(normalUV.y);
            float scale = rsqrt(max(1e-14,max(dot(T,T),dot(B,B))))*(front ? 1 : -1);
            N = normalize((T*n.x*mat.extra.x + B*n.y*mat.extra.y)*scale + N*n.z);
        }
        float rough = saturate(mat.params.x*((maps&4u)!=0 ? readMap(5,surfaceUV(v,mat,2)).g:1.));
        float metal = saturate(mat.params.y*((maps&8u)!=0 ? readMap(7,surfaceUV(v,mat,3)).b:1.));
        ${g?.roughnessNode??''}
        ${g?.metalnessNode??''}
        ${g?.metalnessNode?'metal=saturate(metal);':''}
        ${g?.normalNode?`float3 mappedNormal;
        ${g.normalNode}
        float3 right=normalize(float3(c.camera[0].x,c.camera[1].x,c.camera[2].x));
        float3 up=normalize(float3(c.camera[0].y,c.camera[1].y,c.camera[2].y));
        N=normalize(mul(mappedNormal,float3x3(right,up,cross(right,up))));`:''}
        // Filter subpixel variation of the mapped normal to limit glossy sparkle.
        float3 grad=max(abs(ddx(N)),abs(ddy(N)));
        rough=clamp(rough+max(grad.x,max(grad.y,grad.z))*.25,.0525,1.);
        guideRough=rough; guideMetal=metal;
        float shadow=1;
#if TRACE_RAYS
        uint effects=enabledRays(c.plane);
        bool sunRay=(effects&RAY_SUN)!=0;
        if(!sunRay)
#endif
            shadow=visibility(v.world,face,mat.params.w);
        float3 R=reflect(-V,N);
        float3 sky=lerp(c.ambientDown.rgb,c.ambientUp.rgb,N.y*.5+.5);
        float3 radiance=sky;
        if (c.ambientUp.w>0) {
            float3 env=environment(N,6);
            sky+=env*c.ambientUp.w;
            radiance+=environment(normalize(lerp(R,N,rough*rough)),rough*6)*c.ambientUp.w;
        }
#if HOST
        if (c.probes[0].w<3) {
            float3 diff,spec;
            float2 meta;
            tsl_ddgiSample(v.world,N,N,R,DDGI_NORMAL_BIAS,_bidx(20),_bidx(21),_bidx(22),_bidx(23),
                c.probes[0].xyz,c.probes[1].xyz,c.probes[2].xyz,uint(c.probes[0].w),diff,spec,meta);
            sky=lerp(sky,diff/3.14159265,saturate(meta.x));
            float3 room=lerp(spec,radiance*saturate(meta.y*2),smoothstep(.2,.45,meta.y));
            radiance=lerp(radiance,room,saturate(meta.x));
        }
#endif
#if TRACE_RAYS
        _RTScene sceneRT;
        sceneRT.accel=_bidx(26);
        float3 origin=v.world+face*.006;
        if(effects!=0) {
            uint seed=_rtPcg(uint(v.clipPos.x)+uint(v.clipPos.y)*65537u)^_rtPcg(uint(c.plane.y));
            if(sunRay && c.direction.w>0 && (uint(mat.params.w)&1u)!=0 && dot(N,c.direction.xyz)>0)
                shadow=occluded(sceneRT,origin,c.direction.xyz,1000.)?0:1;
            // Thin blended surfaces transmit the underlying HDR color via
            // Three alpha blending. Evaluate the reflected lobe deterministically.
            if(c.plane.w==2 && (_args1.z&256u)==0) {
                if(metal<1) sky=followPath(sceneRT,origin,hemisphere(N,seed),3,seed);
                float3 specDir=normalize(lerp(R,hemisphere(N,seed),rough*rough));
                if(dot(specDir,face)>0) radiance=followPath(sceneRT,origin,specDir,2,seed);
            } else if((effects&RAY_REFLECTION)!=0 && rough<.72 && dot(R,face)>0) {
                radiance=lerp(followPath(sceneRT,origin,R,1,seed),radiance,smoothstep(.3,.72,rough));
            }
        }
#endif
        float nv=saturate(dot(N,V));
        float3 F0=lerp(.04.xxx,base.rgb,metal);
        float3 F=F0+(max(1-rough,F0)-F0)*pow(1-nv,5);
        indirect=sky*base.rgb*(1-metal)*(1-F)+radiance*F*(1-.6*rough);
#if HOST
        if((maps&128u)!=0) indirect+=base.rgb*readMap(32,surfaceUV(v,mat,7)).rgb*mat.baked.y/3.14159265;
        if((maps&64u)!=0) indirect*=1+(readMap(30,surfaceUV(v,mat,6)).r-1)*mat.baked.x;
#endif
        float3 emission=mat.emission.rgb*((maps&16u)!=0 ? readMap(9,surfaceUV(v,mat,4)).rgb:1.xxx);
        ${g?.emissiveNode??''}
        rgb=indirect+emission;
        rgb += direct(base.rgb,N,V,c.direction.xyz,rough,metal)*c.radiance.rgb*shadow;
        // A custom clip position can be unrelated to the world position.
        bool tiled=${g?.vertexNode?'false':'c.tileScale.x>0'};
        uint mask=0, cursor=0;
        if(tiled) {
            uint2 tile=min(uint2(v.clipPos.xy*c.tileScale.xy),uint2(7,4));
            uint id=tile.y*8+tile.x;
            mask=c.lightMasks[id>>2][id&3u];
        }
        [loop] while(tiled ? mask!=0 : cursor<(uint)c.settings.y) {
            uint i;
            if(tiled) { i=firstbitlow(mask); mask&=mask-1u; }
            else { i=cursor++; }
            StructuredBuffer<float4> lights=ResourceDescriptorHeap[_bidx(HOST?35u:17u)];
            float4 source = lights[4*i], energy = lights[4*i+1], cone=lights[4*i+2], shape=lights[4*i+3];
            float3 delta = source.xyz-v.world;
            float d = max(length(delta),.001);
            if(dot(delta,N)<=0 || (source.w>0 && d>=source.w)) continue;
            float atten = 1/max(pow(d,energy.w),.01);
            if(cone.w>=-1) atten*=smoothstep(cone.w,max(cone.w+.00001,shape.x),dot(cone.xyz,-delta/d));
            if (source.w>0) atten *= pow(saturate(1-pow(d/source.w,4)),2);
            if(atten<=0) continue;
#if TRACE_RAYS
            if((effects&RAY_LOCAL)!=0 && shape.y>0 && (uint(mat.params.w)&1u)!=0 && d>.02 && occluded(sceneRT,origin,delta/d,d-.01)) continue;
#endif
            rgb += direct(base.rgb,N,V,delta/d,rough,metal)*energy.rgb*atten;
        }
    }
    ${g?.fragmentNode?'#endif':''}
    if(mat.extra.w>0 && c.settings.z>0) {
        float z = distance(c.eye.xyz,v.world);
        float f = c.settings.w>0 ? 1-exp(-pow(z*c.settings.w,2)) : smoothstep(c.fog.w,c.settings.z,z);
        rgb = lerp(rgb,c.fog.rgb,f);
        indirect*=1-f;
    }
    Output o;
    o.scene=float4(rgb,base.a);
#if HOST && !MIRROR
    o.indirect=float4(indirect,base.a);
#if VELOCITY
    o.motion=v.previous.w>1e-5?v.current.xy/v.current.w-v.previous.xy/v.previous.w:0;
#endif
#ifdef TARGET_diffuse
    o.diffuse=base;
#endif
#ifdef TARGET_metalRough
    o.metalRough=float4(guideMetal,guideRough,0,1);
#endif
#ifdef TARGET_viewNormal
    float3 axisX=normalize(float3(c.camera[0].x,c.camera[1].x,c.camera[2].x));
    float3 axisY=normalize(float3(c.camera[0].y,c.camera[1].y,c.camera[2].y));
    o.viewNormal=float4(mul(float3x3(axisX,axisY,cross(axisX,axisY)),N),1);
#endif
#ifdef TARGET_albedo
    o.albedo=float4(base.rgb*(1-guideMetal),1);
    o.specular=float4(lerp(.04.xxx,base.rgb,guideMetal),1);
    o.normal=float4(N,guideRough);
#endif
#endif
    return o;
}
#endif
#endif
`;
}
export const frameSurface=surfaceSource();
