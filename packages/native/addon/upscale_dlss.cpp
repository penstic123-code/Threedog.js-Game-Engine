// NVIDIA DLSS super resolution and DLSS Ray Reconstruction (denoise + upscale) via Streamline SDK (thirdparty/nvidia/streamline).
#include "common.h"
#include <windows.h>
#include <sl.h>
#include <sl_consts.h>
#include "sl_common.h"
#include <sl_dlss.h>
#include <sl_dlss_d.h>
#include <clocale>
#include <cstring>
#include <chrono>
#include <future>
#include <thread>
using namespace nvrhi;

HMODULE g_slDll = nullptr;
PFun_slInit* g_slInit = nullptr;
PFun_slShutdown* g_slShutdown = nullptr;
PFun_slIsFeatureSupported* g_slIsFeatureSupported = nullptr;
PFun_slSetD3DDevice* g_slSetD3DDevice = nullptr;
PFun_slGetNewFrameToken* g_slGetNewFrameToken = nullptr;
PFun_slSetConstants* g_slSetConstants = nullptr;
PFun_slSetTagForFrame* g_slSetTagForFrame = nullptr;
PFun_slEvaluateFeature* g_slEvaluateFeature = nullptr;
PFun_slFreeResources* g_slFreeResources = nullptr;
PFun_slGetFeatureFunction* g_slGetFeatureFunction = nullptr;
PFun_slUpgradeInterface* g_slUpgradeInterface = nullptr;

// framegen.cpp：本帧共用的 SL 帧令牌（帧生成 / Reflex 关着时为空），以及「本帧常量已经设过」
sl::FrameToken* frameGenToken();

bool g_slInitialized = false;
bool g_slDeviceBound = false;
static bool g_slInitAttempted = false;
static uint32_t g_slInitCalls = 0;
static uint32_t g_slBindCalls = 0;
static bool g_slWantDlss = true;
static bool g_slWantDlssRR = true;
static bool g_slWantFrameGen = true;
std::string g_slInitReason;
// slStart's worker: ready once slInit has returned. Detached (not a std::thread member, not a std::async future): a process that exits
// while slInit still runs must not wait for it or terminate on a joinable thread at static destruction
static std::shared_future<void> g_slInitDone;
// Streamline's own cost in ms (slInit; slSetD3DDevice, where NGX starts each feature) and how long the main thread waited for the worker: -1 = did not run
static double g_slInitMs = -1, g_slBindMs = -1, g_slWaitMs = -1;
static double msSince(std::chrono::steady_clock::time_point t) { return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t).count(); }
static bool g_dlssQueried = false;
static bool g_dlssSupported = false;
static std::string g_dlssReason;
static bool g_dlssrrQueried = false;
static bool g_dlssrrSupported = false;
static std::string g_dlssrrReason;

// Successful evaluations in one host frame share a single presentCommon tick.
// A busy queue keeps its pending tick, with at most two retries during idle frames.
static struct {
    bool pending = false;
    uint32_t attempts = 0;
    uint64_t presents = 0, busy = 0, failures = 0;
} g_headless;

void finishHeadlessDlssFrame() {
    if (!g_headless.pending) return;
    if (hasSwapChain()) { g_headless.pending = false; return; }
    if (!g_headless.attempts) return;
    --g_headless.attempts;
    const auto result = d3d12SlPresentPump(1, true);
    if (result == SlPumpResult::Busy) { ++g_headless.busy; return; }
    g_headless.pending = false;
    if (result == SlPumpResult::Presented) ++g_headless.presents;
    if (result == SlPumpResult::Failed && ++g_headless.failures == 1)
        fprintf(stderr, "[native] dlss: headless Streamline present unavailable\n");
}

std::string slResultReason(sl::Result r) {
    switch (r) {
    case sl::Result::eOk: return "";
    case sl::Result::eErrorNoSupportedAdapterFound: return "no supported NVIDIA RTX adapter";
    case sl::Result::eErrorDriverOutOfDate: return "NVIDIA driver out of date";
    case sl::Result::eErrorOSOutOfDate: return "OS out of date";
    case sl::Result::eErrorOSDisabledHWS: return "hardware-accelerated GPU scheduling disabled";
    case sl::Result::eErrorAdapterNotSupported: return "adapter not supported by Streamline";
    case sl::Result::eErrorFeatureMissing: return "Streamline feature DLL missing";
    default: return "Streamline error code " + std::to_string((int)r);
    }
}

