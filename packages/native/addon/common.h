#pragma once
// Shared state and declarations for threedog-native addon modules (API-agnostic NVRHI; D3D12 lives only in d3d12_ext.cpp).
#include <napi.h>
#include <nvrhi/nvrhi.h>
#include "uniform_ring.h"
#include <cmath>
#include <cstdint>
#include <exception>
#include <filesystem>
#include <functional>
#include <map>
#include <source_location>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

// Forward declarations so this header needs no windows.h (same types as the Windows SDK typedefs).
struct HWND__;
typedef HWND__* HWND;
struct _LUID;
typedef struct _LUID LUID;


struct Slice3DCopy {
    nvrhi::ITexture* dst3d;
    nvrhi::ITexture* src2d;
    uint32_t mip;
    uint32_t slice;
};

struct ResolveCopy {
    nvrhi::ITexture* src;
    nvrhi::ITexture* dst;
    uint32_t mip;
    uint32_t slice;
};

struct FbKey {
    std::vector<uint32_t> ids;
    uint32_t depth = 0;
    uint32_t mip = 0;
    uint32_t slice = 0;
    bool operator<(const FbKey& o) const {
        if (ids != o.ids) return ids < o.ids;
        if (depth != o.depth) return depth < o.depth;
        if (mip != o.mip) return mip < o.mip;
        return slice < o.slice;
    }
};

struct Pass {
    nvrhi::FramebufferHandle fb;
    FbKey key;
    std::vector<nvrhi::ITexture*> rts;
    nvrhi::ITexture* depth = nullptr;
    nvrhi::ITexture* resolveDepth = nullptr;
    uint32_t resolveDepthId = 0;
    std::vector<uint32_t> resolveColorIds;
    nvrhi::Viewport vp;
    nvrhi::Rect sc;
    std::vector<Slice3DCopy> copies3d;
    std::vector<ResolveCopy> resolves;
    size_t node = 0;
};

enum class HandleKind : uint8_t {
    Unknown = 0,
    UniformBuffer,
    StructuredBuffer,
    RawBuffer,
    StorageBuffer,   // 存储缓冲本体（无描述符）
    StorageSrv,      // 存储缓冲的只读视图（WGSL var<storage, read>）
    StorageUav,      // 存储缓冲的读写视图（WGSL var<storage, read_write>）
    TextureSrv,
    TextureUav,
    Sampler,
    AccelStruct,     // TLAS（进描述符表，着色器按堆索引读）
    Blas,            // BLAS（只作 TLAS 实例的输入，不进描述符表）
    Shader,
    GraphicsPipeline,
    ComputePipeline,
};

static constexpr uint32_t kFramesInFlight = 3;
static constexpr uint32_t kPersistResCap = 32768;
static constexpr uint32_t kDynResPerFrame = 32768;
static constexpr uint32_t kUniformPageBase = kPersistResCap + kFramesInFlight * kDynResPerFrame;
static constexpr uint32_t kUniformPageSlots = 4096;
static constexpr uint32_t kTotalResTableCap = kUniformPageBase + kUniformPageSlots;

struct FrameSlot {
    nvrhi::CommandListHandle cl;
    nvrhi::EventQueryHandle query;   // 最近一次提交的完成点；inFlight 为假时不看
    bool inFlight = false;
    uint32_t dynResBase = 0;
    uint32_t dynResUsed = 0;
    std::vector<nvrhi::ResourceHandle> pendingRelease;
    std::vector<uint32_t> pendingResFree;
    std::vector<uint32_t> pendingSampFree;
};

// Device & frame pipeline (device.cpp)
extern nvrhi::DeviceHandle g_nv;
extern nvrhi::CommandListHandle g_cl;
extern FrameSlot g_frames[kFramesInFlight];
extern uint32_t g_frameIdx;
extern uint64_t g_frameId;
extern uint32_t g_passCountInCl;
extern bool g_open;
extern bool g_isSoftware;
extern uint64_t g_deviceGen;
bool nativeEnvEnabled(const char* name);
bool debugClobber();                   // THREEDOG_NATIVE_DEBUG contains "clobber" (parsed in device.cpp)
bool debugAliasOff();                  // THREEDOG_NATIVE_ALIAS=off forces safe isolated mode
bool debugAliasExperimental();         // THREEDOG_NATIVE_ALIAS=experimental|on opts into experimental transient aliasing
extern LUID g_adapterLuid;
extern std::string g_adapterName;
extern std::filesystem::path g_dir;
extern std::string g_addonPath;
extern bool g_slProxyRequested;
extern bool g_slFrameGenLoaded;
extern bool g_slDlssRRLoaded;

// Bindless global layouts & descriptor tables (device.cpp)
extern nvrhi::BindingLayoutHandle g_pushLayout;
extern nvrhi::BindingSetHandle g_pushSet;
extern nvrhi::BindingLayoutHandle g_resLayout;
extern nvrhi::DescriptorTableHandle g_resTable;
extern nvrhi::BindingLayoutHandle g_sampLayout;
extern nvrhi::DescriptorTableHandle g_sampTable;

