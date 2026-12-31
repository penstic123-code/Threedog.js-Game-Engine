// Independent frame submission for the resident scene. Only SceneFrames at
// the bottom touches Node. No JS-owned storage survives the admission call.
#include "scene_frame_probes.h"

void recordUpscaleDlss(const Napi::Object&);
void recordUpscaleFsr3(const Napi::Object&);
void recordFrameGenSetTags(const Napi::Object&);

namespace {
// Partition large instance streams without changing draw order. Cells are
// local to the owner, so moving its parent never requires re-indexing.
void indexInstances(Surface& s,const Slot& slot,size_t first=0,size_t end=SIZE_MAX) {
    const auto& instances=slot.instances;
    if(!s.cull || instances.empty()) { s.cells.clear(); s.localBounds.clear(); return; }
    if(s.localBounds.size()!=instances.size()) {
        first=0;
        end=instances.size();
        s.localBounds.resize(end);
        s.cells.resize((end+SceneInstanceBlock-1)/SceneInstanceBlock);
    }
    for(size_t i=(first/SceneInstanceBlock)*SceneInstanceBlock;i<std::min(end,instances.size());i+=SceneInstanceBlock) {
        std::array<double,6> box={1e100,1e100,1e100,-1e100,-1e100,-1e100};
        int winding=instances[i].winding;
        for(size_t j=i;j<std::min(i+SceneInstanceBlock,instances.size());++j) {
            if(winding!=instances[j].winding) winding=0;
            const auto& m=instances[j].matrix;
            if(m[3] || m[7] || m[11] || m[15]!=1) { s.cells.clear(); s.localBounds.clear(); return; }
            for(int a=0;a<3;++a) {
                double lo=m[12+a],hi=lo;
                for(int k=0;k<3;k++) {
                    const double f=m[4*k+a];
                    lo+=f*s.bounds[k+(f<0?3:0)];
                    hi+=f*s.bounds[k+(f<0?0:3)];
                }
                s.localBounds[j][a]=lo;
                s.localBounds[j][a+3]=hi;
                box[a]=std::min(box[a],lo);
                box[a+3]=std::max(box[a+3],hi);
            }
        }
        s.cells[i/SceneInstanceBlock]={box,winding};
    }
}

std::shared_ptr<FrameProgram> publish(const ResidentScene& scene, Reader in) {
    auto p = std::make_shared<FrameProgram>();
    p->lastRevision = scene.revision;
    p->uniform = in.index();
    p->bgra = in.index()!=0;
    const size_t count=p->bgra ? PassCount : MirrorOpaque;
    for(size_t k=0;k<count;++k) for(auto& id:p->pipes[k]) id=in.index();
    p->env = in.index();
    p->sampler = in.index();
    p->compare = in.index();
    p->pointTable=in.index();
    p->models=in.index();
    p->materials=in.index();
    p->modelRows=uint32_t(scene.nodes.size());
    if(p->bgra) p->picture.read(in,scene.nodes.size());
    const auto moving = in.index();
    if (moving > scene.nodes.size()) fail("too many resident motion slots");
    p->transformIndex.resize(scene.nodes.size(),-1);
    for (size_t k=0;k<moving;++k) {
        const auto slot = in.index();
        if (slot >= scene.nodes.size() || p->transformIndex[slot]>=0) fail("invalid resident motion slot");
        p->transformIndex[slot] = int32_t(k);
        p->moving.push_back(slot);
    }
    for (uint32_t i=0; i<scene.nodes.size(); ++i) {
        p->slots.push_back(in.slot());
        auto& slot=p->slots.back();
        if(slot.instanced) {
            slot.first=p->modelRows;
            slot.capacity=in.index();
            if(slot.capacity<slot.instances.size() || slot.capacity>UINT32_MAX-slot.first)
                fail("invalid resident model range");
            p->modelRows+=slot.capacity;
        }
        auto& input = p->transformIndex[i];
        if (input < 0 && (!i || p->transformIndex[scene.nodes[i].parent] < 0)) continue;
        p->changes.push_back({i,input});
        input = int32_t(p->changes.size()-1);
    }
    const uint32_t groups=in.index();
    if (groups>p->slots.size()) fail("invalid resident level count");
    for (uint32_t j=0;j<groups;j++) {
        auto& group=p->lods.emplace_back();
        group.slot=in.index();
        const auto mode=in.index();
        if (mode>3) fail("unknown LOD lens mode");
        group.pinned=mode==3;
        group.referenceLens=mode!=0;
        group.scaled=mode==2;
        const uint32_t count=in.index();
        if (!count || count>p->slots.size() || group.slot>=p->slots.size()) fail("invalid resident level group");
        for (uint32_t k=0;k<count;k++) {
            const uint32_t child=in.index();
            if (child>=p->slots.size() || scene.nodes[child].parent!=group.slot) fail("invalid resident level");
            group.levels.push_back({child,in.number(),in.number()});
        }
    }
    while (in.left) {
        Surface s{};
        if(p->bgra) {
            // Surface slots precede the optional lighting payload.
            s.slot=in.index();
            s.blas=in.index(); s.rayFlags=in.index(); s.mirror=in.index(); s.mix=in.rgba();
            if(s.blas && (!s.rayFlags || (s.rayFlags&~0x301u))) fail("invalid resident ray flags");
            if(s.blas) {
                if(!p->picture.rays.table) fail("probe record without resources");
                auto& rays=p->picture.rays;
                if(s.slot>=p->slots.size()) fail("invalid ray surface slot");
                if(rays.bySlot.empty()) rays.bySlot.resize(p->slots.size());
                s.rayIndex=uint32_t(rays.surfaces.size());
                rays.bySlot[s.slot].push_back(s.rayIndex);
                rays.surfaces.push_back(p->surfaces.size());
            }
            if(s.mirror>p->picture.mirrors.size()) fail("invalid mirror id");
            if(s.mirror) p->picture.mirrors[s.mirror-1].receivers.push_back(p->surfaces.size());
        } else s.slot=in.index();
        if (s.slot >= scene.nodes.size()) fail("invalid resident surface slot");
        s.vb = in.index(); s.ib = in.index(); s.count = in.index(); s.first = in.index();
        s.cast = in.index()!=0;
        s.blend = in.index()!=0;
        s.cull = in.index()!=0;
        for (auto& v : s.maps) v = in.index();
        const auto material=in.material();
        for (double& v : s.bounds) v = in.number();
        for (int j=0;j<3;++j) if (s.bounds[j] > s.bounds[j+3]) fail("invalid resident bounds");
        if(p->bgra) {
            s.order=in.number();
            s.batch=in.index();
            s.graph=in.index();
            if(s.graph>p->bindings.size()) {
                if(s.graph!=p->bindings.size()+1) fail("unknown surface binding layout");
                p->bindings.push_back(readBindings(in));
            }
            s.secondary=in.index();
            if(s.batch>p->slots[s.slot].instances.size()) fail("invalid batch index");
            if(in.index()) {
                decltype(p->pipes) variant;
                for(auto& pass:variant) for(auto& id:pass) id=in.index();
                const auto it=std::find(p->variants.begin(),p->variants.end(),variant);
                s.variant=uint32_t(it-p->variants.begin())+1;
                if(it==p->variants.end()) p->variants.push_back(variant);
            }
            s.coverage=in.coverage(s.bounds);
            if(!s.coverage.faces.empty()) ++p->wallSurfaces;
            if(p->slots[s.slot].instanced && !s.batch && s.cull) {
                if(p->spatial.empty()) p->spatial.resize(p->slots.size());
                p->spatial[s.slot].push_back(uint32_t(p->surfaces.size()));
                indexInstances(s,p->slots[s.slot]);
            }
        }
        if(!p->bgra) {
            auto basic=material;
            basic.baked[2]=0;
            s.setMaterial(basic);
        } else s.setMaterial(material);
        if(g_handleKind.at(s.vb)==HandleKind::StorageSrv)
            p->deformed[s.vb].push_back(p->surfaces.size());
        p->surfaces.push_back(std::move(s));
    }
    p->roles.assign(p->slots.size(),0);
    for(size_t j=0;j<p->surfaces.size();++j) p->order.push_back(j);
    std::stable_sort(p->order.begin(),p->order.end(),[&](size_t a,size_t b){return p->surfaces[a].order<p->surfaces[b].order;});
    for(const auto& s:p->surfaces) {
        p->slots[s.slot].rendered=true;
        p->roles[s.slot] |= (s.cast?FrameProgram::Depth:0) | (s.blas?FrameProgram::Rays:0) |
            (s.mirror?0:FrameProgram::Reflection);
    }
    for(size_t i=p->roles.size();i>1;--i) p->roles[scene.nodes[i-1].parent]|=p->roles[i-1];
    return p;
}
void checkPicture(const Picture& pic) {
    using namespace nvrhi;
    for (uint32_t id:{pic.meter,pic.tone,pic.aa}) get<IGraphicsPipeline>(id);
    auto checkUniform=[](uint32_t id,size_t size) {
        const auto it=g_uniforms.find(id);
        if(it==g_uniforms.end() || it->second.data.size()<size) fail("invalid resident uniform");
    };
    checkUniform(pic.uniform,sizeof(OutputParams));
    if (g_handleKind.at(pic.sampler)!=HandleKind::Sampler) fail("invalid display sampler");
    const auto& q=pic.probes;
    const auto& rays=pic.rays;
    if (!rays.table) return;
    if (rays.surfaces.empty() || rays.surfaces.size()>0xffffff ||
        get<IBuffer>(rays.table)->getDesc().byteSize<sizeof(HitSurface)*rays.surfaces.size()) fail("invalid probe hits");
    if(rays.mode==2) get<IGraphicsPipeline>(rays.accumulate);
    if(!q.trace) return;
    checkUniform(q.uniform,sizeof(ProbeUniforms));
    get<IComputePipeline>(q.trace); get<IComputePipeline>(q.update);
    const size_t n=q.groups*3;
    const size_t sizes[]={n*8*16,n*64*8,n*16,n*16,q.groups*64*16};
    for (size_t j=0;j<10;j++) {
        auto id=q.buffers[j];
        if (g_handleKind.at(id)!=(j%2?HandleKind::StorageUav:HandleKind::StorageSrv) ||
            get<IBuffer>(id)->getDesc().byteSize < sizes[j/2] ||
            (j%2 && get<IBuffer>(id)!=get<IBuffer>(q.buffers[j-1]))) fail("invalid probe resources");
    }
}
void checkScreen(const Picture& pic, Screen& sc, const Target& t) {
    using namespace nvrhi;
    const auto& dst=texture(t.color);
    std::unordered_set<uint32_t> used{t.color,t.depth};
    auto check=[&](uint32_t id,Format fmt,uint32_t w,uint32_t h) {
        const auto& tex=texture(id);
        if (!used.insert(id).second || tex.format!=fmt || !tex.isRenderTarget || tex.width!=w || tex.height!=h)
            fail("invalid resident screen attachment");
    };
    sc.shadows[0]=t.shadow;
    auto size=texture(t.shadow).width;
    for(uint32_t i=0;i<std::max(1u,sc.layers);i++) check(sc.shadows[i],Format::D32,size,size);
    for(const auto& step:sc.effects) {
        get<IGraphicsPipeline>(step.pipeline);
        if(step.target) {
            const auto& image=texture(step.target);
            check(step.target,Format::RGBA16_FLOAT,image.width,image.height);
        }
    }
    const auto& scene=texture(sc.depth?sc.depth:t.depth);
    if(sc.depth) check(sc.depth,Format::D32,scene.width,scene.height);
    check(sc.hdr,Format::RGBA16_FLOAT,scene.width,scene.height);
    check(sc.indirect,Format::RGBA16_FLOAT,scene.width,scene.height);
    if(sc.motion) {
        if(!g_uniforms.count(sc.motion) || g_uniforms.at(sc.motion).data.size()<sizeof(Float4) ||
           !sc.guides[0] || !(sc.resolve || sc.tag || sc.accumulation[0] || sc.postMotion)) fail("invalid temporal inputs");
    }
    if(bool(sc.motion)!=bool(sc.guides[0])) fail("mismatched motion target");
    for(size_t k=0;k<sc.guides.size();++k) if(sc.guides[k])
        check(sc.guides[k],k?Format::RGBA16_FLOAT:Format::RG16_FLOAT,scene.width,scene.height);
    if(sc.upscaled) check(sc.upscaled,Format::RGBA16_FLOAT,dst.width,dst.height);
    check(sc.display,Format::RGBA8_UNORM,dst.width,dst.height);
    if(pic.rays.mode==2) {
        if(!sc.motion || sc.resolve) fail("path accumulation requires native motion");
        for(auto id:sc.accumulation) check(id,Format::RGBA16_FLOAT,scene.width,scene.height);
        if(sc.accumulation[0]==sc.accumulation[1]) fail("duplicate accumulation image");
    }
    for (auto id:sc.history) check(id,Format::R32_FLOAT,1,1);
    if(sc.mirrors.size()!=pic.mirrors.size()) fail("mirror layout mismatch");
    for(const auto& m:sc.mirrors) {
        const auto& d=texture(m.hdr);
        check(m.hdr,Format::RGBA16_FLOAT,d.width,d.height);
        check(m.depth,Format::D32,d.width,d.height);
    }
}
void validate(FrameProgram& p, const ResidentScene& scene, const std::vector<Target>& outputs) {
    if (!g_nv || !g_passes.empty() || rgDepth() || p.slots.size()!=scene.nodes.size()) fail("stale or busy resident frame");
    if (p.checked != g_releaseEpoch) {
        auto checkRows=[](uint32_t id,uint32_t stride,size_t rows) {
            const auto& d=get<nvrhi::IBuffer>(id)->getDesc();
            if(g_handleKind.at(id)!=HandleKind::StructuredBuffer || d.structStride!=stride ||
               d.byteSize/stride<rows) fail("invalid resident table");
        };
        checkRows(p.models,sizeof(ModelRow),p.modelRows);
        checkRows(p.materials,sizeof(MaterialRow),p.surfaces.size());
        const auto u = g_uniforms.find(p.uniform);
        if (u == g_uniforms.end() || u->second.data.size() < sizeof(Constants)) fail("invalid resident frame constants");
        if(g_handleKind.at(p.compare)!=HandleKind::Sampler) fail("invalid depth comparison sampler");
        const size_t count=p.bgra ? PassCount : MirrorOpaque;
        for(const auto& variant:p.variants) for(const auto& pass:variant)
            for(auto id:pass) get<nvrhi::IGraphicsPipeline>(id);
        for (size_t k=0;k<count;++k) for(auto id:p.pipes[k]) get<nvrhi::IGraphicsPipeline>(id);
        if(p.bgra) checkPicture(p.picture);
        checkMap(p.env,p.sampler);
        if(p.checkSurfaces()) {
            p.surfaceHandles.clear();
            for(const auto& group:p.bindings) for(auto id:group) {
                if(!g_handleKind.count(id) && !g_uniforms.count(id)) fail("expired surface binding");
                p.surfaceHandles.insert(id);
            }
            for (const auto& s : p.surfaces) {
                p.surfaceHandles.insert({s.vb,s.ib,s.blas,s.secondary});
                p.surfaceHandles.insert(s.maps.begin(),s.maps.end());
                if (s.secondary) get<nvrhi::IBuffer>(s.secondary);
                if (s.blas && g_handleKind.at(s.blas)!=HandleKind::Blas) fail("invalid resident BLAS");
                const auto& vb = get<nvrhi::IBuffer>(s.vb)->getDesc();
                const auto& ib = get<nvrhi::IBuffer>(s.ib)->getDesc();
                if (!vb.isVertexBuffer || !ib.isIndexBuffer || !s.count || (!s.variant && s.count%3) || ib.byteSize/4 < uint64_t(s.first)+s.count)
                    fail("invalid resident frame geometry");
                for (size_t j=0;j<s.maps.size();j+=2) checkMap(s.maps[j],s.maps[j+1]);
            }
        }
        p.checked = g_releaseEpoch;
    }
    for (const auto& t : outputs) {
        const auto& c = texture(t.color);
        const auto& d = texture(t.depth);
        const auto& s = texture(t.shadow);
        if (c.width != d.width || c.height != d.height || s.width != s.height ||
            !c.isRenderTarget || !d.isRenderTarget || !s.isRenderTarget || t.depth == t.shadow ||
            c.format != (p.bgra ? nvrhi::Format::BGRA8_UNORM : nvrhi::Format::RGBA8_UNORM) ||
            d.format != nvrhi::Format::D32 || s.format != nvrhi::Format::D32)
            fail("invalid resident frame targets");
    }
}
struct FrameState {
    FrameProgram& program;
    ResidentScene& scene;
    std::vector<Matrix> transforms;