static void slInitNow() {
    g_slInitCalls++;
    auto t0 = std::chrono::steady_clock::now();
    struct Timed { std::chrono::steady_clock::time_point t; ~Timed() { g_slInitMs = msSince(t); } } timed{ t0 };
    auto dllPath = g_dir / L"sl.interposer.dll";
    g_slDll = LoadLibraryW(dllPath.c_str());
    if (!g_slDll) {
        g_slInitReason = "sl.interposer.dll not found next to addon";
        return;
    }

    g_slInit = (PFun_slInit*)GetProcAddress(g_slDll, "slInit");
    g_slShutdown = (PFun_slShutdown*)GetProcAddress(g_slDll, "slShutdown");
    g_slIsFeatureSupported = (PFun_slIsFeatureSupported*)GetProcAddress(g_slDll, "slIsFeatureSupported");
    g_slSetD3DDevice = (PFun_slSetD3DDevice*)GetProcAddress(g_slDll, "slSetD3DDevice");
    g_slGetNewFrameToken = (PFun_slGetNewFrameToken*)GetProcAddress(g_slDll, "slGetNewFrameToken");
    g_slSetConstants = (PFun_slSetConstants*)GetProcAddress(g_slDll, "slSetConstants");
    g_slSetTagForFrame = (PFun_slSetTagForFrame*)GetProcAddress(g_slDll, "slSetTagForFrame");
    g_slEvaluateFeature = (PFun_slEvaluateFeature*)GetProcAddress(g_slDll, "slEvaluateFeature");
    g_slFreeResources = (PFun_slFreeResources*)GetProcAddress(g_slDll, "slFreeResources");
    g_slGetFeatureFunction = (PFun_slGetFeatureFunction*)GetProcAddress(g_slDll, "slGetFeatureFunction");
    g_slUpgradeInterface = (PFun_slUpgradeInterface*)GetProcAddress(g_slDll, "slUpgradeInterface");
    if (!g_slInit || !g_slShutdown || !g_slIsFeatureSupported || !g_slSetD3DDevice ||
        !g_slGetNewFrameToken || !g_slSetConstants || !g_slSetTagForFrame ||
        !g_slEvaluateFeature || !g_slGetFeatureFunction) {
        g_slInitReason = "sl.interposer.dll missing required Streamline exports";
        return;
    }

    std::wstring pluginDir = g_dir.wstring();
    // Node loads addons via \\?\ paths, and Streamline appends "/sl.*.dll"; Windows rejects '/' in \\?\ paths.
    if (pluginDir.rfind(L"\\\\?\\", 0) == 0) pluginDir = pluginDir.substr(4);
    const wchar_t* pluginPaths[] = { pluginDir.c_str() };
    std::vector<sl::Feature> features;
    if (g_slWantDlss) features.push_back(sl::kFeatureDLSS);
    if (g_slWantDlssRR) features.push_back(sl::kFeatureDLSS_RR);
    if (g_slWantFrameGen) {
        features.push_back(sl::kFeatureDLSS_G);
        features.push_back(sl::kFeatureReflex);
        features.push_back(sl::kFeaturePCL);
    }
    if (features.empty()) {
        g_slInitReason = "no Streamline features requested";
        return;
    }

    sl::Preferences pref{};
    pref.showConsole = false;
    bool slDebug = nativeEnvEnabled("THREEDOG_NATIVE_DEBUG");
    pref.logLevel = slDebug ? sl::LogLevel::eVerbose : sl::LogLevel::eOff;
    if (slDebug) {
        pref.logMessageCallback = [](sl::LogType type, const char* msg) {
            fprintf(stderr, "[sl:%d] %s", (int)type, msg);
        };
    }
    pref.pathsToPlugins = pluginPaths;
    pref.numPathsToPlugins = 1;
    pref.featuresToLoad = features.data();
    pref.numFeaturesToLoad = (uint32_t)features.size();
    pref.renderAPI = sl::RenderAPI::eD3D12;
    pref.flags = sl::PreferenceFlags::eDisableCLStateTracking
               | sl::PreferenceFlags::eUseFrameBasedResourceTagging
               | sl::PreferenceFlags::eUseDXGIFactoryProxy;
    pref.applicationId = 231313132; // Streamline sample application ID

    sl::Result res = g_slInit(pref, sl::kSDKVersion);
    if (res != sl::Result::eOk) {
        g_slInitReason = "slInit failed: " + slResultReason(res);
        return;
    }
    g_slInitialized = true;
    g_slFrameGenLoaded = g_slWantFrameGen;
    g_slDlssRRLoaded = g_slWantDlssRR;
}

