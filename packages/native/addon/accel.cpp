// DXR 1.1 acceleration structures (BLAS per geometry, per-frame TLAS in bindless heap) and heap index lookup.
#include "common.h"
#include "scene_frame.h"
#include <cstring>
#include <vector>
using namespace nvrhi;

static rt::AccelStructHandle g_tlas;
static uint32_t g_tlasId = 0;
static uint64_t tlasRevision = 0;
uint64_t accelerationRevision() { return tlasRevision; }
static size_t g_tlasCap = 0;
static std::vector<uint32_t> g_tlasBlas;   // BLAS handle per instance of the last build: same list = transform-only change = refit
static int g_tlasForceFull = 0;            // full rebuilds still owed after a BLAS compaction (compaction moves BLAS memory)

uint32_t tlasHandle() { return g_tlasId; }

void shutdownAccel() {
    g_tlas = nullptr;
    g_tlasId = 0;
    g_tlasCap = 0;
    g_tlasBlas.clear();
    g_tlasForceFull = 0;
}

// Adapter facts for the engine's quality auto-pick: DXGI vendor id (0x10DE NVIDIA, 0x1002 AMD, 0x8086 Intel), dedicated VRAM, software flag.
Napi::Value QueryAdapter(const Napi::CallbackInfo& i) {
    uint32_t vendor = 0, vram = 0;
    d3d12AdapterInfo(vendor, vram);
    auto out = Napi::Object::New(i.Env());
    out.Set("vendorId", Napi::Number::New(i.Env(), vendor));
    out.Set("vramMB", Napi::Number::New(i.Env(), vram));
    out.Set("software", Napi::Boolean::New(i.Env(), g_isSoftware));
    return out;
}

// What the OS lets this process use of video memory right now, and what it already uses (DXGI QueryVideoMemoryInfo, MB). Throws vram-unreadable when DXGI does not answer.
Napi::Value QueryVideoMemory(const Napi::CallbackInfo& i) {
    uint64_t budget = 0, usage = 0;
    if (!d3d12VideoMemory(budget, usage)) fail("vram-unreadable: DXGI QueryVideoMemoryInfo is not available on this adapter");
    auto out = Napi::Object::New(i.Env());
    out.Set("budgetMB", Napi::Number::New(i.Env(), (double)(budget >> 20)));
    out.Set("usageMB", Napi::Number::New(i.Env(), (double)(usage >> 20)));
    if(i[0].IsBoolean() && i[0].As<Napi::Boolean>().Value()) d3d12SampleSensors(out);
    return out;
}

Napi::Value QueryRaytracing(const Napi::CallbackInfo& i) {
    return Napi::Boolean::New(i.Env(), !g_isSoftware && g_nv && g_nv->queryFeatureSupport(Feature::RayQuery));
}

Napi::Value GetHeapIndex(const Napi::CallbackInfo& i) {
    uint32_t id = u32(i[0], "getHeapIndex handle");
    auto uit = g_uniforms.find(id);
    if (uit != g_uniforms.end()) return Napi::Number::New(i.Env(), uploadUniform(uit->second));
    auto it = g_heapIdx.find(id);
    if (it == g_heapIdx.end()) fail("handle " + std::to_string(id) + " has no bindless heap index");
    auto kit = g_handleKind.find(id);
    if (kit != g_handleKind.end() && kit->second != HandleKind::Sampler) {
        markIndirectAdded(id);
        // JS holds this heap index: pin texture so it is never treated as transient.
        if (kit->second == HandleKind::TextureSrv) aliasPin(id);
    }
    return Napi::Number::New(i.Env(), it->second);
}

