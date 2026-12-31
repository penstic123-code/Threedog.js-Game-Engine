// All direct D3D12 / DXGI-device calls isolated here; no other addon translation unit includes d3d12.h.
#include "common.h"
#include <windows.h>
#include <wrl/client.h>
#include <d3d12.h>
#include <d3d12sdklayers.h>
#include <dxgi1_6.h>
#include <nvrhi/d3d12.h>
#include <ffx_api/dx12/ffx_api_dx12.h>
#include <algorithm>
#include <cstdio>
#include <memory>
#include <cstring>
using Microsoft::WRL::ComPtr;
using namespace nvrhi;

static ComPtr<ID3D12Device> g_dev;
static ComPtr<ID3D12CommandQueue> g_queue;
static ComPtr<ID3D12Fence> g_presentFence;
static uint64_t g_presentSignal = 0;
static bool g_presentPending = false;


static ComPtr<ID3D12QueryHeap> g_occHeap;
static ComPtr<ID3D12Resource> g_occReadback;

static uint32_t g_adapterVendorId = 0;
static uint32_t g_adapterVramMB = 0;
void d3d12AdapterInfo(uint32_t& vendorId, uint32_t& vramMB) { vendorId = g_adapterVendorId; vramMB = g_adapterVramMB; }

// 显存预算：操作系统此刻愿意给本进程的显存（Budget，随别的程序变）和本进程已用的（CurrentUsage），本地段 = 独显的显存 / 集显的共享内存。
static ComPtr<IDXGIAdapter3> g_adapter3;
bool d3d12VideoMemory(uint64_t& budget, uint64_t& usage) {
    DXGI_QUERY_VIDEO_MEMORY_INFO info{};
    if (!g_adapter3 || FAILED(g_adapter3->QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &info))) return false;
    budget = info.Budget; usage = info.CurrentUsage;
    return true;
}

// Profiling only. The driver interface is optional. Never attribute a
// different board's clocks to the active adapter on multi-NVIDIA systems.
namespace {
struct DeviceSensors {
    HMODULE module=LoadLibraryExW(L"nvml.dll",nullptr,LOAD_LIBRARY_SEARCH_SYSTEM32);
    using Device=void*;
    using Status=int(*)();
    using Sensor=int(*)(Device,unsigned*);
    using Indexed=int(*)(Device,unsigned,unsigned*);
    template<typename F> F symbol(const char* name) const {
        return module?reinterpret_cast<F>(GetProcAddress(module,name)):nullptr;
    }
    Status stop=nullptr;
    Device device=nullptr;
    Indexed clock=symbol<Indexed>("nvmlDeviceGetClockInfo");
    Indexed temp=symbol<Indexed>("nvmlDeviceGetTemperature");
    Sensor watts=symbol<Sensor>("nvmlDeviceGetPowerUsage");
    Sensor cap=symbol<Sensor>("nvmlDeviceGetEnforcedPowerLimit");
    DeviceSensors() {
        const auto init=symbol<Status>("nvmlInit_v2"), end=symbol<Status>("nvmlShutdown");
        const auto count=symbol<int(*)(unsigned*)>("nvmlDeviceGetCount_v2");
        const auto get=symbol<int(*)(unsigned,Device*)>("nvmlDeviceGetHandleByIndex_v2");
        if(!init || !end || !count || !get || init()) return;
        stop=end;
        unsigned n=0;
        if(!count(&n) && n==1 && get(0,&device)) device=nullptr;
    }
    ~DeviceSensors() {
        if(stop) stop();
        if(module) FreeLibrary(module);
    }
    void sample(Napi::Object out) const {
        if(!device) return;
        unsigned v=0;
        if(clock && !clock(device,0,&v)) out.Set("graphicsMHz",v);
        if(clock && !clock(device,2,&v)) out.Set("memoryMHz",v);
        if(temp && !temp(device,0,&v)) out.Set("temperatureC",v);
        if(watts && !watts(device,&v)) out.Set("powerW",v/1000.);
        if(cap && !cap(device,&v)) out.Set("powerLimitW",v/1000.);
    }
};
std::unique_ptr<DeviceSensors> deviceSensors;
}
void d3d12SampleSensors(Napi::Object out) {
    if(g_isSoftware || g_adapterVendorId!=0x10de || !g_dev) return;
    if(!deviceSensors) deviceSensors=std::make_unique<DeviceSensors>();
    deviceSensors->sample(out);
}

bool d3d12HasDevice() { return g_dev != nullptr; }
void* d3d12GetNativeDevice() { return g_dev.Get(); }
void* d3d12GetNativeQueue() { return g_queue.Get(); }
void* d3d12GetNativeResource(ITexture* tex) { return tex ? static_cast<void*>(tex->getNativeObject(ObjectTypes::D3D12_Resource)) : nullptr; }
void* d3d12GetNativeCommandList(ICommandList* cl) { return cl ? static_cast<void*>(cl->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList)) : nullptr; }
uint32_t d3d12ResourceStateSrv() { return D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE | D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE; }
uint32_t d3d12ResourceStateUav() { return D3D12_RESOURCE_STATE_UNORDERED_ACCESS; }
uint32_t d3d12DxgiFormatBgra8Unorm() { return (uint32_t)DXGI_FORMAT_B8G8R8A8_UNORM; }

static GpuValidationReceipt g_valReceipt;
const GpuValidationReceipt& d3d12ValidationReceipt() { return g_valReceipt; }