// Before the worker starts or slInit runs inline: the interposer printf()s "File '%S' ..." with the plugin path while it checks signatures; in the default
// C locale %S stops at the first non-ASCII character (a Chinese user name) and the line repeats garbled on every run, so the CRT converts as UTF-8 always.
// Set on the calling (main) thread: setlocale is process-wide and is not changed under the JS thread's feet
static void slPrepareLocale() { setlocale(LC_CTYPE, ".UTF8"); }

// slInit takes seconds (plugin signature checks, NGX feature requirements) and needs no device: createEngine starts it here on a worker so it runs
// while the game builds its scene and the device comes up; the first SL use waits for it (slInitEarly). A no-op once SL was started or tried.
// Only slInit runs on the worker: Streamline is not thread safe, and every other SL call (slSetD3DDevice, the proxy DXGI factory, queries) is made on
// the main thread after slInitEarly has waited for it
void slStart() {
    if (g_slInitAttempted) return;
    g_slInitAttempted = true;
    slPrepareLocale();
    std::promise<void> done;
    g_slInitDone = done.get_future().share();
    std::thread([done = std::move(done)]() mutable { slInitNow(); done.set_value(); }).detach();
}

// SL is up (or failed with g_slInitReason) when this returns: waits for slStart's worker, or runs slInit here when nothing started it
void slInitEarly() {
    if (g_slInitDone.valid()) {
        auto t = std::chrono::steady_clock::now();
        g_slInitDone.wait();
        g_slInitDone = {};
        g_slWaitMs = msSince(t);
        return;
    }
    if (g_slInitAttempted) return;
    g_slInitAttempted = true;
    slPrepareLocale();
    slInitNow();
}

// Read by the device and swap-chain code: never starts SL, only waits for a slStart in flight so the flag is final
bool slReady() {
    if (g_slInitDone.valid()) slInitEarly();
    return g_slInitialized;
}

Napi::Value SlStart(const Napi::CallbackInfo& i) {
    // Prewarm only before the first device. Explicit queries can still bind lazily.
    if (g_nv) return i.Env().Undefined();
    if (!g_slInitAttempted && i.Length() > 0 && i[0].IsObject()) {
        auto o = i[0].As<Napi::Object>();
        auto optBool = [&](const char* k, bool def) {
            auto v = at(o, k);
            return v.IsBoolean() ? v.As<Napi::Boolean>().Value() : def;
        };
        g_slWantDlss = optBool("dlss", true);
        g_slWantDlssRR = optBool("dlssRR", true);
        g_slWantFrameGen = optBool("frameGen", true);
        if (!g_slWantDlss && !g_slWantDlssRR && !g_slWantFrameGen) return i.Env().Undefined();
    }
    slStart();
    return i.Env().Undefined();
}

// Streamline's start-up cost for the boot report: { initMs, bindMs, waitMs } (-1 = did not run)
Napi::Value SlTiming(const Napi::CallbackInfo& i) {
    slReady();
    auto out = Napi::Object::New(i.Env());
    out.Set("initMs", Napi::Number::New(i.Env(), g_slInitMs));
    out.Set("bindMs", Napi::Number::New(i.Env(), g_slBindMs));
    out.Set("waitMs", Napi::Number::New(i.Env(), g_slWaitMs));
    if (i.Length() && i[0].IsBoolean() && i[0].As<Napi::Boolean>().Value()) {
        out.Set("headlessPresents", Napi::Number::New(i.Env(), double(g_headless.presents)));
        out.Set("headlessBusy", Napi::Number::New(i.Env(), double(g_headless.busy)));
        out.Set("headlessFailures", Napi::Number::New(i.Env(), double(g_headless.failures)));
        out.Set("headlessPending", Napi::Boolean::New(i.Env(), g_headless.pending));
    }
    return out;
}