// Resource table & bindless heap index tracking (resources.cpp)
extern std::unordered_map<uint32_t, nvrhi::ResourceHandle> g_res;
extern std::unordered_map<uint32_t, HandleKind> g_handleKind;
extern std::unordered_map<uint32_t, uint32_t> g_uavMip;
extern std::unordered_set<uint32_t> g_uavReadOnly;      // 只读的贴图 UAV 视图（createTextureUav 第三个参数）
extern std::unordered_map<uint32_t, UniformEntry> g_uniforms;
extern std::unordered_map<uint32_t, uint32_t> g_heapIdx;
extern std::unordered_map<uint32_t, uint32_t> g_viewParent;   // 存储视图句柄 -> 存储缓冲句柄
extern std::unordered_map<uint32_t, uint32_t> g_slotNum;
extern std::unordered_map<uint32_t, uint8_t> g_slotKind;   // 1 = resource table, 2 = sampler table
extern std::vector<uint32_t> g_resFree, g_sampFree;
// Partition the heap registry once. Raw VB/IBs start in VB/IB | SRV and
// have no writable view. The graph only has to restore displaced ones.
struct IndirectHandles {
    std::unordered_set<uint32_t> geometry, views;
    bool empty() const { return geometry.empty() && views.empty(); }
    bool count(uint32_t id) const { return views.count(id) || geometry.count(id); }
    bool erase(uint32_t id) { return views.erase(id) || geometry.erase(id); }
    void clear() { geometry.clear(); views.clear(); }
};
extern IndirectHandles g_indirectIds;
extern std::unordered_map<uint32_t, uint32_t> g_indirectParents;
extern bool g_indirectDirty;
extern uint32_t g_next;
// IDs increase across device resets. Cached packets revalidate a handle
// only after a release or teardown could have removed it.
extern uint64_t g_releaseEpoch;
// Short history for resident surfaces. A zero, a device reset or a gap
// beyond the retained interval always falls back to full validation.
constexpr size_t ReleaseHistorySize=256;
extern uint32_t g_recentReleases[ReleaseHistorySize];
inline void advanceReleaseEpoch(uint32_t id=0) {
    g_recentReleases[++g_releaseEpoch%ReleaseHistorySize]=id;
}
void markIndirectAdded(uint32_t id);
void markIndirectRemoved(uint32_t id);
void touchIndirectParent(uint32_t resId);

// Pass stack & framebuffer cache (commands.cpp)
extern std::vector<Pass> g_passes;
extern std::map<FbKey, nvrhi::FramebufferHandle> g_fbCache;

// 设备已丢（d3d12_ext.cpp）时任何失败都改报 device-removed：设备一丢，建资源、建暂存贴图之类都会接连失败，
// 不改的话调用方只看到 "createStagingTexture failed" 这种不相干的错，绕过了按 code 认设备丢失的统一出口（faults.js）
void d3d12FailIfDeviceRemoved(const std::string& then);
[[noreturn]] inline void fail(const std::string& what) {
    if (what.rfind("device-removed", 0) != 0) d3d12FailIfDeviceRemoved(what);
    throw std::runtime_error("NativeBackend: " + what);
}
inline std::string str(const Napi::Value& v) { return v.As<Napi::String>().Utf8Value(); }
inline double num(const Napi::Value& v) { return v.As<Napi::Number>().DoubleValue(); }
inline Napi::Value at(const Napi::Object& o, const char* k) { return o.Get(k); }

// JS 传来的非负整数：负数、NaN、超出范围的先拒绝（double 转无符号整数越界是未定义行为，-1 会变成随机大数绕过范围检查）
inline uint64_t unum(const Napi::Value& v, const char* what, uint64_t max) {
    double d = v.As<Napi::Number>().DoubleValue();
    if (!(d >= 0.0) || d > (double)max) fail(std::string(what) + " must be a non-negative number in range");
    return (uint64_t)d;
}
inline uint32_t u32(const Napi::Value& v, const char* what) { return (uint32_t)unum(v, what, 0xFFFFFFFFull); }
inline uint64_t u64(const Napi::Value& v, const char* what) { return unum(v, what, 1ull << 53); }
// 带元素类型检查的 TypedArray 取数：As<Float64Array>() 只是强转，传 Uint8Array 时 ElementLength() 按字节数算，
// 之后按 8 字节元素读写就越界。这里先核对 TypedArray 的具体类型，不符就报错（what 写进错误里，指明是哪个参数）
template <class T> struct TypedKind;
template <> struct TypedKind<float> { static constexpr napi_typedarray_type v = napi_float32_array; static constexpr const char* name = "Float32Array"; };
template <> struct TypedKind<double> { static constexpr napi_typedarray_type v = napi_float64_array; static constexpr const char* name = "Float64Array"; };
template <> struct TypedKind<int32_t> { static constexpr napi_typedarray_type v = napi_int32_array; static constexpr const char* name = "Int32Array"; };
template <> struct TypedKind<uint32_t> { static constexpr napi_typedarray_type v = napi_uint32_array; static constexpr const char* name = "Uint32Array"; };
template <class T> inline Napi::TypedArrayOf<T> typed(const Napi::Value& v, const char* what) {
    if (!v.IsTypedArray() || v.As<Napi::TypedArray>().TypedArrayType() != TypedKind<T>::v)
        fail(std::string(what) + " must be a " + TypedKind<T>::name);
    return v.As<Napi::TypedArrayOf<T>>();
}
// [off, off + len) 在 [0, size) 里：写成减法，off + len 溢出回绕时不会误判为在范围内
inline bool inRange(uint64_t off, uint64_t len, uint64_t size) { return off <= size && len <= size - off; }

// FNV-1a 64：只用于本机内的签名 / 缓存键（不跨机器分发）
struct Fnv1a64 {
    uint64_t h = 1469598103934665603ull;
    void mix(uint64_t v) { h = (h ^ v) * 1099511628211ull; }
};