// Drain ID3D12InfoQueue messages categorized by severity before clearing the queue.
void d3d12DrainValidationMessages() {
    if (g_dev) {
        HRESULT rem = g_dev->GetDeviceRemovedReason();
        if (rem != S_OK) g_valReceipt.deviceLost = true;
    }
    ComPtr<ID3D12InfoQueue> q;
    if (!g_dev || FAILED(g_dev.As(&q)) || !q) return;
    UINT64 count = q->GetNumStoredMessages();
    for (UINT64 i = 0; i < count; i++) {
        SIZE_T n = 0;
        if (FAILED(q->GetMessage(i, nullptr, &n)) || n == 0) continue;
        std::vector<char> buf(n);
        auto* m = (D3D12_MESSAGE*)buf.data();
        if (FAILED(q->GetMessage(i, m, &n))) continue;
        const char* desc = m->pDescription ? m->pDescription : "";
        switch (m->Severity) {
            case D3D12_MESSAGE_SEVERITY_CORRUPTION:
                g_valReceipt.corruptionCount++;
                if (g_valReceipt.sampleErrors.size() < 16) g_valReceipt.sampleErrors.emplace_back(std::string("[CORRUPTION] ") + desc);
                fprintf(stderr, "[d3d12] CORRUPTION: %s\n", desc);
                break;
            case D3D12_MESSAGE_SEVERITY_ERROR:
                g_valReceipt.errorCount++;
                if (g_valReceipt.sampleErrors.size() < 16) g_valReceipt.sampleErrors.emplace_back(std::string("[ERROR] ") + desc);
                fprintf(stderr, "[d3d12] ERROR: %s\n", desc);
                break;
            case D3D12_MESSAGE_SEVERITY_WARNING:
                g_valReceipt.warningCount++;
                fprintf(stderr, "[d3d12] WARNING: %s\n", desc);
                break;
            default:
                g_valReceipt.infoCount++;
                break;
        }
    }
    q->ClearStoredMessages();
}

// THREEDOG_NATIVE_DEBUG=1: D3D12 debug layer on, messages drained by severity and printed on failure / shutdown
void d3d12DumpDebug() { d3d12DrainValidationMessages(); }

static std::string deviceRemovedReasonStr(HRESULT hr) {
    switch (hr) {
        case DXGI_ERROR_DEVICE_HUNG: return "DXGI_ERROR_DEVICE_HUNG";
        case DXGI_ERROR_DEVICE_REMOVED: return "DXGI_ERROR_DEVICE_REMOVED";
        case DXGI_ERROR_DEVICE_RESET: return "DXGI_ERROR_DEVICE_RESET";
        case DXGI_ERROR_DRIVER_INTERNAL_ERROR: return "DXGI_ERROR_DRIVER_INTERNAL_ERROR";
        case DXGI_ERROR_INVALID_CALL: return "DXGI_ERROR_INVALID_CALL";
        case DXGI_ERROR_ACCESS_DENIED: return "DXGI_ERROR_ACCESS_DENIED";
        default: {
            char buf[32];
            snprintf(buf, sizeof(buf), "0x%08X", (unsigned)hr);
            return std::string(buf);
        }
    }
}

// THREEDOG_NATIVE_DEBUG 下开了 DRED：设备丢失时打印每条命令列表最后完成的操作和缺页地址附近的资源名，GPU 卡死/越界才有线索
static std::unordered_map<void*, std::vector<std::string>> g_markers;   // 原生命令列表 -> 本次录制打过的标记，按顺序

static void dumpDred() {
    ComPtr<ID3D12DeviceRemovedExtendedData1> dred;
    if (FAILED(g_dev.As(&dred))) return;
    D3D12_DRED_AUTO_BREADCRUMBS_OUTPUT1 bc{};
    if (SUCCEEDED(dred->GetAutoBreadcrumbsOutput1(&bc))) {
        for (auto* n = bc.pHeadAutoBreadcrumbNode; n; n = n->pNext) {
            UINT done = n->pLastBreadcrumbValue ? *n->pLastBreadcrumbValue : 0;
            if (done >= n->BreadcrumbCount) continue;   // 这条命令列表已做完
            fprintf(stderr, "[dred] list %ls: %u/%u ops done\n", n->pCommandListDebugNameW ? n->pCommandListDebugNameW : L"?", done, n->BreadcrumbCount);
            // 从头打印：要数出卡住的是 pass 里第几个 draw（op 5 = ExecuteIndirect，15 = 屏障，0 = 标记）
            for (UINT k = 0; k < n->BreadcrumbCount && k < done + 4; k++)
                fprintf(stderr, "[dred]   %s op %u = %d\n", k == done ? ">>" : "  ", k, (int)n->pCommandHistory[k]);
            // 卡住的操作前最后一个标记（SETMARKER 操作按顺序对上本列表录制时打的标记名）
            UINT nm = 0;
            for (UINT k = 0; k < done && k < n->BreadcrumbCount; k++) if (n->pCommandHistory[k] == D3D12_AUTO_BREADCRUMB_OP_SETMARKER) nm++;
            // DRED 给的列表指针不一定是 NVRHI 拿到的那个接口指针（调试层包装），按标记总数对上录制记录
            UINT total = 0;
            for (UINT k = 0; k < n->BreadcrumbCount; k++) if (n->pCommandHistory[k] == D3D12_AUTO_BREADCRUMB_OP_SETMARKER) total++;
            auto it = g_markers.find(n->pCommandList);
            if (it == g_markers.end())
                for (it = g_markers.begin(); it != g_markers.end() && it->second.size() != total; ++it) {}
            if (it != g_markers.end())
                for (UINT m = nm > 2 ? nm - 2 : 0; m < it->second.size() && m <= nm; m++)
                    fprintf(stderr, "[dred]   %s marker %u: %s\n", m + 1 == nm ? ">>" : "  ", m, it->second[m].c_str());
        }
    }
    D3D12_DRED_PAGE_FAULT_OUTPUT1 pf{};
    if (SUCCEEDED(dred->GetPageFaultAllocationOutput1(&pf)) && pf.PageFaultVA) {
        fprintf(stderr, "[dred] page fault VA 0x%llx\n", (unsigned long long)pf.PageFaultVA);
        for (auto* a = pf.pHeadExistingAllocationNode; a; a = a->pNext) fprintf(stderr, "[dred]   existing %ls\n", a->ObjectNameW ? a->ObjectNameW : L"?");
        for (auto* a = pf.pHeadRecentFreedAllocationNode; a; a = a->pNext) fprintf(stderr, "[dred]   freed %ls\n", a->ObjectNameW ? a->ObjectNameW : L"?");
    }
}