bool slBindDevice(std::string& reason) {
    if (g_slDeviceBound) return true;
    if (g_isSoftware) { reason = "WARP software adapter"; return false; }
    if (!d3d12HasDevice()) { reason = "D3D12 device not initialized"; return false; }
    slInitEarly();
    if (!g_slInitialized) { reason = g_slInitReason; return false; }
    g_slBindCalls++;
    auto tb = std::chrono::steady_clock::now();
    sl::Result res = g_slSetD3DDevice(d3d12GetNativeDevice());
    g_slBindMs = msSince(tb);
    if (res != sl::Result::eOk) {
        g_slInitReason = "slSetD3DDevice failed: " + slResultReason(res);
        reason = g_slInitReason;
        return false;
    }
    g_slDeviceBound = true;
    return true;
}

// 给 d3d12_ext.cpp 的 DXGI 工厂用：SL 可用时返回它代理的 CreateDXGIFactory2，否则空
void* slDxgiFactoryProc() {
    if (slReady() && !g_isSoftware && g_slDll) return (void*)GetProcAddress(g_slDll, "CreateDXGIFactory2");
    return nullptr;
}

void slUpgradeDxgiFactory(void** ppFactory) {
    if (slReady() && !g_isSoftware && g_slUpgradeInterface) g_slUpgradeInterface(ppFactory);
}

// One probe per Streamline feature; result cached in the (queried, supported, reason) triple passed in.
static bool queryFeature(sl::Feature feature, bool& queried, bool& supported, std::string& cachedReason, std::string& reason) {
    if (queried) { reason = cachedReason; return supported; }
    queried = true;
    supported = false;
    if (g_isSoftware) {
        cachedReason = "WARP software adapter does not support DLSS";
    } else if (slBindDevice(cachedReason)) {
        sl::AdapterInfo adapterInfo{};
        adapterInfo.deviceLUID = (uint8_t*)&g_adapterLuid;
        adapterInfo.deviceLUIDSizeInBytes = sizeof(LUID);
        sl::Result res = g_slIsFeatureSupported(feature, adapterInfo);
        if (res == sl::Result::eOk) { supported = true; cachedReason.clear(); }
        else cachedReason = slResultReason(res);
    }
    reason = cachedReason;
    return supported;
}

bool queryDlss(std::string& reason) { return queryFeature(sl::kFeatureDLSS, g_dlssQueried, g_dlssSupported, g_dlssReason, reason); }
bool queryDlssRR(std::string& reason) {
    if (slReady() && !g_slDlssRRLoaded) {
        g_dlssrrQueried = true;
        g_dlssrrSupported = false;
        g_dlssrrReason = "DLSS Ray Reconstruction requires starting with quality.rt: true (restart/recreate device)";
        reason = g_dlssrrReason;
        return false;
    }
    return queryFeature(sl::kFeatureDLSS_RR, g_dlssrrQueried, g_dlssrrSupported, g_dlssrrReason, reason);
}
uint32_t slInitCallCount() { return g_slInitCalls; }
uint32_t slBindCallCount() { return g_slBindCalls; }
bool dlssQueried() { return g_dlssQueried; }
bool dlssSupportedCached() { return g_dlssSupported; }
bool dlssRRQueried() { return g_dlssrrQueried; }
bool dlssRRSupportedCached() { return g_dlssrrSupported; }
std::string dlssReasonCached() { return g_dlssReason; }
std::string dlssRRReasonCached() { return g_dlssrrReason; }

// One Streamline viewport per (owner, render size). SL rebuilds the DLSS / DLSS-RR feature whenever the render extent of a viewport
// changes (measured: 80-470 ms inside slEvaluateFeature, the whole tier-switch hitch), even with the mode fixed. So each
// render size of the quality ladder keeps its own viewport and feature: switching presets only picks another viewport.
// A viewport is built for one display size; when an owner's display size changes only that owner's viewports are freed (a new output size needs new
// features anyway), other owners' open nodes are not touched. The handle is the slot index + 1 and is stable while the slot is used; a freed slot
// (owner released, display size changed) is reused by the next viewport, so the table does not grow with every rebuild.
// owner：调用方（UpscaleNode）的 id。两个同尺寸的超分节点（同进程两条管线）各有自己的历史，不共用一个视口
struct DlssViewport { uint32_t rw, rh, dw, dh; bool rr; uint32_t owner; bool used; };
static std::vector<DlssViewport> g_dlssVps;

