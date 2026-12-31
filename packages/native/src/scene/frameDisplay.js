// One linear HDR scene. Only the display pass maps brightness and encodes sRGB.
// The exposure curve follows engine/render/exposureCore.js. AgX / Neutral
// and horizon integration follow Three r188 ToneMappingFunctions and GTAONode.
import { HLSL_PREAMBLE } from '../HLSLNodeBuilder.js';

export function displayShader(g=null,width=0,height=0) {
  return HLSL_PREAMBLE + `
struct OutputParams {
    float4 projection;  // 1 / M00, 1 / M11, M22, M32
    float4 origin;      // projection offsets, orthographic, frame seconds
    float4 display;     // gain, operator, AO strength, AO world radius
    float4 range;       // metering key, compensation, low and high gains
    float4 adapt;       // pivot, keep dark, keep bright, max lift
    float4 speeds;      // adaptation up/down, fresh, unused
};
float4 screenVertex(uint id:SV_VertexID) : SV_Position {
    return float4(id==1?3:-1, id==2?-3:1, 0, 1);
}
float4 accumulate(float4 pos:SV_Position) : SV_Target0 {
    ConstantBuffer<OutputParams> c=ResourceDescriptorHeap[_bidx(0)];
    Texture2D<float4> sampleImage=ResourceDescriptorHeap[_bidx(1)];
    Texture2D<float4> historyImage=ResourceDescriptorHeap[_bidx(2)];
    Texture2D<float4> bounce=ResourceDescriptorHeap[_bidx(3)];
    Texture2D<float> depth=ResourceDescriptorHeap[_bidx(4)];
    Texture2D<float2> motion=ResourceDescriptorHeap[_bidx(5)];
    int2 p=int2(pos.xy);
    float3 value=sampleImage[p].rgb;
    float d=depth[p];
    float z=c.origin.z>0 ? (c.projection.w-d)/c.projection.z : c.projection.w/(d+c.projection.z);
    z=clamp(z,0.,65504.);
    if(c.origin.w>1) return float4(lerp(historyImage[p].rgb,value,rcp(c.origin.w)),z);
    if(c.speeds.z==0 || d>=1) return float4(value,z);
    uint w,h;
    sampleImage.GetDimensions(w,h);
    int2 size=int2(w,h);
    float2 shift=motion[p]*float2(.5,-.5)*size;
    float2 uv=pos.xy-shift;
    int2 q=int2(uv);
    // Depth rejection before fetching neighbors. Keep the current direct
    // component sharp and filter only variations of the sampled light.
    float3 center=bounce[p].rgb;
    float3 sum=center*2, lo=value, hi=value;
    float total=2;
    [unroll] for(int i=0;i<4;++i) {
        int2 a=clamp(p+int2(i==0?-1:i==1?1:0,i==2?-1:i==3?1:0),0,size-1);
        float dz=abs(depth[a]-d);
        float weight=saturate(1-dz/max(.00001,abs(d+c.projection.z)*.035));
        float3 light=bounce[a].rgb;
        float3 other=sampleImage[a].rgb;
        float3 diff=abs((value-center)-(other-light));
        weight/=1+12*max(diff.x,max(diff.y,diff.z));
        sum+=light*weight;
        total+=weight;
        other=lerp(value,other,weight);
        lo=min(lo,other); hi=max(hi,other);
    }
    float3 filtered=max(0,value-center+sum/total);
    if(all(uv>=0) && all(uv<size)) {
        float4 old=historyImage[q];
        if(abs(old.a-z)<.025+.045*z) {
            float3 margin=(hi-lo)*.125+.001;
            filtered=lerp(filtered,clamp(old.rgb,lo-margin,hi+margin),.78);
        }
    }
    return float4(filtered,z);
}
float luminance(float3 c) { return dot(c,float3(.2126,.7152,.0722)); }

float meter(float4 pos:SV_Position) : SV_Target0 {
    ConstantBuffer<OutputParams> e = ResourceDescriptorHeap[_bidx(0)];
    Texture2D<float4> img = ResourceDescriptorHeap[_bidx(1)];
    Texture2D<float> history = ResourceDescriptorHeap[_bidx(2)];
    uint w,h; img.GetDimensions(w,h);
    float sum=0;
    // Fixed GPU reduction over the HDR image. Trim black bars and specular peaks.
    for (uint i=0;i<144;i++) {
        int2 q=int2((float2(i%16,i/16)+.5)*float2(w,h)/float2(16,9));
        sum+=clamp(log2(max(luminance(img.Load(int3(q,0)).rgb),1e-6)),-12,12);
    }
    float avg=sum/144, away=avg-log2(max(e.adapt.x,1e-5));
    float lift=clamp(away*(away<0 ? e.adapt.y:e.adapt.z),-2.4,e.adapt.w);
    float target=clamp(e.range.x*exp2(lift-avg+e.range.y),e.range.z,e.range.w);
    if(e.speeds.z>0) return target;
    float was=max(history.Load(0),1e-6);
    float weight=1-exp(-e.origin.w*(target>was?e.speeds.x:e.speeds.y));
    return clamp(exp2(lerp(log2(was),log2(target),weight)),e.range.z,e.range.w);
}

float3 toneMap(float3 x, uint op) {
    x=max(x,0);
    if(op==0 || op==1) return saturate(x);
    if(op==2) return x/(1+x);
    if(op==3) { x=max(0,x-.004); return pow(x*(6.2*x+.5)/(x*(6.2*x+1.7)+.06),2.2); }
    if(op==4) {
        x=mul(x/.6,float3x3(.59719,.076,.0284,.35458,.90834,.13383,.04823,.01566,.83777));
        x=(x*(x+.0245786)-.000090537)/(x*(.983729*x+.432951)+.238081);
        return saturate(mul(x,float3x3(1.60475,-.10208,-.00327,-.53108,1.10813,-.07276,-.07367,-.00605,1.07602)));
    }
    if(op==7) {
        float m=min(x.r,min(x.g,x.b));
        x-=m<.08 ? m-6.25*m*m : .04;
        float p=max(x.r,max(x.g,x.b));
        if(p<.76) return x;
        float n=1-.0576/(p-.52);
        return lerp(x*(n/p),n.xxx,1-1/(.15*(p-n)+1));
    }
    x=mul(x,float3x3(.6274,.0691,.0164,.3293,.9195,.088,.0433,.0113,.8956));
    x=mul(x,float3x3(.856627,.137319,.111898,.095121,.761242,.076799,.048252,.101439,.811302));
    x=saturate((log2(max(x,1e-10))+12.47393)/16.5);
    x=((((((15.5*x-40.14)*x+31.96)*x-6.868)*x+.4298)*x+.1191)*x-.00232);
    x=mul(x,float3x3(1.127101,-.141330,-.141330,-.110607,1.157824,-.110607,-.016494,-.016494,1.251936));
    x=pow(max(x,0),2.2);
    return saturate(mul(x,float3x3(1.6605,-.1246,-.0182,-.5876,1.1329,-.1006,-.0728,-.0083,1.1187)));
}

float3 positionAt(int2 at, float2 dims) {
    ConstantBuffer<OutputParams> c=ResourceDescriptorHeap[_bidx(0)];
    Texture2D<float> depth=ResourceDescriptorHeap[_bidx(3)];
    at=clamp(at,0,int2(dims)-1);
    float d=depth.Load(int3(at,0));
    float2 xy=(float2(at)+.5)/dims*float2(2,-2)+float2(-1,1)-c.origin.xy;
    bool ortho=c.origin.z>0;
    float z=ortho?(c.projection.w-d)/c.projection.z:c.projection.w/min(-1e-9,d+c.projection.z);
    return float3(xy*c.projection.xy*(ortho?1:z),-z);
}
float ambientVisibility(int2 at, float2 dims, float radius) {
    ConstantBuffer<OutputParams> c=ResourceDescriptorHeap[_bidx(0)];
    float3 P=positionAt(at,dims);
    float3 u=positionAt(at+int2(1,0),dims)-P,v=P-positionAt(at-int2(1,0),dims);
    float3 r=P-positionAt(at+int2(0,1),dims),s=positionAt(at-int2(0,1),dims)-P;
    float3 N=cross(abs(u.z)<abs(v.z)?u:v,abs(r.z)<abs(s.z)?r:s);
    float n2=dot(N,N);
    if(n2<1e-16) return 1;
    N*=rsqrt(n2);
    float3 V=c.origin.z>0?float3(0,0,1):normalize(-P);
    float reach=min(96.,.5*dims.y*radius/(c.projection.y*(c.origin.z>0 ? 1:max(.01,-P.z))));
    if(reach<2) return 1;
    float sum=0;
    [unroll] for(int i=0;i<3;++i) {
        float angle=(i+.37)*1.04719755;
        float2 d=float2(cos(angle),sin(angle));
        float3 B=normalize(cross(V,float3(d.x,-d.y,0)));
        float3 T=cross(B,V);
        float2 pn=float2(dot(N,V),dot(N,T));
        float len=max(length(pn),.0001);
        pn/=len;
        float gamma=asin(clamp(pn.y,-1,1));
        float2 h=float2(-pn.y,pn.y);
        [unroll] for(int side=0;side<2;side++) {
            [unroll] for(int j=1;j<=4;j++) {
                float stepPx=1+reach*(j*j/16.);
                float3 delta=positionAt(at+int2(round(d*(side?-stepPx:stepPx))),dims)-P;
                float d2=dot(delta,delta);
                float horizon=dot(delta,V)*rsqrt(max(d2,1e-9))-.025;
                h[side]+=max(horizon-h[side],0)*saturate(1-d2/(radius*radius));
            }
        }
        float2 a=acos(clamp(h,-1,1))*float2(2,-2);
        float2 integral=pn.x-cos(a-gamma)+a*pn.y;
        sum+=len*(integral.x+integral.y)*.25;
    }
    return saturate(sum/3);
}
${g?`float graphDepth(int2 location) {
    Texture2D<float> d=ResourceDescriptorHeap[_bidx(3)];
    return d.Load(int3(location,0));
}
${g.header}`:''}
float4 outputColor(float4 pixel:SV_Position):SV_Target0 {
    ConstantBuffer<OutputParams> c=ResourceDescriptorHeap[_bidx(0)];
    Texture2D<float4> img=ResourceDescriptorHeap[_bidx(1)];
    Texture2D<float4> indirect=ResourceDescriptorHeap[_bidx(2)];
    uint w,h; img.GetDimensions(w,h);
    ${g?`float2 graphSize=float2(${width},${height});
    float2 graphUV=pixel.xy/graphSize;
    int2 at=int2(graphUV*float2(w,h));
    ${g.load}`:'int2 at=int2(pixel.xy);'}
    float3 col=img.Load(int3(at,0)).rgb;
    uint rw,rh; indirect.GetDimensions(rw,rh);
    int2 location=int2(${g?'graphUV*float2(rw,rh)':'pixel.xy*float2(rw,rh)/float2(w,h)'});
    float3 diffuse=indirect.Load(int3(location,0)).rgb;
    if(c.display.z>0 && any(diffuse>0)) {
        float visibility=ambientVisibility(location,float2(rw,rh),c.display.w);
        col-=diffuse*saturate((1-visibility)*c.display.z);
    }
    ${g?`float4 linearColor=float4(col,1);
    ${g.hdr??''}
    col=linearColor.rgb;`:''}
    ${g?.linear?'return linearColor;\n#if 0':''}
    float exposure=c.display.x;
    if(c.speeds.w>0) {
        Texture2D<float> measured=ResourceDescriptorHeap[_bidx(4)];
        exposure*=measured.Load(0);
    }
    float3 x=toneMap(col*exposure,uint(c.display.y));
    float4 encoded=float4(lerp(x*12.92,1.055*pow(x,1./2.4)-.055,step(.0031308,x)),1);
    ${g?.ldr??""}
    return encoded;
    ${g?.linear?"#endif":""}
}
// Subpixel directional filter works on the display image. No transparent-edge
// history and no camera jitter in the data consumed by picking or by mirrors.
float4 antialias(float4 pixel:SV_Position):SV_Target0 {
    Texture2D<float4> img=ResourceDescriptorHeap[_bidx(0)];
    SamplerState filter=SamplerDescriptorHeap[_bidx(1)];
    uint w,h;img.GetDimensions(w,h);
    float2 stepUV=1./float2(w,h), uv=pixel.xy*stepUV;
    float3 m=img.SampleLevel(filter,uv,0).rgb;
    ConstantBuffer<OutputParams> c=ResourceDescriptorHeap[_bidx(2)];
    if(c.speeds.z==0) return float4(m,1);
    float3 nw=img.SampleLevel(filter,uv-stepUV,0).rgb;
    float3 ne=img.SampleLevel(filter,uv+stepUV*float2(1,-1),0).rgb;
    float3 sw=img.SampleLevel(filter,uv+stepUV*float2(-1,1),0).rgb;
    float3 se=img.SampleLevel(filter,uv+stepUV,0).rgb;
    float4 l=float4(luminance(nw),luminance(ne),luminance(sw),luminance(se));
    float y=luminance(m), lo=min(y,min(min(l.x,l.y),min(l.z,l.w))), hi=max(y,max(max(l.x,l.y),max(l.z,l.w)));
    if (hi-lo<max(.028,.09*hi)) return float4(m,1);
    float2 dir=float2(l.z+l.w-l.x-l.y,l.x+l.z-l.y-l.w);
    dir=clamp(dir/(min(abs(dir.x),abs(dir.y))+max(dot(l,.03125.xxxx),.008)),-8,8)*stepUV;
    float3 a=.5*(img.SampleLevel(filter,uv-dir/6,0).rgb+img.SampleLevel(filter,uv+dir/6,0).rgb);
    float3 b=.5*a+.25*(img.SampleLevel(filter,uv-dir*.5,0).rgb+img.SampleLevel(filter,uv+dir*.5,0).rgb);
    float yb=luminance(b);
    float sub=saturate(abs(dot(l,.25.xxxx)-y)/(hi-lo));
    return float4(lerp(yb<lo||yb>hi?a:b,(nw+ne+sw+se)*.25,.38*sub*sub),1);
}
`;
}
export const displaySource=displayShader();