static bool g_deviceLost = false;   // 粘性：一旦丢失，后面的入口一律快速失败，不再往已死的设备上录制
bool d3d12DeviceLost() { return g_deviceLost; }

// 设备丢了就抛 device-removed（第一次发现时转储调试层消息和 DRED，之后报 sticky 不再重复转储）；then = 丢失后才失败的那件事，空 = 主动检查
void d3d12FailIfDeviceRemoved(const std::string& then) {
    if (!g_dev) return;
    HRESULT hr = g_dev->GetDeviceRemovedReason();
    if (hr == S_OK) return;
    std::string msg = "device-removed: " + std::string(g_deviceLost ? "sticky, " : "") + deviceRemovedReasonStr(hr);
    if (!g_deviceLost) { g_deviceLost = true; d3d12DumpDebug(); dumpDred(); }
    if (!then.empty()) msg += " (then: " + then + ")";
    fail(msg);
}

void d3d12CheckDeviceRemoved() { d3d12FailIfDeviceRemoved(""); }

DeviceHandle d3d12CreateDevice(bool warp, bool enableDebug, uint32_t srvHeapSize, IMessageCallback* errorCB,
                               bool& outIsSoftware, LUID& outLuid, std::string& outAdapterName) {
    // Preserve cumulative validation error counts & sampleErrors across in-process device recreations
    // so earlier-generation D3D12 errors are never silently erased by re-init.
    GpuValidationReceipt next{};
    next.deviceLost = g_valReceipt.deviceLost;
    next.corruptionCount = g_valReceipt.corruptionCount;
    next.errorCount = g_valReceipt.errorCount;
    next.warningCount = g_valReceipt.warningCount;
    next.infoCount = g_valReceipt.infoCount;
    next.sampleErrors = std::move(g_valReceipt.sampleErrors);
    g_valReceipt = std::move(next);
    g_valReceipt.requestedDebug = enableDebug;
    g_valReceipt.requestedGbv = nativeEnvEnabled("THREEDOG_NATIVE_GBV");
    g_valReceipt.requestedDred = enableDebug || nativeEnvEnabled("THREEDOG_NATIVE_DRED");
    if (enableDebug) {
        ComPtr<ID3D12Debug> dbg;
        if (SUCCEEDED(D3D12GetDebugInterface(IID_PPV_ARGS(&dbg))) && dbg) {
            g_valReceipt.debugInterfaceAcquired = true;
            dbg->EnableDebugLayer();
            g_valReceipt.debugLayerEnabled = true;
            // THREEDOG_NATIVE_GBV=1 enables GPU-based validation before D3D12CreateDevice.
            ComPtr<ID3D12Debug1> dbg1;
            if (g_valReceipt.requestedGbv && SUCCEEDED(dbg.As(&dbg1)) && dbg1) {
                dbg1->SetEnableGPUBasedValidation(TRUE);
                g_valReceipt.gbvEnabled = true;
            }
            g_valReceipt.enabledBeforeDeviceCreate = true;
        }
    }
    // DRED runs alongside debug layer or explicitly via THREEDOG_NATIVE_DRED=1.
    if (g_valReceipt.requestedDred) {
        ComPtr<ID3D12DeviceRemovedExtendedDataSettings1> dred;
        if (SUCCEEDED(D3D12GetDebugInterface(IID_PPV_ARGS(&dred)))) {
            dred->SetAutoBreadcrumbsEnablement(D3D12_DRED_ENABLEMENT_FORCED_ON);
            dred->SetPageFaultEnablement(D3D12_DRED_ENABLEMENT_FORCED_ON);
            dred->SetBreadcrumbContextEnablement(D3D12_DRED_ENABLEMENT_FORCED_ON);
        }
    }
    ComPtr<IDXGIFactory6> factory;
    if (FAILED(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory))) || !factory) fail("CreateDXGIFactory2 failed");
    ComPtr<IDXGIAdapter1> adapter;
    HRESULT enumHr = warp
        ? factory->EnumWarpAdapter(IID_PPV_ARGS(&adapter))
        : factory->EnumAdapterByGpuPreference(0, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, IID_PPV_ARGS(&adapter));
    if (FAILED(enumHr) || !adapter) fail(warp ? "EnumWarpAdapter failed" : "EnumAdapterByGpuPreference failed");
    if (FAILED(D3D12CreateDevice(adapter.Get(), D3D_FEATURE_LEVEL_12_0, IID_PPV_ARGS(&g_dev))) || !g_dev) fail("D3D12CreateDevice failed");
    if (enableDebug) {
        // Filter mismatching clear-value perf hints and expected PSO cache miss probe ID (LOADPIPELINE_NAMENOTFOUND).
        ComPtr<ID3D12InfoQueue> q;
        if (SUCCEEDED(g_dev.As(&q)) && q) {
            g_valReceipt.infoQueueAvailable = true;
            q->SetMessageCountLimit(UINT64(-1));
            D3D12_MESSAGE_ID deny[] = {
                D3D12_MESSAGE_ID_CLEARRENDERTARGETVIEW_MISMATCHINGCLEARVALUE,
                D3D12_MESSAGE_ID_CLEARDEPTHSTENCILVIEW_MISMATCHINGCLEARVALUE,
                D3D12_MESSAGE_ID_LOADPIPELINE_NAMENOTFOUND,
            };
            D3D12_INFO_QUEUE_FILTER f{};
            f.DenyList.NumIDs = (UINT)std::size(deny);
            f.DenyList.pIDList = deny;
            q->PushStorageFilter(&f);
        }
    }

    D3D12_COMMAND_QUEUE_DESC qd{}; qd.Type = D3D12_COMMAND_LIST_TYPE_DIRECT;
    if (FAILED(g_dev->CreateCommandQueue(&qd, IID_PPV_ARGS(&g_queue))) || !g_queue) fail("CreateCommandQueue failed");

    d3d12::DeviceDesc dd;
    dd.errorCB = errorCB;
    dd.pDevice = g_dev.Get();
    dd.pGraphicsCommandQueue = g_queue.Get();
    dd.enableEnhancedBarriers = false;
    dd.enableHeapDirectlyIndexed = true;
    dd.maxTimerQueries = 512;   // 每个 pass 一对时间戳，几帧在途（framestats.cpp 的池上限 480）
    dd.shaderResourceViewHeapSize = srvHeapSize;
    auto nv = d3d12::createDevice(dd);
    if (!nv) fail("nvrhi::d3d12::createDevice failed");

    DXGI_ADAPTER_DESC1 d{};
    if (FAILED(adapter->GetDesc1(&d))) fail("IDXGIAdapter1::GetDesc1 failed");
    outIsSoftware = (d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0;
    outLuid = d.AdapterLuid;
    g_adapterVendorId = d.VendorId;
    g_adapterVramMB = (uint32_t)(d.DedicatedVideoMemory >> 20);
    LARGE_INTEGER drvVer{};
    adapter->CheckInterfaceSupport(__uuidof(IDXGIDevice), &drvVer);
    psoCacheInit(g_dev.Get(), d.VendorId, d.DeviceId, d.SubSysId, d.Revision, (uint64_t)drvVer.QuadPart);
    g_adapter3.Reset();
    adapter.As(&g_adapter3);   // 取不到（旧系统）时 d3d12VideoMemory 返回 false，JS 侧记一次并用默认预算
    char nameBuf[256] = {};
    WideCharToMultiByte(CP_UTF8, 0, d.Description, -1, nameBuf, (int)sizeof(nameBuf) - 1, nullptr, nullptr);
    outAdapterName = nameBuf;
    return nv;
}