static rt::GeometryDesc parseBlasGeom(const Napi::Object& o, uint32_t& outVbId, uint32_t& outIbId) {
    outVbId = u32(at(o, "vertexBuffer"), "BLAS vertexBuffer");
    outIbId = 0;
    auto* vb = get<IBuffer>(outVbId);
    uint32_t vcount = u32(at(o, "vertexCount"), "BLAS vertexCount");
    uint32_t vstride = u32(at(o, "vertexStride"), "BLAS vertexStride");
    uint64_t voff = at(o, "vertexOffset").IsNumber() ? u64(at(o, "vertexOffset"), "BLAS vertexOffset") : 0;
    // BLAS 构建在 GPU 上读顶点，越界读是未定义行为（可能设备丢失）：最后一个顶点要完整落在缓冲里（位置是 3 个 float）
    uint64_t vbytes = vcount ? (uint64_t)(vcount - 1) * vstride + 12 : 0;
    if (!inRange(voff, vbytes, vb->getDesc().byteSize)) fail("BLAS vertex range exceeds vertexBuffer size");
    rt::GeometryTriangles tri;
    tri.setVertexBuffer(vb)
       .setVertexFormat(Format::RGB32_FLOAT)
       .setVertexCount(vcount)
       .setVertexStride(vstride);
    if (at(o, "vertexOffset").IsNumber()) tri.setVertexOffset(voff);
    if (at(o, "indexBuffer").IsNumber()) {
        outIbId = u32(at(o, "indexBuffer"), "BLAS indexBuffer");
        auto* ib = get<IBuffer>(outIbId);
        uint32_t icount = u32(at(o, "indexCount"), "BLAS indexCount");
        if (!icount || icount%3) fail("BLAS requires complete indexed triangles");
        bool idx16 = str(at(o, "indexFormat")) == "uint16";
        const uint64_t start = at(o, "indexOffset").IsNumber() ? u64(at(o, "indexOffset"), "BLAS indexOffset") : 0;
        if (start % (idx16 ? 2 : 4) || !inRange(start, (uint64_t)icount * (idx16 ? 2 : 4), ib->getDesc().byteSize)) fail("BLAS index range exceeds indexBuffer size");
        tri.setIndexBuffer(ib).setIndexOffset(start)
           .setIndexCount(icount)
           .setIndexFormat(idx16 ? Format::R16_UINT : Format::R32_UINT);
    }
    rt::GeometryDesc geom;
    bool nonOpaque = at(o, "nonOpaque").IsBoolean() && at(o, "nonOpaque").As<Napi::Boolean>().Value();
    geom.setTriangles(tri).setFlags(nonOpaque ? rt::GeometryFlags::None : rt::GeometryFlags::Opaque);
    return geom;
}

Napi::Value CreateBLAS(const Napi::CallbackInfo& i) {
    auto o = i[0].As<Napi::Object>();
    uint32_t vbId = 0, ibId = 0;
    rt::GeometryDesc geom = parseBlasGeom(o, vbId, ibId);
    bool dynamic = at(o, "dynamic").IsBoolean() && at(o, "dynamic").As<Napi::Boolean>().Value();

    // RTXMU suballocates BLAS memory; static BLAS allows compaction while dynamic BLAS allows in-place refit.
    rt::AccelStructDesc desc;
    desc.addBottomLevelGeometry(geom)
        .setBuildFlags(dynamic
            ? (rt::AccelStructBuildFlags::PreferFastBuild | rt::AccelStructBuildFlags::AllowUpdate)
            : (rt::AccelStructBuildFlags::PreferFastTrace | rt::AccelStructBuildFlags::AllowCompaction))
        .setDebugName(dynamic ? "blas-dynamic" : "blas");
    auto blas = g_nv->createAccelStruct(desc);
    if (!blas) { dumpDebug(); fail("createAccelStruct (BLAS) failed"); }
    uint32_t blasId = put(blas, HandleKind::Blas);
    {
        // BLAS 构建是图里的原生节点：顶点 / 索引缓冲要处在构建输入状态。BLAS 的显存归 RTXMU，它自己放 UAV 屏障，图不管
        RgScope node(std::string("blas-build"), "native");
        rgWrite(blasId);
        rgUseBuf(vbId, get<IBuffer>(vbId), ResourceStates::AccelStructBuildInput);
        if (ibId) rgUseBuf(ibId, get<IBuffer>(ibId), ResourceStates::AccelStructBuildInput);
        rt::IAccelStruct* as = blas.Get();
        rgFn([as, geom] { g_cl->buildBottomLevelAccelStruct(as, &geom, 1); });
    }
    g_indirectDirty = true;
    return Napi::Number::New(i.Env(), blasId);
}

