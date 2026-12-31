#pragma once
#include "scene_frame.h"
#include "scene_resident.h"
#include "scene_planes.h"
#include "scene_coverage.h"
#include <algorithm>
#include <array>
#include <cstring>

namespace {
using Matrix = std::array<double,16>;
using Vec = std::array<double,3>;
using Float4 = std::array<float,4>;

Vec difference(Vec a, Vec b) { return {a[0]-b[0], a[1]-b[1], a[2]-b[2]}; }
Vec cross(Vec a, Vec b) { return {a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]}; }
double dot(Vec a, Vec b) { return a[0]*b[0]+a[1]*b[1]+a[2]*b[2]; }
Vec normalize(Vec a) {
    double length = std::sqrt(dot(a,a));
    if (!(length > 1e-10) || !std::isfinite(length)) fail("invalid resident view direction");
    for (double& v : a) v /= length;
    return a;
}
Float4 xyz(Vec v) { return {float(v[0]),float(v[1]),float(v[2]),0}; }
Matrix viewProjection(Vec eye, Vec z, const Matrix& projection, const Vec* right = nullptr) {
    const Vec x = right ? *right : normalize(cross(std::abs(z[1]) > .99999999 ? Vec{0,0,1} : Vec{0,1,0},z));
    const Vec y = normalize(cross(z,x));
    Matrix view{x[0],y[0],z[0],0, x[1],y[1],z[1],0, x[2],y[2],z[2],0, -dot(x,eye),-dot(y,eye),-dot(z,eye),1};
    Matrix result;
    worldProduct(result.data(), projection.data(), view.data());
    return result;
}
struct MaterialInputs {
    Float4 tint, params, emission, uvx, uvy, extra, baked;
    std::array<Float4,14> transforms;
};
// Ordered exactly like framePipelines. All scene views share these classes.
enum PassKind : size_t { SolidDepth, MaskedDepth, Opaque, Cutout, Blend, MirrorOpaque, MirrorCutout, MirrorBlend, PassCount };
using FacePipelines=std::array<uint32_t,3>; // cull back, front, none
struct Surface : MaterialInputs {
    uint32_t slot, vb, ib, count, first, blas, rayFlags, mirror;
    double order=0;
    uint32_t rayIndex=0,batch=0,variant=0,graph=0,secondary=0,prevVertex=0;
    uint64_t deformedAt=0;
    Float4 mix;
    bool cast, blend, cull, extended;
    void setMaterial(const MaterialInputs& m) {
        if(m.baked[2] && !secondary) fail("secondary UV binding missing");
        static_cast<MaterialInputs&>(*this)=m;
        extended=(uint32_t(extra[2])&192) || baked[2];
    }
    std::array<uint32_t,16> maps;
    std::array<double,6> bounds;
    SceneCover coverage;
    struct Cell { std::array<double,6> bounds; int winding; };
    std::vector<Cell> cells;
    std::vector<std::array<double,6>> localBounds;
    PassKind passKind(bool shadow,bool reflected) const {
        if (shadow) return params[2]>0 ? MaskedDepth : SolidDepth;
        if (reflected) return blend ? MirrorBlend : params[2]>0 ? MirrorCutout : MirrorOpaque;
        return blend ? Blend : params[2]>0 ? Cutout : Opaque;
    }
    static double determinant(const double* m) {
        return m[0]*(m[5]*m[10]-m[6]*m[9])-m[1]*(m[4]*m[10]-m[6]*m[8])+m[2]*(m[4]*m[9]-m[5]*m[8]);
    }
    uint32_t facing(const double* m, bool depth) const {
        auto side=(uint32_t(params[3])>>(depth?3:1))&3u;
        if (side>=2) return 2;
        // The sign of the actual instance transform determines winding.
        return side ^ uint32_t(determinant(m)<0);
    }
    bool compatible(const Surface& b) const {
        return prevVertex==b.prevVertex && deformedAt==b.deformedAt && graph==b.graph && variant==b.variant && order==b.order && mirror == b.mirror && mix==b.mix && vb == b.vb && ib == b.ib && count == b.count && first == b.first &&
            maps == b.maps && tint == b.tint && params == b.params && blend == b.blend &&
            emission == b.emission && uvx == b.uvx && uvy == b.uvy && extra == b.extra && baked==b.baked && secondary==b.secondary && transforms==b.transforms;
    }
};
struct Instance { Matrix matrix; Float4 color; int winding; };
struct Slot {
    uint32_t mask;
    bool visible, instanced;
    std::vector<Instance> instances;
    uint32_t first=0, capacity=0;
    // A stationary parent is baked once. Translation needs one shared delta.
    // On a basis change transition to local rows once for the remaining lease.
    std::unique_ptr<Matrix> baked;
    uint32_t composition=0;
    bool rendered=false;
};
struct Target { uint32_t color, depth, shadow; };
struct Result {
    uint32_t visible = 0, casters = 0, mainDraws = 0, shadowDraws = 0;
    uint32_t tested = 0, culled = 0, triangles = 0;
    uint32_t sources=0, shadowSources=0, trimmed=0, updated=0;
    uint32_t probes=0, mirrors=0, exposure=0, reflectionDraws=0, displayDraws=0, tlasReused=0;
    uint32_t shadowTriangles=0, reflectionTriangles=0, rayUpdates=0, rayInstances=0;
    uint32_t rayScans=0, reusedCascades=0, reusedReflections=0, opaqueDepth=0, maskedDepth=0;
    uint32_t coverageTests=0,coverageHidden=0,cellTests=0,cellCulled=0,deformations=0,samples=0;
    uint32_t cascades=0, rayPatches=0, hitBytes=0, historySlot=0, reproject=0, raySun=0;
    uint32_t rangeDraws=0, merged=0, splits=0, instanceTests=0, fineTests=0, cellInside=0, modelBytes=0, materialBytes=0, indexBytes=0;
    uint32_t shadowDirty=0, shadowMoved=0, reflectionDynamic=0, shadowCold=0, hardwareCull=0;
    uint32_t mirrorPixels=0,mirrorTargetPixels=0,mirrorRejected=0,mirrorSkipped=0;
    uint32_t gridSources=0,coveredInstances=0,coverBlocks=0,gridPasses=0,fullLightViews=0;
    uint32_t lightCandidates=0,lightSkipped=0,lightTiles=0;
};
struct Key { uint32_t steps; Vec eye, center; std::vector<Vec> offsets; };

