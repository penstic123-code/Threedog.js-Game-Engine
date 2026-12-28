// Compute pipelines, SM 6.6 bindless storage/indirect buffers, argument-buffer dispatch, and staging readback (sync and async).
#include "common.h"
#include <algorithm>
#include <cstring>
using namespace nvrhi;


// 异步回读：拷贝进自己的 staging 缓冲作为图节点录下，随所在那次提交带上完成查询，GPU 跑完以后 JS 来取，全程不等 GPU
struct AsyncReadback {
    BufferHandle staging;
    size_t bytes = 0;
    EventQueryHandle query;   // 空 = 还没提交
};
static std::unordered_map<uint32_t, AsyncReadback> g_readbacks;
static uint32_t g_readbackNext = 1;

void readbackOnSubmit(IEventQuery* q) {
    for (auto& [id, r] : g_readbacks) if (!r.query) r.query = q;
}

void cleanupReadbacks() { g_readbacks.clear(); }
size_t readbackCount() { return g_readbacks.size(); }

// 存储缓冲本身只是一块字节（WebGPU 的 GPUBuffer，usage STORAGE | VERTEX | INDIRECT | COPY），不带描述符：
// 着色器看到的是视图（createStorageView），步长和读写方式都由着色器声明决定，同一块缓冲可以有多种视图
Napi::Value CreateStorageBuffer(const Napi::CallbackInfo& i) {
    uint64_t byteSize = u64(i[0], "createStorageBuffer byteSize");
    bool isIndirect = i.Length() > 1 && i[1].IsBoolean() && i[1].As<Napi::Boolean>().Value();
    BufferDesc d;
    d.byteSize = std::max<uint64_t>(byteSize, 16);
    d.canHaveUAVs = true;
    d.canHaveRawViews = true;
    d.isVertexBuffer = true;
    d.isAccelStructBuildInput = true;
    d.isDrawIndirectArgs = isIndirect;
    // 读多写少：多数存储缓冲在大多数 pass 里只读，命令列表首尾回到 SRV 状态省掉来回转换
    d.initialState = ResourceStates::ShaderResource;
    d.keepInitialState = true;
    d.debugName = isIndirect ? "indirect-storage" : "storage";
    auto buf = g_nv->createBuffer(d);
    if (!buf) { dumpDebug(); fail("createStorageBuffer failed"); }
    uint32_t id = put(buf, HandleKind::StorageBuffer);
    return Napi::Number::New(i.Env(), id);
}

// 存储缓冲的着色器视图：readWrite=false 对应 WGSL var<storage, read>（SRV、StructuredBuffer），true 对应 read_write（UAV）。
// stride 是着色器里元素类型的字节数：结构化视图的步长必须等于 HLSL 声明的元素大小，否则寻址未定义
Napi::Value CreateStorageView(const Napi::CallbackInfo& i) {
    uint32_t bufId = u32(i[0], "createStorageView handle");
    bool readWrite = i[1].As<Napi::Boolean>().Value();
    uint32_t stride = u32(i[2], "createStorageView stride");
    auto kit = g_handleKind.find(bufId);
    if (kit == g_handleKind.end() || kit->second != HandleKind::StorageBuffer) fail("createStorageView expects a storage buffer handle");
    if (stride % 4 != 0) fail("createStorageView stride must be 0 (raw ByteAddressBuffer) or a positive multiple of 4");
    auto* buf = get<IBuffer>(bufId);
    uint32_t id = registerHandle(g_res[bufId], readWrite ? HandleKind::StorageUav : HandleKind::StorageSrv, SlotTable::Res,
        [buf, readWrite, stride](uint32_t slot, uint32_t heapIdx) {
            if (stride == 0) {
                if (!g_nv->writeDescriptorTable(g_resTable, readWrite ? BindingSetItem::RawBuffer_UAV(slot, buf) : BindingSetItem::RawBuffer_SRV(slot, buf))) {
                    fail("writeDescriptorTable(RawBuffer) failed");
                }
            } else {
                d3d12WriteStructuredBufferView(buf, readWrite, stride, heapIdx);
            }
        });
    g_viewParent[id] = bufId;
    return Napi::Number::New(i.Env(), id);
}

