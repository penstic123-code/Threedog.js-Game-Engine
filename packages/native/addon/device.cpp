// NVRHI device lifecycle, 3-frame completion-query ring, per-frame upload ring, and SM 6.6 bindless descriptor tables.
#include "common.h"
#include "scene_frame.h"
#include <windows.h>
#include <algorithm>
#include <chrono>
#include <cstdio>
using namespace nvrhi;

struct Log : IMessageCallback {
    void message(MessageSeverity s, const char* text) override {
        if (s >= MessageSeverity::Warning) fprintf(stderr, "[nvrhi] %s\n", text);
    }
};

static Log g_log;
static int g_initRefCount = 0;
static bool g_requestedWarp = false;

bool nativeEnvEnabled(const char* name) {
    const char* value = getenv(name);
    return value && *value && strcmp(value, "0") != 0;
}
DeviceHandle g_nv;
CommandListHandle g_cl;
FrameSlot g_frames[kFramesInFlight];
uint32_t g_frameIdx = 0;
uint64_t g_frameId = 1;
uint32_t g_passCountInCl = 0;
bool g_open = false;
bool g_isSoftware = false;
uint64_t g_deviceGen = 0;

// THREEDOG_NATIVE_DEBUG containing "clobber" fills newly activated alias textures with garbage (graph_alias.cpp).
// Keep native diagnostic env-var parsing in this file; each mode is verified in an isolated process.
bool debugClobber() {
    static const bool v = [] { const char* e = getenv("THREEDOG_NATIVE_DEBUG"); return e && strstr(e, "clobber") != nullptr; }();
    return v;
}
// THREEDOG_NATIVE_ALIAS=off forces safe isolated mode (also the default under ADR-004 P0-2 safety isolation).
bool debugAliasOff() {
    static const bool v = [] { const char* e = getenv("THREEDOG_NATIVE_ALIAS"); return e && strcmp(e, "off") == 0; }();
    return v;
}
// THREEDOG_NATIVE_ALIAS=experimental|on opts into experimental transient RT memory aliasing.
bool debugAliasExperimental() {
    static const bool v = [] {
        const char* e = getenv("THREEDOG_NATIVE_ALIAS");
        return e && (strcmp(e, "experimental") == 0 || strcmp(e, "on") == 0);
    }();
    return v;
}
LUID g_adapterLuid = {};
std::string g_adapterName;
std::filesystem::path g_dir;
std::string g_addonPath;
bool g_slProxyRequested = false;
bool g_slFrameGenLoaded = false;
bool g_slDlssRRLoaded = false;

static EventQueryHandle g_lastQuery;   // 最近一次提交的完成点（没有新提交时 submit 返回它）
static constexpr size_t kInitialUploadRingBytes = 4 * 1024 * 1024;

BindingLayoutHandle g_pushLayout;
BindingSetHandle g_pushSet;
BindingLayoutHandle g_resLayout;
DescriptorTableHandle g_resTable;
BindingLayoutHandle g_sampLayout;
DescriptorTableHandle g_sampTable;

void dumpDebug() { d3d12DumpDebug(); }
void checkDeviceRemoved() { d3d12CheckDeviceRemoved(); }

// 只由渲染图回放调用（graph.cpp replay）：录制不碰命令列表
void ensureOpen() {
    if (!g_open) {
        g_cl->open();
        g_cl->setEnableAutomaticBarriers(false);   // 屏障全由图放（graph.cpp 的 Batch）：每个用到资源的入口都声明了状态
        d3d12ClearMarkers(g_cl.Get());
        g_open = true;
        fsOnOpen();
    }
}

// 每个在途帧一块上传堆缓冲（CpuAccessMode::Write，建好就常驻映射）：常量缓冲和间接参数在录制时就要有描述符，
// 数据由 CPU 直接写进映射内存、描述符用带范围的视图写进 g_resTable 的动态区。缓冲满了翻倍，旧的留到本帧栅栏过了再放。
struct UploadRing {
    UniformRing uniforms;
    BufferHandle buf;
    uint8_t* mapped = nullptr;
    size_t cap = 0;
    size_t off = 0;
    uint32_t argSrvHeapIdx = UINT32_MAX;   // 整块缓冲的 u32 结构化视图，缓冲换了就重写
    std::vector<BufferHandle> overflow;
};
static std::vector<UploadRing> g_uploadRings;
UniformStats g_uniformStats, g_uniformFrameStart;
static uint64_t g_uniformToken = 0;