void d3d12DestroyDevice() {
    deviceSensors.reset();
    pipelinePoolShutdown();
    psoCacheShutdown();
    d3d12DrainValidationMessages();
    g_deviceLost = false;
    g_adapter3.Reset();
    g_presentPending = false;
    g_presentSignal = 0;
    g_presentFence.Reset();
    g_queue.Reset();
    g_dev.Reset();
}

// 存储缓冲视图要的步长来自着色器的元素类型，而 NVRHI 的结构化视图步长只能取 BufferDesc::structStride（一块缓冲一个），
// 同一块缓冲按不同元素类型读（间接参数按 u32、队列按 uint4）时就对不上，所以视图描述符在这里直接写
void d3d12WriteStructuredBufferView(IBuffer* buf, bool uav, uint32_t stride, uint32_t heapIdx) {
    auto* res = static_cast<ID3D12Resource*>(buf->getNativeObject(nvrhi::ObjectTypes::D3D12_Resource));
    UINT n = (UINT)(buf->getDesc().byteSize / stride);
    auto* d3dDev = static_cast<nvrhi::d3d12::IDevice*>(g_nv.Get());
    auto* heap = d3dDev->getDescriptorHeap(nvrhi::d3d12::DescriptorHeapType::ShaderResourceView);
    if (uav) {
        D3D12_UNORDERED_ACCESS_VIEW_DESC d{};
        d.Format = DXGI_FORMAT_UNKNOWN;
        d.ViewDimension = D3D12_UAV_DIMENSION_BUFFER;
        d.Buffer.NumElements = n;
        d.Buffer.StructureByteStride = stride;
        g_dev->CreateUnorderedAccessView(res, nullptr, &d, heap->getCpuHandle(heapIdx));
        g_dev->CreateUnorderedAccessView(res, nullptr, &d, heap->getCpuHandleShaderVisible(heapIdx));
    } else {
        D3D12_SHADER_RESOURCE_VIEW_DESC d{};
        d.Format = DXGI_FORMAT_UNKNOWN;
        d.ViewDimension = D3D12_SRV_DIMENSION_BUFFER;
        d.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
        d.Buffer.NumElements = n;
        d.Buffer.StructureByteStride = stride;
        g_dev->CreateShaderResourceView(res, &d, heap->getCpuHandle(heapIdx));
        g_dev->CreateShaderResourceView(res, &d, heap->getCpuHandleShaderVisible(heapIdx));
    }
}

static D3D12_TEXTURE_ADDRESS_MODE d3dAddr(nvrhi::SamplerAddressMode m) {
    switch (m) {
        case nvrhi::SamplerAddressMode::Wrap: return D3D12_TEXTURE_ADDRESS_MODE_WRAP;
        case nvrhi::SamplerAddressMode::Mirror: return D3D12_TEXTURE_ADDRESS_MODE_MIRROR;
        case nvrhi::SamplerAddressMode::Clamp: return D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
        default: fail("sampler address mode");
    }
}