// 句柄表：每个 g_res 句柄都带种类（g_handleKind），get<T> 按种类校验，JS 传错 id 时报错而不是把别的对象当 T 用。
// 视图句柄（存储缓冲的 SRV / UAV、贴图的 UAV）和本体共用同一个 ResourceHandle，种类不同
template <class T> struct HandleKindOf;
template <> struct HandleKindOf<nvrhi::IBuffer> {
    static constexpr const char* name = "buffer";
    static bool fits(HandleKind k) {
        return k == HandleKind::RawBuffer || k == HandleKind::StructuredBuffer || k == HandleKind::StorageBuffer ||
               k == HandleKind::StorageSrv || k == HandleKind::StorageUav;
    }
};
template <> struct HandleKindOf<nvrhi::ITexture> {
    static constexpr const char* name = "texture";
    static bool fits(HandleKind k) { return k == HandleKind::TextureSrv || k == HandleKind::TextureUav; }
};
template <> struct HandleKindOf<nvrhi::IShader> {
    static constexpr const char* name = "shader";
    static bool fits(HandleKind k) { return k == HandleKind::Shader; }
};
template <> struct HandleKindOf<nvrhi::IGraphicsPipeline> {
    static constexpr const char* name = "render pipeline";
    static bool fits(HandleKind k) { return k == HandleKind::GraphicsPipeline; }
};
template <> struct HandleKindOf<nvrhi::IComputePipeline> {
    static constexpr const char* name = "compute pipeline";
    static bool fits(HandleKind k) { return k == HandleKind::ComputePipeline; }
};
template <> struct HandleKindOf<nvrhi::rt::IAccelStruct> {
    static constexpr const char* name = "acceleration structure";
    static bool fits(HandleKind k) { return k == HandleKind::AccelStruct || k == HandleKind::Blas; }
};

// 不占描述符槽的句柄（存储缓冲本体、着色器、管线、BLAS）。占槽的走 registerHandle
inline uint32_t put(nvrhi::ResourceHandle r, HandleKind kind) {
    uint32_t id = g_next++;
    g_res[id] = r;
    g_handleKind[id] = kind;
    return id;
}
template <class T> inline T* get(uint32_t id) {
    auto it = g_res.find(id);
    if (it == g_res.end()) fail("unknown handle " + std::to_string(id));
    auto k = g_handleKind.find(id);
    if (k == g_handleKind.end() || !HandleKindOf<T>::fits(k->second))
        fail("handle " + std::to_string(id) + " is not a " + HandleKindOf<T>::name);
    return static_cast<T*>(it->second.Get());
}

// 占描述符槽的句柄（resources.cpp）。顺序是「先分配、再写描述符、最后登记」：表满或写描述符失败时句柄表里什么都没留下，
// 槽也还回空闲表（没被 GPU 用过，可以马上复用）
enum class SlotTable : uint8_t { Res = 1, Samp = 2 };   // 数值同 g_slotKind
using SlotWriter = std::function<void(uint32_t slot, uint32_t heapIdx)>;
uint32_t registerHandle(nvrhi::ResourceHandle r, HandleKind kind, SlotTable table, const SlotWriter& write);
void rewriteSlot(uint32_t id, const SlotWriter& write);
// Staged descriptor slot allocation for atomic multi-texture swaps (graph_alias.cpp).
uint32_t stageResSlot(const SlotWriter& write);
void cancelStagedResSlot(uint32_t slot);
void commitStagedResSlot(uint32_t id, uint32_t newSlot);
SlotWriter textureSrvWriter(nvrhi::ITexture* tex);
SlotWriter textureUavWriter(nvrhi::ITexture* tex, uint32_t mip);
uint32_t tlasHandle();                        // accel.cpp：引擎自己持有的 TLAS 句柄（0 = 还没建），JS 不能 release
static constexpr uint32_t kMaxOccQueries = 1024;   // 遮挡查询堆的容量（d3d12_ext.cpp 建堆用同一个数）

// D3D12 extensions isolated in d3d12_ext.cpp
nvrhi::DeviceHandle d3d12CreateDevice(bool warp, bool enableDebug, uint32_t srvHeapSize, nvrhi::IMessageCallback* errorCB,
                               bool& outIsSoftware, LUID& outLuid, std::string& outAdapterName);