static void createRingBuffer(UploadRing& r, size_t bytes) {
    r.uniforms.replaceBuffer();
    BufferDesc d;
    d.byteSize = bytes;
    d.isConstantBuffer = true;   // 允许建 CBV（大小按 256 对齐）
    d.structStride = sizeof(uint32_t);   // 间接参数的结构化视图步长
    d.cpuAccess = CpuAccessMode::Write;
    d.debugName = "upload ring";
    BufferHandle b = g_nv->createBuffer(d);
    if (!b) fail("createBuffer(upload ring) failed");
    void* p = g_nv->mapBuffer(b, CpuAccessMode::Write);
    if (!p) fail("mapBuffer(upload ring) failed");
    if (r.buf) r.overflow.push_back(std::move(r.buf));
    r.buf = std::move(b);
    r.mapped = static_cast<uint8_t*>(p);
    r.cap = r.buf->getDesc().byteSize;
    r.off = 0;
    r.argSrvHeapIdx = UINT32_MAX;
}

static void initUploadRings(uint32_t frameCount, size_t initialBytes) {
    g_uniformStats = g_uniformFrameStart = {};
    g_uniformToken = 0;
    g_uploadRings.clear();
    g_uploadRings.resize(frameCount);
    for (auto& r : g_uploadRings) createRingBuffer(r, initialBytes);
}

static void resetUploadRing(uint32_t frameIdx) {
    if (frameIdx >= g_uploadRings.size()) return;
    auto& r = g_uploadRings[frameIdx];
    r.uniforms.reclaim(g_frames[frameIdx].dynResUsed);
    r.overflow.clear();
    r.off = 0;
    r.argSrvHeapIdx = UINT32_MAX;
}

static size_t allocUploadSpace(UploadRing& r, size_t sz, size_t align) {
    size_t off = (r.off + align - 1) & ~(align - 1);
    if (off + sz > r.cap) {
        createRingBuffer(r, std::max(r.cap * 2, sz));
        off = 0;
    }
    r.off = off + sz;
    return off;
}

bool queryDone(IEventQuery* q) {
    if (!g_nv->pollEventQuery(q)) return false;
    checkDeviceRemoved();   // 设备丢失时栅栏会报「已完成」：先抛，别把还在 GPU 手里的资源放掉
    return true;
}

void waitQuery(IEventQuery* q) {
    g_nv->waitEventQuery(q);
    checkDeviceRemoved();
}

// Time spent waiting before an in-flight frame slot can be used again.
// The graph replay, driver submission, release and GC costs are separate.
double g_slotWaitTotalMs = 0.0;
static void reclaimSlot(FrameSlot& s, uint32_t idx) {
    if (s.inFlight) {
        const auto start = std::chrono::steady_clock::now();
        waitQuery(s.query);
        g_slotWaitTotalMs += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - start).count();
        s.inFlight = false;
        g_nv->runGarbageCollection();
    }
    s.pendingRelease.clear();
    if (!s.pendingResFree.empty()) {
        g_resFree.insert(g_resFree.end(), s.pendingResFree.begin(), s.pendingResFree.end());
        s.pendingResFree.clear();
    }
    if (!s.pendingSampFree.empty()) {
        g_sampFree.insert(g_sampFree.end(), s.pendingSampFree.begin(), s.pendingSampFree.end());
        s.pendingSampFree.clear();
    }
    resetUploadRing(idx);
    s.dynResUsed = 0;
}

void reclaimCompletedSlots() {
    for (uint32_t k = 0; k < kFramesInFlight; k++) {
        if (k == g_frameIdx) continue;
        if (g_frames[k].inFlight && queryDone(g_frames[k].query)) {
            reclaimSlot(g_frames[k], k);
        }
    }
}

void reclaimOldestInFlightSlot() {
    // 帧槽按环轮流用，当前槽的下一个就是最早提交的
    for (uint32_t n = 1; n < kFramesInFlight; n++) {
        uint32_t k = (g_frameIdx + n) % kFramesInFlight;
        if (g_frames[k].inFlight) { reclaimSlot(g_frames[k], k); return; }
    }
}