// One view constant per pass. Structured rows keep authored identity even
// when clipping, depth sorting and batching produce different draw orders.
// Same light rows as the raster / ray / probe table. The mask fits the
// remaining space of the existing 256-byte aligned pass allocation.
using LightRow=std::array<Float4,4>;
struct LightGrid {
    Float4 scale;
    std::array<uint32_t,40> masks;
    void project(const std::vector<LightRow>& lights,const Matrix& vp,
                 const nvrhi::TextureDesc& target,const Float4& jitter,Result& work) {
        // Intersect each finite sphere with the half planes at tile edges.
        // No perspective divide: includes lights straddling the camera.
        masks.fill(0);
        uint32_t retained=0;
        for(size_t i=0;i<lights.size();++i) {
            const auto& p=lights[i][0];
            int lo[2]={0,0},hi[2]={8,5};
            if(p[3]>0) for(int a=0;a<2;++a) {
                const int size=hi[a];
                for(int j=0;j<=size;++j) {
                    const double sign=a?-1.:1.;
                    const double edge=sign*(2.*j/size-1.)-jitter[a];
                    double distance=0,normal=0,scale=1;
                    for(int k=0;k<4;++k) {
                        const double u=vp[k*4+a],v=edge*vp[k*4+3];
                        const double coord=k==3?1.:p[k];
                        distance+=sign*(u-v)*coord;
                        scale+=(std::abs(u)+std::abs(v))*std::abs(coord);
                        if(k<3) normal+=(u-v)*(u-v);
                    }
                    const double radius=p[3]*std::sqrt(normal)+1e-5*scale;
                    if(distance>radius) lo[a]=j;
                    if(distance< -radius) hi[a]=std::min(hi[a],j);
                }
            }
            for(int y=lo[1];y<hi[1];++y) for(int x=lo[0];x<hi[0];++x) {
                masks[y*8+x]|=1u<<i;
                ++retained;
            }
        }
        const auto total=uint32_t(lights.size()*masks.size());
        work.lightCandidates+=total;
        work.lightSkipped+=total-retained;
        if(total!=retained) {
            scale={8.f/target.width,5.f/target.height,0,0};
            work.lightTiles+=uint32_t(masks.size());
        }
    }
};
struct Constants {
    std::array<float,16> camera, light;
    Float4 eye, direction, radiance, ambientUp, ambientDown, fog, settings;
    std::array<std::array<float,16>,3> farLight;
    std::array<Float4,4> shadowInfo;
    std::array<Float4,3> probes;
    Float4 plane;
    LightGrid grid;
};
struct ModelRow {
    std::array<float,16> model;
    Float4 color;
    uint32_t parent; std::array<float,3> translation{};
};
struct MaterialRow { MaterialInputs inputs; Float4 mirror; };
static_assert(sizeof(Constants)==736 && sizeof(ModelRow)==96 && sizeof(MaterialRow)==352);