static void refitBlas(uint32_t blasId,uint32_t vbId,uint32_t ibId,const rt::GeometryDesc& geom) {
    auto* as=get<rt::IAccelStruct>(blasId);
    {
        // Refits a dynamic BLAS in place from updated GPU vertex streams and barriers before TLAS refit.
        RgScope node(std::string("blas-update"), "native");
        rgWrite(blasId);
        rgUseBuf(vbId, get<IBuffer>(vbId), ResourceStates::AccelStructBuildInput);
        if (ibId) rgUseBuf(ibId, get<IBuffer>(ibId), ResourceStates::AccelStructBuildInput);
        rgFn([as, geom] {
            g_cl->buildBottomLevelAccelStruct(as, &geom, 1, rt::AccelStructBuildFlags::PerformUpdate);
            d3d12UavBarrier(g_cl.Get());
        });
    }
    g_indirectDirty = true;
}

void refitFrameBlas(uint32_t blasId,uint32_t vbId,uint32_t ibId,uint32_t first,uint32_t count,bool nonOpaque) {
    auto* vb=get<IBuffer>(vbId);
    rt::GeometryTriangles tri;
    tri.setVertexBuffer(vb).setVertexFormat(Format::RGB32_FLOAT)
       .setVertexCount(uint32_t(vb->getDesc().byteSize/48)).setVertexStride(48)
       .setIndexBuffer(get<IBuffer>(ibId)).setIndexOffset(uint64_t(first)*4)
       .setIndexCount(count).setIndexFormat(Format::R32_UINT);
    rt::GeometryDesc geom;
    geom.setTriangles(tri).setFlags(nonOpaque ? rt::GeometryFlags::None : rt::GeometryFlags::Opaque);
    refitBlas(blasId,vbId,ibId,geom);
}

Napi::Value UpdateBLAS(const Napi::CallbackInfo& i) {
    auto o = i[0].As<Napi::Object>();
    uint32_t blasId = u32(at(o, "blas"), "updateBLAS blas");
    auto bk = g_handleKind.find(blasId);
    if (bk == g_handleKind.end() || bk->second != HandleKind::Blas) fail("updateBLAS expects a BLAS handle");
    uint32_t vbId = 0, ibId = 0;
    rt::GeometryDesc geom = parseBlasGeom(o, vbId, ibId);
    refitBlas(blasId,vbId,ibId,geom);
    return i.Env().Undefined();
}

// Compacts every BLAS whose first build has finished on the GPU. Call a few frames after creating BLASes (builds must have
// completed). Compaction changes BLAS addresses, so the next 4 buildTLAS calls are full rebuilds: JS must keep passing the
// instance list during that window.
Napi::Value CompactBLAS(const Napi::CallbackInfo& i) {
    {
        RgScope node(std::string("blas-compact"), "native");   // 压缩的拷贝和屏障全在 RTXMU 里，没有图要声明的状态
        rgFn([] { g_cl->compactBottomLevelAccelStructs(); });
    }
    g_tlasForceFull = 4;
    return i.Env().Undefined();
}

// buildTLAS(count, xf, blas, flags) | buildTLAS(null): null = nothing moved, keep the TLAS as is. Instance k is xf[12k..12k+12) (row-major 3x4), BLAS handle blas[k], flags[k] bit 0 = non-opaque;
// instanceID = k. Same non-empty BLAS list as last time = refit (PerformUpdate). An empty list is always a full build: right after creation the
// TLAS was never built, and an update reads the previous build as its source (NVRHI sets Source = Dest).
Napi::Value BuildTLAS(const Napi::CallbackInfo& i) {
    if (i[0].IsNull() || i[0].IsUndefined()) {
        if (!g_tlas) fail("buildTLAS(null) before the first build");
        return Napi::Number::New(i.Env(), g_tlasId);
    }
    // 先校验并解析全部实例，再动 TLAS：实例表有错时旧 TLAS 和它的描述符原样不动
    uint32_t n = u32(i[0], "buildTLAS count");
    auto xf = typed<float>(i[1], "buildTLAS xf");
    auto blas = typed<uint32_t>(i[2], "buildTLAS blas");
    auto fl = typed<uint32_t>(i[3], "buildTLAS flags");
    if (xf.ElementLength() < (size_t)n * 12 || blas.ElementLength() < n || fl.ElementLength() < n) fail("buildTLAS arrays are shorter than count");
    const float* xfp = xf.Data();
    const uint32_t* blasp = blas.Data();
    const uint32_t* flp = fl.Data();
    return Napi::Number::New(i.Env(), buildSceneAcceleration(n, xfp, blasp, flp, nullptr));
}