// 提交前先让渲染图把录下的全部回放进 g_cl（同步回读、帧末、描述符环满都走这里）
EventQueryHandle submit() {
    if (d3d12DeviceLost()) d3d12CheckDeviceRemoved();   // 设备已丢：不再往里提交，报同一个错
    // 回放出错：本帧已回放的部分照常关闭、提交、记栅栏（命令列表不留到下次），提交完再抛
    std::exception_ptr replayErr;
    // Promote stable draw constants at the tail of this queue submission.
    // Nothing in the current graph can observe the new contents.
    if (rgDepth() == 0 && g_passes.empty()) recordUniformPage();
    try { rgFlush(); } catch (...) { replayErr = std::current_exception(); }
    if (!g_open) {
        if (replayErr) std::rethrow_exception(replayErr);
        return g_lastQuery;
    }
    fsBeforeSubmit();
    g_cl->close();
    g_nv->executeCommandList(g_cl);
    g_open = false;
    g_passCountInCl = 0;
    // 先发信号、记下栅栏值，再查设备丢失：反过来的话，丢失时槽位没有栅栏值，它的延迟释放会照常放掉还在 GPU 手里的资源
    EventQueryHandle q = g_nv->createEventQuery();
    g_nv->setEventQuery(q, CommandQueue::Graphics);
    g_lastQuery = q;
    g_frames[g_frameIdx].query = q;
    g_frames[g_frameIdx].inFlight = true;
    readbackOnSubmit(q);
    texReadbackOnSubmit(q);
    checkDeviceRemoved();
    if (g_isSoftware) waitQuery(q);   // prevent Windows TDR on WARP when many heavy passes queue up
    g_nv->runGarbageCollection();
    fsAfterSubmit();
    if (replayErr) std::rethrow_exception(replayErr);
    return q;
}

void advanceFrame() {
    g_frameIdx = (g_frameIdx + 1) % kFramesInFlight;
    reclaimSlot(g_frames[g_frameIdx], g_frameIdx);
    g_cl = g_frames[g_frameIdx].cl;
    g_frameId++;
}

void flushAndWait() {
    if (!g_nv) return;
    // 设备已丢：GPU 上不会再有活（丢失时围栏全部置满），不提交也不等，只把各帧的槽和延迟释放的资源收回。
    // 释放路径（超分 owner、贴图、dispose）都经过这里；要是在这里抛错，设备丢失后 engine.dispose 走不完，faults 的 fatal 出口也就收不了尾
    if (d3d12DeviceLost()) {
        for (uint32_t k = 0; k < kFramesInFlight; k++) { g_frames[k].inFlight = false; reclaimSlot(g_frames[k], k); }
        g_nv->runGarbageCollection();
        return;
    }
    fsCountFlush();
    // A replay error can be reported *after* submission. A drain still has
    // to cover that submission and any later DXGI work before owners release.
    std::exception_ptr replayErr;
    try { submit(); } catch (...) {
        if (g_open || d3d12DeviceLost()) throw;
        replayErr = std::current_exception();
    }
    if (!d3d12DrainPresents() && g_lastQuery) waitQuery(g_lastQuery);
    static const bool gbv = nativeEnvEnabled("THREEDOG_NATIVE_GBV");   // GPU 校验的消息执行完才进队列，等完就打出来
    if (gbv) dumpDebug();
    for (uint32_t k = 0; k < kFramesInFlight; k++) reclaimSlot(g_frames[k], k);
    g_nv->runGarbageCollection();
    g_frameId++;
    if (replayErr) std::rethrow_exception(replayErr);
}

// draw / dispatch 解析绑定前先保证环里还有 n 个位置：环满要提交换帧，不能发生在一次 draw 录到一半时
void reserveDynRes(uint32_t n) {
    FrameSlot& s = g_frames[g_frameIdx];
    if (s.dynResUsed + n > kDynResPerFrame && g_passes.empty()) {
        submit();
        advanceFrame();
    }
}