struct Reader {
    const double* p;
    size_t left;
    double number() {
        if (!left || !std::isfinite(*p) || std::abs(*p) > 1e30) fail("invalid resident frame input");
        --left;
        return *p++;
    }
    uint32_t index() {
        const double v = number();
        if (v < 0 || v > UINT32_MAX || std::floor(v) != v) fail("invalid resident frame index");
        return uint32_t(v);
    }
    Vec vector() { return {number(),number(),number()}; }
    Float4 rgba() { return {float(number()),float(number()),float(number()),float(number())}; }
    MaterialInputs material() {
        MaterialInputs m{rgba(),rgba(),rgba(),rgba(),rgba(),rgba(),rgba(),{}};
        for (auto& row:m.transforms) row=rgba();
        return m;
    }
    SceneCover coverage(const std::array<double,6>& bounds) {
        SceneCover cover;
        cover.bounds=bounds;
        const auto n=index();
        if(n>12) fail("invalid occlusion faces");
        cover.faces.reserve(12*n);
        for(uint32_t j=0;j<12*n;j++) cover.faces.push_back(number());
        return cover;
    }
    Slot slot() {
        Slot s{index(),index()!=0,index()!=0,{}};
        if (s.instanced) {
            const auto n = index();
            if (n > left/20) fail("invalid resident instance count");
            s.instances.resize(n);
            for (auto& inst : s.instances) {
                for (double& v : inst.matrix) v = number();
                inst.color = rgba();
                const double det=Surface::determinant(inst.matrix.data());
                inst.winding=int(det>0)-int(det<0);
            }
        }
        return s;
    }
};
const nvrhi::TextureDesc& texture(uint32_t id, bool target = true) {
    auto& d = get<nvrhi::ITexture>(id)->getDesc();
    if (g_handleKind.at(id) != HandleKind::TextureSrv || d.dimension != nvrhi::TextureDimension::Texture2D ||
        d.sampleCount != 1 || d.arraySize != 1 || (target && d.mipLevels != 1)) fail("invalid resident frame texture");
    return d;
}
void checkMap(uint32_t image, uint32_t sampler) {
    if (texture(image,false).isRenderTarget || g_handleKind.find(sampler) == g_handleKind.end() ||
        g_handleKind.at(sampler) != HandleKind::Sampler) fail("invalid resident texture or sampler");
}
struct OutputParams {
    Float4 projection, origin, display, range, adapt, speeds;
};
struct ReflectionTarget { uint32_t hdr, depth; };
// A compiled expression owns a tail of resource handles. The fixed pass
// inputs remain prefix-compatible with the stock shader and never allocate.
inline std::vector<uint32_t> readBindings(Reader& in) {
    const auto count=in.index();
    if(count>65498 || count>in.left) fail("invalid expression binding count");
    std::vector<uint32_t> handles(count);
    for(auto& id:handles) {
        id=in.index();
        if(!id) fail("missing expression resource");
    }
    return handles;
}
struct DisplayStep {
    uint32_t target, pipeline;
    std::vector<uint32_t> bindings;
};
struct Screen {
    uint32_t layers=0, hdr=0, indirect=0, display=0;
    std::array<uint32_t,4> shadows{};
    std::array<uint32_t,2> history{},accumulation{};
    OutputParams post{};
    std::vector<DisplayStep> effects;
    bool postMotion=false, retainColor=false;
    uint32_t motion=0,depth=0,upscaled=0;
    std::array<uint32_t,6> guides{};
    Float4 jitter{};
    bool reset=false;
    std::function<void()> resolve,tag;
    std::vector<ReflectionTarget> mirrors;
    void read(Reader& in, const Matrix& p) {
        layers=in.index();
        if (layers>4) fail("invalid cascade count");
        for (uint32_t j=1;j<layers;++j) shadows[j]=in.index();
        hdr=in.index(); indirect=in.index(); display=in.index();
        history={in.index(),in.index()};
        accumulation={in.index(),in.index()};
        motion=in.index();
        for(int i=0;i<4;++i) guides[i]=in.index();
        depth=in.index(); upscaled=in.index();
        uint32_t count=in.index();
        if (count>in.left/2) fail("invalid reflection target count");
        for(uint32_t j=0;j<count;++j) mirrors.push_back({in.index(),in.index()});
        post.display=in.rgba(); post.range=in.rgba(); post.adapt=in.rgba(); post.speeds=in.rgba();
        post.projection={float(1/p[0]),float(1/p[5]),float(p[10]),float(p[14])};
        post.origin={float(p[12]),float(p[13]),float(p[15]),float(in.number())};
    }
};
struct View {
    // Main-view policy only. Probes and reflected views have their own
    // visibility, independent of whether a pixel runs any ray queries.
    enum : uint32_t { Sun=1, Local=2, Reflections=4, AllEffects=Sun|Local|Reflections };
    uint32_t rayEffects=AllEffects;
    Screen screen;
    double nearClip=0, farClip=0;
    Matrix projection, ortho;
    Vec sun, radiance;
    double distance;
    uint32_t mask = 1;
    double frame = 0, zoom = 1, lens = 1;
    bool shadows = true, merge = true, ranges = true;
    Float4 clear{}, upper{}, lower{}, fog{}, settings{1,0,0,0};
    Vec right{};
    bool oriented = false, reuse=false, coverage=false;
    uint32_t hiddenLayers=0;
    uint32_t lightRevision=0;
    void read(Reader& in) {
        // Perspective: tan(fov/2) and aspect. Orthographic: half extents.
        const bool orthographic = in.index() != 0;
        const double x = in.number(), y = in.number(), n = in.number(), f = in.number();
        nearClip=n; farClip=f;
        sun = normalize(in.vector());
        radiance = in.vector();
        const double half = in.number(), sn = in.number(), sf = in.number();
        if (!(x>0 && y>0 && (orthographic || n>0) && f>n && half>0 && sf>sn && sn>=0))
            fail("invalid resident camera");
        projection = {1/x,0,0,0, 0,1/y,0,0, 0,0,(orthographic?1.:f)/(n-f),orthographic?0.:-1.,
                      in.number(),in.number(),(orthographic?n:n*f)/(n-f),orthographic?1.:0.};
        ortho = {1/half,0,0,0, 0,1/half,0,0, 0,0,1/(sn-sf),0, 0,0,sn/(sn-sf),1};
        distance = .5*(sf+sn);
        merge = in.index()!=0;
        ranges = in.index()!=0;
        frame = in.number();
        zoom = in.number(); lens = in.number();
        if (zoom<=0) fail("invalid resident zoom");
        mask = in.index();
        shadows = in.index()!=0;
        clear = in.rgba();
        upper = in.rgba();
        lower = in.rgba();
        fog = in.rgba();
        // The previously reserved count lane is overwritten below with the
        // actual light count. Zero keeps legacy v8 packets at full effects.
        settings[0]=float(in.number());
        const auto effects=in.index();
        if(effects>AllEffects) fail("unknown native ray effects");
        if(effects) rayEffects=effects;
        settings[2]=float(in.number()); settings[3]=float(in.number());
        const auto count = in.index();
        settings[1] = float(count);
        lightRevision=in.index();
        oriented = in.index()!=0;
        if (oriented) {
            right = normalize(in.vector());
            reuse=in.index()!=0;
            coverage=in.index()!=0;
            hiddenLayers=in.index();
            screen.read(in,projection);
            const auto displayFlags=in.index();
            if(displayFlags>11) fail("invalid display flags");
            for(uint32_t j=0;j<(displayFlags>>2);++j) screen.guides[4+j]=in.index();
            screen.postMotion=(displayFlags&1)!=0;
            screen.retainColor=(displayFlags&2)!=0;
            const auto steps=in.index();
            if(steps>in.left/3 || (screen.retainColor && steps<2)) fail("invalid display step count");
            for(uint32_t i=0;i<steps;++i) {
                auto target=in.index(), pipeline=in.index();
                if((i+1==steps)!=(target==0)) fail("invalid final display target");
                screen.effects.push_back({target,pipeline,readBindings(in)});
            }
        }
    }
};
struct RayScene {
    uint32_t table=0,mode=0,accumulate=0,samples=0;
    Matrix previousVP{};
    Vec sun{},power{};
    Float4 upper{},lower{},fog{},settings{},clear{};
    uint32_t lightRevision=0;
    std::array<uint32_t,2> history{};
    std::vector<size_t> surfaces;
    // TLAS inputs are per program. A different renderer can take ownership
    // of the device TLAS, so its revision also participates in reuse.
    std::vector<float> poses;
    std::vector<uint32_t> blas, ids;
    uint32_t mask=0;
    uint64_t generation=0;
    bool materialDirty=true, membershipDirty=true;
    std::vector<std::vector<uint32_t>> bySlot;
    std::vector<uint32_t> first, masks, edits;
    uint32_t historySlot=0;
    Vec eye{},axis{};
    std::vector<uint32_t> reads;
};
struct ProbeState {
    uint32_t age=0, firstValid=3, trace=0, update=0, uniform=0, groups=0;
    std::array<uint32_t,10> buffers{};
    std::array<double,3> grid{}, spacing{};
    Vec eye{}, sun{}, power{};
    void read(Reader& in) {
        trace=in.index(); update=in.index(); uniform=in.index();
        grid=in.vector(); spacing=in.vector(); groups=in.index();
        if (groups!=2048 || grid!=Vec{16,8,16}) fail("invalid resident probe layout");
        for(double d: spacing) if (d<=0) fail("invalid probe spacing");
        for(auto& id:buffers) id=in.index();
    }
};
// Private render targets stay alive in the publisher's existing screen scope.
// Only reuse depth while the entire new split fits the saved stabilized map.
struct DepthImage {
    uint32_t id=0, mask=0;
    Vec sun{}, center{};
    double radius=0;
    Matrix light{};
};
// Clip the receiver box against the D3D near plane before dividing by W.
// Extremes occur at retained corners or at one of the 12 edge crossings.
// Keep the original projection and a guard band for bilinear sampling.
inline void includeReceiver(SceneRect& rect,const double* clip,const std::array<double,6>& box,int w,int h) {
    using Corner=std::array<double,4>;
    Corner corners[8];
    auto include=[&](const Corner& p) {
        if(!(p[3]>1e-6) || !std::isfinite(p[0]+p[1]+p[3])) return false;
        const int a=int(std::clamp(.5-.5*p[0]/p[3],0.,1.)*w);
        const int b=int(std::clamp(.5-.5*p[1]/p[3],0.,1.)*h);
        rect.left=std::min(rect.left,std::max(0,a-2));
        rect.right=std::max(rect.right,std::min(w,a+3));
        rect.top=std::min(rect.top,std::max(0,b-2));
        rect.bottom=std::max(rect.bottom,std::min(h,b+3));
        return true;
    };
    bool any=false;
    for(int i=0;i<8;++i) {
        auto& p=corners[i];
        for(int j=0;j<4;++j)
            p[j]=clip[j]*box[i&1?3:0]+clip[j+4]*box[i&2?4:1]+clip[j+8]*box[i&4?5:2]+clip[j+12];
        if(!std::isfinite(p[2])) { rect={0,w,0,h}; return; }
        if(p[2]>=0) {
            if(!include(p)) { rect={0,w,0,h}; return; }
            any=true;
        }
        for(int edge=1;edge<=4;edge*=2) if(i&edge) {
            const auto& q=corners[i^edge];
            if((p[2]<0)==(q[2]<0)) continue;
            const double t=p[2]/(p[2]-q[2]);
            Corner crossPoint;
            for(int j=0;j<4;++j) crossPoint[j]=p[j]+t*(q[j]-p[j]);
            if(!include(crossPoint)) { rect={0,w,0,h}; return; }
        }
    }
    if(!any) rect={0,w,0,h}; // uncertain near-plane contact
}