void d3d12AdapterInfo(uint32_t& vendorId, uint32_t& vramMB);
bool d3d12VideoMemory(uint64_t& budget, uint64_t& usage);
void d3d12SampleSensors(Napi::Object out);
void d3d12DestroyDevice();
bool d3d12HasDevice();
void* d3d12GetNativeDevice();
void* d3d12GetNativeQueue();
void* d3d12GetNativeResource(nvrhi::ITexture* tex);
void* d3d12GetNativeCommandList(nvrhi::ICommandList* cl);
uint32_t d3d12ResourceStateSrv();
uint32_t d3d12ResourceStateUav();
uint32_t d3d12DxgiFormatBgra8Unorm();
struct GpuValidationReceipt {
    bool requestedDebug = false;
    bool requestedGbv = false;
    bool requestedDred = false;
    bool debugInterfaceAcquired = false;
    bool debugLayerEnabled = false;
    bool gbvEnabled = false;
    bool enabledBeforeDeviceCreate = false;
    bool infoQueueAvailable = false;
    bool deviceLost = false;
    uint64_t corruptionCount = 0;
    uint64_t errorCount = 0;
    uint64_t warningCount = 0;
    uint64_t infoCount = 0;
    std::vector<std::string> sampleErrors;
};
void d3d12DrainValidationMessages();
const GpuValidationReceipt& d3d12ValidationReceipt();
void d3d12DumpDebug();
void d3d12SetMarker(nvrhi::ICommandList* cl, const std::string& text);
void d3d12ClearMarkers(nvrhi::ICommandList* cl);
void d3d12UavBarrier(nvrhi::ICommandList* cl);
void d3d12CheckDeviceRemoved();
void d3d12WriteStructuredBufferView(nvrhi::IBuffer* buf, bool uav, uint32_t stride, uint32_t heapIdx);
void d3d12WriteComparisonSampler(const nvrhi::SamplerDesc& d, nvrhi::ComparisonFunc cmp, uint32_t heapIdx);
// WebGPU-name parsers (pipeline.cpp), shared by pipeline state and sampler creation.
nvrhi::SamplerAddressMode samplerAddressMode(const std::string& s);
nvrhi::ComparisonFunc comparisonFunc(const std::string& s);
void d3d12EnsureOcclusionHeap();
void d3d12BeginOcclusionQuery(nvrhi::ICommandList* cl, uint32_t idx);
void d3d12EndOcclusionQuery(nvrhi::ICommandList* cl, uint32_t idx);
void d3d12ResolveOcclusionQueries(nvrhi::ICommandList* cl, uint32_t count);
void d3d12ReadOcclusionQueries(uint32_t count, uint8_t* outVis);
void d3d12ShutdownOcclusionQueries();
bool d3d12DeviceLost();
// 交换链：返回 IDXGISwapChain3*（带一个引用，d3d12DestroySwapChain 放掉）。streamline 为真走 SL 代理工厂（只给 0 号窗口），否则系统工厂
void* d3d12CreateSwapChain(void* hwnd, uint32_t w, uint32_t h, uint32_t bufferCount, bool streamline, bool& outTearing);
void d3d12DestroySwapChain(void*& sc);
enum class SlPumpResult { Presented, Windowed, Busy, Failed };
SlPumpResult d3d12SlPresentPump(uint32_t count, bool nonblocking = false);
void finishHeadlessDlssFrame();
void d3d12DestroySlPresentPump();
bool d3d12DrainPresents();
void d3d12ResizeSwapChain(void* sc, bool tearing, uint32_t bufferCount, uint32_t w, uint32_t h);
uint32_t d3d12SwapChainCurrentIndex(void* sc);
void d3d12Present(void* sc, bool tearing, bool vsync);
nvrhi::TextureHandle d3d12WrapSwapChainBuffer(void* sc, uint32_t index, const nvrhi::TextureDesc& desc, void** outNativeRef);
void d3d12ReleaseUnknown(void*& ptr);
void* d3d12GetFfxBackendDesc();
void d3d12FillFfxResource(nvrhi::ITexture* tex, uint32_t state, bool isDepth, void* outRes);
void d3d12AliasingBarriers(nvrhi::ICommandList* cl, nvrhi::ITexture* const* after, uint32_t n);
void d3d12DiscardTexture(nvrhi::ICommandList* cl, nvrhi::ITexture* tex);
void d3d12ClearDepthRegions(nvrhi::ICommandList* cl, nvrhi::ITexture* depth, float value, const std::vector<uint32_t>& rects);

// Helpers
void dumpDebug();
void checkDeviceRemoved();
void ensureOpen();
// 每次提交返回一个 NVRHI 事件查询：GPU 跑完这次提交（和之前所有提交）它才算完成。没有新提交时返回上一次的
nvrhi::EventQueryHandle submit();
bool queryDone(nvrhi::IEventQuery* q);   // 不阻塞；完成后查设备丢失，丢了就抛
void waitQuery(nvrhi::IEventQuery* q);   // 等到完成，再查设备丢失
void flushAndWait();

// framestats.cpp：整帧观测（只记录，不改执行）。节点的开始 / 结束由渲染图调用，计时器的开关由图录成操作
void fsOnOpen();
void fsBeforeSubmit();
void fsAfterSubmit();
void fsNextFrame();
extern double g_slotWaitTotalMs; // cumulative CPU wall time inside the frame-slot fence wait
void fsPoll();
void fsCountFlush();
void fsShutdown();
nvrhi::ITimerQuery* fsPassBegin(const std::string& name, const char* kind, uint32_t view);   // 返回要在节点开头打的计时器（可能为空）
void fsPassAbandon();
nvrhi::ITimerQuery* fsPassEnd(std::vector<uint64_t>& acc, bool insideParent);   // acc：(id << 3) | 1 读 | 2 写 | 4 几何
extern uint64_t g_dynResAllocTotal;   // device.cpp：累计分配过的动态描述符数
std::string fsOpenPassInfo();
void fsDraw();
void fsDispatch();
void fsForget(uint32_t id);