// 在两个 pass 之间按用量换帧：一帧里很多 pass（烘焙每批一个 pass、几十次反弹之间没有帧边界）会把环累积填满，
// 而环满只能在 pass 外换帧，满时恰好开着 pass 就报溢出。超过一半就趁现在（没有打开的 pass）提交换帧，
// 剩下的一半给接下来的那一个 pass 用；单个 pass 自己超过一半的极端情况仍会报溢出，那要拆 pass。
void splitFrameBetweenPasses() {
    if (!g_passes.empty() || g_frames[g_frameIdx].dynResUsed <= kDynResPerFrame / 2) return;
    submit();
    advanceFrame();
}

uint64_t g_dynResAllocTotal = 0;   // 只增不减：framestats 用它的差值算每个节点（pass）占了多少动态描述符，不受换帧归零影响

static uint32_t allocDynResHeapIdx() {
    FrameSlot* s = &g_frames[g_frameIdx];
    if (s->dynResUsed >= kDynResPerFrame) {
        if (g_passes.empty()) {
            submit();
            advanceFrame();
            s = &g_frames[g_frameIdx];
        } else {
            fail("per-frame dynamic descriptor ring overflow (" + std::to_string(kDynResPerFrame) + "), open " + fsOpenPassInfo());
        }
    }
    g_dynResAllocTotal++;
    return g_resTable->getFirstDescriptorIndexInHeap() + s->dynResBase + s->dynResUsed++;
}

uint32_t uploadUniform(UniformEntry& u) {
    if (u.lastFrameId == g_frameId && u.lastVersion == u.version) return u.lastHeapIdx;
    uint32_t heapIdx = allocDynResHeapIdx();
    auto& r = g_uploadRings[g_frameIdx];
    size_t sz = std::max<size_t>(256, (u.data.size() + 255) & ~255ull);
    size_t off = allocUploadSpace(r, sz, 256);
    // Unique across handles and versions, including release/recreate and PATCH.
    if (u.lastVersion != u.version) u.uploadToken = ++g_uniformToken;
    r.uniforms.upload(g_frames[g_frameIdx].dynResUsed - 1, off, sz, u.uploadToken, g_uniformStats,
        [&] { memcpy(r.mapped + off, u.data.data(), u.data.size()); },
        [&] {
            if (!g_nv->writeDescriptorTable(g_resTable, BindingSetItem::ConstantBuffer(
                heapIdx - g_resTable->getFirstDescriptorIndexInHeap(), r.buf, BufferRange(off, sz)))) {
                fail("writeDescriptorTable(ConstantBuffer) failed");
            }
        });
    u.lastFrameId = g_frameId;
    u.lastVersion = u.version;
    u.lastHeapIdx = heapIdx;
    return heapIdx;
}

void uploadArgs(const uint32_t* args, uint32_t count, uint32_t& outSrvHeapIdx, uint32_t& outFirstElem) {
    if (count == 0) { outSrvHeapIdx = 0; outFirstElem = 0; return; }
    reserveDynRes(1);   // 描述符环满会换帧：先腾位置，再取当前帧的上传环，否则写进上一帧的环
    auto& r = g_uploadRings[g_frameIdx];
    size_t sz = (size_t)count * sizeof(uint32_t);
    size_t off = allocUploadSpace(r, sz, sizeof(uint32_t));
    if (r.argSrvHeapIdx == UINT32_MAX) {
        uint32_t heapIdx = allocDynResHeapIdx();
        r.uniforms.args(g_frames[g_frameIdx].dynResUsed - 1);
        if (!g_nv->writeDescriptorTable(g_resTable, BindingSetItem::StructuredBuffer_SRV(
            heapIdx - g_resTable->getFirstDescriptorIndexInHeap(), r.buf, Format::UNKNOWN, BufferRange(0, r.cap)))) {
            fail("writeDescriptorTable(Args_SRV) failed");
        }
        r.argSrvHeapIdx = heapIdx;
    }
    memcpy(r.mapped + off, args, sz);
    outSrvHeapIdx = r.argSrvHeapIdx;
    outFirstElem = (uint32_t)(off / sizeof(uint32_t));
}