Napi::Value CreateComputePipeline(const Napi::CallbackInfo& i) {
    auto* cs = get<IShader>(u32(i[0], "createComputePipeline shader"));
    ComputePipelineDesc pd;
    pd.CS = cs;
    pd.bindingLayouts = { g_pushLayout, g_resLayout, g_sampLayout };
    auto pso = g_nv->createComputePipeline(pd);
    if (!pso) { dumpDebug(); fail("createComputePipeline failed"); }
    return Napi::Number::New(i.Env(), put(pso, HandleKind::ComputePipeline));
}

// 命令流里的一条 DISPATCH（src/CommandStream.js）；indirectBufId 非 0 时 gx/gy/gz 只是占位，用该缓冲偏移 0 做间接 dispatch
void dispatchCompute(uint32_t psoId, uint32_t gx, uint32_t gy, uint32_t gz, uint32_t indirectBufId, const uint32_t* bindIds, uint32_t bindCount) {
    auto* pso = get<IComputePipeline>(psoId);
    reserveDynRes(bindCount + 1);
    rgSync();   // 每个 dispatch 是一个用途范围：嵌在 render pass 里时不并进 pass 开头那批，前后的读写照常挡住
    fsDispatch();
    uint32_t stackResolved[64];
    std::vector<uint32_t> heapResolved;
    uint32_t* resolved = stackResolved;
    if (bindCount > 64) { heapResolved.resize(bindCount); resolved = heapResolved.data(); }
    ComputeState cs;
    cs.pipeline = pso;
    cs.bindings = { g_pushSet, g_resTable, g_sampTable };
    bool indirect = indirectBufId != 0;
    if (indirect) cs.indirectParams = get<IBuffer>(indirectBufId);
    rgCompute(cs);
    for (uint32_t k = 0; k < bindCount; k++) resolved[k] = resolveBinding(bindIds[k]);
    if (indirect) rgUseBuf(indirectBufId, cs.indirectParams, ResourceStates::IndirectArgument);
    rgIndirectRefs();

    uint32_t argBufIdx = 0, argBase = 0;
    uploadArgs(resolved, bindCount, argBufIdx, argBase);
    uint32_t pc[8] = { argBufIdx, argBase, 0, 0, gx, gy, gz, 0 };

    rgPush(pc, sizeof(pc));
    if (indirect) rgDispatchIndirect(0);
    else rgDispatch(gx, gy, gz);
}

// Queues a buffer -> staging copy as a "readback" graph node and returns its ticket; no submit happens here.
static uint32_t queueBufferReadback(uint32_t id, IBuffer* src, uint64_t offset, size_t byteLen, const char* what) {
    BufferDesc sd;
    sd.byteSize = byteLen;
    sd.cpuAccess = CpuAccessMode::Read;
    sd.initialState = ResourceStates::CopyDest;
    sd.keepInitialState = false;
    sd.debugName = "readback";
    AsyncReadback r;
    r.staging = g_nv->createBuffer(sd);
    if (!r.staging) { dumpDebug(); fail(std::string("createBuffer(readback) failed for ") + what); }
    r.bytes = byteLen;
    {
        RgScope node(std::string("readback"), "copy");
        rgUseBuf(id, src, ResourceStates::CopySource);
        IBuffer* staging = r.staging.Get();   // the readback heap buffer stays in CopyDest, no transition needed
        rgFn([staging, src, offset, byteLen] { g_cl->copyBuffer(staging, 0, src, offset, byteLen); });
    }
    uint32_t ticket = g_readbackNext++;
    g_readbacks[ticket] = std::move(r);
    return ticket;
}

// Copies a finished readback into the JS TypedArray `dst` and retires the ticket.
static void finishReadback(std::unordered_map<uint32_t, AsyncReadback>::iterator it, const Napi::Value& dst, const char* what) {
    auto& r = it->second;
    if (!dst.IsTypedArray()) fail(std::string(what) + " expects TypedArray destination");
    void* dstPtr = nullptr; size_t dstLen = 0; napi_typedarray_type ty;
    napi_get_typedarray_info(dst.Env(), dst, &ty, &dstLen, &dstPtr, nullptr, nullptr);
    if (!dstPtr || dst.As<Napi::TypedArray>().ByteLength() < r.bytes) fail(std::string(what) + " target buffer too small");
    void* p = g_nv->mapBuffer(r.staging, CpuAccessMode::Read);
    if (!p) fail(std::string(what) + " mapBuffer returned null");
    memcpy(dstPtr, p, r.bytes);
    g_nv->unmapBuffer(r.staging);
    g_readbacks.erase(it);
}