// Free every used viewport the predicate picks. SL frees immediately: the GPU must be done with every feature first (one flush for the whole batch).
// reclaim = false only at shutdown: slShutdown collects everything itself.
template <class Pred> static void freeDlssViewportsWhere(Pred pred, bool reclaim = true) {
    bool any = false;
    for (auto& v : g_dlssVps) if (v.used && pred(v)) { any = true; break; }
    if (!any) return;
    if (g_nv) flushAndWait();
    for (uint32_t k = 0; k < g_dlssVps.size(); k++) {
        auto& v = g_dlssVps[k];
        if (!v.used || !pred(v)) continue;
        if (g_slFreeResources) g_slFreeResources(v.rr ? sl::kFeatureDLSS_RR : sl::kFeatureDLSS, sl::ViewportHandle{ k + 1 });
        v.used = false;
    }
    while (!g_dlssVps.empty() && !g_dlssVps.back().used) g_dlssVps.pop_back();
    // SL 只把这些资源排进延迟释放表，回收在它的 Present 钩子里（d3d12_ext.cpp d3d12SlPresentPump 的注释）。kSlReclaimPresents 次 Present 走过 SL 的帧延迟；
    // 无头时由这里替它 Present，窗口模式下下一帧的 Present 自然做
    constexpr uint32_t kSlReclaimPresents = 8;
    if (reclaim) {
        const auto result = d3d12SlPresentPump(kSlReclaimPresents);
        if (result == SlPumpResult::Presented || result == SlPumpResult::Windowed) g_headless.pending = false;
        else fprintf(stderr, "[native] dlss: freed feature memory stays until shutdown (no Streamline present could run its garbage collection)\n");
    }
}

uint32_t dlssViewportCount() {
    uint32_t n = 0;
    for (const auto& v : g_dlssVps) n += v.used;
    return n;
}

void releaseDlssOwner(uint32_t owner) {
    freeDlssViewportsWhere([&](const DlssViewport& v) { return v.owner == owner; });
}

void shutdownDlss() {
    if (slReady() && g_slShutdown) {
        freeDlssViewportsWhere([](const DlssViewport&) { return true; }, false);
        d3d12DestroySlPresentPump();   // SL tracks the proxy swap chain: gone before slShutdown
        g_slShutdown();
    }
    g_dlssVps.clear();
    g_headless = {}; // slShutdown collected the final frame, including any pending tick.
    g_slInitialized = false;
    g_slFrameGenLoaded = g_slDlssRRLoaded = false;
    g_slInitMs = g_slBindMs = g_slWaitMs = -1;
    g_slDeviceBound = false;
    g_slInitAttempted = false;
    g_slWantDlss = true;
    g_slWantDlssRR = true;
    g_slWantFrameGen = true;
    g_slInitReason.clear();
    g_dlssQueried = false;
    g_dlssSupported = false;
    g_dlssReason.clear();
    g_dlssrrQueried = false;
    g_dlssrrSupported = false;
    g_dlssrrReason.clear();
    if (g_slDll) { FreeLibrary(g_slDll); g_slDll = nullptr; }
}