void beginDeviceFrame() {
    if (!g_nv) return;
    if (d3d12DeviceLost()) d3d12CheckDeviceRemoved();
    // A headless frame can submit its predecessor here. Include that
    // work in the new interval, just like the host frameStart scope.
    g_uniformFrameStart = g_uniformStats;
    if (g_open || rgPending()) {
        if (!g_passes.empty()) fail("beginFrame called inside active render pass");
        submit();
        advanceFrame();
    } else {
        reclaimCompletedSlots();
    }
    // A readback or descriptor split may have submitted this frame in several pieces.
    finishHeadlessDlssFrame();
    fsNextFrame();
    rgNextFrame();
}

Napi::Value BeginFrame(const Napi::CallbackInfo& i) {
    beginDeviceFrame();
    return i.Env().Undefined();
}

static void teardownDevice();

static Napi::Value initDevice(const Napi::CallbackInfo& i, bool warp, bool windowed, bool wantStreamline, bool wantFrameGen);

Napi::Value Init(const Napi::CallbackInfo& i) {
    bool warp = i[0].As<Napi::Boolean>().Value();
    // Normalize vendor runtime request BEFORE device creation: Streamline/DXGI proxy swapchain is only initialized when explicitly requested.
    bool windowed = i.Length() > 1 && i[1].IsBoolean() && i[1].As<Napi::Boolean>().Value();
    bool wantStreamline = windowed;
    bool wantFrameGen = windowed;
    if (i.Length() > 2 && i[2].IsObject()) {
        auto opts = i[2].As<Napi::Object>();
        auto slv = at(opts, "streamline");
        auto fgv = at(opts, "frameGen");
        wantStreamline = slv.IsBoolean() ? slv.As<Napi::Boolean>().Value() : false;
        wantFrameGen = fgv.IsBoolean() ? fgv.As<Napi::Boolean>().Value() : false;
    }
    if (g_nv) {
        // Reject incompatible acquisitions before touching a sibling's device or refcount.
        if (warp != g_requestedWarp) fail("shared device: conflicting WARP request");
        if (!warp && windowed && wantFrameGen && (!g_slProxyRequested || !g_slFrameGenLoaded))
            fail("shared device: frame generation requires a compatible primary swapchain");
        g_initRefCount++;
        return Napi::String::New(i.Env(), g_adapterName);
    }
    try {
        g_requestedWarp = warp;
        return initDevice(i, warp, windowed, wantStreamline, wantFrameGen);
    } catch (...) {
        // 半初始化的设备不留：下一次 init 看 g_nv 为空才会重建，而不是「已初始化」直接返回成功
        teardownDevice();
        throw;
    }
}

// The addon's folder (DLLs next to it, shader cache): set when the module loads, since slStart reads it before any device exists
void setAddonDir() {
    HMODULE self; GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, (LPCWSTR)&Init, &self);
    wchar_t path[MAX_PATH]; GetModuleFileNameW(self, path, MAX_PATH);
    std::filesystem::path p(path);
    g_dir = p.parent_path();
    int len = WideCharToMultiByte(CP_UTF8, 0, path, -1, nullptr, 0, nullptr, nullptr);
    if (len > 1) {
        g_addonPath.resize((size_t)len - 1);
        WideCharToMultiByte(CP_UTF8, 0, path, -1, g_addonPath.data(), len, nullptr, nullptr);
    }
}

struct ShutdownLeakSnapshot {
    bool captured = false;
    size_t resHandles = 0;
    size_t uniforms = 0;
    size_t readbacks = 0;
    size_t texReadbacks = 0;
    size_t asyncPipelines = 0;
};
static ShutdownLeakSnapshot g_lastShutdownSnap{};

static size_t liveJsResHandles() {
    uint32_t tlas = tlasHandle();
    size_t n = g_res.size() - cullStandInCount();
    if (tlas != 0 && g_res.count(tlas) > 0 && n > 0) n--;
    return n;
}