// Classify in the same local space as the resident instance bounds. Preserve
// ambiguous/intersecting boxes for the exact fragment clip in the shader.
struct MirrorPlane {
    double axis[4], magnitude[4];
    void set(const Float4& plane,const double* m) {
        for(int j=0;j<4;++j) {
            axis[j]=magnitude[j]=0;
            for(int k=0;k<4;++k) {
                const double term=plane[k]*m[4*j+k];
                axis[j]+=term;
                magnitude[j]+=std::abs(term);
            }
        }
    }
    int side(const std::array<double,6>& b) const {
        double lo=axis[3],hi=lo,scale=1+magnitude[3];
        for(int i=0;i<3;++i) {
            lo+=axis[i]*b[axis[i]<0?i+3:i];
            hi+=axis[i]*b[axis[i]<0?i:i+3];
            scale+=magnitude[i]*std::max(std::abs(b[i]),std::abs(b[i+3]));
        }
        return hi < -1e-5*scale ? -1 : lo > .0002+1e-5*scale ? 1 : 0;
    }
};
// Narrow only the CPU clip planes. Preserve the full reflected projection
// for rasterization, including derivatives, texture LOD and screen UVs.
inline Matrix restrictedView(Matrix vp,const SceneRect& rect,const nvrhi::TextureDesc& target) {
    for (size_t i=0;i<16;i+=4) {
        vp[i]=(vp[i]*target.width+vp[i+3]*(double(target.width)-rect.left-rect.right))/(rect.right-rect.left);
        vp[i+1]=(vp[i+1]*target.height+vp[i+3]*(rect.top+rect.bottom-double(target.height)))/(rect.bottom-rect.top);
    }
    return vp;
}
struct MirrorImage {
    uint32_t id=0, mask=0, layers=0;
    Matrix vp{};
    Float4 plane{}, fog{}, clear{}, settings{}, upper{}, lower{};
    Vec sun{}, radiance{};
    uint32_t lightRevision=0;
    SceneRect region{};
    bool lit=false;
    uint64_t serial=0;
    bool matches(const View& v, const Matrix& next, const Float4& surface, uint32_t target,
                 const SceneRect& box, const Result& work) const {
        if (id!=target || mask!=v.mask || vp!=next || plane!=surface || clear!=v.clear ||
            fog!=v.fog || settings!=v.settings || region.left>box.left || region.right<box.right ||
            region.top>box.top || region.bottom<box.bottom) return false;
        return !lit || (!work.probes && layers==v.screen.layers && layers==work.reusedCascades &&
            sun==v.sun && radiance==v.radiance && upper==v.upper && lower==v.lower && lightRevision==v.lightRevision);
    }
};
struct Mirror {
    uint32_t slot,mask;
    bool inheritLayers=false;
    MirrorImage image;
    std::unordered_set<uint32_t> exclude;
    std::vector<size_t> receivers;
};
struct Picture {
    uint32_t meter=0, tone=0, aa=0, uniform=0, sampler=0;
    // Reading the same slot for a second material must see the same prior pose.
    struct History { Matrix clip[2]; uint64_t age[2]{}; };
    std::vector<std::vector<History>> previous;
    uint64_t age=0;
    RayScene rays;
    ProbeState probes;
    std::array<DepthImage,4> depthImages{};
    uint64_t history=0, serial=0;
    void invalidate() {
        for(auto& d:depthImages) d.id=0;
        for(auto& m:mirrors) m.image.id=0;
        previous.clear();
        probes.firstValid=3;
        rays.materialDirty=true;
        rays.generation=0;
        rays.samples=0;
    }
    std::vector<Mirror> mirrors;
    void read(Reader& in, size_t slots) {
        meter=in.index(); tone=in.index(); aa=in.index(); uniform=in.index(); sampler=in.index();
        rays.table=in.index();
        if(rays.table) {
            rays.mode=in.index();
            if(rays.mode>2) fail("invalid ray mode");
            if(in.index()) probes.read(in);
            if(rays.mode==2) rays.accumulate=in.index();
        }
        auto count=in.index();
        if (count>in.left/4) fail("invalid mirror count");
        for(uint32_t i=0;i<count;++i) {
            auto& m=mirrors.emplace_back();
            m.slot=in.index();
            if (m.slot>=slots) fail("invalid mirror transform");
            m.inheritLayers=in.index()!=0;
            m.mask=in.index();
            auto n=in.index();
            if(n>slots) fail("invalid reflection exclusions");
            for(uint32_t j=0;j<n;++j) {
                auto id=in.index();
                if(id>=slots) fail("invalid reflection exclusion");
                m.exclude.insert(id);
            }
        }
    }
};
} // namespace

