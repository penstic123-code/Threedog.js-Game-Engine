#pragma once
#include "scene_frame_data.h"

namespace {
// Shared TLAS builder, no JS ray traversal. Only compare participating
// transforms when a pose or visibility actually changed. Raster-only
// animation cannot force a TLAS refit or discard probe history.
struct ProbeUniforms {
    std::array<Float4,3> origin, rotation;
    Float4 sun, power, upper, lower;
    std::array<uint32_t,4> cycle;
};
static_assert(sizeof(ProbeUniforms)==11*16);

struct HitSurface {
    std::array<uint32_t,4> buffers;
    Float4 tint, emission, uvx, uvy;
    std::array<uint32_t,4> alpha;
    Float4 alphaX,alphaY;
};
static_assert(sizeof(HitSurface)==128);
// Updates share the graph's upload/lifetime rules with ray-hit records.
// Data belongs to the graph until replay, never to a mutable Scene slot.
template<class Row,class Fill>
uint32_t writeRows(uint32_t id,uint32_t first,uint32_t count,Fill fill) {
    if(!count) return 0;
    std::vector<Row> data(count);
    fill(data.data());
    auto* table=get<nvrhi::IBuffer>(id);
    const size_t bytes=size_t(count)*sizeof(Row), offset=size_t(first)*sizeof(Row);
    if(!inRange(offset,bytes,table->getDesc().byteSize)) fail("invalid resident upload");
    RgScope scope(std::string("resident rows"),"copy");
    rgUseBuf(id,table,nvrhi::ResourceStates::CopyDest);
    rgFn([table,offset,bytes,data=std::move(data)] { g_cl->writeBuffer(table,data.data(),bytes,offset); },bytes);
    return uint32_t(bytes);
}
template<class Write>
void changedRanges(std::vector<uint32_t>& edits,Write write) {
    std::sort(edits.begin(),edits.end());
    for(size_t i=0;i<edits.size();) {
        const auto first=edits[i++];
        auto end=first+1;
        while(i<edits.size() && edits[i]<=end) end=edits[i++]+1;
        write(first,end-first);
    }
}
void uploadRaySurfaces(FrameProgram& p,Result& work) {
    auto& q=p.picture.rays;
    auto upload=[&](uint32_t first,uint32_t count) {
        work.hitBytes+=writeRows<HitSurface>(q.table,first,count,[&](HitSurface* rows) {
            for(uint32_t i=0;i<count;++i) {
                const auto& s=p.surfaces[q.surfaces[first+i]];
                auto& h=rows[i];
                h.buffers={g_heapIdx.at(s.vb),g_heapIdx.at(s.ib),g_heapIdx.at(s.maps[0]),g_heapIdx.at(s.maps[1])};
                if (s.rayFlags&1u) {
                    h.alpha={g_heapIdx.at(s.maps[10]),g_heapIdx.at(s.maps[11]),0u,uint32_t(s.uvx[3]>0)};
                    std::memcpy(&h.alpha[2],&s.params[2],sizeof(float));
                    h.alphaX=s.transforms[8];
                    h.alphaY=s.transforms[9];
                }
                h.tint=s.tint;
                for(int j=0;j<3;++j) h.tint[j]*=1-s.params[1];
                h.emission=s.emission;
                h.uvx=s.uvx; h.uvy=s.uvy;
                std::memcpy(&h.uvx[3],&s.first,sizeof(s.first));
                h.uvy[3]=((uint32_t(s.params[3])>>1)&3u)==2 ? 1.f:0.f;
            }
        });
    };
    if(q.materialDirty) {
        q.reads.clear();
        std::unordered_set<uint32_t> seen;
        auto add=[&](uint32_t id){if(seen.insert(id).second) q.reads.push_back(id);};
        for(auto id:q.surfaces) {
            const auto& s=p.surfaces[id];
            add(s.vb); add(s.ib); add(s.maps[0]); add(s.maps[1]);
            if(s.rayFlags&1u) { add(s.maps[10]); add(s.maps[11]); }
        }
        upload(0,uint32_t(q.surfaces.size()));
        q.materialDirty=false;
    } else {
        q.edits.clear();
        for(auto id:p.materialEdits) if(p.surfaces[id].blas) q.edits.push_back(p.surfaces[id].rayIndex);
        changedRanges(q.edits,upload);
    }
}

bool visible(const FrameProgram& program,const ResidentScene& scene,uint32_t i,uint32_t mask,const Mirror* mirror=nullptr) {
    if (!(program.slots[i].mask&mask)) return false;
    for(;;i=scene.nodes[i].parent) {
        if(!program.slots[i].visible || (mirror && mirror->exclude.count(i))) return false;
        if(!i) return true;
    }
}

bool updateAcceleration(FrameProgram& p,const ResidentScene& scene,uint32_t mask,Result& work) {
    auto& q=p.picture.rays;
    bool changed=q.generation==0 || q.generation!=accelerationRevision();
    const bool scan=changed || q.mask!=mask || q.membershipDirty;
    auto patch=[&](uint32_t j,size_t k,size_t instance) {
        const auto& s=p.surfaces[q.surfaces[j]];
        const auto& slot=p.slots[s.slot];
        const double* m=scene.nodes[s.slot].world;
        Matrix world;
        if(slot.instanced) {
            worldProduct(world.data(),m,slot.instances[instance].matrix.data());
            m=world.data();
        }
        if(k==q.ids.size()) {
            q.ids.push_back(j); q.blas.push_back(s.blas); q.masks.push_back(s.rayFlags);
            q.poses.resize((k+1)*12);
            changed=true;
        } else if(q.ids[k]!=j) {
            q.ids[k]=j; q.blas[k]=s.blas; q.masks[k]=s.rayFlags; changed=true;
        }
        auto* row=q.poses.data()+k*12;
        for(int r=0;r<3;++r) for(int c=0;c<4;++c,++row) {
            float f=float(m[c*4+r]);
            if(*row!=f) { *row=f; changed=true; }
        }
    };
    if(scan) {
        ++work.rayScans;
        q.first.assign(q.surfaces.size(),UINT32_MAX);
        size_t k=0;
        for(uint32_t j=0;j<q.surfaces.size();++j) {
            const auto& s=p.surfaces[q.surfaces[j]];
            if(!visible(p,scene,s.slot,mask)) continue;
            const auto& slot=p.slots[s.slot];
            size_t end=slot.instanced?slot.instances.size():1;
            size_t first=s.batch?s.batch-1:0;
            if(first>=end) continue;
            q.first[j]=uint32_t(k);
            if(s.batch) end=first+1;
            for(size_t i=first;i<end;++i) patch(j,k++,i);
        }
        if(k!=q.ids.size()) {
            q.ids.resize(k); q.blas.resize(k); q.masks.resize(k); q.poses.resize(k*12);
            changed=true;
        }
        q.mask=mask;
        q.membershipDirty=false;
    } else if(p.dirty&FrameProgram::Rays) {
        // Consume the same sorted world rows and instance windows as raster.
        auto update=[&](uint32_t id,size_t begin,size_t end) {
            for(auto j:q.bySlot[id]) {
                if(q.first[j]==UINT32_MAX) continue;
                auto batch=p.surfaces[q.surfaces[j]].batch;
                if(batch) {
                    if(begin<batch && batch<=end) { patch(j,q.first[j],batch-1); ++work.rayPatches; }
                } else for(size_t i=begin;i<end;++i) {
                    patch(j,q.first[j]+i,i); ++work.rayPatches;
                }
            }
        };
        for(auto id:p.worldEdits) update(id,0,p.slots[id].instanced?p.slots[id].instances.size():1);
        for(auto e:p.localEdits) if(!std::binary_search(p.worldEdits.begin(),p.worldEdits.end(),e.slot))
            update(e.slot,e.first,size_t(e.first)+e.count);
    }
    if(q.ids.empty()) { p.picture.probes.firstValid=3; q.generation=0; return false; }
    work.rayInstances=uint32_t(q.ids.size());
    if(changed) {
        q.generation=0;
        buildSceneAcceleration(work.rayInstances,q.poses.data(),q.blas.data(),q.masks.data(),q.ids.data());
        q.generation=accelerationRevision();
        ++work.rayUpdates;
    } else ++work.tlasReused;
    return true;
}

bool prepareRays(FrameProgram& p,const ResidentScene& scene,uint32_t mask,Result& work) {
    auto& rays=p.picture.rays;
    if(!rays.table) return false;
    if(!updateAcceleration(p,scene,mask,work)) { rays.materialDirty=true; return false; }
    if(rays.materialDirty || !p.materialEdits.empty()) uploadRaySurfaces(p,work);
    return true;
}
void declareRayInputs(const RayScene& rays) {
    DrawReads reads;
    reads.reset(nullptr);
    for(auto id:rays.reads) resolveBinding(id,nullptr,&reads);
}

void updateProbes(FrameProgram& p,const ResidentScene& scene,const View& v,Vec eye,Constants& constants,Result& work) {
    using namespace nvrhi;
    auto& q=p.picture.probes;
    constants.probes[0][3]=3;
    const auto& rays=p.picture.rays;
    const Vec travel=difference(eye,q.eye), turn=difference(v.sun,q.sun), power=difference(v.radiance,q.power);
    if(dot(travel,travel)>64 || dot(turn,turn)>.04 || dot(power,power)>std::max(1.,dot(q.power,q.power)*.2))
        q.firstValid=3;
    ProbeUniforms u{};
    const bool clear=q.firstValid>0;
    const uint32_t batch=clear?q.firstValid-1:3+(q.age%4);
    for(int i=0;i<3;++i) for(int j=0;j<3;++j)
        constants.probes[i][j]=u.origin[i][j]=float(eye[j]/q.spacing[i]-q.grid[j]*.5);
    double a=(q.age+1)*2.39996322972865, b=(q.age+1)*1.32471795724475;
    u.rotation={xyz({cos(a),-sin(a),0}),xyz({sin(a)*cos(b),cos(a)*cos(b),-sin(b)}),
                xyz({sin(a)*sin(b),cos(a)*sin(b),cos(b)})};
    u.sun=constants.direction; u.power=constants.radiance;
    u.upper=v.upper; u.lower=v.lower;
    u.lower[3]=v.settings[1];
    u.cycle={batch,q.age,clear?1u:0u,0};
    g_uniforms.at(q.uniform).write(0,&u,sizeof(u));
    const auto& buf=q.buffers;
    {
        RgScope scope(std::string("resident DDGI trace"),"compute");
        // The shader indexes these resources indirectly through HitSurface.
        // Declare the reads here only, without pinning them in every raster pass.
        declareRayInputs(rays);
        uint32_t ids[]={q.uniform,tlasHandle(),rays.table,p.env,p.sampler,buf[0],buf[2],buf[4],buf[6],buf[9],v.settings[1]>0?p.pointTable:rays.table};
        dispatchCompute(q.trace,q.groups,1,1,0,ids,11);
    }
    {
        RgScope scope(std::string("resident DDGI update"),"compute");
        uint32_t ids[]={q.uniform,buf[8],buf[1],buf[3],buf[5],buf[7]};
        dispatchCompute(q.update,q.groups,1,1,0,ids,6);
    }
    q.eye=eye; q.sun=v.sun; q.power=v.radiance;
    if(clear) q.firstValid=batch;
    constants.probes[0][3]=float(q.firstValid);
    ++q.age;
    work.probes=q.groups;
}
} // namespace
