// NVRHI device lifecycle, 3-frame completion-query ring, per-frame upload ring, and SM 6.6 bindless descriptor tables.
#include "common.h"
#include <windows.h>
#include <algorithm>
#include <cstdio>
using namespace nvrhi;

struct Log : IMessageCallback {
    void message(MessageSeverity s, const char* text) override {
        if (s >= MessageSeverity::Warning) fprintf(stderr, "[nvrhi] %s\n", text);
    }
};

static Log g_log;
static int g_initRefCount = 0;
DeviceHandle g_nv;
CommandListHandle g_cl;
FrameSlot g_frames[kFramesInFlight];
uint32_t g_frameIdx = 0;
uint64_t g_frameId = 1;
uint32_t g_passCountInCl = 0;
bool g_open = false;
bool g_isSoftware = false;

// THREEDOG_NATIVE_DEBUG 的值里含 clobber：别名贴图每次激活先填垃圾（graph_alias.cpp）。值只在这里解析；
// 别的地方只看这个变量有没有设（调试层、DRED、Streamline 日志、JS 单步和标记），所以 clobber 会把它们一起打开
bool debugClobber() {
    static const bool v = [] { const char* e = getenv("THREEDOG_NATIVE_DEBUG"); return e && strstr(e, "clobber") != nullptr; }();
    return v;
}
LUID g_adapterLuid = {};
std::string g_adapterName;
std::filesystem::path g_dir;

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
    BufferHandle buf;
    uint8_t* mapped = nullptr;
    size_t cap = 0;
    size_t off = 0;
    uint32_t argSrvHeapIdx = UINT32_MAX;   // 整块缓冲的 u32 结构化视图，缓冲换了就重写
    std::vector<BufferHandle> overflow;
};
static std::vector<UploadRing> g_uploadRings;

static void createRingBuffer(UploadRing& r, size_t bytes) {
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
    g_uploadRings.clear();
    g_uploadRings.resize(frameCount);
    for (auto& r : g_uploadRings) createRingBuffer(r, initialBytes);
}

static void resetUploadRing(uint32_t frameIdx) {
    if (frameIdx >= g_uploadRings.size()) return;
    auto& r = g_uploadRings[frameIdx];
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

static void reclaimSlot(FrameSlot& s, uint32_t idx) {
    if (s.inFlight) {
        waitQuery(s.query);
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
    EventQueryHandle q = submit();
    if (q) waitQuery(q);
    static const bool gbv = getenv("THREEDOG_NATIVE_GBV") != nullptr;   // GPU 校验的消息执行完才进队列，等完就打出来
    if (gbv) dumpDebug();
    for (uint32_t k = 0; k < kFramesInFlight; k++) reclaimSlot(g_frames[k], k);
    g_nv->runGarbageCollection();
    g_frameId++;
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
    memcpy(r.mapped + off, u.data.data(), u.data.size());
    g_nv->writeDescriptorTable(g_resTable, BindingSetItem::ConstantBuffer(
        heapIdx - g_resTable->getFirstDescriptorIndexInHeap(), r.buf, BufferRange(off, sz)));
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
        g_nv->writeDescriptorTable(g_resTable, BindingSetItem::StructuredBuffer_SRV(
            heapIdx - g_resTable->getFirstDescriptorIndexInHeap(), r.buf, Format::UNKNOWN, BufferRange(0, r.cap)));
        r.argSrvHeapIdx = heapIdx;
    }
    memcpy(r.mapped + off, args, sz);
    outSrvHeapIdx = r.argSrvHeapIdx;
    outFirstElem = (uint32_t)(off / sizeof(uint32_t));
}

Napi::Value BeginFrame(const Napi::CallbackInfo& i) {
    if (!g_nv) return i.Env().Undefined();
    if (d3d12DeviceLost()) d3d12CheckDeviceRemoved();
    if (g_open || rgPending()) {
        if (!g_passes.empty()) fail("beginFrame called inside active render pass");
        submit();
        advanceFrame();
    } else {
        reclaimCompletedSlots();
    }
    fsNextFrame();
    rgNextFrame();
    return i.Env().Undefined();
}

static void teardownDevice();

static Napi::Value initDevice(const Napi::CallbackInfo& i);

Napi::Value Init(const Napi::CallbackInfo& i) {
    if (g_nv) {
        g_initRefCount++;
        return Napi::String::New(i.Env(), g_adapterName);
    }
    try {
        return initDevice(i);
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
    g_dir = std::filesystem::path(path).parent_path();
}

static Napi::Value initDevice(const Napi::CallbackInfo& i) {
    bool warp = i[0].As<Napi::Boolean>().Value();
    // Frame generation needs Streamline loaded before the device exists: windowed runs wait here for slInit (started early by slStart, or run now);
    // headless binds it on first DLSS use.
    bool windowed = i.Length() > 1 && i[1].IsBoolean() && i[1].As<Napi::Boolean>().Value();
    if (!warp && windowed) slInitEarly();

    g_lastQuery = nullptr;
    g_nv = d3d12CreateDevice(warp, getenv("THREEDOG_NATIVE_DEBUG") != nullptr, kTotalResTableCap + 4096, &g_log,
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
    g_nv->resizeDescriptorTable(g_resTable, kTotalResTableCap);   // shortcut: fixed 32768 persistent + 3x32768 per-frame dynamic slots, grow dynamically if scene exceeds limits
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
    if (slReady()) { std::string slErr; slBindDevice(slErr); }
    return Napi::String::New(i.Env(), g_adapterName);
}

// 窗口、WebView、交换链、设备的整套拆除；也用于 init 中途失败。设备丢失时 flush / 等待会抛，照样往下拆
static void teardownDevice() {
    g_initRefCount = 0;
    if (!g_nv) {   // 设备没建成：只剩 ext 里可能已经建了一半的原生对象
        d3d12DestroyDevice();
        return;
    }
    // Flush first: a replay error is swallowed here, so the frame-gen flush below finds nothing pending and cannot throw past the teardown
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