Napi::Value GpuValidationReceiptFn(const Napi::CallbackInfo& i) {
    auto env = i.Env();
    bool drain = i.Length() == 0 || !i[0].IsBoolean() || i[0].As<Napi::Boolean>().Value();
    if (drain && g_nv) {
        if (g_passes.empty()) flushAndWait();
        else g_nv->waitForIdle();
        d3d12DrainValidationMessages();
    } else if (drain) {
        d3d12DrainValidationMessages();
    }
    const auto& r = d3d12ValidationReceipt();
    auto out = Napi::Object::New(env);
    out.Set("addonPath", Napi::String::New(env, g_addonPath));
    out.Set("deviceGen", Napi::Number::New(env, (double)g_deviceGen));
    out.Set("adapter", Napi::String::New(env, g_adapterName));
    out.Set("software", Napi::Boolean::New(env, g_isSoftware));

    auto req = Napi::Object::New(env);
    req.Set("debug", Napi::Boolean::New(env, r.requestedDebug));
    req.Set("gbv", Napi::Boolean::New(env, r.requestedGbv));
    req.Set("dred", Napi::Boolean::New(env, r.requestedDred));
    req.Set("clobber", Napi::Boolean::New(env, debugClobber()));
    req.Set("aliasOff", Napi::Boolean::New(env, debugAliasOff()));
    out.Set("requested", req);

    auto obs = Napi::Object::New(env);
    obs.Set("debugInterfaceAcquired", Napi::Boolean::New(env, r.debugInterfaceAcquired));
    obs.Set("debugLayer", Napi::Boolean::New(env, r.debugLayerEnabled));
    obs.Set("gbv", Napi::Boolean::New(env, r.gbvEnabled));
    obs.Set("enabledBeforeDeviceCreate", Napi::Boolean::New(env, r.enabledBeforeDeviceCreate));
    obs.Set("infoQueue", Napi::Boolean::New(env, r.infoQueueAvailable));
    obs.Set("deviceLost", Napi::Boolean::New(env, r.deviceLost));
    out.Set("observed", obs);

    auto counts = Napi::Object::New(env);
    counts.Set("corruption", Napi::Number::New(env, (double)r.corruptionCount));
    counts.Set("error", Napi::Number::New(env, (double)r.errorCount));
    counts.Set("warning", Napi::Number::New(env, (double)r.warningCount));
    counts.Set("info", Napi::Number::New(env, (double)r.infoCount));
    out.Set("counts", counts);

    auto errs = Napi::Array::New(env, r.sampleErrors.size());
    for (size_t k = 0; k < r.sampleErrors.size(); k++) errs.Set((uint32_t)k, Napi::String::New(env, r.sampleErrors[k]));
    out.Set("sampleErrors", errs);

    size_t rb = readbackCount(), trb = texReadbackCount(), ap = asyncPsoPendingCount();
    auto outst = Napi::Object::New(env);
    outst.Set("readbacks", Napi::Number::New(env, (double)rb));
    outst.Set("texReadbacks", Napi::Number::New(env, (double)trb));
    outst.Set("asyncPipelines", Napi::Number::New(env, (double)ap));
    outst.Set("total", Napi::Number::New(env, (double)(rb + trb + ap)));
    out.Set("outstanding", outst);

    size_t jsRes = liveJsResHandles(), jsUni = g_uniforms.size();
    out.Set("liveHandles", Napi::Number::New(env, (double)(jsRes + jsUni)));

    auto caches = Napi::Object::New(env);
    uint32_t tlas = tlasHandle();
    caches.Set("framebuffers", Napi::Number::New(env, (double)g_fbCache.size()));
    caches.Set("scratch2d", Napi::Number::New(env, (double)scratch2DCount()));
    caches.Set("mipBindings", Napi::Number::New(env, (double)mipBindingCount()));
    caches.Set("standIns", Napi::Number::New(env, (double)cullStandInCount()));
    caches.Set("tlas", Napi::Number::New(env, (double)(tlas != 0 && g_res.count(tlas) > 0 ? 1 : 0)));
    caches.Set("dlssViewports", Napi::Number::New(env, (double)dlssViewportCount()));
    caches.Set("fsr3Contexts", Napi::Number::New(env, (double)fsr3ContextCount()));
    out.Set("persistentCaches", caches);

    auto unrel = Napi::Object::New(env);
    unrel.Set("captured", Napi::Boolean::New(env, g_lastShutdownSnap.captured));
    unrel.Set("handles", Napi::Number::New(env, (double)(g_lastShutdownSnap.resHandles + g_lastShutdownSnap.uniforms)));
    unrel.Set("resHandles", Napi::Number::New(env, (double)g_lastShutdownSnap.resHandles));
    unrel.Set("uniforms", Napi::Number::New(env, (double)g_lastShutdownSnap.uniforms));
    unrel.Set("readbacks", Napi::Number::New(env, (double)g_lastShutdownSnap.readbacks));
    unrel.Set("texReadbacks", Napi::Number::New(env, (double)g_lastShutdownSnap.texReadbacks));
    unrel.Set("asyncPipelines", Napi::Number::New(env, (double)g_lastShutdownSnap.asyncPipelines));
    unrel.Set("total", Napi::Number::New(env, (double)(
        g_lastShutdownSnap.resHandles + g_lastShutdownSnap.uniforms +
        g_lastShutdownSnap.readbacks + g_lastShutdownSnap.texReadbacks + g_lastShutdownSnap.asyncPipelines)));
    out.Set("unreleasedAtShutdown", unrel);
    return out;
}