uint32_t buildSceneAcceleration(uint32_t n, const float* xfp, const uint32_t* blasp, const uint32_t* flp, const uint32_t* ids) {
    std::vector<rt::InstanceDesc> descs(n);
    std::vector<uint32_t> blasIds(blasp, blasp + n);
    uint32_t lastOk = 0;   // the handle kind is checked once per distinct handle in a row: most neighbours share a BLAS
    rt::IAccelStruct* lastPtr = nullptr;
    for (uint32_t k = 0; k < n; k++) {
        if (!lastPtr || blasIds[k] != lastOk) {
            auto bk = g_handleKind.find(blasIds[k]);
            if (bk == g_handleKind.end() || bk->second != HandleKind::Blas) fail("buildTLAS instance " + std::to_string(k) + " is not a BLAS handle");
            lastOk = blasIds[k];
            lastPtr = get<rt::IAccelStruct>(lastOk);
        }
        rt::AffineTransform t;
        memcpy(t, xfp + (size_t)k * 12, sizeof(t));
        descs[k].setBLAS(lastPtr)
                .setTransform(t)
                .setInstanceID(ids ? ids[k] : k)
                .setInstanceMask((flp[k] >> 8) & 0xff)
                .setFlags((flp[k] & 1) ? rt::InstanceFlags::None : rt::InstanceFlags::ForceOpaque);
    }

    size_t need = n > 0 ? n : 1;
    if (!g_tlas || need > g_tlasCap) {
        size_t cap = 64;
        while (cap < need) cap *= 2;
        rt::AccelStructDesc desc;
        desc.setTopLevelMaxInstances(cap)
            .setBuildFlags(rt::AccelStructBuildFlags::PreferFastTrace | rt::AccelStructBuildFlags::AllowUpdate)
            .setDebugName("tlas");
        rt::AccelStructHandle tlas = g_nv->createAccelStruct(desc);
        if (!tlas) { dumpDebug(); fail("createAccelStruct (TLAS) failed"); }
        rt::IAccelStruct* tp = tlas.Get();
        auto writer = [tp](uint32_t slot, uint32_t) {
            if (!g_nv->writeDescriptorTable(g_resTable, BindingSetItem::RayTracingAccelStruct(slot, tp))) {
                fail("writeDescriptorTable(RayTracingAccelStruct) failed");
            }
        };
        if (g_tlasId == 0) {
            g_tlasId = registerHandle(tlas, HandleKind::AccelStruct, SlotTable::Res, writer);
        } else {
            // 扩容：JS 存着 TLAS 的堆索引（g_indirectIds），原槽重写。先等 GPU 空闲，在途帧不再读旧描述符和旧 TLAS
            flushAndWait();
            g_res[g_tlasId] = tlas;
            rewriteSlot(g_tlasId, writer);
        }
        g_tlas = tlas;
        g_tlasCap = cap;
        g_tlasBlas.clear();
    }

    {
        RgScope node(std::string("tlas-build"), "native");
        rgWrite(g_tlasId);
        rgGeometry(0);   // 读所有 BLAS 的几何（framestats 显示成 "scene geometry"）
        for (uint32_t id : blasIds) rgRead(id);
        bool update = n != 0 && g_tlasForceFull == 0 && blasIds == g_tlasBlas;
        if (g_tlasForceFull > 0) g_tlasForceFull--;
        rt::IAccelStruct* tlas = g_tlas.Get();
        rgUseAccel(0, tlas, ResourceStates::AccelStructWrite);   // 读写已记过（rgWrite），这里只要状态；refit 时它同时是源和目标
        auto flags = update ? rt::AccelStructBuildFlags::PerformUpdate : rt::AccelStructBuildFlags::None;
        rgFn([tlas, descs = std::move(descs), flags] { g_cl->buildTopLevelAccelStruct(tlas, descs.data(), descs.size(), flags); });
    }
    g_tlasBlas = std::move(blasIds);
    markIndirectAdded(g_tlasId);
    ++tlasRevision;
    return g_tlasId;
}