// graph.cpp：渲染图（录制 → 编译 → 回放）。所有往 GPU 送活的入口都只录操作，submit() 开头 rgFlush 统一回放进 g_cl
struct RgDraw {
    nvrhi::IGraphicsPipeline* pso = nullptr;
    nvrhi::IFramebuffer* fb = nullptr;
    nvrhi::Viewport vp;
    nvrhi::Rect sc;
    uint32_t vbFirst = 0, vbCount = 0;
    nvrhi::IBuffer* ib = nullptr;
    nvrhi::Format ibFmt = nvrhi::Format::R32_UINT;
    nvrhi::IBuffer* indirect = nullptr;
    uint32_t indOff = 0; // direct arguments live on each draw op sharing this state
};
// name 为空 = 无名散项（上传、拷贝、回读）：不计时、不进 pass 表。site 是录它的入口函数名，只给切分追踪
// （THREEDOG_NATIVE_RG_TRACE）认出是谁，不影响录制
void rgBegin(const std::string* name, const char* kind, const char* site = nullptr, uint32_t view = 0);
void rgEnd();
void rgAbandon();                                        // 出错展开时丢掉当前节点，不回放半截的活
struct RgScope {                                         // 一个入口函数里录的活，作用域结束时交出
    explicit RgScope(std::source_location loc = std::source_location::current()) { rgBegin(nullptr, nullptr, loc.function_name()); }
    RgScope(const std::string& name, const char* kind) { rgBegin(&name, kind); }
    ~RgScope() { if (std::uncaught_exceptions() > 0) rgAbandon(); else rgEnd(); }
    RgScope(const RgScope&) = delete;
    RgScope& operator=(const RgScope&) = delete;
};
struct RgCpu {                                           // CPU 时间分类：0 录制 1 编译 2 回放（可嵌套，内层暂停外层）
    explicit RgCpu(int cat);
    ~RgCpu();
    int prev;
};
size_t rgDepth();                         // 开着的图节点层数（0 = 不在任何节点里）
void rgRead(uint32_t id);       // 只记读写（不要状态）：状态另由 rgUse* 声明（原生入口的读写名字和状态有时不是一一对应）
void rgWrite(uint32_t id);
void rgGeometry(uint32_t id);
// 读写推导 + 要的状态一次给出：图在编译时把它们按用途范围合成屏障批（见 graph.cpp 开头）。id 为 0 = 内部资源，只要状态
void rgUseTex(uint32_t id, nvrhi::ITexture* t, const nvrhi::TextureSubresourceSet& s, nvrhi::ResourceStates st);
void rgUseBuf(uint32_t id, nvrhi::IBuffer* b, nvrhi::ResourceStates st);
void rgUseAccel(uint32_t id, nvrhi::rt::IAccelStruct* as, nvrhi::ResourceStates st);
HandleKind rgBinding(uint32_t id);            // 绑定表里的句柄：按种类定读写和状态
void rgReadBindingHits(uint32_t hits);
void rgIndirectRefs();                        // 光追间接引用的资源（g_indirectIds）脏了就补状态
void rgRegisterGeometry(uint32_t id);         // An upload can have been replayed before heap registration.
void rgSetActiveDrawFb(nvrhi::IFramebuffer* fb); // 当前正在录制绑定的 draw 帧缓冲（仅本层 pass 有效）
void rgAttachment(uint32_t id);               // render pass 的颜色 / 深度 / resolve 目标：整个节点期间都算写
void rgPassFramebuffer(nvrhi::IFramebuffer* fb);     // render pass 的帧缓冲：附件状态，切开后的新段自动重新声明
void rgUseFramebuffer(nvrhi::IFramebuffer* fb);      // 图外绘制步骤所用的附件，常规 draw 的切层由 rgGfx 处理
void rgSync();                                // 用途范围边界：之后的状态不并进之前那批
uint32_t rgGfx(const RgDraw& d);
uint32_t rgVbs(nvrhi::IBuffer* const* vbs, uint32_t n);
void rgDrawCall(uint32_t drawIdx, uint32_t count, uint32_t inst, uint32_t first, uint32_t firstInst);
void rgPush(const void* data, uint32_t bytes);
void rgCompute(const nvrhi::ComputeState& cs);
void rgDispatch(uint32_t x, uint32_t y, uint32_t z);
void rgDispatchIndirect(uint32_t offset);
void rgClearColor(nvrhi::ITexture* t, const nvrhi::TextureSubresourceSet& s, const nvrhi::Color& c);
void rgClearDepth(nvrhi::ITexture* t, const nvrhi::TextureSubresourceSet& s, bool clearDepth, float depth, bool clearStencil, uint8_t stencil);
void rgOcclusion(bool begin, uint32_t idx);
// 少见的活：回放时在 g_cl 上执行。NVRHI 自动屏障是关着的，它碰到的资源要先用 rgUse* 声明状态（图在它前面成批放）
void rgFn(std::function<void()> fn, size_t uploadBytes = 0);
void rgSplitCurrent();                   // copyFramebufferToTexture 在 pass 里：先把当前 render pass 已录的部分交出去
bool rgPending();
void rgFlush();
void rgNextFrame();
void rgStats(Napi::Env env, Napi::Object& out);
void cleanupGraph();
// graph_alias.cpp：临时贴图别名（G3）。图在交出每段时报读写和整张清除，帧末算生命周期、按签名缓存别名布局，
// 回放时在临时贴图本帧第一次用之前补别名屏障和 DiscardResource
void aliasTextureCreated(uint32_t id, nvrhi::ITexture* tex);   // 候选：单层单 mip 的 2D 渲染目标
void aliasForget(uint32_t id);
void aliasPin(uint32_t id);                    // 永不当临时：有存储视图、CPU 回读过、帧生成要读到 present
bool aliasPinned(uint32_t id);                 // 钉住过（不看别名开没开）：剪枝也把它当外部资源
bool aliasRetain(uint32_t id, bool requested);
bool aliasEnabled();
uint32_t aliasClearTarget(nvrhi::ITexture* t, const nvrhi::TextureSubresourceSet& s, bool allAspects);   // 整张清除的候选贴图 id，否则 0
void aliasNoteChunk(const std::vector<uint64_t>& acc, const std::vector<uint32_t>* clears);   // 一段按回放顺序交出
void aliasPreReplayCheck();            // Validate placed layouts before replayEmitted() so violating textures are excluded/flagged pre-replay
void aliasSegmentEnd();
uint32_t aliasPickActivations(nvrhi::ITexture* tex, nvrhi::ITexture** out, uint32_t n, uint32_t cap);   // 本帧第一次用的别名贴图
void aliasInitialize(nvrhi::ICommandList* cl, nvrhi::ITexture* const* texs, uint32_t n);
void aliasFrameEnd();
void aliasStats(Napi::Env env, Napi::Object& out);