static D3D12_COMPARISON_FUNC d3dCompare(nvrhi::ComparisonFunc f) {
    switch (f) {
        case nvrhi::ComparisonFunc::Never: return D3D12_COMPARISON_FUNC_NEVER;
        case nvrhi::ComparisonFunc::Less: return D3D12_COMPARISON_FUNC_LESS;
        case nvrhi::ComparisonFunc::Equal: return D3D12_COMPARISON_FUNC_EQUAL;
        case nvrhi::ComparisonFunc::LessOrEqual: return D3D12_COMPARISON_FUNC_LESS_EQUAL;
        case nvrhi::ComparisonFunc::Greater: return D3D12_COMPARISON_FUNC_GREATER;
        case nvrhi::ComparisonFunc::NotEqual: return D3D12_COMPARISON_FUNC_NOT_EQUAL;
        case nvrhi::ComparisonFunc::GreaterOrEqual: return D3D12_COMPARISON_FUNC_GREATER_EQUAL;
        case nvrhi::ComparisonFunc::Always: return D3D12_COMPARISON_FUNC_ALWAYS;
        default: fail("sampler compare function");
    }
}

void d3d12WriteComparisonSampler(const SamplerDesc& d, ComparisonFunc cmp, uint32_t heapIdx) {
    // NVRHI hardcodes ComparisonFunc::Less for comparison samplers; write the exact D3D12_COMPARISON_FUNC directly.
    D3D12_SAMPLER_DESC sd{};
    sd.Filter = D3D12_ENCODE_BASIC_FILTER(
        d.minFilter ? D3D12_FILTER_TYPE_LINEAR : D3D12_FILTER_TYPE_POINT,
        d.magFilter ? D3D12_FILTER_TYPE_LINEAR : D3D12_FILTER_TYPE_POINT,
        d.mipFilter ? D3D12_FILTER_TYPE_LINEAR : D3D12_FILTER_TYPE_POINT,
        D3D12_FILTER_REDUCTION_TYPE_COMPARISON);
    sd.AddressU = d3dAddr(d.addressU);
    sd.AddressV = d3dAddr(d.addressV);
    sd.AddressW = d3dAddr(d.addressW);
    sd.MaxAnisotropy = (UINT)std::max(1.0f, d.maxAnisotropy);
    sd.ComparisonFunc = d3dCompare(cmp);
    sd.MinLOD = 0.0f;
    sd.MaxLOD = D3D12_FLOAT32_MAX;
    auto* d3dDev = static_cast<nvrhi::d3d12::IDevice*>(g_nv.Get());
    auto* heap = d3dDev->getDescriptorHeap(nvrhi::d3d12::DescriptorHeapType::Sampler);
    g_dev->CreateSampler(&sd, heap->getCpuHandle(heapIdx));
    g_dev->CreateSampler(&sd, heap->getCpuHandleShaderVisible(heapIdx));
}

void d3d12EnsureOcclusionHeap() {
    if (g_occHeap) return;
    ComPtr<ID3D12QueryHeap> heap;
    ComPtr<ID3D12Resource> readback;
    D3D12_QUERY_HEAP_DESC hd{};
    hd.Type = D3D12_QUERY_HEAP_TYPE_OCCLUSION;
    hd.Count = kMaxOccQueries;
    if (FAILED(g_dev->CreateQueryHeap(&hd, IID_PPV_ARGS(&heap))) || !heap) fail("CreateQueryHeap(OCCLUSION) failed");
    D3D12_HEAP_PROPERTIES hp{};
    hp.Type = D3D12_HEAP_TYPE_READBACK;
    D3D12_RESOURCE_DESC rd{};
    rd.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    rd.Width = kMaxOccQueries * sizeof(uint64_t);
    rd.Height = 1; rd.DepthOrArraySize = 1; rd.MipLevels = 1;
    rd.SampleDesc.Count = 1;
    rd.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    if (FAILED(g_dev->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &rd, D3D12_RESOURCE_STATE_COPY_DEST, nullptr, IID_PPV_ARGS(&readback))) || !readback) {
        fail("CreateCommittedResource(occlusion readback) failed");
    }
    g_occReadback = std::move(readback);
    g_occHeap = std::move(heap);
}

// Resource state and lifetime are declared in the same render graph as a
// whole-depth clear. This extension changes only its rectangle coverage.
void d3d12ClearDepthRegions(ICommandList* cl, ITexture* depth, float value, const std::vector<uint32_t>& rects) {
    auto* list = static_cast<ID3D12GraphicsCommandList*>(cl->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList));
    const auto handle = depth->getNativeView(ObjectTypes::D3D12_DepthStencilViewDescriptor,
        Format::UNKNOWN, TextureSubresourceSet(0, 1, 0, 1));
    if (!list || !handle.integer) fail("missing depth view for partial clear");
    D3D12_RECT area[256];
    const auto n = UINT(rects.size() / 4);
    if (n == 0 || n > 256 || n * 4 != rects.size()) fail("invalid depth rectangle count");
    for (UINT k = 0; k < n; ++k) {
        const auto* p = &rects[k * 4];
        area[k] = { LONG(p[0]), LONG(p[1]), LONG(p[2]), LONG(p[3]) };
    }
    list->ClearDepthStencilView({ SIZE_T(handle.integer) }, D3D12_CLEAR_FLAG_DEPTH, value, 0, n, area);
}

void d3d12BeginOcclusionQuery(ICommandList* cl, uint32_t idx) {
    if (idx >= kMaxOccQueries) fail("occlusion query index exceeds 1024");
    if (!g_occHeap) fail("beginOcclusionQuery called without active query heap");
    auto* d3dcl = static_cast<ID3D12GraphicsCommandList*>(cl->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList));
    if (!d3dcl) fail("beginOcclusionQuery missing D3D12 command list");
    d3dcl->BeginQuery(g_occHeap.Get(), D3D12_QUERY_TYPE_OCCLUSION, idx);
}

