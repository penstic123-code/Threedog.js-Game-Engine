// The resident surface stores position, normal, UV and color interleaved.
// Adapt that layout to the engine's existing DDGI trace/update/sample kernels.
import { HLSL_PREAMBLE } from '../HLSLNodeBuilder.js';
import { RAY_MASK_SHADOW } from '../raySceneRules.js';
import { probeKernels } from '../wheels/ddgiHlsl.js';

const uniforms = `
struct ProbeView {
    float4 origin[3], rotation[3];
    float4 sun, power, upper, lower;
    uint4 cycle;
};
#define PROBE_ARGS c.origin[0].xyz,c.origin[1].xyz,c.origin[2].xyz,c.rotation[0].xyz,c.rotation[1].xyz,c.rotation[2].xyz
`;

const scene = `
struct _RTScene { uint accel; };
struct _RTHit { float3 pos, N, V, albedo, emissive; float t; bool front; };
struct HitSurface { uint4 buffers; float4 tint, emission, uvx, uvy; uint4 alpha; float4 alphaX,alphaY; };
// Same any-hit contract as rtHlsl, adapted to the resident interleaved stream.
bool acceptsCutout(uint item,uint primitive,float2 f) {
    StructuredBuffer<HitSurface> refs=ResourceDescriptorHeap[_bidx(2)];
    HitSurface m=refs[item];
    ByteAddressBuffer vertices=ResourceDescriptorHeap[NonUniformResourceIndex(m.buffers.x)];
    ByteAddressBuffer indices=ResourceDescriptorHeap[NonUniformResourceIndex(m.buffers.y)];
    uint3 offs=indices.Load3(4*(asuint(m.uvx.w)+3*primitive))*48;
    float2 a=asfloat(vertices.Load2(offs.x+24));
    float2 b=asfloat(vertices.Load2(offs.y+24));
    float2 d=asfloat(vertices.Load2(offs.z+24));
    float3 uv=float3(a+(b-a)*f.x+(d-a)*f.y,1);
    Texture2D<float4> tex=ResourceDescriptorHeap[NonUniformResourceIndex(m.buffers.z)];
    SamplerState smp=SamplerDescriptorHeap[NonUniformResourceIndex(m.buffers.w)];
    Texture2D<float4> mask=ResourceDescriptorHeap[NonUniformResourceIndex(m.alpha.x)];
    SamplerState maskSampler=SamplerDescriptorHeap[NonUniformResourceIndex(m.alpha.y)];
    float result=m.tint.w*tex.SampleLevel(smp,float2(dot(uv,m.uvx.xyz),dot(uv,m.uvy.xyz)),0).a;
    result*=mask.SampleLevel(maskSampler,float2(dot(uv,m.alphaX.xyz),dot(uv,m.alphaY.xyz)),0).g;
    if(m.alpha.w) {
        float3 alphas=asfloat(uint3(vertices.Load(offs.x+44),vertices.Load(offs.y+44),vertices.Load(offs.z+44)));
        result*=dot(alphas,float3(1-f.x-f.y,f));
    }
    return result>=asfloat(m.alpha.z);
}
static const uint RT_SURF_PROBE=1;
uint _rtPcg(uint x) { return (x*747796405u+2891336453u) ^ (x>>16); }
float _rtLum(float3 x) { return dot(x,float3(.2126,.7152,.0722)); }
float3 _rtSky(_RTScene s,float3 d) {
    ConstantBuffer<ProbeView> c=ResourceDescriptorHeap[_bidx(0)];
    float3 a=lerp(c.lower.xyz,c.upper.xyz,d.y*.5+.5);
    if(c.upper.w>0) {
        Texture2D<float4> sky=ResourceDescriptorHeap[_bidx(3)];
        SamplerState smp=SamplerDescriptorHeap[_bidx(4)];
        float2 uv=float2(atan2(d.z,d.x)*.15915494+.5,asin(clamp(d.y,-1,1))*.31830989+.5);
        a+=min(sky.SampleLevel(smp,uv,0).rgb,16)*c.upper.w;
    }
    return a;
}
bool _rtTraceHitEx(_RTScene s,float3 O,float3 D,float nearD,float farD,float2 cone,uint purpose,out _RTHit h) {
    h=(_RTHit)0;
    RaytracingAccelerationStructure tlas=ResourceDescriptorHeap[s.accel];
    RayDesc ray; ray.Origin=O; ray.Direction=D; ray.TMin=nearD; ray.TMax=farD;
    RayQuery<RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> q;
    q.TraceRayInline(tlas,RAY_FLAG_NONE,255,ray);
    while(q.Proceed()) {
        if(q.CandidateType()==CANDIDATE_NON_OPAQUE_TRIANGLE &&
            acceptsCutout(q.CandidateInstanceID(),q.CandidatePrimitiveIndex(),q.CandidateTriangleBarycentrics()))
            q.CommitNonOpaqueTriangleHit();
    }
    if(q.CommittedStatus()!=COMMITTED_TRIANGLE_HIT) return false;
    StructuredBuffer<HitSurface> refs=ResourceDescriptorHeap[_bidx(2)];
    HitSurface m=refs[q.CommittedInstanceID()];
    ByteAddressBuffer vertices=ResourceDescriptorHeap[NonUniformResourceIndex(m.buffers.x)];
    ByteAddressBuffer indices=ResourceDescriptorHeap[NonUniformResourceIndex(m.buffers.y)];
    uint3 offs=indices.Load3(4*(asuint(m.uvx.w)+3*q.CommittedPrimitiveIndex()))*48;
    float3 p0=asfloat(vertices.Load3(offs.x));
    float3 p1=asfloat(vertices.Load3(offs.y));
    float3 p2=asfloat(vertices.Load3(offs.z));
    float3 n=normalize(mul(cross(p1-p0,p2-p0),(float3x3)q.CommittedWorldToObject3x4()));
    h.front=dot(n,D)<0;
    if(m.uvy.w>0) { if(!h.front)n=-n; h.front=true; }
    float2 uv0=asfloat(vertices.Load2(offs.x+24)),uv1=asfloat(vertices.Load2(offs.y+24)),uv2=asfloat(vertices.Load2(offs.z+24));
    float2 f=q.CommittedTriangleBarycentrics();
    float3 uv=float3(uv0+(uv1-uv0)*f.x+(uv2-uv0)*f.y,1);
    float2 st=float2(dot(uv,m.uvx.xyz),dot(uv,m.uvy.xyz));
    Texture2D<float4> tex=ResourceDescriptorHeap[NonUniformResourceIndex(m.buffers.z)];
    SamplerState samp=SamplerDescriptorHeap[NonUniformResourceIndex(m.buffers.w)];
    h.t=q.CommittedRayT();
    h.N=n; h.V=-D; h.pos=O+D*h.t;
    h.albedo=m.tint.rgb*tex.SampleLevel(samp,st,2).rgb;
    h.emissive=m.emission.rgb;
    return true;
}
bool occluded(_RTScene s,float3 O,float3 L,float maxD) {
    RaytracingAccelerationStructure tlas=ResourceDescriptorHeap[s.accel];
    RayDesc ray; ray.Origin=O;ray.Direction=L;ray.TMin=.002;ray.TMax=maxD;
    RayQuery<RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH|RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> q;
    q.TraceRayInline(tlas,RAY_FLAG_NONE,${RAY_MASK_SHADOW},ray);
    while(q.Proceed()) {
        if(q.CandidateType()==CANDIDATE_NON_OPAQUE_TRIANGLE &&
            acceptsCutout(q.CandidateInstanceID(),q.CandidatePrimitiveIndex(),q.CandidateTriangleBarycentrics()))
            q.CommitNonOpaqueTriangleHit();
    }
    return q.CommittedStatus()==COMMITTED_TRIANGLE_HIT;
}
float3 _rtDirectRadianceEx(_RTScene s,_RTHit h,inout uint seed,bool probe) {
    ConstantBuffer<ProbeView> c=ResourceDescriptorHeap[_bidx(0)];
    float3 O=h.pos+.012*h.N;
    float3 power=0;
    float n=saturate(dot(c.sun.xyz,h.N));
    // DDGI evaluates visibility independently. Secondary reflection hits
    // honor the main view's selection, including the local shadow switch.
    bool sunVisibility=c.sun.w>=.5, localVisibility=true;
#if TRACE_RAYS
    uint effects=enabledRays(c.plane);
    sunVisibility=sunVisibility && (effects&RAY_SUN)!=0;
    localVisibility=(effects&RAY_LOCAL)!=0;
#endif
    if(n>0 && (!sunVisibility || !occluded(s,O,c.sun.xyz,150))) power=n*c.power.xyz;
    [loop] for(uint k=0;k<uint(c.lower.w);++k) {
        StructuredBuffer<float4> lights=ResourceDescriptorHeap[_bidx(10)];
        float4 l=lights[k*4],e=lights[k*4+1],cone=lights[k*4+2],shape=lights[k*4+3];
        float3 to=l.xyz-O;
        float d=max(length(to),.03);
        float cosL=saturate(dot(to/d,h.N));
        if(cosL==0 || (l.w>0 && d>=l.w)) continue;
        float atten=l.w>0?pow(saturate(1-pow(d/l.w,4)),2):1;
        if(cone.w>=-1) atten*=smoothstep(cone.w,max(cone.w+.00001,shape.x),dot(cone.xyz,-to/d));
        if(atten<=0) continue;
        if(localVisibility && shape.y>0 && occluded(s,O,to/d,d-.01)) continue;
        power+=e.xyz*cosL*atten/max(.01,pow(d,e.w));
    }
    return h.albedo*power/3.14159265;
}
`;
const trace = scene + probeKernels.traceSrc + `
[numthreads(64,1,1)]
void runTrace(uint id:SV_DispatchThreadID) {
    ConstantBuffer<ProbeView> c=ResourceDescriptorHeap[_bidx(0)];
    _RTScene s;s.accel=_bidx(1);
    RWStructuredBuffer<float4> dst=ResourceDescriptorHeap[_bidx(9)];
    tsl_ddgiTrace(s,id,c.cycle.x,c.cycle.y,c.cycle.z,PROBE_ARGS,_bidx(5),_bidx(6),_bidx(7),_bidx(8),dst);
}
`;
const update = probeKernels.updateSrc + `
[numthreads(64,1,1)]
void runUpdate(uint3 g:SV_GroupID,uint i:SV_GroupIndex) {
    ConstantBuffer<ProbeView> c=ResourceDescriptorHeap[_bidx(0)];
    RWStructuredBuffer<float4> sh=ResourceDescriptorHeap[_bidx(2)];
    RWStructuredBuffer<float2> dist=ResourceDescriptorHeap[_bidx(3)];
    RWStructuredBuffer<float4> meta=ResourceDescriptorHeap[_bidx(4)];
    RWStructuredBuffer<uint4> key=ResourceDescriptorHeap[_bidx(5)];
    tsl_ddgiUpdate(g.x,i,c.cycle.x,c.cycle.z,PROBE_ARGS,_bidx(1),sh,dist,meta,key);
}
`;