// graph_cull.cpp：剪 pass（G4）。JS 的 frame.gate 关节点、登记替身，这里换绑定、做传递剪枝、出 describe().frame.culled
uint32_t rgStandIn(uint32_t id);               // 绑定的贴图被换成替身时返回替身 id，否则原样
void cullNotePass(const std::string& name, const std::vector<uint32_t>& reads, const std::vector<uint32_t>& writes);
void cullFrameEnd();
void cullForget(uint32_t id);
size_t cullStandInCount();
void cleanupCull();
void cullStats(Napi::Env env, Napi::Object& out);
Napi::Value RgGates(const Napi::CallbackInfo& i);
uint64_t graphHistoryRevision();
Napi::Value HistoryRevision(const Napi::CallbackInfo& i);
Napi::Value RgPrunable(const Napi::CallbackInfo& i);
void cleanupAlias();
void evictFramebuffers(uint32_t id);
void readbackOnSubmit(nvrhi::IEventQuery* q);
void cleanupReadbacks();
size_t readbackCount();   // async buffer readbacks queued and not yet polled or cancelled
void texReadbackOnSubmit(nvrhi::IEventQuery* q);
void cleanupTexReadbacks();
size_t texReadbackCount();
size_t asyncPsoPendingCount();
void advanceFrame();
void reclaimCompletedSlots();
void reclaimOldestInFlightSlot();
uint32_t uploadUniform(UniformEntry& u);
void uploadArgs(const uint32_t* args, uint32_t count, uint32_t& outSrvHeapIdx, uint32_t& outFirstElem);
// Only valid within one executeStream, one active framebuffer and one
// uninterrupted sequence of graphics reads. A collision is just a miss.
struct DrawReads {
    struct Entry { uint32_t id, heap; };
    Entry slots[64]{};
    nvrhi::IFramebuffer* fb = nullptr;
    uint32_t hits = 0;
    void reset(nvrhi::IFramebuffer* next) {
        if (fb) for (auto& s : slots) s.id = 0;
        fb = next;
    }
};
uint32_t resolveBinding(uint32_t id, bool* drawPage = nullptr, DrawReads* reads = nullptr);
uint32_t resolveDrawUniform(uint32_t id, UniformEntry& u, bool& pageDeclared);
void recordUniformPage();
void resetUniformPage();
void reserveDynRes(uint32_t n);
void splitFrameBetweenPasses();   // BeginPass 开头调：环用了一半以上就在 pass 之间换帧
nvrhi::Format textureFormat(const std::string& f);
uint32_t allocResSlot();
std::vector<uint8_t> compileHlsl(const std::string& hlsl, const std::string& entry, const std::string& profile);
void cleanupMipmaps();
// Single-layer subresource of a texture: plain 2D / MSAA 2D textures have only layer 0 (NVRHI rejects other layers),
// array / cube textures use the requested layer. 3D textures are addressed by mip only, so callers pass slice 0 for them.
inline nvrhi::TextureSubresourceSet layerSubresource(const nvrhi::TextureDesc& td, uint32_t mip, uint32_t slice) {
    bool plain2d = (td.dimension == nvrhi::TextureDimension::Texture2D || td.dimension == nvrhi::TextureDimension::Texture2DMS) && td.arraySize == 1;
    return nvrhi::TextureSubresourceSet(mip, 1, plain2d ? 0u : slice, 1);
}

// Cached single-mip 2D render-target scratch texture keyed by size / format / initial state (3D slice render, MSAA resolve staging).
nvrhi::ITexture* scratchTexture2D(uint32_t w, uint32_t h, nvrhi::Format fmt, nvrhi::ResourceStates initial, const char* name);

// A fullscreen-triangle graphics pass (shared VS, one PS, one PSO per target format), created on first use.
// layout / shaders / pso are filled by fullscreenPipeline; reset with `p = FullscreenPass{}`.
struct FullscreenPass {
    nvrhi::BindingLayoutHandle layout;
    nvrhi::ShaderHandle vs, ps;
    std::map<int, nvrhi::GraphicsPipelineHandle> pso;
};
// Returns the PSO for a colour target of `targetFormat` (or a depth-only target when `depthTarget`, depth func Always, write on).
nvrhi::GraphicsPipelineHandle fullscreenPipeline(FullscreenPass& p, const char* name, const nvrhi::BindingLayoutDesc& layoutDesc,
                                      const char* psSrc, nvrhi::Format targetFormat, bool depthTarget);

void cleanupResources();
void cleanupCommands();
void evictDepthResolveCache(nvrhi::ITexture* tex);
void shutdownAccel();
void shutdownFsr3();
void shutdownDlss();
uint32_t scratch2DCount();
uint32_t mipBindingCount();
uint32_t dlssViewportCount();   // 活着的 DLSS 视口数
uint32_t fsr3ContextCount();    // 活着的 FSR3 上下文数
void evictScratch2D();   // resources.cpp：每帧开头放掉久未用的临时 RT
void releaseDlssOwner(uint32_t owner);   // 放掉这个超分节点在 DLSS 里的视口和特性
void releaseFsr3Owner(uint32_t owner);   // 放掉这个超分节点的 FSR3 上下文
void setAddonDir();   // device.cpp: g_dir from the loaded module's path
void slStart();       // starts slInit on a worker (createEngine); slInitEarly waits for it
void slInitEarly();
bool slReady();       // SL initialized: waits for a slStart in flight, never starts one
Napi::Value SlStart(const Napi::CallbackInfo& i);
Napi::Value SlTiming(const Napi::CallbackInfo& i);
bool slBindDevice(std::string& reason);
extern bool g_slInitialized;
void* slDxgiFactoryProc();                 // Streamline 代理的 CreateDXGIFactory2，未启用为空（用的是 d3d12_ext.cpp 的工厂）
void slUpgradeDxgiFactory(void** ppFactory);
bool queryFsr3(std::string& reason);
bool queryDlss(std::string& reason);
bool queryDlssRR(std::string& reason);
void shutdownFrameGen();
bool frameGenActive();
void frameGenMarkPresentStart();
void frameGenMarkPresentEnd();
bool hasSwapChain();               // 0 号窗口有交换链（帧生成只看它）
uint32_t swapChainBufferCount();