void d3d12EndOcclusionQuery(ICommandList* cl, uint32_t idx) {
    if (idx >= kMaxOccQueries || !g_occHeap) fail("endOcclusionQuery invalid query state");
    auto* d3dcl = static_cast<ID3D12GraphicsCommandList*>(cl->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList));
    if (!d3dcl) fail("endOcclusionQuery missing D3D12 command list");
    d3dcl->EndQuery(g_occHeap.Get(), D3D12_QUERY_TYPE_OCCLUSION, idx);
}

void d3d12ResolveOcclusionQueries(ICommandList* cl, uint32_t count) {
    if (!g_occHeap) fail("resolveOcclusionQueries called without active query heap");
    if (count > kMaxOccQueries) fail("resolveOcclusionQueries count exceeds 1024");
    auto* d3dcl = static_cast<ID3D12GraphicsCommandList*>(cl->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList));
    if (!d3dcl) fail("resolveOcclusionQueries missing D3D12 command list");
    d3dcl->ResolveQueryData(g_occHeap.Get(), D3D12_QUERY_TYPE_OCCLUSION, 0, count, g_occReadback.Get(), 0);
}

void d3d12ReadOcclusionQueries(uint32_t count, uint8_t* outVis) {
    if (!g_occReadback) fail("readOcclusionQueries without a query heap");
    if (count > kMaxOccQueries) fail("readOcclusionQueries count exceeds 1024");
    D3D12_RANGE range{ 0, count * sizeof(uint64_t) };
    uint64_t* ptr = nullptr;
    if (FAILED(g_occReadback->Map(0, &range, reinterpret_cast<void**>(&ptr))) || !ptr) {
        fail("resolveOcclusionQueries Map failed");
    }
    for (uint32_t k = 0; k < count; k++) outVis[k] = ptr[k] > 0 ? 1 : 0;
    D3D12_RANGE empty{ 0, 0 };
    g_occReadback->Unmap(0, &empty);
}

void d3d12ShutdownOcclusionQueries() {
    g_occHeap.Reset();
    g_occReadback.Reset();
}

// ---- DXGI 交换链：全部 DXGI 调用都在这里；交换链对象挂在各窗口的 Viewport 上（void*），swapchain.cpp 只管 N-API 与渲染图 ----
static IDXGISwapChain3* asChain(void* sc) { return static_cast<IDXGISwapChain3*>(sc); }
// Streamline 看得见的那条交换链（0 号窗口的）：它每帧的 Present 驱动 SL 的回收，有它时不用隐藏的代理交换链（d3d12SlPresentPump）
static void* g_slSwapChain = nullptr;

// 工厂：streamline 为真时，Streamline 初始化后优先走它代理的 CreateDXGIFactory2（帧生成要拦截 Present），否则系统的再交给 SL 升级接口。
// 为假（0 号以外的窗口）只用系统工厂：SL 看不见这条交换链的 Present（原因见 common.h 的 WindowViewport）
static HRESULT createDxgiFactory(REFIID riid, void** pp, bool streamline = true) {
    if (!g_presentFence) {
        const HRESULT hr = g_dev->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID_PPV_ARGS(&g_presentFence));
        if (FAILED(hr)) return hr;
    }
    if (!streamline) return CreateDXGIFactory2(0, riid, pp);
    using PFN_CreateDXGIFactory2 = HRESULT(WINAPI*)(UINT, REFIID, void**);
    if (auto fn = (PFN_CreateDXGIFactory2)slDxgiFactoryProc()) {
        HRESULT hr = fn(0, riid, pp);
        if (SUCCEEDED(hr)) return hr;
    }
    HRESULT hr = CreateDXGIFactory2(0, riid, pp);
    if (SUCCEEDED(hr)) slUpgradeDxgiFactory(pp);
    return hr;
}

void* d3d12CreateSwapChain(void* hwnd, uint32_t w, uint32_t h, uint32_t bufferCount, bool streamline, bool& outTearing) {
    ComPtr<IDXGIFactory4> factory;
    if (FAILED(createDxgiFactory(IID_PPV_ARGS(&factory), streamline)) || !factory) fail("CreateDXGIFactory2 failed");
    bool tearing = false;
    ComPtr<IDXGIFactory5> f5;
    if (SUCCEEDED(factory.As(&f5))) {
        BOOL t = FALSE;
        if (SUCCEEDED(f5->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING, &t, sizeof(t)))) tearing = t == TRUE;
    }
    DXGI_SWAP_CHAIN_DESC1 sd{};
    sd.Width = w;
    sd.Height = h;
    sd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    sd.SampleDesc = {1, 0};
    sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    sd.BufferCount = bufferCount;
    sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
    if (tearing) sd.Flags = DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING;
    ComPtr<IDXGISwapChain1> sc1;
    if (FAILED(factory->CreateSwapChainForHwnd(static_cast<IUnknown*>(g_queue.Get()), static_cast<HWND>(hwnd), &sd, nullptr, nullptr, &sc1)) || !sc1) {
        fail("CreateSwapChainForHwnd failed");
    }
    factory->MakeWindowAssociation(static_cast<HWND>(hwnd), DXGI_MWA_NO_ALT_ENTER);
    ComPtr<IDXGISwapChain3> sc3;
    if (FAILED(sc1.As(&sc3)) || !sc3) fail("QueryInterface IDXGISwapChain3 failed");
    outTearing = tearing;
    void* sc = sc3.Detach();
    if (streamline) g_slSwapChain = sc;
    return sc;
}

void d3d12DestroySwapChain(void*& sc) {
    if (!sc) return;
    if (sc == g_slSwapChain) g_slSwapChain = nullptr;
    asChain(sc)->Release();
    sc = nullptr;
}