static Napi::Value initDevice(const Napi::CallbackInfo& i, bool warp, bool windowed, bool wantStreamline, bool wantFrameGen) {
    g_slProxyRequested = !warp && windowed && (wantStreamline || wantFrameGen);
    if (!warp && (wantStreamline || wantFrameGen)) slInitEarly();

    g_lastQuery = nullptr;
    g_nv = d3d12CreateDevice(warp, nativeEnvEnabled("THREEDOG_NATIVE_DEBUG"), kTotalResTableCap + 4096, &g_log,
                             g_isSoftware, g_adapterLuid, g_adapterName);
    if (!g_nv->queryFeatureSupport(Feature::HeapDirectlyIndexed)) {
        fail("SM 6.6 HeapDirectlyIndexed (ResourceDescriptorHeap / SamplerDescriptorHeap) not supported by adapter");
    }

    // Global bindless layouts: 32-byte push constants (argBufIdx, argBase, firstInstance, 0, numWorkgroups.xyz, 0) + SM 6.6 heaps
    g_pushLayout = g_nv->createBindingLayout(BindingLayoutDesc()
        .setVisibility(ShaderType::All).setRegisterSpace(0).addItem(BindingLayoutItem::PushConstants(0, 32)));
    if (!g_pushLayout) fail("createBindingLayout(push) failed");
    g_pushSet = g_nv->createBindingSet(BindingSetDesc().addItem(BindingSetItem::PushConstants(0, 32)), g_pushLayout);
    if (!g_pushSet) fail("createBindingSet(push) failed");

    g_resLayout = g_nv->createBindlessLayout(BindlessLayoutDesc()
        .setVisibility(ShaderType::All).setMaxCapacity(kTotalResTableCap).setLayoutType(BindlessLayoutDesc::LayoutType::MutableSrvUavCbv));
    if (!g_resLayout) fail("createBindlessLayout(resource) failed");
    g_resTable = g_nv->createDescriptorTable(g_resLayout);
    if (!g_resTable) fail("createDescriptorTable(resource) failed");
    g_nv->resizeDescriptorTable(g_resTable, kTotalResTableCap);   // fixed persistent, per-frame and immutable uniform-page ranges
    // 堆索引 0 永远是空描述符、不分给任何资源：光追的实例表 / 材质表用 0 表示「没有」（无法线、无 uv、无贴图），
    // 读这些表的着色器即使有标志位挡着，GPU 上仍会按 0 去访问描述符（小分支可能被摊平成无条件读）。0 要是分给了
    // 真资源，它一释放（或者渲染图把 id 背后的贴图换掉），这些访问就落到已释放的显存上：实测卧室 low 的场景深度占了
    // 槽 0，G3 换掉它后 rtProbes 的光追 dispatch 卡死（DEVICE_HUNG）。
    if (g_resTable->getFirstDescriptorIndexInHeap() != 0) fail("bindless resource table must start at heap index 0 (index 0 is the reserved null descriptor)");
    g_nv->writeDescriptorTable(g_resTable, BindingSetItem::None(0));

    g_sampLayout = g_nv->createBindlessLayout(BindlessLayoutDesc()
        .setVisibility(ShaderType::All).setMaxCapacity(2048).setLayoutType(BindlessLayoutDesc::LayoutType::MutableSampler));
    if (!g_sampLayout) fail("createBindlessLayout(sampler) failed");
    g_sampTable = g_nv->createDescriptorTable(g_sampLayout);
    if (!g_sampTable) fail("createDescriptorTable(sampler) failed");
    g_nv->resizeDescriptorTable(g_sampTable, 256);   // shortcut: fixed 256-slot sampler table (D3D12 max 2048), grow when needed

    initUploadRings(kFramesInFlight, kInitialUploadRingBytes);
    for (uint32_t k = 0; k < kFramesInFlight; k++) {
        auto& s = g_frames[k];
        s = FrameSlot{};
        s.cl = g_nv->createCommandList(CommandListParameters().setUploadChunkSize(32 * 1024 * 1024));
        if (!s.cl) fail("createCommandList failed");
        s.dynResBase = kPersistResCap + k * kDynResPerFrame;
    }
    g_frameIdx = 0;
    g_frameId = 1;
    g_cl = g_frames[0].cl;
    g_initRefCount = 1;
    g_deviceGen++;
    g_lastShutdownSnap = ShutdownLeakSnapshot{};
    pipelinePoolInit(g_deviceGen);
    if (slReady()) { std::string slErr; slBindDevice(slErr); }
    return Napi::String::New(i.Env(), g_adapterName);
}