// No projected list or previously drawn view is needed for admission.
// Changes to scene node poses are already owned by ResidentWorld.
struct FrameProgram {
    // One dependency mask per scene slot. Ancestors inherit their children's
    // roles at publication, so even parent visibility needs no subtree walk.
    enum Role : uint8_t { Depth=1, Reflection=2, Rays=4, All=7 };
    std::vector<uint8_t> roles;
    uint8_t dirty=All;
    void changed(size_t slot) { dirty |= roles[slot]; }
    uint64_t checked = 0, lastRevision = 0;
    std::unordered_set<uint32_t> surfaceHandles;
    std::vector<std::vector<uint32_t>> bindings;
    bool checkSurfaces() const {
        if(!checked || g_releaseEpoch-checked>ReleaseHistorySize) return true;
        for(auto n=checked+1;n<=g_releaseEpoch;++n) {
            const auto handle=g_recentReleases[n%ReleaseHistorySize];
            if(!handle || surfaceHandles.count(handle)) return true;
        }
        return false;
    }
    uint32_t uniform, env, sampler, compare, pointTable, models, materials;
    std::vector<LightRow> lights;
    uint32_t modelRows=0;
    bool refreshTables=true;
    struct Edit { uint32_t slot, first, count; };
    std::vector<Edit> localEdits;
    std::vector<uint32_t> worldEdits, materialEdits;
    std::array<FacePipelines,PassCount> pipes{};
    bool bgra;
    Picture picture;
    std::vector<uint32_t> moving;
    struct Pose { uint32_t slot; int32_t input; };
    std::vector<Pose> changes;
    std::vector<int32_t> transformIndex;
    struct Level { uint32_t slot; double distance, hysteresis; };
    struct Lod { uint32_t slot; bool referenceLens, scaled, pinned; uint32_t active=UINT32_MAX; std::vector<Level> levels; };
    std::vector<Lod> lods;
    std::vector<Surface> surfaces;
    std::vector<std::array<FacePipelines,PassCount>> variants;
    std::vector<size_t> order;
    std::unordered_map<uint32_t,std::vector<size_t>> deformed;
    std::vector<std::vector<uint32_t>> spatial;
    size_t wallSurfaces=0;
    std::vector<Slot> slots;
};