// DLSS-SR when the options object has no "albedo"; DLSS Ray Reconstruction when it carries the guide buffers
// (albedo, specularAlbedo, normalRoughness, worldToCameraView, cameraViewToWorld).
// "exposure" (DLSS-SR only): a 1x1 texture whose first channel is the engine's exposure, tagged as kBufferTypeExposure; DLSS's own auto exposure is off.
//   What DLSS wants there (NGX "DLSS Programming Guide" 310.6, section 3.9 Exposure Parameter, doc/DLSS_Programming_Guide_Release.pdf in github.com/NVIDIA/DLSS):
//   the linear multiplier that, applied to the input colour, brings middle grey to the expected level: the same value the renderer's tone mapper gets. That is
//   exactly the engine's exposure (key / log-average luminance, engine/render/exposureCore.js), which the picture is multiplied by after the upscaler. Only the
//   first channel is read, so the engine's RGBA32F target works as is. Why the engine's and not DLSS's own: one meter for the frame, so DLSS's history weights
//   follow the same adaptation the screen shows (section 3.9 lists exposure lag, ghosting and banding as the symptoms of a value that does not match).
//   Pre-exposure (section 3.9.2) is a factor already multiplied into the input colour; the input here is raw scene light, so it stays 1.
//   Streamline (docs/ProgrammingGuideDLSS.md sections 4.0 and 5.0): DLSS falls back to its auto exposure when no exposure resource is tagged or useAutoExposure is set.
//   DLSS-RR takes no exposure at all ("DLSS-RR Integration Guide", section 3.7: exposure and auto exposure are not supported), so RR denoises raw radiance and the
//   engine's exposure is applied after it, as with no upscaler.
// "warm": other render sizes ([[w, h], ...]) whose features are built now from this frame's inputs (reset, output overwritten by
// the real evaluation recorded after them), so a later preset switch finds its feature ready. Sizes larger than the inputs are skipped.
void recordUpscaleDlss(const Napi::Object& o) {
    const bool rr = at(o, "albedo").IsNumber();
    std::string reason;
    if (rr ? !queryDlssRR(reason) : !queryDlss(reason)) {
        fail(std::string(rr ? "dlss-rr unsupported" : "dlss-unsupported") + ": adapter \"" + g_adapterName + "\" (" + reason + ")");
    }
    const sl::Feature feature = rr ? sl::kFeatureDLSS_RR : sl::kFeatureDLSS;

    auto* colorTex = get<ITexture>((uint32_t)num(at(o, "color")));
    auto* depthTex = get<ITexture>((uint32_t)num(at(o, "depth")));
    auto* velTex = get<ITexture>((uint32_t)num(at(o, "velocity")));
    auto* outTex = get<ITexture>((uint32_t)num(at(o, "output")));
    uint32_t rw = (uint32_t)num(at(o, "renderWidth"));
    uint32_t rh = (uint32_t)num(at(o, "renderHeight"));
    uint32_t dw = (uint32_t)num(at(o, "displayWidth"));
    uint32_t dh = (uint32_t)num(at(o, "displayHeight"));
    uint32_t owner = (uint32_t)num(at(o, "owner"));

    freeDlssViewportsWhere([&](const DlssViewport& v) { return v.owner == owner && (v.dw != dw || v.dh != dh); });
    // 每个（调用方, 渲染尺寸）一个 DLSS 视口，从 1 开始编号：视口 0 留给帧生成（framegen.cpp 的 frameGenSetTags 是它常量的唯一来源）。isNew = 这个尺寸刚建，没有历史
    struct Vp { sl::ViewportHandle handle; bool isNew; };
    auto viewportOf = [&](uint32_t w, uint32_t h) {
        for (uint32_t k = 0; k < g_dlssVps.size(); k++) { auto& v = g_dlssVps[k]; if (v.used && v.rw == w && v.rh == h && v.rr == rr && v.owner == owner) return Vp{ sl::ViewportHandle{ k + 1 }, false }; }
        DlssViewport nv{ w, h, dw, dh, rr, owner, true };
        for (uint32_t k = 0; k < g_dlssVps.size(); k++) if (!g_dlssVps[k].used) { g_dlssVps[k] = nv; return Vp{ sl::ViewportHandle{ k + 1 }, true }; }
        g_dlssVps.push_back(nv);
        return Vp{ sl::ViewportHandle{ (uint32_t)g_dlssVps.size() }, true };
    };

    // Streamline outlives individual renderers on a shared device. Use its own clock
    // at both acquisition sites. A recreated renderer starts frame numbers over.
    // Frame generation / Reflex already acquired this frame's token when active.
    sl::FrameToken* frameToken = frameGenToken();
    sl::Result res = sl::Result::eOk;
    if (!frameToken) {
        res = g_slGetNewFrameToken(frameToken, nullptr);
        if (res != sl::Result::eOk) fail("dlss-frame-token-failed: " + slResultReason(res));
        if (!frameToken) fail("dlss-frame-token-failed: missing Streamline frame token");
    }

    sl::Constants consts = readSlConstants(o);

    void* fnPtr = nullptr;
    res = g_slGetFeatureFunction(feature, rr ? "slDLSSDSetOptions" : "slDLSSSetOptions", fnPtr);
    if (res != sl::Result::eOk || !fnPtr) fail("dlss-get-function-failed: " + slResultReason(res));
    // Super resolution uses MaxQuality, full-resolution raster uses DLAA. MaxQuality's dynamic range reaches down to half the display size (renderWidthMin), which
    // covers the whole ladder (ratios 1.5 .. 2.0); the render size itself comes from the tagged extents
    auto setOptions = [&](sl::ViewportHandle vp, bool nativeSize) {
        sl::Result r;
        if (rr) {
            sl::DLSSDOptions opts{};
            opts.mode = sl::DLSSMode::eMaxQuality;
            opts.outputWidth = dw;
            opts.outputHeight = dh;
            opts.colorBuffersHDR = sl::Boolean::eTrue;
            opts.preExposure = 1.0f;
            opts.normalRoughnessMode = sl::DLSSDNormalRoughnessMode::ePacked; // roughness lives in the w channel of the normal guide
            opts.worldToCameraView = readMat4(o, "worldToCameraView");
            opts.cameraViewToWorld = readMat4(o, "cameraViewToWorld");
            r = ((PFun_slDLSSDSetOptions*)fnPtr)(vp, opts);
        } else {
            sl::DLSSOptions opts{};
            opts.mode = nativeSize ? sl::DLSSMode::eDLAA : sl::DLSSMode::eMaxQuality;
            opts.outputWidth = dw;
            opts.outputHeight = dh;
            opts.colorBuffersHDR = sl::Boolean::eTrue;
            opts.useAutoExposure = sl::Boolean::eFalse;   // the tagged exposure texture is used (see the comment above UpscaleDlss)
            opts.preExposure = 1.0f;
            // MaxQuality uses qualityPreset. Pinned to K (the transformer model, today's default for Quality): the exposure input is honoured by presets J and K
            // only (guide section 3.9; preset L always meters on its own), so an over-the-air default change must not silently drop it
            opts.qualityPreset = sl::DLSSPreset::ePresetK;
            r = ((PFun_slDLSSSetOptions*)fnPtr)(vp, opts);
        }
        if (r != sl::Result::eOk) fail("dlss-set-options-failed: " + slResultReason(r));
    };

    ITexture* expTex = rr ? nullptr : get<ITexture>((uint32_t)num(at(o, "exposure")));
    ITexture* guideTex[3] = { nullptr, nullptr, nullptr };
    if (rr) {
        guideTex[0] = get<ITexture>((uint32_t)num(at(o, "albedo")));
        guideTex[1] = get<ITexture>((uint32_t)num(at(o, "specularAlbedo")));
        guideTex[2] = get<ITexture>((uint32_t)num(at(o, "normalRoughness")));
    }

    // 图里的一个原生节点：读写在这里登记，SL 的打标签和求值在回放时拿当时的原生命令列表执行
    auto record = [&](Vp v, uint32_t w, uint32_t h, bool warm) {
        sl::ViewportHandle viewport = v.handle;
        sl::Constants c = consts;
        if (v.isNew) c.reset = sl::Boolean::eTrue;
        sl::Result r = g_slSetConstants(c, *frameToken, viewport);
        if (r != sl::Result::eOk) fail("dlss-set-constants-failed: " + slResultReason(r));
        setOptions(viewport, w == dw && h == dh);
        RgScope node(std::string(rr ? "dlss-rr" : "dlss") + (warm ? " warm" : ""), "native");
        for (const char* k : { "color", "depth", "velocity", "albedo", "specularAlbedo", "normalRoughness" }) if (at(o, k).IsNumber()) rgRead((uint32_t)num(at(o, k)));
        if (expTex) rgRead((uint32_t)num(at(o, "exposure")));
        uint32_t outId = (uint32_t)num(at(o, "output"));
        rgWrite(outId);
        touchIndirectParent(outId);
        // SL 要的状态：输入 SRV、输出 UAV。图在求值前成批放好；SL 用完按传给它的状态还回来，所以之后不用当成未知
        for (auto* t : { colorTex, depthTex, velTex }) rgUseTex(0, t, AllSubresources, ResourceStates::ShaderResource);
        for (auto* t : guideTex) if (t) rgUseTex(0, t, AllSubresources, ResourceStates::ShaderResource);
        if (expTex) rgUseTex(0, expTex, AllSubresources, ResourceStates::ShaderResource);
        rgUseTex(0, outTex, AllSubresources, ResourceStates::UnorderedAccess);
        rgFn([=] {
            void* cmdList = d3d12GetNativeCommandList(g_cl.Get());
            if (!cmdList) fail("upscaleDlss missing D3D12 command list");

            const uint32_t srvState = d3d12ResourceStateSrv();
            sl::Resource rColor{ sl::ResourceType::eTex2d, d3d12GetNativeResource(colorTex), nullptr, nullptr, srvState };
            sl::Resource rDepth{ sl::ResourceType::eTex2d, d3d12GetNativeResource(depthTex), nullptr, nullptr, srvState };
            sl::Resource rMvec{  sl::ResourceType::eTex2d, d3d12GetNativeResource(velTex),   nullptr, nullptr, srvState };
            sl::Resource rOut{   sl::ResourceType::eTex2d, d3d12GetNativeResource(outTex),   nullptr, nullptr, d3d12ResourceStateUav() };

            sl::Extent renderExt{ 0, 0, w, h };
            sl::Extent displayExt{ 0, 0, dw, dh };
            sl::Resource rGuide[3] = {};
            for (int k = 0; k < 3; k++) if (guideTex[k]) rGuide[k] = { sl::ResourceType::eTex2d, d3d12GetNativeResource(guideTex[k]), nullptr, nullptr, srvState };
            sl::Extent oneExt{ 0, 0, 1, 1 };
            sl::Resource rExp{};
            if (expTex) rExp = { sl::ResourceType::eTex2d, d3d12GetNativeResource(expTex), nullptr, nullptr, srvState };
            sl::ResourceTag tags[8] = {
                { &rColor, sl::kBufferTypeScalingInputColor,  sl::ResourceLifecycle::eValidUntilEvaluate, &renderExt },
                { &rOut,   sl::kBufferTypeScalingOutputColor, sl::ResourceLifecycle::eValidUntilEvaluate, &displayExt },
                { &rDepth, sl::kBufferTypeDepth,              sl::ResourceLifecycle::eValidUntilEvaluate, &renderExt },
                { &rMvec,  sl::kBufferTypeMotionVectors,      sl::ResourceLifecycle::eValidUntilEvaluate, &renderExt },
            };
            uint32_t tagCount = 4;
            if (expTex) tags[tagCount++] = { &rExp, sl::kBufferTypeExposure, sl::ResourceLifecycle::eValidUntilEvaluate, &oneExt };
            if (rr) {
                tags[tagCount++] = { &rGuide[0], sl::kBufferTypeAlbedo,         sl::ResourceLifecycle::eValidUntilEvaluate, &renderExt };
                tags[tagCount++] = { &rGuide[1], sl::kBufferTypeSpecularAlbedo, sl::ResourceLifecycle::eValidUntilEvaluate, &renderExt };
                tags[tagCount++] = { &rGuide[2], sl::kBufferTypeNormalRoughness, sl::ResourceLifecycle::eValidUntilEvaluate, &renderExt };
            }
            sl::ViewportHandle vp = viewport;
            sl::Result r = g_slSetTagForFrame(*frameToken, vp, tags, tagCount, cmdList);
            if (r != sl::Result::eOk) {
                g_cl->clearState();
                fail("dlss-set-tag-failed: " + slResultReason(r));
            }

            const sl::BaseStructure* evalInputs[] = { &vp };
            r = g_slEvaluateFeature(feature, *frameToken, evalInputs, 1, cmdList);
            g_cl->clearState();
            if (r != sl::Result::eOk) {
                fail("dlss-evaluate-failed: " + slResultReason(r));
            }
            if (!hasSwapChain()) {
                g_headless.pending = true;
                g_headless.attempts = 3;
            }
        });
    };

    Napi::Value warm = at(o, "warm");
    if (warm.IsArray()) {
        auto list = warm.As<Napi::Array>();
        for (uint32_t k = 0; k < list.Length(); k++) {
            auto wh = list.Get(k).As<Napi::Array>();
            uint32_t w = (uint32_t)wh.Get(0u).As<Napi::Number>().Uint32Value(), h = (uint32_t)wh.Get(1u).As<Napi::Number>().Uint32Value();
            if (w > colorTex->getDesc().width || h > colorTex->getDesc().height) continue;
            Vp v = viewportOf(w, h);
            if (v.isNew) record(v, w, h, true);
        }
    }
    record(viewportOf(rw, rh), rw, rh, false);
    return;
}

Napi::Value UpscaleDlss(const Napi::CallbackInfo& i) {
    recordUpscaleDlss(i[0].As<Napi::Object>());
    return i.Env().Undefined();
}

// 超分节点 dispose 时调用：放掉这个 owner 在 DLSS（视口和特性）和 FSR3（上下文）里的全部资源
Napi::Value ReleaseUpscaleOwner(const Napi::CallbackInfo& i) {
    uint32_t owner = (uint32_t)i[0].As<Napi::Number>().Uint32Value();
    releaseDlssOwner(owner);
    releaseFsr3Owner(owner);
    return i.Env().Undefined();
}