// 窗口、WebView、交换链、设备的整套拆除；也用于 init 中途失败。设备丢失时 flush / 等待会抛，照样往下拆
static void teardownDevice() {
    g_initRefCount = 0;
    g_slProxyRequested = false;
    if (!g_nv) {   // 设备没建成：只剩 ext 里可能已经建了一半的原生对象
        shutdownDlss();
        d3d12DestroyDevice();
        return;
    }
    // Snapshot unreleased JS-owned handles and in-flight requests BEFORE teardown clears the tables.
    g_lastShutdownSnap.captured = true;
    g_lastShutdownSnap.resHandles = liveJsResHandles();
    g_lastShutdownSnap.uniforms = g_uniforms.size();
    g_lastShutdownSnap.readbacks = readbackCount();
    g_lastShutdownSnap.texReadbacks = texReadbackCount();
    g_lastShutdownSnap.asyncPipelines = asyncPsoPendingCount();
    // Flush first: a replay error is swallowed here, so the frame-gen flush below finds nothing pending and cannot throw past the teardown
    pipelinePoolShutdown();
    try { flushAndWait(); } catch (...) {}
    ShutdownWebView();
    shutdownFrameGen();
    ShutdownSwapChains();
    g_nv->waitForIdle();
    dumpDebug();
    g_passes.clear();
    g_fbCache.clear();
    cleanupGraph();
    fsShutdown();
    cleanupReadbacks();
    cleanupTexReadbacks();
    cleanupCommands();
    cleanupMipmaps();
    cleanupResources();
    shutdownAccel();
    shutdownFsr3();
    shutdownDlss();
    advanceReleaseEpoch();
    g_res.clear();
    g_handleKind.clear();
    g_uavMip.clear();
    g_uavReadOnly.clear();
    g_uniforms.clear();
    g_heapIdx.clear();
    g_viewParent.clear();
    g_slotNum.clear();
    g_slotKind.clear();
    g_indirectIds.clear();
    g_indirectParents.clear();
    g_indirectDirty = false;
    g_cl = nullptr;
    g_open = false;   // a device-lost flush returns without closing the command list; a re-init in this process starts closed
    g_passCountInCl = 0;
    g_lastQuery = nullptr;
    for (uint32_t k = 0; k < kFramesInFlight; k++) {
        auto& s = g_frames[k];
        s.pendingRelease.clear();
        s.pendingResFree.clear();
        s.pendingSampFree.clear();
        s.cl = nullptr;
        s.query = nullptr;
        s.inFlight = false;
    }
    g_uploadRings.clear();
    resetUniformPage();
    g_pushSet = nullptr; g_pushLayout = nullptr;
    g_resTable = nullptr; g_resLayout = nullptr;
    g_sampTable = nullptr; g_sampLayout = nullptr;
    g_nv = nullptr;
    d3d12DestroyDevice();
}

Napi::Value Shutdown(const Napi::CallbackInfo& i) {
    if (g_initRefCount <= 0) return i.Env().Undefined();   // 没有 init 过（或已关）：不减成负数
    if (--g_initRefCount > 0) return i.Env().Undefined();
    teardownDevice();
    ShutdownWindow();
    return i.Env().Undefined();
}