// N-API exports implemented in separate translation units
Napi::Value Init(const Napi::CallbackInfo& i);
Napi::Value BeginFrame(const Napi::CallbackInfo& i);
Napi::Value Shutdown(const Napi::CallbackInfo& i);
Napi::Value GpuValidationReceiptFn(const Napi::CallbackInfo& i);
Napi::Value DebugAliasFailStep(const Napi::CallbackInfo& i);
Napi::Value DebugAsyncPsoHook(const Napi::CallbackInfo& i);
Napi::Value DebugAsyncPsoStats(const Napi::CallbackInfo& i);
Napi::Value OnProcessExit(const Napi::CallbackInfo& i);
Napi::Value DebugReadbackFailNext(const Napi::CallbackInfo& i);

Napi::Value CreateBuffer(const Napi::CallbackInfo& i);
Napi::Value WriteBuffer(const Napi::CallbackInfo& i);
Napi::Value CreateTexture(const Napi::CallbackInfo& i);
Napi::Value CreateTextureUav(const Napi::CallbackInfo& i);
Napi::Value WriteTexture(const Napi::CallbackInfo& i);
Napi::Value CopyTexture(const Napi::CallbackInfo& i);
Napi::Value GenerateMipmaps(const Napi::CallbackInfo& i);
Napi::Value CreateSampler(const Napi::CallbackInfo& i);
Napi::Value ReadTexture(const Napi::CallbackInfo& i);
Napi::Value ReadTextureAsync(const Napi::CallbackInfo& i);
Napi::Value ReadTexturePoll(const Napi::CallbackInfo& i);
Napi::Value CancelTextureReadback(const Napi::CallbackInfo& i);
Napi::Value Release(const Napi::CallbackInfo& i);

Napi::Value CreateShader(const Napi::CallbackInfo& i);
Napi::Value CreatePipeline(const Napi::CallbackInfo& i);
Napi::Value CreatePipelineAsync(const Napi::CallbackInfo& i);
Napi::Value CreateComputePipelineAsync(const Napi::CallbackInfo& i);
void pipelinePoolInit(uint64_t devGen);
void pipelinePoolShutdown();
void pipelinePoolShutdownForEnvExit();

Napi::Value BeginPass(const Napi::CallbackInfo& i);
Napi::Value ExecuteStream(const Napi::CallbackInfo& i);
Napi::Value EndPass(const Napi::CallbackInfo& i);
Napi::Value ResolveOcclusionQueries(const Napi::CallbackInfo& i);
Napi::Value FrameStats(const Napi::CallbackInfo& i);
Napi::Value FrameGpuMs(const Napi::CallbackInfo& i);
Napi::Value BeginNode(const Napi::CallbackInfo& i);
Napi::Value AbortNode(const Napi::CallbackInfo& i);
Napi::Value EndNode(const Napi::CallbackInfo& i);
Napi::Value DebugMarker(const Napi::CallbackInfo& i);
Napi::Value DebugReplayFault(const Napi::CallbackInfo& i);
Napi::Value DebugWatchStates(const Napi::CallbackInfo& i);
Napi::Value DebugEarlyReplayBytes(const Napi::CallbackInfo& i);

Napi::Value CreateStorageBuffer(const Napi::CallbackInfo& i);
Napi::Value CreateStorageView(const Napi::CallbackInfo& i);
Napi::Value CreateComputePipeline(const Napi::CallbackInfo& i);
void dispatchCompute(uint32_t psoId, uint32_t gx, uint32_t gy, uint32_t gz, uint32_t indirectBufId, const uint32_t* bindIds, uint32_t bindCount);
Napi::Value ReadBuffer(const Napi::CallbackInfo& i);
Napi::Value ReadBufferAsync(const Napi::CallbackInfo& i);
Napi::Value ReadbackPoll(const Napi::CallbackInfo& i);
Napi::Value CancelReadback(const Napi::CallbackInfo& i);

Napi::Value QueryRaytracing(const Napi::CallbackInfo& i);
Napi::Value QueryAdapter(const Napi::CallbackInfo& i);
Napi::Value QueryVideoMemory(const Napi::CallbackInfo& i);
Napi::Value GetHeapIndex(const Napi::CallbackInfo& i);
Napi::Value ResourceStats(const Napi::CallbackInfo& i);
Napi::Value CreateBLAS(const Napi::CallbackInfo& i);
Napi::Value UpdateBLAS(const Napi::CallbackInfo& i);
Napi::Value BuildTLAS(const Napi::CallbackInfo& i);
Napi::Value SceneWalk(const Napi::CallbackInfo& i);
Napi::Value SceneWorld(const Napi::CallbackInfo& i);
Napi::Value InstanceEdges(const Napi::CallbackInfo& i);
Napi::Value InstanceRanges(const Napi::CallbackInfo& i);
Napi::Value SurfaceRanges(const Napi::CallbackInfo& i);
Napi::Value SceneCull(const Napi::CallbackInfo& i);   // scene_cull.cpp
size_t applyRecordPatch(const uint32_t* words, size_t pos, size_t len);   // scene_patch.cpp：命令流 PATCH，返回读完后的位置
Napi::Value CompactBLAS(const Napi::CallbackInfo& i);