    Constants constants{};
    const View& view;
    bool host;
    FrameState(FrameProgram& p, ResidentScene& s, const View& v, bool external)
        : program(p), scene(s), transforms(p.changes.size()), view(v), host(external) {
        constants.direction = xyz(v.sun);
        constants.radiance = xyz(v.radiance);
        constants.direction[3] = v.shadows ? 1.f : 0.f;
        constants.ambientUp = v.upper;
        constants.ambientDown = v.lower;
        constants.fog = v.fog;
        constants.settings = v.settings;
    }
    const double* modelAt(uint32_t slot) const {
        int32_t i = program.transformIndex[slot];
        return i < 0 ? scene.nodes[slot].world : transforms[i].data();
    }
    // Absolute parent-local translations never modify the published pose.
    void pose(const std::vector<Vec>& offsets) {
        size_t out = 0;
        for (const auto& change : program.changes) {
            const auto& n = scene.nodes[change.slot];
            Matrix local;
            std::copy_n(n.local,16,local.begin());
            if (change.input >= 0)
                for (int j=0;j<3;j++) local[12+j] += offsets[change.input][j];
            worldProduct(transforms[out++].data(),change.slot ? modelAt(n.parent) : nullptr,local.data());
            if(!program.refreshTables) program.worldEdits.push_back(change.slot);
        }
    }
    static void uploadMatrix(std::array<float,16>& dest, const double* src) {
        for (size_t i=0;i<dest.size();++i) dest[i] = float(src[i]);
    }
    void syncRows(Result& work) {
        auto& p=program;
        auto local=[&](ModelRow* row,uint32_t id,uint32_t first,uint32_t n) {
            const auto& slot=p.slots[id];
            const auto& instances=slot.instances;
            for(uint32_t i=0;i<n;++i) {
                const auto& inst=instances[first+i];
                if(slot.baked) {
                    Matrix world;
                    worldProduct(world.data(),slot.baked->data(),inst.matrix.data());
                    uploadMatrix(row[i].model,world.data());
                } else uploadMatrix(row[i].model,inst.matrix.data());
                row[i].color=inst.color;
                row[i].parent=id+1;
            }
        };
        auto world=[&](uint32_t first,uint32_t n) {
            work.modelBytes+=writeRows<ModelRow>(p.models,first,n,[&](ModelRow* rows) {
                const auto end=std::min<size_t>(first+n,p.slots.size());
                for(uint32_t i=first;i<end;++i) {
                    auto& row=rows[i-first];
                    auto& slot=p.slots[i];
                    const auto* base=modelAt(i);
                    uploadMatrix(row.model,base);
                    row.color={1,1,1,1};
                    row.parent=0;
                    if(!slot.instanced) continue;
                    if(p.refreshTables) {
                        slot.baked=std::make_unique<Matrix>();
                        std::copy_n(base,16,slot.baked->data());
                        slot.composition=0;
                        if(!slot.instances.empty()) local(rows+slot.first,i,0,uint32_t(slot.instances.size()));
                    } else if(slot.baked) {
                        const auto* initial=slot.baked->data();
                        if(!std::equal(base,base+12,initial) || base[15]!=initial[15]) {
                            slot.baked.reset();
                            slot.composition=16;
                            p.localEdits.push_back({i,0,uint32_t(slot.instances.size())});
                        } else {
                            slot.composition=0;
                            for(unsigned k=0;k<3;++k) {
                                row.translation[k]=float(base[12+k]-initial[12+k]);
                                if(row.translation[k]!=0) slot.composition=8;
                            }
                        }
                    }
                }
            });
        };
        auto materials=[&](uint32_t first,uint32_t n) {
            work.materialBytes+=writeRows<MaterialRow>(p.materials,first,n,[&](MaterialRow* rows) {
                for(uint32_t i=0;i<n;++i) {
                    const auto& s=p.surfaces[first+i];
                    rows[i]={s,s.mix};
                }
            });
        };
        if(p.refreshTables) {
            world(0,p.modelRows);
            materials(0,uint32_t(p.surfaces.size()));
        } else {
            changedRanges(p.worldEdits,world);
            changedRanges(p.materialEdits,materials);
            for(auto e:p.localEdits) {
                work.modelBytes+=writeRows<ModelRow>(p.models,p.slots[e.slot].first+e.first,e.count,
                    [&](ModelRow* rows) { local(rows,e.slot,e.first,e.count); });
            }
        }
        p.refreshTables=false;
        
    }
    // Contiguous windows need only one base row. Materialize an ordered
    // index stream on the first gap. Temporal history follows that order.
    std::vector<uint32_t> indices;
    std::vector<std::array<float,16>> previousClip;
    struct Translucent { uint32_t instance; const Surface* surface; Matrix world; double depth; };
    std::vector<Translucent> sorted;
    std::vector<uint32_t> reflected;
    bool sawLit=false;
    void pass(const Target& t, const Matrix& vp, bool shadow, uint32_t& objects, uint32_t& draws,
              Result& work, const Mirror* mirror=nullptr, const SceneRect* clipRect=nullptr) {
        sawLit=false;
        uploadMatrix(constants.camera,vp.data());
        const auto boundsVP=clipRect ? restrictedView(vp,*clipRect,texture(t.color)) : vp;
        const bool main=host && !shadow && !mirror;
        const bool ray=main && program.picture.rays.mode && work.rayInstances;
        const uint32_t group=shadow?3:mirror?4:1;
        const auto& sc=view.screen;
        const bool velocity=main && sc.motion;
        auto& grid=constants.grid;
        grid.scale={};
        if(host && !shadow && view.ranges && program.lights.size()>=4 && program.lights.size()<=32)
            grid.project(program.lights,vp,texture(t.color),velocity?sc.jitter:Float4{},work);
        if(host && !shadow && !grid.scale[0] && !program.lights.empty()) ++work.fullLightViews;
        g_uniforms.at(program.uniform).write(0,&constants,sizeof(constants));
        if(velocity) {
            auto& pic=program.picture;
            ++pic.age;
            if(sc.reset) pic.previous.clear();
            pic.previous.resize(program.slots.size());
            g_uniforms.at(sc.motion).write(0,&sc.jitter,sizeof(sc.jitter));
        }
        recordScenePass(shadow ? 0 : t.color, shadow ? t.shadow : t.depth, group, view.clear.data(), [&](const IssueDraw& issue) {
            if(ray) declareRayInputs(program.picture.rays);
            const Surface* batch = nullptr;
            uint32_t size = 0, face = 0, firstRow=0;
            indices.clear(); previousClip.clear();
            const auto models=resolveBinding(program.models,nullptr);
            const auto materials=resolveBinding(program.materials,nullptr);
            // Only read-only resources shared by this pass. Resolve lazily under
            // the recorder's framebuffer guard, after the first rgGfx.
            ScenePassBindings shared;
            auto& common=shared.slots;
            common[0]=program.uniform;
            const bool lights=view.settings[1]>0;
            const uint32_t prefix=lights?(host?36u:18u):!host?17u:velocity?30u:mirror?24u:ray?28u:26u;
            if(!shadow) {
                common[13]=program.env; common[14]=program.sampler; common[15]=program.compare;
                if(lights) common[host?35:17]=program.pointTable;
                if(!host) common[16]=t.shadow;
                else {
                    for(uint32_t j=0;j<sc.layers;++j) common[16+j]=sc.shadows[j];
                    if(work.probes) for(uint32_t j=0;j<4;++j)
                        common[20+j]=program.picture.probes.buffers[j*2];
                    if(main) common[25]=program.picture.sampler;
                    if(ray) { common[26]=tlasHandle(); common[27]=program.picture.rays.table; }
                    if(velocity) common[29]=sc.motion;
                }
            }
            auto flush = [&] {
                if (!size) return;
                const auto& s = *batch;
                if (mirror && !s.emission[3]) sawLit=true;
                const bool deformed=velocity && s.prevVertex && s.deformedAt==program.picture.age;
                const uint32_t reflection=main && s.mirror ? reflected[s.mirror-1]:0;
                const auto kind=s.passKind(shadow,mirror!=nullptr);
                const uint32_t pipeline=(s.variant?program.variants[s.variant-1]:program.pipes)[kind][face];
                uint32_t draw[37];
                uint32_t count;
                uint64_t slots;
                if(shadow) {
                    const bool masked=kind==MaskedDepth;
                    count=masked?5u:1u;
                    slots=masked?0x1eu:0;
                    if(masked) {
                        draw[1]=s.maps[0]; draw[2]=s.maps[1];
                        draw[3]=s.maps[10]; draw[4]=s.maps[11];
                        ++work.maskedDepth;
                    } else ++work.opaqueDepth;
                    if(s.baked[2]) {
                        slots|=1ull<<count;
                        draw[count++]=s.secondary;
                    }
                } else {
                    count=deformed?37u:host && s.extended?std::max(35u,prefix):prefix;
                    slots=0x1ffeu; // map/sampler pairs at 1..12
                    std::copy_n(s.maps.begin(),12,draw+1);
                    if(reflection) { draw[24]=reflection; slots|=1ull<<24; }
                    if(deformed) { draw[36]=s.prevVertex; slots|=1ull<<36; }
                    if(host && s.extended) {
                        std::copy_n(s.maps.begin()+12,4,draw+30);
                        slots|=15ull<<30;
                        if(s.baked[2]) { draw[34]=s.secondary; slots|=1ull<<34; }
                    }
                }
                if(face!=2) ++work.hardwareCull;
                SceneDraw cmd{pipeline,s.count,size,s.first,s.vb,s.ib,draw,count};
                cmd.shared=&shared;
                cmd.overrides=slots;
                if(s.graph) {
                    const auto& extra=program.bindings[s.graph-1];
                    cmd.extra=extra.data();
                    cmd.extraCount=uint32_t(extra.size());
                }
                // Preserve exact order. The common range recorder can avoid
                // sparse reads for large draws with a few contiguous islands.
                uint32_t windows[2*kMaxSpans];
                if(!velocity && !s.blend && !indices.empty() && uint64_t(size)*s.count>=196608) {
                    VisibleSpans spans;
                    bool exact=true;
                    for(auto row:indices) {
                        if(row<spans.end || (row>spans.end && spans.used==kMaxSpans-1)) { exact=false; break; }
                        spans.accept(row,row+1,1);
                    }
                    if(exact) {
                        cmd.windows=windows;
                        cmd.windowCount=spans.emit(windows);
                        draws+=cmd.windowCount-1;
                        work.rangeDraws+=cmd.windowCount-1;
                        indices.clear();
                    }
                }
                cmd.base=cmd.windowCount?0:firstRow;
                cmd.material=uint32_t(batch-program.surfaces.data());
                cmd.models=models; cmd.materials=materials;
                cmd.flags=program.slots[s.slot].composition|(reflection?1u:0u)|(deformed?2u:0u)|(!indices.empty()?4u:0u);
                if(uint32_t(s.extra[2])&32u) cmd.flags|=32u;
                if(s.baked[2]>0) cmd.flags|=64u;
                if(s.uvx[3]>0) cmd.flags|=128u;
                if(s.blend) cmd.flags|=256u;
                cmd.indices=indices.data(); cmd.indexCount=uint32_t(indices.size());
                cmd.history=previousClip.data(); cmd.historyWords=uint32_t(previousClip.size()*16);
                work.indexBytes+=cmd.indexCount*4;
                issue(cmd);
                indices.clear(); previousClip.clear();
                ++draws;
                size = 0;
            };
            auto append = [&](const Surface& s,uint32_t instance,uint32_t facing,const double* model,uint32_t copies=1) {
                if(size && (face!=facing || (&s!=batch && (!view.merge ||
                    program.slots[s.slot].composition!=program.slots[batch->slot].composition || !s.compatible(*batch))))) {
                    if(&s==batch) ++work.splits;
                    flush();
                }
                if(size && &s!=batch) ++work.merged;
                face=facing;
                batch=&s;
                const auto& slot=program.slots[s.slot];
                const uint32_t row=slot.instanced ? slot.first+instance : s.slot;
                if(!size) firstRow=row;
                else if(indices.empty() && row!=firstRow+size) {
                    indices.reserve(size+1);
                    for(uint32_t i=0;i<size;++i) indices.push_back(firstRow+i);
                }
                if(!indices.empty()) for(uint32_t k=0;k<copies;++k) indices.push_back(row+k);
                if(velocity) {
                    auto& pic=program.picture;
                    auto& list=pic.previous[s.slot];
                    if(list.size()<=instance) list.resize(size_t(instance)+1);
                    auto& prev=list[instance];
                    Matrix current;
                    worldProduct(current.data(),vp.data(),model);
                    const auto now=pic.age&1, prior=now^1;
                    const bool valid=prev.age[prior] && prev.age[prior]+1==pic.age;
                    uploadMatrix(previousClip.emplace_back(),valid?prev.clip[prior].data():current.data());
                    prev.clip[now]=current;
                    prev.age[now]=pic.age;
                }
                size+=copies;
                objects+=copies;
                const uint32_t triangles=s.count/3*copies;
                work.triangles+=triangles;
                if(shadow) work.shadowTriangles+=triangles;
                if(mirror) work.reflectionTriangles+=triangles;
            };
            sorted.clear();
            SceneCoverage coverage{};
            // Each camera gets a private coverage grid, in the exact draw
            // order of this pass. No depth or visibility crosses views.
            const bool cover=host && !shadow && view.ranges && view.coverage && program.wallSurfaces;
            double reverse[33]{};
            double width=0,height=0;
            if(cover) {
                width=texture(t.color).width;
                height=texture(t.color).height;
                std::copy_n(vp.data(),16,reverse);
                for(int k=0;k<4;++k) reverse[k*4+2]=vp[k*4+3]-vp[k*4+2];
                for(int k=0;k<16;++k) reverse[k+16]=std::abs(reverse[k]);
            }
            size_t tested=0;
            SceneCover block;
            if (!shadow || view.shadows) for (const auto idx : program.order) {
                const auto& s=program.surfaces[idx];
                if (shadow && !s.cast) continue;
                const auto& slot = program.slots[s.slot];
                if(mirror && s.mirror) continue;
                const auto mask=mirror ? ((mirror->inheritLayers ? view.mask : mirror->mask)&~view.hiddenLayers) : view.mask;
                if(!visible(program,scene,s.slot,mask,mirror)) continue;
                bool drawn = false;
                const double* base=modelAt(s.slot);
                const bool cull=s.cull && (!slot.instanced || view.ranges);
                const bool deferred=s.blend && !shadow;
                const auto baseFace=s.facing(base,shadow);
                MirrorPlane plane;
                if(mirror && view.ranges && cull) plane.set(constants.plane,base);
                const int mirrorSide=mirror && view.ranges && cull && !slot.instanced ? plane.side(s.bounds):1;
                if(mirrorSide<0) { ++work.mirrorRejected; continue; }
                const bool opaque=cover && coverage.active() && cull && !s.blend && !s.params[2] &&
                    !s.variant && baseFace==0;
                if(!slot.instanced && opaque && mirrorSide>0 &&
                   coverage.skip(&s.coverage,base,reverse,width,height,tested++)) continue;
                double planes[6][4]{};
                if(cull) {
                    double clip[21]{};
                    worldProduct(clip,boundsVP.data(),base);
                    scenePlanes(clip,planes);
                }
                auto accept=[&](uint32_t i,const double* model,uint32_t facing) {
                    // Only stamp an instance after it has passed the same
                    // frustum and winding checks as the actual draw.
                    if(opaque && slot.instanced && !s.cells.empty() && facing==0 &&
                       !s.coverage.faces.empty() && coverage.canStamp() &&
                       (!mirror || plane.side(s.localBounds[i])>0)) {
                        Matrix composed;
                        if(!model) {
                            worldProduct(composed.data(),base,slot.instances[i].matrix.data());
                            model=composed.data();
                        }
                        if(coverage.skip(&s.coverage,model,reverse,width,height,tested++)) {
                            ++work.coveredInstances;
                            return;
                        }
                        drawn=true;
                        append(s,i,facing,model);
                        return;
                    }
                    drawn=true;
                    if(!deferred) { append(s,i,facing,model); return; }
                    auto& item=sorted.emplace_back();
                    item.surface=&s; item.instance=i;
                    item.depth=boundsVP[2]*model[12]+boundsVP[6]*model[13]+boundsVP[10]*model[14]+boundsVP[14]*model[15];
                    std::copy_n(model,16,item.world.begin());
                };
                if(!slot.instanced) {
                    if(cull) {
                        ++work.tested;
                        if(blockLocation(s.bounds.data(),planes)<0) { ++work.culled; continue; }
                    }
                    accept(0,base,baseFace);
                } else {
                    const uint32_t count=uint32_t(slot.instances.size());
                    const uint32_t end=s.batch?std::min(s.batch,count):count;
                    const bool indexed=cull && !s.cells.empty();
                    const bool affine=!base[3] && !base[7] && !base[11] && base[15]==1;
                    const bool singular=baseFace!=2 && Surface::determinant(base)==0;
                    uint32_t scans=0;
                    for(uint32_t i=s.batch?s.batch-1:0;i<end;) {
                        const auto n=std::min(end-i,SceneInstanceBlock);
                        int side=0;
                        const int cellSide=mirror && indexed ? plane.side(s.cells[i/SceneInstanceBlock].bounds):1;
                        if(cellSide<0) { work.mirrorRejected+=n; i+=n; continue; }
                        if(cull) { work.tested+=n; work.instanceTests+=n; }
                        if(indexed && count>=SceneInstanceBlock) {
                            ++work.cellTests;
                            side=blockLocation(s.cells[i/SceneInstanceBlock].bounds.data(),planes);
                            if(side<0) {
                                ++work.cellCulled;
                                work.culled+=n; work.trimmed+=n; i+=n;
                                continue;
                            }
                            if(side>0) ++work.cellInside;
                        }
                        if(opaque && indexed && coverage.sources && coverage.active()) {
                            // Use the already updated bounds of the entire cell.
                            // A union box can be tested but can never stamp depth.
                            block.bounds=s.cells[i/SceneInstanceBlock].bounds;
                            ++work.coverBlocks;
                            if(coverage.skip(&block,base,reverse,width,height,tested++)) {
                                work.coveredInstances+=n;
                                i+=n;
                                continue;
                            }
                        }
                        // A cheap primitive can tolerate conservatively visible
                        // mixed cells. Never discard an uncertain instance.
                        const bool refine=cull && (!cellSide || (!side && (scans<SceneFineBudget || s.count>36 || !indexed)));
                        const bool stamp=opaque && indexed && !s.coverage.faces.empty() && coverage.canStamp();
                        if(!refine && !stamp && !velocity && !deferred && affine && !singular && !s.cells.empty()) {
                            const auto winding=s.cells[i/SceneInstanceBlock].winding;
                            if(winding || baseFace==2) {
                                drawn=true;
                                append(s,i,baseFace==2?2u:baseFace^uint32_t(winding<0),nullptr,n);
                                i+=n;
                                continue;
                            }
                        }
                        if(refine) scans+=n;
                        const auto stop=i+n;
                        for(;i<stop;++i) {
                            const auto& inst=slot.instances[i];
                            if(refine) {
                                ++work.fineTests;
                                if(!cellSide && plane.side(s.localBounds[i])<0) { ++work.mirrorRejected; continue; }
                                if(indexed && blockLocation(s.localBounds[i].data(),planes)<0) {
                                    ++work.culled; ++work.trimmed; continue;
                                }
                            }
                            Matrix world;
                            const bool special=!affine || (!indexed && cull) || singular || !inst.winding ||
                                inst.matrix[3] || inst.matrix[7] || inst.matrix[11] || inst.matrix[15]!=1;
                            if(velocity || deferred || special) worldProduct(world.data(),base,inst.matrix.data());
                            if(refine && !indexed) {
                                if(mirror) {
                                    plane.set(constants.plane,world.data());
                                    if(plane.side(s.bounds)<0) { ++work.mirrorRejected; continue; }
                                }
                                double clip[21]{};
                                worldProduct(clip,boundsVP.data(),world.data());
                                scenePlanes(clip,planes);
                                if(blockLocation(s.bounds.data(),planes)<0) {
                                    ++work.culled; ++work.trimmed; continue;
                                }
                            }
                            const auto facing=special?s.facing(world.data(),shadow):
                                (baseFace==2 ? 2u : baseFace^uint32_t(inst.winding<0));
                            accept(i,velocity || deferred || special ? world.data():nullptr,facing);
                        }
                    }
                }
                if (drawn && !mirror) {
                    if (shadow) ++work.shadowSources; else ++work.sources;
                    scene.drawnAt[s.slot]=view.frame;
                    if (!shadow && scene.nodes[s.slot].revision>program.lastRevision) ++work.updated;
                }
            }
            flush();
            std::stable_sort(sorted.begin(),sorted.end(),[](const auto& a,const auto& b){return a.surface->order!=b.surface->order?a.surface->order<b.surface->order:a.depth>b.depth;});
            work.gridPasses+=uint32_t(cover);
            work.gridSources+=coverage.sources;
            work.coverageTests+=coverage.tests;
            work.coverageHidden+=coverage.hidden;
            for (const auto& item : sorted) append(*item.surface,item.instance,item.surface->facing(item.world.data(),shadow),item.world.data());
            flush();
        },main?sc.indirect:0,mirror?"resident reflection":nullptr,clipRect,main?sc.guides.data():nullptr);
    }
    // Fit an orthographic sphere to each camera split. Quantizing the light
    // center in its own basis keeps the shadow image stable under small pans.
    void shadows(Vec eye,Vec center,Vec z,const Target& target,Result& result) {
        const auto& sc=view.screen;
        const uint32_t layers=host?sc.layers:1;
        constants.direction[3]=view.shadows?float(layers):0;
        auto& saved=program.picture.depthImages;
        for (uint32_t j=layers;j<saved.size();++j) saved[j].id=0;
        if(host && !layers) return;
        const Vec sun=view.sun;
        const Vec x=normalize(cross(std::abs(sun[1])>.99999999?Vec{0,0,1}:Vec{0,1,0},sun));
        const Vec y=normalize(cross(sun,x));
        const double nearZ=std::max(.001,view.nearClip);
        const double farZ=std::max(nearZ+.01,std::min(120.,view.farClip));
        double start=nearZ;
        for(uint32_t k=0;k<layers;++k) {
            Target t=target;
            if(host) t.shadow=sc.shadows[k];
            Matrix projection=view.ortho;
            Vec origin=center;
            double depth=view.distance;
            double radius=1/projection[0];
            const auto resolution=texture(t.shadow).width;
            double bound=0;
            auto& prev=saved[k];
            if (host) {
                const auto& p=view.projection;
                double ratio=double(k+1)/layers;
                double end=.75*nearZ*std::pow(farZ/nearZ,ratio)+.25*(nearZ+(farZ-nearZ)*ratio);
                double mid=(start+end)*.5, extent=p[15]?1.:end;
                double w=extent/p[0],h=extent/p[5];
                bound=std::sqrt(w*w+h*h+(end-mid)*(end-mid));
                radius=std::ceil(bound*1.12*16)/16;
                const Vec up=normalize(cross(z,view.right));
                for(int j=0;j<3;j++) origin[j]=eye[j]-z[j]*mid-view.right[j]*w*p[12]-up[j]*h*p[13];
                double pitch=2*radius/resolution;
                for(Vec axis:{x,y}) {
                    double coord=dot(origin,axis);
                    double offset=std::round(coord/pitch)*pitch-coord;
                    for(int j=0;j<3;++j) origin[j]+=offset*axis[j];
                }
                depth=radius+std::max(25.,radius*.5);
                projection={1/radius,0,0,0, 0,1/radius,0,0, 0,0,-.5/depth,0, 0,0,0,1};
                start=end;
            }
            const double pitch=2*radius/resolution;
            const Vec snapped=origin;
            // Keep filtering guard texels and depth padding on all sides.
            // Never advance the saved center on a hit (no cumulative drift).
            const double room=radius-bound-3*pitch;
            const auto shift=difference(snapped,prev.center);
            const bool cold=!view.reuse || prev.id!=t.shadow || prev.mask!=view.mask;
            const bool dirty=(program.dirty&FrameProgram::Depth)!=0;
            const bool covered=room>=0 && prev.radius==radius && prev.sun==sun && dot(shift,shift)<=room*room;
            const bool hit=host && !cold && !dirty && covered;
            for(int j=0;j<3;++j) origin[j]+=sun[j]*depth;
            const auto light=hit?prev.light:viewProjection(origin,sun,projection);
            uploadMatrix(k?constants.farLight[k-1]:constants.light,light.data());
            constants.shadowInfo[k]={host?float(pitch*1.1):0.f,host?float(.6*pitch/depth):.0015f,0,0};
            if(hit) { ++result.reusedCascades; continue; }
            if(cold) ++result.shadowCold;
            else if(dirty) ++result.shadowDirty;
            else ++result.shadowMoved;
            pass(t,light,true,result.casters,result.shadowDraws,result);
            if(host) prev={view.reuse?t.shadow:0u,view.mask,sun,snapped,radius,light};
        }
    }
    void reflectionViews(Vec eye,Vec z,const Matrix& vp,Result& result) {
        auto& mirrors=program.picture.mirrors;
        const auto serial=++program.picture.serial;
        reflected.assign(mirrors.size(),0);
        for(size_t k=0;k<mirrors.size();++k) {
            auto& m=mirrors[k];
            const double* basis=modelAt(m.slot);
            Vec point={basis[12],basis[13],basis[14]};
            Vec n={basis[8],basis[9],basis[10]};
            if(dot(n,n)<1e-12) continue;
            n=normalize(n);
            double d=dot(difference(eye,point),n);
            if(d<=1e-6) { ++result.mirrorSkipped; continue; }
            const auto& t=view.screen.mirrors[k];
            const auto& desc=texture(t.hdr);
            const int w=int(desc.width),h=int(desc.height);
            SceneRect rect{w,0,h,0};
            for(auto i:m.receivers) {
                const auto& s=program.surfaces[i];
                if(!visible(program,scene,s.slot,view.mask)) continue;
                if(!view.ranges || !s.cull || program.slots[s.slot].instanced) { rect={0,w,0,h}; break; }
                double clip[21]{}, planes[6][4];
                worldProduct(clip,vp.data(),modelAt(s.slot));
                scenePlanes(clip,planes);
                if(blockLocation(s.bounds.data(),planes)>=0) includeReceiver(rect,clip,s.bounds,w,h);
            }
            if(rect.left>=rect.right || rect.top>=rect.bottom) { ++result.mirrorSkipped; continue; }
            Vec mirroredEye=eye,back=z,right=view.right;
            double b=dot(n,z),r=dot(n,view.right);
            for(int j=0;j<3;++j) {
                mirroredEye[j]-=2*d*n[j];
                back[j]-=2*b*n[j];
                right[j]=2*r*n[j]-right[j];
            }
            constants.eye=xyz(mirroredEye);
            constants.plane=xyz(n);
            constants.plane[3]=float(-dot(n,point));
            Matrix projection=view.projection;
            projection[12]*=-1;
            const auto imageVP=viewProjection(mirroredEye,back,projection,&right);
            auto& saved=m.image;
            reflected[k]=t.hdr;
            if(view.reuse && saved.serial+1==serial && !(program.dirty&FrameProgram::Reflection) &&
               saved.matches(view,imageVP,constants.plane,t.hdr,rect,result)) {
                ++result.reusedReflections;
                saved.serial=serial;
                continue;
            }
            uint32_t objects=0;
            result.mirrorPixels+=uint32_t(rect.right-rect.left)*uint32_t(rect.bottom-rect.top);
            result.mirrorTargetPixels+=uint32_t(w)*uint32_t(h);
            pass({t.hdr,t.depth,0},imageVP,false,objects,result.reflectionDraws,result,&m,&rect);
            if (sawLit && result.probes) ++result.reflectionDynamic;
            saved.id=view.reuse && !(sawLit && result.probes)?t.hdr:0;
            if(saved.id) {
                saved.mask=view.mask; saved.serial=serial; saved.lit=sawLit;
                saved.region=rect; saved.vp=imageVP; saved.plane=constants.plane;
                saved.clear=view.clear; saved.fog=view.fog; saved.settings=view.settings;
                if (sawLit) {
                    saved.sun=view.sun; saved.radiance=view.radiance; saved.layers=view.screen.layers;
                    saved.upper=view.upper; saved.lower=view.lower; saved.lightRevision=view.lightRevision;
                }
            }
            ++result.mirrors;
        }
    }
    void display(uint32_t dst, uint32_t depth, Result& result) {
        auto& pic=program.picture;
        const auto& sc=view.screen;
        auto draw=[&](uint32_t attachment,uint32_t pipeline,const char* label,std::initializer_list<uint32_t> bindings) {
            recordScenePass(attachment,0,0,view.clear.data(),[&](const IssueDraw& issue) {
                issue(SceneDraw{pipeline,3,1,0,0,0,bindings.begin(),uint32_t(bindings.size())});
            },0,label);
            ++result.displayDraws;
        };
        auto post=sc.post;
        uint32_t hdr=sc.hdr;
        if(result.samples) {
            auto params=post;
            params.origin[3]=float(result.samples);
            params.speeds[2]=float(result.reproject);
            g_uniforms.at(pic.uniform).write(0,&params,sizeof(params));
            hdr=sc.accumulation[result.historySlot];
            draw(hdr,pic.rays.accumulate,"resident path accumulation",
                 {pic.uniform,sc.hdr,sc.accumulation[1-result.historySlot],sc.indirect,depth,sc.guides[0]});
        }
        const bool autoGain=post.speeds[3]>0;
        const bool aa=post.speeds[2]>0;
        auto& displayHistory=scene.displayHistory;
        if(displayHistory.revision!=graphHistoryRevision() || sc.reset)
            displayHistory={graphHistoryRevision(),0,0};
        const bool fresh=displayHistory.previousExposure!=sc.history[0] && displayHistory.previousExposure!=sc.history[1];
        const uint32_t prev=displayHistory.previousExposure==sc.history[1]?1:0;
        post.speeds[2]=fresh?1.f:0.f;
        g_uniforms.at(pic.uniform).write(0,&post,sizeof(post));
        if(autoGain) {
            result.exposure=sc.history[1-prev];
            draw(result.exposure,pic.meter,"resident exposure",{pic.uniform,hdr,fresh?depth:sc.history[prev]});
        }
        if(sc.resolve) { sc.resolve(); hdr=sc.upscaled; }
        if(sc.effects.empty()) {
            draw(sc.display,pic.tone,"resident display",{pic.uniform,hdr,sc.indirect,depth,autoGain?result.exposure:depth});
        } else {
            const uint32_t inputs[]={pic.uniform,hdr,sc.indirect,depth,autoGain?result.exposure:depth,pic.sampler};
            auto apply=[&](const DisplayStep& step) {
                recordScenePass(step.target?step.target:sc.display,0,0,view.clear.data(),[&](const IssueDraw& issue) {
                    SceneDraw draw{step.pipeline,3,1,0,0,0,inputs,6};
                    draw.extra=step.bindings.data();
                    draw.extraCount=uint32_t(step.bindings.size());
                    issue(draw);
                },0,"resident display");
                ++result.displayDraws;
            };
            // The first step, if requested, snapshots linear scene colour.
            // Initialise before its first read and otherwise after its last reader.
            const auto& first=sc.effects.front();
            const bool seed=sc.retainColor && (sc.reset || displayHistory.previousColor!=first.target);
            if(seed) apply(first);
            for(size_t k=sc.retainColor?1:0;k<sc.effects.size();++k) apply(sc.effects[k]);
            if(sc.retainColor && !seed) apply(first);
            displayHistory.previousColor=sc.retainColor?first.target:0;
        }
        post.speeds[2]=aa?1.f:0.f;
        g_uniforms.at(pic.uniform).write(0,&post,sizeof(post));
        draw(dst,pic.aa,aa?"resident FXAA":"resident output",{sc.display,pic.sampler,pic.uniform});
        displayHistory.previousExposure=result.exposure;
    }
    Result render(Vec eye, Vec center, const std::vector<Vec>& offsets, const Target& target) {
        const auto z=normalize(difference(eye,center));
        const auto vp=viewProjection(eye,z,view.projection,view.oriented?&view.right:nullptr);
        if(!host) beginDeviceFrame();
        pose(offsets);
        Result result;
        syncRows(result);
        auto& rays=program.picture.rays;
        const bool bindingChange=rays.materialDirty;
        const bool topology=rays.membershipDirty || rays.mask!=view.mask;
        const bool ready=host && prepareRays(program,scene,view.mask,result);
        // Mirrors still use raster shadows, as does a view with no valid TLAS.
        const auto effects=ready && rays.mode ? view.rayEffects:0u;
        const bool skipMaps=(effects&View::Sun) && program.picture.mirrors.empty();
        result.cascades=skipMaps?0u:view.screen.layers;
        if(skipMaps) {
            constants.direction[3]=view.shadows && view.screen.layers?1.f:0.f;
            result.raySun=uint32_t(constants.direction[3]);
            for(auto& d:program.picture.depthImages) d.id=0;
        } else shadows(eye,center,z,target,result);
        Target main=target;
        if(host) {
            const auto& size=texture(target.color);
            constants.probes[1][3]=1.f/size.width;
            constants.probes[2][3]=1.f/size.height;
            constants.probes[0][3]=3;
            if(ready && program.picture.probes.trace) updateProbes(program,scene,view,eye,constants,result);
            if(ready && rays.mode==2) {
                const auto delta=difference(eye,rays.eye);
                const bool cut=!rays.samples || view.screen.reset || topology || bindingChange ||
                    rays.history!=view.screen.accumulation || dot(delta,delta)>4 || dot(rays.axis,z)<.94 ||
                    rays.sun!=view.sun || rays.power!=view.radiance || rays.upper!=view.upper ||
                    rays.lower!=view.lower || rays.fog!=view.fog || rays.settings!=view.settings || rays.clear!=view.clear;
                if(cut || program.dirty || !program.materialEdits.empty() || rays.previousVP!=vp || rays.lightRevision!=view.lightRevision) {
                    // Scalar animations reset exact accumulation. Keep clipped
                    // history during camera motion, never on a stationary edit.
                    result.reproject=!cut && (program.materialEdits.empty() || rays.previousVP!=vp);
                    rays.samples=0;
                }
                rays.eye=eye; rays.axis=z;
                result.historySlot=rays.historySlot^=1u;
                rays.previousVP=vp; rays.history=view.screen.accumulation;
                rays.sun=view.sun; rays.power=view.radiance; rays.upper=view.upper;
                rays.lower=view.lower; rays.lightRevision=view.lightRevision; rays.fog=view.fog;
                rays.settings=view.settings; rays.clear=view.clear;
                result.samples=++rays.samples;
            } else rays.samples=0;
            reflectionViews(eye,z,vp,result);
            constants.plane={float(result.samples),float(program.picture.age%16777216u),float(effects),ready?float(rays.mode):0};
            main.color=view.screen.hdr;
            if(view.screen.depth) main.depth=view.screen.depth;
        }
        program.worldEdits.clear(); program.localEdits.clear(); program.materialEdits.clear();
        constants.eye=xyz(eye);
        pass(main,vp,false,result.visible,result.mainDraws,result);
        if(host) {
            display(target.color,main.depth,result);
            if(view.screen.tag) view.screen.tag();
        }
        else { submit(); advanceFrame(); }
        return result;
    }
};

std::vector<Result> execute(ResidentScene& scene, FrameProgram& program,
                            const std::vector<Key>& path, const std::vector<Target>& outputs, const View& view, bool host) {
    scene.drawnAt.resize(scene.nodes.size(),-1);
    FrameState state(program,scene,view,host);
    std::vector<Result> results;
    size_t count = 0;
    for (const auto& k : path) count += k.steps;
    results.reserve(count);
    std::vector<Vec> offsets(program.moving.size());
    const Key* previous = &path.front();
    for (const auto& key : path) {
        for (uint32_t step=1;step<=key.steps;step++) {
            auto mix = [&](Vec a, Vec b) {
                if (step == key.steps) return b;
                for (int j=0;j<3;j++) a[j] += (b[j]-a[j])*(double(step)/key.steps);
                return a;
            };
            for (size_t i=0;i<offsets.size();i++) offsets[i] = mix(previous->offsets[i],key.offsets[i]);
            results.push_back(state.render(mix(previous->eye,key.eye),mix(previous->center,key.center),offsets,outputs.size() == 1 ? outputs.front() : outputs[results.size()]));
        }
        previous = &key;
    }
    program.lastRevision=scene.revision;
    return results;
}
} // namespace