export const probeSource = HLSL_PREAMBLE + uniforms + probeKernels.sampleSrc;
export { trace, update };

// Same hit records, light evaluation and DXR masks as the probe kernel.
// The raster hit provides the first vertex of the path. Secondary hits use
// the scene's shared TLAS, with cosine-weighted sampling for diffuse bounces.
export const surfaceRays=scene.replaceAll('ProbeView','SceneInputs')
  .replaceAll('c.lower.w','c.settings.y').replaceAll('c.lower','c.ambientDown')
  .replaceAll('c.upper','c.ambientUp').replaceAll('c.sun','c.direction').replaceAll('c.power','c.radiance')
  .replaceAll('_bidx(10)','_bidx(35)')
  .replaceAll('_bidx(2)','_bidx(27)').replaceAll('_bidx(3)','_bidx(13)').replaceAll('_bidx(4)','_bidx(14)')+`
float randomRay(inout uint s) {
    s=s*747796405u+2891336453u;
    uint v=((s>>((s>>28u)+4u))^s)*277803737u;
    return float((v>>22u)^v)*2.32830643654e-10;
}
float3 hemisphere(float3 n,inout uint s) {
    float u=randomRay(s), angle=6.2831853*randomRay(s);
    float3 t=normalize(cross(abs(n.y)>.99 ? float3(0,0,1):float3(0,1,0),n));
    return sqrt(u)*(cos(angle)*t+sin(angle)*cross(n,t))+sqrt(1-u)*n;
}
float3 followPath(_RTScene sceneRT,float3 O,float3 D,uint depth,inout uint seed) {
    float3 value=0, weight=1;
    [loop] for(uint j=0;j<depth;j++) {
        _RTHit h;
        if(!_rtTraceHitEx(sceneRT,O,D,.002,1000,0,0,h)) {
            value+=weight*_rtSky(sceneRT,D);
            break;
        }
        if(!h.front) break;
        value+=weight*(h.emissive+_rtDirectRadianceEx(sceneRT,h,seed,false));
        if(j+1==depth) break;
        weight*=saturate(h.albedo);
        if(!any(weight)) break;
        O=h.pos+.006*h.N;
        D=hemisphere(h.N,seed);
    }
    return min(value,128.);
}
`;