// Window, swapchain, input (window.cpp, swapchain.cpp, input.cpp)
// 每个窗口一份的状态，按窗口号查。设备、命令列表、资源表、帧槽仍是进程单例：一个设备带多条交换链是 D3D12 / NVRHI 的标准用法，
// 贴图、网格、管线在各窗口之间共用（每窗一个设备则资源不能共享、显存翻倍）。0 号是第一个建的窗口，活到 shutdown，不带窗口号的调用都指它；
// 其余窗口可以单独关（destroyWindow）。
// 帧生成（DLSS-G）、Reflex、PCL 只跟 0 号窗口：只有它的交换链走 Streamline 代理工厂，其余窗口用系统 DXGI 工厂，SL 看不见它们的 Present。
// 原因：DLSS-G 与 Reflex 按一条交换链工作（帧令牌、视口 0 的标签、Present 钩子里插帧），多条代理交换链上的行为没有验证过；
// 让 SL 看不见别的窗口，就不会出现拿 0 号窗口的深度和速度去给另一个窗口插帧。
struct SDL_Window;
static constexpr uint32_t kSwapBufferCount = 3;
struct WindowViewport {           // 不叫 Viewport：addon 里到处 using namespace nvrhi，会和 nvrhi::Viewport 撞名
    uint32_t id = 0;               // 窗口号（JS 看到的）
    uint32_t sdlId = 0;            // SDL_WindowID：事件按它找回窗口
    SDL_Window* win = nullptr;
    HWND hwnd = nullptr;
    void* swapChain = nullptr;     // IDXGISwapChain3*：只在 d3d12_ext.cpp 里建、用、放
    bool tearing = false;          // 交换链建时带了 ALLOW_TEARING（改尺寸、Present 要同一个标志）
    void* backbuffers[kSwapBufferCount] = {};
    nvrhi::TextureHandle nvBackbuffers[kSwapBufferCount];
    uint32_t w = 0, h = 0;         // 后台缓冲尺寸；0 = 没有可用的后台缓冲（没建，或改尺寸失败后已放掉）
    bool streamline() const { return id == 0; }   // 交换链走 SL 代理工厂，帧生成 / Reflex 跟着它
};
WindowViewport* findViewport(uint32_t id);                  // 没有这个窗口返回空
WindowViewport* findViewportBySdlId(uint32_t sdlId);
// JS 调用里可选的窗口号参数（第 k 个）：缺省或 undefined 是 0 号窗口，单窗口的旧调用不用改
uint32_t windowArg(const Napi::CallbackInfo& i, size_t k);
void RegisterWindow(Napi::Env env, Napi::Object exports);
void RegisterSwapChain(Napi::Env env, Napi::Object exports);
void RegisterInput(Napi::Env env, Napi::Object exports);
void RegisterWebView(Napi::Env env, Napi::Object exports);
void RegisterFrameGen(Napi::Env env, Napi::Object exports);
void ShutdownSwapChain(WindowViewport& v);   // 放掉一个窗口的交换链与后台缓冲（窗口还在）
void ShutdownSwapChains();             // 所有窗口的（window.cpp）
void ShutdownWebView();
void ShutdownWindow();
void ShutdownInput();
bool webViewDirect();
// Physical clicks wait in the SDL queue for this revision, never in the render loop.
enum class MaskStatus { Ready, Pending, Cancel };
MaskStatus webViewPointerMask(bool start);
void clearDeferredPointer();
bool webViewHasVisiblePixels();
// Records GPU upload of dirty UI pixels (if any) and composites premultiplied BGRA8 UI over `sceneSrc` into `dst`.
void webViewCompositeOver(nvrhi::ITexture* sceneSrc, uint32_t srcId, nvrhi::ITexture* dst, uint32_t dstId);
// Routes an SDL mouse event to offscreen WebView2 via CompositionController::SendMouseInput; returns true if UI consumed it.
bool webViewRouteMouse(const char* type, int button, int x, int y, double wheelY, double wheelX = 0.0);
// Releases any held WebView2 mouse buttons so focus loss or pointer lock cannot strand UI drag state.
void webViewCancelMouseHold();
Napi::Value QueryUpscale(const Napi::CallbackInfo& i);
Napi::Value QueryVendorStats(const Napi::CallbackInfo& i);
Napi::Value UpscaleFsr3(const Napi::CallbackInfo& i);
Napi::Value UpscaleDlss(const Napi::CallbackInfo& i);
Napi::Value ReleaseUpscaleOwner(const Napi::CallbackInfo& i);
uint32_t slInitCallCount();
uint32_t slBindCallCount();
bool dlssQueried();
bool dlssSupportedCached();
bool dlssRRQueried();
bool dlssRRSupportedCached();
std::string dlssReasonCached();
std::string dlssRRReasonCached();

// PSO disk cache (pso_cache.cpp) and cache telemetry (shader.cpp)
void psoCacheInit(void* nativeDevice, uint32_t vendorId, uint32_t deviceId, uint32_t subSysId, uint32_t revision, uint64_t driverVersion);
void psoCacheFlush();
void psoCacheShutdown();
void psoCacheGetStats(uint64_t& hits, uint64_t& misses, uint64_t& fallbacks, uint64_t& writes);
Napi::Value CacheStats(const Napi::CallbackInfo& i);
Napi::Value FlushPsoCache(const Napi::CallbackInfo& i);