// Streamline 回收 slFreeResources 放掉的 feature 资源（DLSS / DLSS-RR 的历史与网络缓冲，640x360 约 26 MB 一个）不是当场做：它把资源排进延迟释放表，
// 只在 sl.common 的 presentCommon 里按帧号回收（sl.common 自己的告警原文："Without presentCommon(), internal bookkeeping and garbage collection will not run"），
// 而 presentCommon 挂在 SL 代理交换链的 Present 上。无头引擎没有交换链、从不 Present，于是每次重建 feature（改显示尺寸、Quality dispose）的显存都留到进程结束。
// 所以无头时给 SL 一个它能看见的 Present：一个不显示的 8x8 窗口和走代理工厂的交换链（第一次要用时才建），释放之后连 Present 几次，让 SL 的帧号走过它的延迟。
// 调用方在 slFreeResources 之前已经 flushAndWait，GPU 不再用那些资源，提前回收是安全的。
static HWND g_slPumpWnd = nullptr;
static ComPtr<IDXGISwapChain1> g_slPumpChain;

static bool ensureSlPump() {
    if (g_slPumpChain) return true;
    if (!g_queue) return false;
    static const wchar_t* kClass = L"threedog-sl-present";
    static bool registered = false;
    HINSTANCE inst = GetModuleHandleW(nullptr);
    if (!registered) {
        WNDCLASSW wc{};
        wc.lpfnWndProc = DefWindowProcW;
        wc.hInstance = inst;
        wc.lpszClassName = kClass;
        registered = RegisterClassW(&wc) != 0 || GetLastError() == ERROR_CLASS_ALREADY_EXISTS;
        if (!registered) return false;
    }
    // 从不 ShowWindow：不进任务栏、不抢焦点。DXGI 的翻转交换链要真 HWND（消息窗口 HWND_MESSAGE 不行），所以是一个隐藏的弹出窗口
    g_slPumpWnd = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, kClass, L"", WS_POPUP, 0, 0, 8, 8, nullptr, nullptr, inst, nullptr);
    if (!g_slPumpWnd) return false;
    ComPtr<IDXGIFactory4> factory;
    DXGI_SWAP_CHAIN_DESC1 sd{};
    sd.Width = 8;
    sd.Height = 8;
    sd.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    sd.SampleDesc = {1, 0};
    sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    sd.BufferCount = 2;
    sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
    if (FAILED(createDxgiFactory(IID_PPV_ARGS(&factory))) || !factory ||
        FAILED(factory->CreateSwapChainForHwnd(static_cast<IUnknown*>(g_queue.Get()), g_slPumpWnd, &sd, nullptr, nullptr, &g_slPumpChain))) {
        g_slPumpChain.Reset();
        DestroyWindow(g_slPumpWnd);
        g_slPumpWnd = nullptr;
        return false;
    }
    return true;
}

// DXGI submits Present after NVRHI has signalled the frame. Its last submitted
// instance cannot certify the lifetime of the swap-chain buffers. Cover both the
// real window and the hidden SL pump, only on a requested drain, never per frame.
bool d3d12DrainPresents() {
    if (!g_presentPending || g_deviceLost) return false;
    const uint64_t value = ++g_presentSignal;
    if (FAILED(g_queue->Signal(g_presentFence.Get(), value))) {
        d3d12CheckDeviceRemoved();
        fail("Present fence signal failed");
    }
    if (g_presentFence->GetCompletedValue() < value &&
        FAILED(g_presentFence->SetEventOnCompletion(value, nullptr))) {
        // The system could not allocate a wait. Still protect live backbuffers.
        while (g_presentFence->GetCompletedValue() < value) {
            d3d12CheckDeviceRemoved();
            Sleep(1);
        }
    }
    d3d12CheckDeviceRemoved();
    g_presentPending = false;
    return true;
}

SlPumpResult d3d12SlPresentPump(uint32_t count, bool nonblocking) {
    if (g_slSwapChain) return SlPumpResult::Windowed;
    if (g_deviceLost || !ensureSlPump()) return SlPumpResult::Failed;
    // 隐藏窗口的 Present 可能返回 DXGI_STATUS_OCCLUDED（成功码）；SL 的钩子在真正的 Present 之前跑，回收照样发生
    if (count) g_presentPending = true;
    for (uint32_t k = 0; k < count; k++) {
        const HRESULT hr = g_slPumpChain->Present(0, nonblocking ? DXGI_PRESENT_DO_NOT_WAIT : 0);
        if (nonblocking && hr == DXGI_ERROR_WAS_STILL_DRAWING) return SlPumpResult::Busy;
        if (FAILED(hr)) { d3d12CheckDeviceRemoved(); return SlPumpResult::Failed; }
    }
    return SlPumpResult::Presented;
}

void d3d12DestroySlPresentPump() {
    g_slPumpChain.Reset();
    if (g_slPumpWnd) { DestroyWindow(g_slPumpWnd); g_slPumpWnd = nullptr; }
}

// 调用前要先放掉所有后台缓冲的引用
void d3d12ResizeSwapChain(void* sc, bool tearing, uint32_t bufferCount, uint32_t w, uint32_t h) {
    UINT flags = tearing ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0;
    // 测试注入（Node 改的是 Windows 环境变量，CRT 的 getenv 看不到，所以用 GetEnvironmentVariableA）：让改尺寸失败，验证失败后 present 不拿空的后台缓冲（examples/native-security-check.mjs）
    if (GetEnvironmentVariableA("THREEDOG_NATIVE_FAIL_RESIZE", nullptr, 0) > 0) fail("IDXGISwapChain3::ResizeBuffers failed (injected by THREEDOG_NATIVE_FAIL_RESIZE)");
    if (FAILED(asChain(sc)->ResizeBuffers(bufferCount, w, h, DXGI_FORMAT_B8G8R8A8_UNORM, flags))) {
        d3d12CheckDeviceRemoved();
        fail("IDXGISwapChain3::ResizeBuffers failed");
    }
}