void frameTransformChanged(FrameProgram& program, size_t slot) {
    program.changed(slot);
    if(!program.refreshTables && program.slots[slot].rendered) program.worldEdits.push_back(uint32_t(slot));
}

// Publish once, execute any number of fresh camera paths against the same
// revision. A released uniform ID can never match a later program.
Napi::Value SceneFrames(const Napi::CallbackInfo& i) {
    auto& scene = residentScene(i[0]);
    if (i[1].IsTypedArray()) {
        const auto desc = typed<double>(i[1],"resident frame program");
        if (!desc.ElementLength() || !desc.Data()) fail("empty resident frame program");
        if (scene.frameProgram && (i.Length() < 3 || scene.frameProgram->uniform != sceneViewIndex(i[2])))
            fail("resident frame program already installed");
        auto p = publish(scene,{desc.Data(),desc.ElementLength()});
        validate(*p,scene,{});
        scene.frameProgram = p;
        return i.Env().Undefined();
    }
    const auto program = scene.frameProgram;
    if (!program && i[2].IsNull()) return i.Env().Undefined();
    if (!program || program->uniform != sceneViewIndex(i[1])) fail("unknown resident frame program");
    if (i[2].IsNull()) {
        scene.frameProgram.reset();
        scene.displayHistory={};
        return i.Env().Undefined();
    }
    auto keys = typed<double>(i[2],"resident camera keys");
    auto targets = typed<uint32_t>(i[3],"resident frame targets");
    if (!keys.ElementLength() || !keys.Data() || !targets.Data() || targets.ElementLength()%3 || targets.ElementLength()>3*4096)
        fail("invalid resident frame sequence");
    Reader input{keys.Data(), keys.ElementLength()};
    std::vector<Key> path;
    std::vector<Target> outputs;
    size_t total = 0;
    while (input.left) {
        Key key{input.index(),input.vector(),input.vector(),{}};
        if (!key.steps || key.steps > 4096-total) fail("invalid resident frame steps");
        total += key.steps;
        for (size_t n=0;n<program->moving.size();n++) key.offsets.push_back(input.vector());
        path.push_back(std::move(key));
    }
    if (targets.ElementLength() != 3 && total*3 != targets.ElementLength()) fail("resident frame count mismatch");
    for (size_t j=0;j<targets.ElementLength()/3;j++) {
        const auto* row = targets.Data()+j*3;
        outputs.push_back({row[0],row[1],row[2]});
    }
    auto parameters = typed<double>(i[4],"resident frame view");
    Reader values{parameters.Data(), parameters.ElementLength()};
    View view{};
    view.read(values);
    if(view.settings[1]>0 && (!program->pointTable ||
        get<nvrhi::IBuffer>(program->pointTable)->getDesc().byteSize/64<size_t(view.settings[1])))
        fail("invalid resident light table");
    const bool host = i[5].IsBoolean() && i[5].As<Napi::Boolean>().Value();
    if (host!=program->bgra || host!=view.oriented || (host && view.shadows!=(view.screen.layers!=0)))
        fail("invalid resident host frame layout");
    if(host && view.screen.motion && ((!view.screen.accumulation[0] && !view.screen.postMotion) || i[6].IsObject())) {
        if(!i[6].IsObject()) fail("missing temporal input");
        auto desc=i[6].As<Napi::Object>();
        auto& sc=view.screen;
        const auto& img=texture(sc.hdr);
        const auto mode=at(desc,"mode");
        sc.jitter={float(2*num(at(desc,"jitterX"))/img.width),float(-2*num(at(desc,"jitterY"))/img.height),0,0};
        sc.reset=at(desc,"reset").As<Napi::Boolean>().Value();
        if(sc.upscaled) {
            const bool fsr=str(mode)=="fsr3";
            sc.resolve=[desc,fsr]{ if(fsr) recordUpscaleFsr3(desc); else recordUpscaleDlss(desc); };
        }
        if(at(desc,"fg").As<Napi::Boolean>().Value()) sc.tag=[desc]{recordFrameGenSetTags(desc);};
    }
    if (host && total!=1) fail("game frame requires one pose");
    std::vector<std::pair<uint32_t,MaterialInputs>> changesToMaterials;
    std::vector<std::pair<uint32_t,decltype(Surface::maps)>> bindings;
    const uint32_t num = values.index();
    for (uint32_t j=0;j<num;++j) {
        const auto id = values.index();
        if (id>=program->surfaces.size()) fail("invalid resident material index");
        const auto& next=changesToMaterials.emplace_back(id,values.material()).second;
        if(next.baked[2] && !program->surfaces[id].secondary) fail("secondary UV binding missing");
        if(host && values.index()) {
            auto& maps=bindings.emplace_back().second;
            bindings.back().first=id;
            for(auto& v:maps) v=values.index();
            for(size_t k=0;k<maps.size();k+=2) checkMap(maps[k],maps[k+1]);
        }
    }
    struct Deform { uint32_t pipeline,vertex,x,y,previous; std::array<uint32_t,10> slots; };
    std::vector<Deform> deform;
    const auto graphEdits=host ? values.index() : 0u;
    const auto graphChanged=graphEdits&3u;
    struct TexturePatch {
        uint32_t* pair;
        uint32_t image,sampler;
        void apply() { std::swap(pair[0],image); std::swap(pair[1],sampler); }
    };
    std::vector<TexturePatch> patches;
    if(graphChanged>2 || (graphEdits&~3u)>values.left) fail("invalid expression edits");
    for(uint32_t n=graphEdits>>2;n;--n) {
        const auto group=values.index(),slot=values.index();
        if(!group || group>program->bindings.size()) fail("unknown expression layout");
        auto& handles=program->bindings[group-1];
        if(size_t(slot)+1>=handles.size()) fail("invalid expression texture slot");
        const auto image=values.index(),sampler=values.index();
        checkMap(image,sampler);
        patches.push_back({handles.data()+slot,image,sampler});
    }
    if(host) {
        const auto n=values.index();
        if(n>values.left/15) fail("invalid deformation count");
        for(uint32_t j=0;j<n;++j) {
            Deform d{values.index(),values.index(),values.index(),values.index(),values.index(),{}};
            for(auto& id:d.slots) id=values.index();
            if(!d.x || !d.y || d.x>65535 || d.y>65535 || g_handleKind.at(d.vertex)!=HandleKind::StorageSrv ||
                g_handleKind.at(d.slots[6])!=HandleKind::StorageUav ||
                get<nvrhi::IBuffer>(d.vertex)!=get<nvrhi::IBuffer>(d.slots[6])) fail("invalid deformation stream");
            if(d.previous && (g_handleKind.at(d.previous)!=HandleKind::StorageSrv ||
                g_handleKind.at(d.slots[7])!=HandleKind::StorageUav ||
                get<nvrhi::IBuffer>(d.previous)!=get<nvrhi::IBuffer>(d.slots[7]) ||
                get<nvrhi::IBuffer>(d.previous)->getDesc().byteSize<get<nvrhi::IBuffer>(d.vertex)->getDesc().byteSize/4))
                fail("invalid prior deformation stream");
            if(program->deformed.count(d.vertex)) deform.push_back(d);
        }
    }
    std::vector<std::pair<uint32_t,SceneCover>> bounds;
    if(host) {
        const auto count=values.index();
        if(count>values.left/8) fail("invalid bounds count");
        for(uint32_t j=0;j<count;++j) {
            const auto id=values.index();
            if(id>=program->surfaces.size()) fail("invalid bounds surface");
            const auto& surface=program->surfaces[id];
            if(surface.blas || program->deformed.count(surface.vb))
                fail("cannot patch derived geometry");
            std::array<double,6> box;
            for(auto& coord:box) coord=values.number();
            for(int k=0;k<3;k++) if(box[k]>box[k+3]) fail("invalid patched bounds");
            bounds.emplace_back(id,values.coverage(box));
        }
    }
    struct SlotChange { uint32_t id,offset; Slot slot; };
    std::vector<SlotChange> changes;
    std::unordered_set<uint32_t> changedSlots;
    while (values.left) {
        const uint32_t slot = values.index();
        if (slot>=program->slots.size()) fail("invalid resident frame slot");
        const auto offset=host?values.index():0;
        auto update=values.slot();
        const auto& prior=program->slots[slot];
        if(update.instanced!=prior.instanced || update.instances.size()>prior.capacity)
            fail("resident instance storage changed without publication");
        update.first=prior.first;
        update.capacity=prior.capacity;
        if(offset && (!update.instanced || !prior.instanced ||
            uint64_t(offset-1)+update.instances.size()>prior.instances.size()))
            fail("invalid resident instance patch");
        if(!changedSlots.insert(slot).second) fail("duplicate slot update");
        changes.push_back({slot,offset,std::move(update)});
    }
    // Validate the proposed bindings before committing the transaction. A
    // texture replaced and disposed in one tick may no longer have an old ID.
    for(auto& patch:patches) {
        program->surfaceHandles.insert({patch.image,patch.sampler});
        patch.apply();
    }
    for(auto& [id,maps]:bindings) {
        // Keep superseded IDs until the next relevant release. The slow path
        // reconstructs the set from live references and drops retired IDs.
        program->surfaceHandles.insert(maps.begin(),maps.end());
        if(program->surfaces[id].blas) program->picture.rays.materialDirty=true;
        maps.swap(program->surfaces[id].maps);
    }
    try { validate(*program,scene,outputs);
        if(host) checkScreen(program->picture,view.screen,outputs.front());
    } catch(...) {
        for(auto it=patches.rbegin();it!=patches.rend();++it) it->apply();
        for(auto it=bindings.rbegin();it!=bindings.rend();++it) it->second.swap(program->surfaces[it->first].maps);
        program->checked=0;
        throw;
    }
    if(graphChanged) program->dirty|=FrameProgram::Reflection | (graphChanged>1 ? FrameProgram::Depth : 0);
    for (auto& [id,cover] : bounds) {
        auto& s=program->surfaces[id];
        program->changed(s.slot);
        if(!s.coverage.faces.empty()) --program->wallSurfaces;
        if(!cover.faces.empty()) ++program->wallSurfaces;
        s.bounds=cover.bounds;
        s.coverage=std::move(cover);
        if(!s.batch && program->slots[s.slot].instanced) indexInstances(s,program->slots[s.slot]);
    }
    for (auto& [id,offset,slot] : changes) {
        program->changed(id);
        const auto& old=program->slots[id];
        if((program->roles[id]&FrameProgram::Rays) && (old.visible!=slot.visible || old.mask!=slot.mask ||
           (!offset && old.instances.size()!=slot.instances.size()))) program->picture.rays.membershipDirty=true;
        if (offset) {
            auto& dst=program->slots[id];
            const size_t first=offset-1, end=first+slot.instances.size();
            if (end>dst.instances.size()) fail("conflicting instance patches");
            dst.mask=slot.mask;
            dst.visible=slot.visible;
            if (end>first) {
                program->localEdits.push_back({id,uint32_t(first),uint32_t(end-first)});
                std::copy(slot.instances.begin(),slot.instances.end(),dst.instances.begin()+first);
                if (!program->spatial.empty()) for(auto j:program->spatial[id])
                    indexInstances(program->surfaces[j],dst,first,end);
            }
            continue;
        }
        // A compacted instance list has no durable identity across a size change.
        auto& history=program->picture.previous;
        if(id<history.size() && program->slots[id].instances.size()!=slot.instances.size())
            history[id].clear();
        if(!slot.instances.empty()) program->localEdits.push_back({id,0,uint32_t(slot.instances.size())});
        slot.baked=std::move(program->slots[id].baked);
        slot.composition=program->slots[id].composition;
        slot.rendered=program->slots[id].rendered;
        program->slots[id]=std::move(slot);
        if(!program->spatial.empty()) for(auto j:program->spatial[id])
            indexInstances(program->surfaces[j],program->slots[id]);
    }
    for (auto& [id,m] : changesToMaterials) {
        auto& s=program->surfaces[id];
        if (!s.mirror) program->dirty|=FrameProgram::Reflection;
        // Solid depth depends on sidedness, not color or roughness.
        if (s.cast && (s.params[2]>0 || m.params[2]>0 || uint32_t(s.params[3])/2!=uint32_t(m.params[3])/2))
            program->dirty|=FrameProgram::Depth;
        s.setMaterial(m);
        program->materialEdits.push_back(id);
    }
    std::vector<uint32_t> levelChanges;
    uint32_t reduced=0;
    if (host) for (auto& group : program->lods) {
        const double* world = scene.nodes[group.slot].world;
        const Vec delta=difference(path.front().eye,{world[12],world[13],world[14]});
        const double d=std::sqrt(dot(delta,delta));
        double distance=group.referenceLens ? (view.lens<0 ? -view.lens : view.lens*d) : d/view.zoom;
        if(group.scaled) {
            double scale2=0;
            for(int k=0;k<12;k+=4)
                scale2=std::max(scale2,world[k]*world[k]+world[k+1]*world[k+1]+world[k+2]*world[k+2]);
            if(scale2>0) distance/=std::sqrt(scale2);
        }
        uint32_t chosen=0;
        for (uint32_t j=1;!group.pinned && j<group.levels.size();++j) {
            const auto& level=group.levels[j];
            const double threshold = level.distance*(group.active==j ? 1-level.hysteresis : 1);
            if (distance<threshold) break;
            chosen=j;
        }
        reduced += chosen>0;
        if (chosen!=group.active) {
            levelChanges.push_back(group.slot);
            levelChanges.push_back(chosen);
            group.active=chosen;
            program->changed(group.slot);
            if(program->roles[group.slot]&FrameProgram::Rays) program->picture.rays.membershipDirty=true;
        }
        for (const auto& level : group.levels) program->slots[level.slot].visible=false;
        program->slots[group.levels[chosen].slot].visible=true;
    }
    const bool lightingChanged=i[7].IsTypedArray();
    if(lightingChanged) {
        const auto rows=typed<float>(i[7],"resident local lights");
        if(rows.ElementLength()!=size_t(view.settings[1])*16) fail("invalid resident light rows");
        program->lights.resize(rows.ElementLength()/16);
        if(rows.ElementLength()) std::memcpy(program->lights.data(),rows.Data(),rows.ByteLength());
    }
    if(program->lights.size()!=size_t(view.settings[1])) fail("missing resident light rows");
    // All JS data has been copied. No object lookup, typed array or JS
    // callback belongs to the interval from this point to the last submit.
    auto& picture=program->picture;
    if(picture.history!=graphHistoryRevision()) {
        picture.invalidate();
        program->refreshTables=true;
        picture.history=graphHistoryRevision();
        program->dirty=FrameProgram::All;
    }
    std::vector<Result> results;
    try {
        if(lightingChanged || program->refreshTables)
            writeRows<LightRow>(program->pointTable,0,uint32_t(program->lights.size()),[&](LightRow* rows){
                std::copy(program->lights.begin(),program->lights.end(),rows);
            });
        for(auto& d:deform) {
            {
                RgScope node(std::string("resident deform"),"compute");
                dispatchCompute(d.pipeline,d.x,d.y,1,0,d.slots.data(),10);
            }
            std::unordered_set<uint32_t> refits;
            for(auto index:program->deformed.at(d.vertex)) {
                auto& s=program->surfaces[index];
                program->changed(s.slot);
                s.prevVertex=picture.age && !view.screen.reset ? d.previous:0;
                s.deformedAt=picture.age+1;
                if(s.blas && refits.insert(s.blas).second) {
                    refitFrameBlas(s.blas,s.vb,s.ib,s.first,s.count,(s.rayFlags&1u)!=0);
                    picture.rays.generation=0;
                }
            }
        }
        results=execute(scene,*program,path,outputs,view,host);
        results.front().deformations=uint32_t(deform.size());
    } catch (...) {
        scene.displayHistory={};
        picture.invalidate();
        program->refreshTables=true;
        program->dirty=FrameProgram::All;
        throw;
    }
    program->dirty=0;
    const size_t stride = host ? 66 : 4;
    auto out = Napi::Uint32Array::New(i.Env(),results.size()*stride+levelChanges.size());
    for (size_t k=0;k<results.size();k++) {
        const auto& r = results[k];
        auto* row = out.Data()+k*stride;
        row[0]=r.visible; row[1]=r.casters; row[2]=r.mainDraws; row[3]=r.shadowDraws;
        if (host) {
            row[4]=r.tested; row[5]=r.culled; row[6]=r.triangles;
            row[7]=r.sources; row[8]=r.shadowSources; row[9]=r.trimmed; row[10]=r.updated;
            row[12]=r.probes; row[13]=r.mirrors; row[14]=r.exposure; row[15]=r.reflectionDraws;
            row[16]=r.displayDraws; row[17]=r.tlasReused; row[18]=r.shadowTriangles; row[19]=r.reflectionTriangles;
            row[20]=r.rayUpdates; row[21]=r.rayInstances; row[22]=r.cascades; row[23]=program->picture.probes.firstValid;
            row[24]=r.rayScans; row[25]=r.reusedCascades; row[26]=r.reusedReflections;
            row[27]=r.opaqueDepth; row[28]=r.maskedDepth; row[29]=r.hardwareCull;
            row[30]=r.shadowDirty; row[31]=r.shadowMoved; row[32]=r.shadowCold; row[33]=r.reflectionDynamic;
            row[34]=r.coverageTests; row[35]=r.coverageHidden; row[36]=r.cellTests; row[37]=r.cellCulled;
            row[38]=r.deformations; row[39]=r.samples;
            row[40]=r.merged; row[41]=r.splits; row[42]=r.fineTests; row[43]=r.cellInside;
            row[44]=r.modelBytes; row[45]=r.materialBytes; row[46]=r.indexBytes; row[47]=r.instanceTests;
            row[48]=r.historySlot; row[49]=r.rangeDraws; row[50]=r.rayPatches;
            row[51]=r.hitBytes; row[52]=r.reproject; row[53]=r.raySun;
            row[54]=r.mirrorPixels; row[55]=r.mirrorTargetPixels; row[56]=r.mirrorRejected;
            row[57]=r.mirrorSkipped; row[58]=r.gridSources; row[59]=r.coveredInstances;
            row[60]=r.coverBlocks; row[61]=r.lightCandidates; row[62]=r.lightSkipped;
            row[63]=r.lightTiles; row[64]=r.gridPasses; row[65]=r.fullLightViews;
        }
    }
    if (host) { out.Data()[11]=reduced; std::copy(levelChanges.begin(),levelChanges.end(),out.Data()+stride); }
    return out;
}