// A recorded copy may still reference staging. Retire it on the frame fence.
static void retireReadback(std::unordered_map<uint32_t, AsyncReadback>::iterator it) {
    g_frames[g_frameIdx].pendingRelease.push_back(std::move(it->second.staging));
    g_readbacks.erase(it);
}

// readBuffer(id, offset, byteLength, dst): synchronous = the async readback plus a wait for the GPU.
Napi::Value ReadBuffer(const Napi::CallbackInfo& i) {
    uint32_t srcId = u32(i[0], "readBuffer handle");
    auto* src = get<IBuffer>(srcId);
    uint64_t offset = u64(i[1], "readBuffer offset");
    size_t byteLen = (size_t)u64(i[2], "readBuffer byteLength");
    if (byteLen == 0) return i.Env().Undefined();
    if (!inRange(offset, byteLen, src->getDesc().byteSize)) fail("readBuffer range out of bounds");
    if (!i[3].IsTypedArray()) fail("readBuffer expects TypedArray destination");
    size_t dstByteLen = i[3].As<Napi::TypedArray>().ByteLength();
    if (dstByteLen < byteLen) {
        fail("readBuffer target buffer too small (" + std::to_string(dstByteLen) + " < " + std::to_string(byteLen) + ")");
    }
    uint32_t ticket = queueBufferReadback(srcId, src, offset, byteLen, "readBuffer");
    try {
        flushAndWait();   // the graph is cut here and the GPU drained
        finishReadback(g_readbacks.find(ticket), i[3], "readBuffer");
    } catch (...) {
        // The synchronous caller never receives a ticket it could cancel.
        retireReadback(g_readbacks.find(ticket));
        throw;
    }
    return i.Env().Undefined();
}

// readBufferAsync(id, offset, byteLength) -> ticket. The copy joins this frame's graph; nothing is submitted.
Napi::Value ReadBufferAsync(const Napi::CallbackInfo& i) {
    uint32_t id = u32(i[0], "readBufferAsync handle");
    auto* src = get<IBuffer>(id);
    uint64_t offset = u64(i[1], "readBufferAsync offset");
    size_t byteLen = (size_t)u64(i[2], "readBufferAsync byteLength");
    if (byteLen == 0 || !inRange(offset, byteLen, src->getDesc().byteSize)) fail("readBufferAsync range out of bounds");
    return Napi::Number::New(i.Env(), queueBufferReadback(id, src, offset, byteLen, "readBufferAsync"));
}

// readbackPoll(ticket, dst) -> true (GPU finished, data copied into dst, ticket retired) / false (not ready, never blocks)
Napi::Value ReadbackPoll(const Napi::CallbackInfo& i) {
    uint32_t ticket = (uint32_t)num(i[0]);
    auto it = g_readbacks.find(ticket);
    if (it == g_readbacks.end()) fail("readbackPoll unknown ticket " + std::to_string(ticket));
    if (!it->second.query || !queryDone(it->second.query)) return Napi::Boolean::New(i.Env(), false);
    finishReadback(it, i[1], "readbackPoll");
    return Napi::Boolean::New(i.Env(), true);
}

// cancelReadback(ticket): the owner went away (a window closed) before the result came. The staging buffer may still be the target of a
// recorded or in-flight copy, so it is released with this frame slot's fence, like release().
Napi::Value CancelReadback(const Napi::CallbackInfo& i) {
    uint32_t ticket = (uint32_t)num(i[0]);
    auto it = g_readbacks.find(ticket);
    if (it == g_readbacks.end()) fail("cancelReadback unknown ticket " + std::to_string(ticket));
    retireReadback(it);
    return i.Env().Undefined();
}