uint32_t d3d12SwapChainCurrentIndex(void* sc) { return asChain(sc)->GetCurrentBackBufferIndex(); }

// 返回 Present 前后的回调由调用方在外面夹（帧生成要记时刻）；这里只做 Present 本身
void d3d12Present(void* sc, bool tearing, bool vsync) {
    UINT flags = (!vsync && tearing) ? DXGI_PRESENT_ALLOW_TEARING : 0;
    g_presentPending = true;
    HRESULT hr = asChain(sc)->Present(vsync ? 1 : 0, flags);
    if (FAILED(hr)) {
        d3d12CheckDeviceRemoved();
        char buf[32];
        snprintf(buf, sizeof(buf), "0x%08X", (unsigned)hr);
        fail(std::string("IDXGISwapChain3::Present failed (") + buf + ")");
    }
}

TextureHandle d3d12WrapSwapChainBuffer(void* sc, uint32_t index, const TextureDesc& desc, void** outNativeRef) {
    ID3D12Resource* res = nullptr;
    if (FAILED(asChain(sc)->GetBuffer(index, IID_PPV_ARGS(&res))) || !res) {
        fail("IDXGISwapChain3::GetBuffer failed");
    }
    *outNativeRef = res;
    auto h = g_nv->createHandleForNativeTexture(ObjectTypes::D3D12_Resource, res, desc);
    if (!h) {
        res->Release();
        *outNativeRef = nullptr;
        fail("createHandleForNativeTexture(backbuffer) failed");
    }
    return h;
}

void d3d12ReleaseUnknown(void*& ptr) {
    if (ptr) {
        static_cast<IUnknown*>(ptr)->Release();
        ptr = nullptr;
    }
}

void* d3d12GetFfxBackendDesc() {
    static ffxCreateBackendDX12Desc desc{};
    desc.header.type = FFX_API_CREATE_CONTEXT_DESC_TYPE_BACKEND_DX12;
    desc.header.pNext = nullptr;
    desc.device = g_dev.Get();
    return &desc;
}

void d3d12FillFfxResource(ITexture* tex, uint32_t state, bool isDepth, void* outRes) {
    ID3D12Resource* res = static_cast<ID3D12Resource*>(tex->getNativeObject(ObjectTypes::D3D12_Resource));
    FfxApiResource r = ffxApiGetResourceDX12(res, state);
    if (isDepth && r.description.format == FFX_API_SURFACE_FORMAT_UNKNOWN) {
        r.description.format = FFX_API_SURFACE_FORMAT_R32_FLOAT;
    }
    memcpy(outRes, &r, sizeof(FfxApiResource));
}

void d3d12SetMarker(ICommandList* cl, const std::string& text) {
    auto* d3cl = static_cast<ID3D12GraphicsCommandList*>(cl->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList));
    std::wstring w(text.begin(), text.end());   // 标记只用 ASCII 名字
    d3cl->SetMarker(0, w.c_str(), (UINT)((w.size() + 1) * sizeof(wchar_t)));   // metadata 0 = UTF-16 字符串（PIX/DRED 约定）
    g_markers[d3cl].push_back(text);
}
void d3d12ClearMarkers(ICommandList* cl) {
    auto it = g_markers.find(cl->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList));
    if (it != g_markers.end()) it->second.clear();
}

// 渲染图的临时贴图别名（graph_alias.cpp）：NVRHI 没有别名屏障，也没有 DiscardResource，只能在这里拿原生命令列表补。
// 别名屏障的 before 填空：「这块内存之前不管归谁」，图不用记上一个主人是谁
void d3d12AliasingBarriers(ICommandList* cl, ITexture* const* after, uint32_t n) {
    auto* d3dcl = static_cast<ID3D12GraphicsCommandList*>(cl->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList));
    if (!d3dcl) fail("aliasing barrier missing D3D12 command list");
    D3D12_RESOURCE_BARRIER b[16];
    for (uint32_t k = 0; k < n;) {
        uint32_t m = 0;
        for (; m < 16 && k < n; m++, k++) {
            b[m] = {};
            b[m].Type = D3D12_RESOURCE_BARRIER_TYPE_ALIASING;
            b[m].Aliasing.pResourceBefore = nullptr;
            b[m].Aliasing.pResourceAfter = static_cast<ID3D12Resource*>(after[k]->getNativeObject(ObjectTypes::D3D12_Resource));
        }
        d3dcl->ResourceBarrier(m, b);
    }
}

// 换了主人的 RT/DS 第一次用之前必须初始化（D3D12 规定 clear、copy 或 discard 之一）；调用时贴图要处在 RT / DEPTH_WRITE
void d3d12DiscardTexture(ICommandList* cl, ITexture* tex) {
    auto* d3dcl = static_cast<ID3D12GraphicsCommandList*>(cl->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList));
    if (!d3dcl) fail("discard missing D3D12 command list");
    d3dcl->DiscardResource(static_cast<ID3D12Resource*>(tex->getNativeObject(ObjectTypes::D3D12_Resource)), nullptr);
}

// Emits an explicit UAV barrier after RTXMU in-place BLAS updates before TLAS refit reads the updated BLAS.
void d3d12UavBarrier(ICommandList* cl) {
    auto* nativeCl = cl ? static_cast<ID3D12GraphicsCommandList*>(cl->getNativeObject(ObjectTypes::D3D12_GraphicsCommandList)) : nullptr;
    if (!nativeCl) return;
    D3D12_RESOURCE_BARRIER b{};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_UAV;
    b.UAV.pResource = nullptr;
    nativeCl->ResourceBarrier(1, &b);
}
