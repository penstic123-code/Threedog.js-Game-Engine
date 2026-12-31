// NVIDIA DLSS Frame Generation (sl.dlss_g) + Reflex (sl.reflex) + PCL (sl.pcl) via Streamline SDK.
#include "common.h"
#include <windows.h>
#include <sl.h>
#include <sl_consts.h>
#include "sl_common.h"
#include <sl_dlss_g.h>
#include <sl_reflex.h>
#include <sl_pcl.h>
#include <string>
using namespace nvrhi;

// Shared Streamline core symbols defined in upscale_dlss.cpp
extern PFun_slIsFeatureSupported* g_slIsFeatureSupported;
extern PFun_slGetNewFrameToken* g_slGetNewFrameToken;
extern PFun_slSetConstants* g_slSetConstants;
extern PFun_slSetTagForFrame* g_slSetTagForFrame;
extern PFun_slFreeResources* g_slFreeResources;
extern PFun_slGetFeatureFunction* g_slGetFeatureFunction;
extern bool g_slInitialized;
extern bool g_slDeviceBound;
extern std::string g_slInitReason;
std::string slResultReason(sl::Result r);

static PFun_slDLSSGSetOptions* g_slDLSSGSetOptions = nullptr;
static PFun_slDLSSGGetState* g_slDLSSGGetState = nullptr;
static PFun_slReflexSetOptions* g_slReflexSetOptions = nullptr;
static PFun_slReflexGetState* g_slReflexGetState = nullptr;
static PFun_slReflexSleep* g_slReflexSleep = nullptr;
static PFun_slPCLSetMarker* g_slPCLSetMarker = nullptr;

static bool g_fgQueried = false;
static bool g_fgSupported = false;
static std::string g_fgReason;
static bool g_fgEnabled = false;
static uint32_t g_fgFrames = 1;       // 1 = off, 2 = 2x, 3 = 3x, 4 = 4x ...
static uint32_t g_fgMaxFrames = 1;
static bool g_reflexEnabled = false;
static bool g_reflexAvailable = false;
static sl::FrameToken* g_fgToken = nullptr;
static uint64_t g_totalPresented = 0;
static uint32_t g_lastPresentedDelta = 0;
static sl::DLSSGStatus g_lastStatus = sl::DLSSGStatus::eOk;
static double g_lastVramMB = 0;
static bool g_hasPresentSample = false;

static void clearPresentSample() {
    g_lastPresentedDelta = 0;
    g_lastStatus = sl::DLSSGStatus::eOk;
    g_lastVramMB = 0;
    g_hasPresentSample = false;
}

bool frameGenActive() { return g_fgEnabled; }

// 一帧只有一个 SL 帧令牌：帧生成 / Reflex 开着时由 frameGenBeginFrame 拿，同一帧的 DLSS 也用它（DLSS-G 要求同一帧的功能共用令牌）。
// 帧常量 JS 每帧算一次（slCamera.js）：视口 0 的只在 frameGenSetTags 设，DLSS 的视口从 1 开始（upscale_dlss.cpp）各设各的
sl::FrameToken* frameGenToken() { return (g_fgEnabled || g_reflexEnabled) ? g_fgToken : nullptr; }

static std::string dlssgStatusStr(sl::DLSSGStatus st) {
    if (st == sl::DLSSGStatus::eOk) return "ok";
    std::string out;
    auto add = [&](const char* s) { if (!out.empty()) out += "|"; out += s; };
    if (st & sl::DLSSGStatus::eFailResolutionTooLow) add("resolution-too-low");
    if (st & sl::DLSSGStatus::eFailReflexNotDetectedAtRuntime) add("reflex-not-detected");
    if (st & sl::DLSSGStatus::eFailHDRFormatNotSupported) add("hdr-format-unsupported");
    if (st & sl::DLSSGStatus::eFailCommonConstantsInvalid) add("common-constants-invalid");
    if (st & sl::DLSSGStatus::eFailGetCurrentBackBufferIndexNotCalled) add("missing-get-current-backbuffer-index");
    return out.empty() ? ("status-" + std::to_string((uint32_t)st)) : out;
}

static void loadFeatureFns() {
    if (!g_slGetFeatureFunction || !g_slDeviceBound) return;
    void* fn = nullptr;
    if (!g_slDLSSGSetOptions && g_slGetFeatureFunction(sl::kFeatureDLSS_G, "slDLSSGSetOptions", fn) == sl::Result::eOk) g_slDLSSGSetOptions = (PFun_slDLSSGSetOptions*)fn;
    if (!g_slDLSSGGetState && g_slGetFeatureFunction(sl::kFeatureDLSS_G, "slDLSSGGetState", fn) == sl::Result::eOk) g_slDLSSGGetState = (PFun_slDLSSGGetState*)fn;
    if (!g_slReflexSetOptions && g_slGetFeatureFunction(sl::kFeatureReflex, "slReflexSetOptions", fn) == sl::Result::eOk) g_slReflexSetOptions = (PFun_slReflexSetOptions*)fn;
    if (!g_slReflexGetState && g_slGetFeatureFunction(sl::kFeatureReflex, "slReflexGetState", fn) == sl::Result::eOk) g_slReflexGetState = (PFun_slReflexGetState*)fn;
    if (!g_slReflexSleep && g_slGetFeatureFunction(sl::kFeatureReflex, "slReflexSleep", fn) == sl::Result::eOk) g_slReflexSleep = (PFun_slReflexSleep*)fn;
    if (!g_slPCLSetMarker && g_slGetFeatureFunction(sl::kFeaturePCL, "slPCLSetMarker", fn) == sl::Result::eOk) g_slPCLSetMarker = (PFun_slPCLSetMarker*)fn;
}

// An unavailable host cannot be fixed by restarting it with another vendor flag.
static const char* unsupportedHost() {
    if (!hasSwapChain()) return "headless mode has no swapchain";
    if (g_isSoftware) return "WARP software adapter does not support DLSS Frame Generation";
    return nullptr;
}

static bool frameGenNeedsRestart() {
    return !unsupportedHost() && (!g_slProxyRequested || !g_slFrameGenLoaded);
}

static bool querySupport(std::string& reason) {
    if (const char* why = unsupportedHost()) {
        reason = why;
        return false;
    }
    if (g_fgQueried) {
        reason = g_fgReason;
        return g_fgSupported;
    }
    g_fgQueried = true;
    g_fgSupported = false;

    if (!slBindDevice(g_fgReason)) {
        reason = g_fgReason;
        return false;
    }

    sl::AdapterInfo adapterInfo{};
    adapterInfo.deviceLUID = (uint8_t*)&g_adapterLuid;
    adapterInfo.deviceLUIDSizeInBytes = sizeof(LUID);
    sl::Result res = g_slIsFeatureSupported(sl::kFeatureDLSS_G, adapterInfo);
    if (res != sl::Result::eOk) {
        g_fgReason = slResultReason(res);
        reason = g_fgReason;
        return false;
    }

    loadFeatureFns();
    if (!g_slDLSSGSetOptions || !g_slDLSSGGetState) {
        g_fgReason = "sl.dlss_g.dll / nvngx_dlssg.dll functions unavailable";
        reason = g_fgReason;
        return false;
    }

    if (g_slReflexGetState) {
        sl::ReflexState rState{};
        if (g_slReflexGetState(rState) == sl::Result::eOk) {
            g_reflexAvailable = rState.lowLatencyAvailable;
        }
    }

    sl::ViewportHandle vp{ 0 };
    sl::DLSSGState state{};
    if (g_slDLSSGGetState(vp, state, nullptr) == sl::Result::eOk) {
        g_fgMaxFrames = 1 + (state.numFramesToGenerateMax > 0 ? state.numFramesToGenerateMax : 1);
    } else {
        g_fgMaxFrames = 2;
    }

    g_fgSupported = true;
    g_fgReason.clear();
    reason.clear();
    return true;
}

static void applyReflex(bool on, bool boost) {
    loadFeatureFns();
    if (!g_slReflexSetOptions) {
        if (on) fail("framegen-unsupported: " + g_adapterName + " (sl.reflex.dll unavailable)");
        return;
    }
    sl::ReflexOptions opts{};
    opts.mode = on ? (boost ? sl::ReflexMode::eLowLatencyWithBoost : sl::ReflexMode::eLowLatency) : sl::ReflexMode::eOff;
    opts.frameLimitUs = 0;
    opts.useMarkersToOptimize = false;
    sl::Result res = g_slReflexSetOptions(opts);
    if (res != sl::Result::eOk) {
        fail("framegen-reflex-failed: " + slResultReason(res));
    }
    g_reflexEnabled = on;
}

void frameGenMarkPresentStart() {
    if (g_fgToken && g_slPCLSetMarker && (g_fgEnabled || g_reflexEnabled)) {
        g_slPCLSetMarker(sl::PCLMarker::ePresentStart, *g_fgToken);
    }
}

void frameGenMarkPresentEnd() {
    if (g_fgToken && g_slPCLSetMarker && (g_fgEnabled || g_reflexEnabled)) {
        g_slPCLSetMarker(sl::PCLMarker::ePresentEnd, *g_fgToken);
    }
    if (g_fgEnabled && g_slDLSSGGetState) {
        sl::ViewportHandle vp{ 0 };
        sl::DLSSGState state{};
        if (g_slDLSSGGetState(vp, state, nullptr) == sl::Result::eOk) {
            g_totalPresented += state.numFramesActuallyPresented;
            g_lastPresentedDelta = state.numFramesActuallyPresented;
            g_lastStatus = state.status;
            g_lastVramMB = (double)state.estimatedVRAMUsageInBytes / (1024.0 * 1024.0);
            g_hasPresentSample = true;
            if (state.numFramesToGenerateMax > 0) {
                g_fgMaxFrames = 1 + state.numFramesToGenerateMax;
            }
        }
    }
}

void shutdownFrameGen() {
    if (g_slDeviceBound && g_slInitialized) {   // bound first: bound means slInit's worker was waited for
        if (g_nv) flushAndWait();
        if (g_fgEnabled && g_slDLSSGSetOptions) {
            sl::ViewportHandle vp{ 0 };
            sl::DLSSGOptions opts{};
            opts.mode = sl::DLSSGMode::eOff;
            g_slDLSSGSetOptions(vp, opts);
        }
        if (g_fgSupported && g_slFreeResources) {
            sl::ViewportHandle vp{ 0 };
            g_slFreeResources(sl::kFeatureDLSS_G, vp);
        }
        if (g_reflexEnabled && g_slReflexSetOptions) {
            sl::ReflexOptions opts{};
            opts.mode = sl::ReflexMode::eOff;
            g_slReflexSetOptions(opts);
        }
    }
    g_fgEnabled = false;
    g_fgFrames = 1;
    g_fgMaxFrames = 1;
    g_reflexEnabled = false;
    g_reflexAvailable = false;
    g_fgQueried = false;
    g_fgSupported = false;
    g_fgReason.clear();
    g_fgToken = nullptr;
    g_totalPresented = 0;
    clearPresentSample();
    g_slDLSSGSetOptions = nullptr;
    g_slDLSSGGetState = nullptr;
    g_slReflexSetOptions = nullptr;
    g_slReflexGetState = nullptr;
    g_slReflexSleep = nullptr;
    g_slPCLSetMarker = nullptr;
}

static Napi::Value QueryFrameGen(const Napi::CallbackInfo& i) {
    auto env = i.Env();
    bool probe = i.Length() > 0 && i[0].IsBoolean() && i[0].As<Napi::Boolean>().Value();
    std::string reason;
    bool hasSc = hasSwapChain();
    const bool requiresRestart = frameGenNeedsRestart();
    auto out = Napi::Object::New(env);

    // Read-only snapshot mode: never bind or initialize Streamline unless probe=true or already queried.
    if (!probe && !g_fgQueried) {
        const char* unavailable = unsupportedHost();
        if (unavailable) reason = unavailable;
        else if (requiresRestart) reason = "Streamline proxy swapchain or DLSS-G not initialized; restart with frameGen: true";
        else reason = "not probed";
        out.Set("supported", unavailable ? Napi::Value(Napi::Boolean::New(env, false)) : Napi::Value(Napi::String::New(env, "unknown")));
        out.Set("probed", Napi::Boolean::New(env, false));
        out.Set("requiresRestart", Napi::Boolean::New(env, requiresRestart));
        out.Set("reason", Napi::String::New(env, reason));
        out.Set("adapter", Napi::String::New(env, g_adapterName));
        out.Set("hasSwapChain", Napi::Boolean::New(env, hasSc));
        out.Set("enabled", Napi::Boolean::New(env, g_fgEnabled));
        out.Set("frames", Napi::Number::New(env, g_fgFrames));
        out.Set("maxFrames", Napi::Number::New(env, 1));
        out.Set("reflex", Napi::Boolean::New(env, g_reflexEnabled));
        out.Set("reflexAvailable", Napi::Boolean::New(env, g_reflexAvailable));
        out.Set("status", Napi::String::New(env, unavailable ? "unsupported" : "unprobed"));
        out.Set("statusCode", Napi::Number::New(env, 0));
        out.Set("presentedFrames", Napi::Number::New(env, (double)g_totalPresented));
        out.Set("lastPresentedDelta", Napi::Number::New(env, g_lastPresentedDelta));
        out.Set("vramMB", Napi::Number::New(env, g_lastVramMB));
        return out;
    }

    bool sup = querySupport(reason);
    out.Set("supported", Napi::Boolean::New(env, sup));
    out.Set("probed", Napi::Boolean::New(env, true));
    out.Set("requiresRestart", Napi::Boolean::New(env, requiresRestart));
    out.Set("reason", Napi::String::New(env, reason));
    out.Set("adapter", Napi::String::New(env, g_adapterName));
    out.Set("hasSwapChain", Napi::Boolean::New(env, hasSc));
    out.Set("enabled", Napi::Boolean::New(env, g_fgEnabled));
    out.Set("frames", Napi::Number::New(env, g_fgFrames));
    out.Set("maxFrames", Napi::Number::New(env, sup ? g_fgMaxFrames : 1));
    out.Set("reflex", Napi::Boolean::New(env, g_reflexEnabled));
    out.Set("reflexAvailable", Napi::Boolean::New(env, g_reflexAvailable));

    std::string status = sup ? "idle" : "unsupported";
    uint32_t statusCode = 0;
    uint32_t lastDelta = g_lastPresentedDelta;
    double vramMB = g_lastVramMB;
    if (sup && g_hasPresentSample) {
        statusCode = (uint32_t)g_lastStatus;
        status = dlssgStatusStr(g_lastStatus);
    } else if (sup && g_fgEnabled && g_slDLSSGGetState) {
        sl::ViewportHandle vp{ 0 };
        sl::DLSSGState state{};
        if (g_slDLSSGGetState(vp, state, nullptr) == sl::Result::eOk) {
            lastDelta = state.numFramesActuallyPresented;
            statusCode = (uint32_t)state.status;
            status = dlssgStatusStr(state.status);
            vramMB = (double)state.estimatedVRAMUsageInBytes / (1024.0 * 1024.0);
            if (state.numFramesToGenerateMax > 0) {
                g_fgMaxFrames = 1 + state.numFramesToGenerateMax;
                out.Set("maxFrames", Napi::Number::New(i.Env(), g_fgMaxFrames));
            }
        }
    }
    out.Set("status", Napi::String::New(i.Env(), status));
    out.Set("statusCode", Napi::Number::New(i.Env(), statusCode));
    out.Set("presentedFrames", Napi::Number::New(i.Env(), (double)g_totalPresented));
    out.Set("lastPresentedDelta", Napi::Number::New(i.Env(), lastDelta));
    out.Set("vramMB", Napi::Number::New(i.Env(), vramMB));
    return out;
}

static Napi::Value SetFrameGen(const Napi::CallbackInfo& i) {
    auto o = i[0].As<Napi::Object>();
    bool enable = at(o, "enabled").As<Napi::Boolean>().Value();
    if (!enable) {
        if (g_fgEnabled && g_slDLSSGSetOptions) {
            if (g_nv) flushAndWait();
            sl::ViewportHandle vp{ 0 };
            sl::DLSSGOptions opts{};
            opts.mode = sl::DLSSGMode::eOff;
            const auto result = g_slDLSSGSetOptions(vp, opts);
            if (result != sl::Result::eOk) fail("framegen-unsupported: disable failed: " + slResultReason(result));
        }
        clearPresentSample();
        g_fgEnabled = false;
        g_fgFrames = 1;
        return QueryFrameGen(i);
    }

    if (frameGenNeedsRestart()) {
        fail("framegen-requires-restart: frameGen requires creating the engine with { frameGen: true } (restart/recreate device to install DXGI proxy swapchain and load DLSS-G)");
    }

    std::string reason;
    if (!querySupport(reason)) {
        fail("framegen-unsupported: " + g_adapterName + " (" + reason + ")");
    }

    uint32_t frames = at(o, "frames").IsNumber() ? (uint32_t)num(at(o, "frames")) : 2;
    uint32_t width = at(o, "width").IsNumber() ? (uint32_t)num(at(o, "width")) : 0;
    uint32_t height = at(o, "height").IsNumber() ? (uint32_t)num(at(o, "height")) : 0;
    // 深度和速度来自画质管线的场景 pass：开了超分就是渲染分辨率，比输出小
    uint32_t mvecW = at(o, "mvecWidth").IsNumber() ? (uint32_t)num(at(o, "mvecWidth")) : width;
    uint32_t mvecH = at(o, "mvecHeight").IsNumber() ? (uint32_t)num(at(o, "mvecHeight")) : height;
    if (frames < 2 || frames > g_fgMaxFrames) {
        fail("framegen-unsupported: " + g_adapterName + " (requested " + std::to_string(frames) +
             "x, supported 2x.." + std::to_string(g_fgMaxFrames) + "x)");
    }

    sl::ViewportHandle vp{ 0 };
    sl::DLSSGOptions opts{};
    opts.mode = sl::DLSSGMode::eOn;
    opts.numFramesToGenerate = frames - 1;
    opts.numBackBuffers = swapChainBufferCount();
    opts.colorWidth = width;
    opts.colorHeight = height;
    opts.mvecDepthWidth = mvecW;
    opts.mvecDepthHeight = mvecH;
    opts.colorBufferFormat = d3d12DxgiFormatBgra8Unorm();

    // Preserve an explicit Reflex mode, including low latency without boost.
    const bool startReflex = !g_reflexEnabled;
    if (startReflex) applyReflex(true, true);
    sl::Result res = g_slDLSSGSetOptions(vp, opts);
    if (res != sl::Result::eOk) {
        if (startReflex) applyReflex(false, false);
        fail("framegen-unsupported: " + g_adapterName + " (slDLSSGSetOptions failed: " + slResultReason(res) + ")");
    }
    clearPresentSample();
    g_fgEnabled = true;
    g_fgFrames = frames;
    return QueryFrameGen(i);
}

static Napi::Value SetReflex(const Napi::CallbackInfo& i) {
    bool on = i[0].As<Napi::Boolean>().Value();
    bool boost = i.Length() >= 2 && i[1].IsBoolean() ? i[1].As<Napi::Boolean>().Value() : true;
    if (on) {
        std::string reason;
        if (!querySupport(reason)) {
            fail("framegen-unsupported: " + g_adapterName + " (" + reason + ")");
        }
    }
    applyReflex(on, boost);
    return Napi::Boolean::New(i.Env(), g_reflexEnabled);
}

static Napi::Value FrameGenBeginFrame(const Napi::CallbackInfo& i) {
    if (!g_slDeviceBound || !g_slInitialized || (!g_fgEnabled && !g_reflexEnabled)) return i.Env().Undefined();
    if (g_slGetNewFrameToken(g_fgToken, nullptr) != sl::Result::eOk || !g_fgToken) { g_fgToken = nullptr; return i.Env().Undefined(); }
    if (g_reflexEnabled && g_slReflexSleep) g_slReflexSleep(*g_fgToken);
    if (g_slPCLSetMarker) g_slPCLSetMarker(sl::PCLMarker::eSimulationStart, *g_fgToken);
    return i.Env().Undefined();
}

static Napi::Value FrameGenMark(const Napi::CallbackInfo& i) {
    if (!g_fgToken || !g_slPCLSetMarker || (!g_fgEnabled && !g_reflexEnabled)) return i.Env().Undefined();
    std::string stage = str(i[0]);
    sl::PCLMarker m;
    if (stage == "simEnd") m = sl::PCLMarker::eSimulationEnd;
    else if (stage == "renderStart") m = sl::PCLMarker::eRenderSubmitStart;
    else if (stage == "renderEnd") m = sl::PCLMarker::eRenderSubmitEnd;
    else if (stage == "presentStart") m = sl::PCLMarker::ePresentStart;
    else if (stage == "presentEnd") m = sl::PCLMarker::ePresentEnd;
    else fail("frameGenMark unknown stage '" + stage + "'");
    g_slPCLSetMarker(m, *g_fgToken);
    return i.Env().Undefined();
}

void recordFrameGenSetTags(const Napi::Object& o) {
    if (!g_fgEnabled || !g_fgToken || !g_slSetConstants || !g_slSetTagForFrame) return;
    auto* depthTex = get<ITexture>((uint32_t)num(at(o, "depth")));
    auto* velTex = get<ITexture>((uint32_t)num(at(o, "velocity")));
    auto* hudlessTex = get<ITexture>((uint32_t)num(at(o, "hudless")));
    uint32_t w = (uint32_t)num(at(o, "width"));             // hudless 颜色（输出分辨率）
    uint32_t h = (uint32_t)num(at(o, "height"));
    uint32_t mw = (uint32_t)num(at(o, "mvecWidth"));        // 深度、速度（场景 pass 的渲染分辨率）
    uint32_t mh = (uint32_t)num(at(o, "mvecHeight"));

    sl::ViewportHandle vp{ 0 };
    sl::Constants consts = readSlConstants(o);
    sl::Result res = g_slSetConstants(consts, *g_fgToken, vp);
    if (res != sl::Result::eOk) fail("framegen-set-constants-failed: " + slResultReason(res));

    // 打标签作为一个原生节点排进图，读场景 pass 的深度、速度和 hudless 颜色。SL 在 present 时才用它们，
    // 所以钉住不参与别名（活到 present）；状态由图在打标签前成批放成 SRV
    RgScope node(std::string("framegen-tags"), "native");
    for (const char* k : { "depth", "velocity", "hudless" }) {
        uint32_t id = (uint32_t)num(at(o, k));
        rgUseTex(id, get<ITexture>(id), AllSubresources, ResourceStates::ShaderResource);
        aliasPin(id);
    }
    rgFn([=] {
        void* cmdList = d3d12GetNativeCommandList(g_cl.Get());
        if (!cmdList) fail("frameGenSetTags missing D3D12 command list");
        const uint32_t kSrvState = d3d12ResourceStateSrv();
        sl::Resource rDepth{   sl::ResourceType::eTex2d, d3d12GetNativeResource(depthTex),   nullptr, nullptr, kSrvState };
        sl::Resource rMvec{    sl::ResourceType::eTex2d, d3d12GetNativeResource(velTex),     nullptr, nullptr, kSrvState };
        sl::Resource rHudless{ sl::ResourceType::eTex2d, d3d12GetNativeResource(hudlessTex), nullptr, nullptr, kSrvState };

        sl::Extent ext{ 0, 0, w, h };
        sl::Extent mext{ 0, 0, mw, mh };
        sl::ResourceTag tags[] = {
            { &rDepth,   sl::kBufferTypeDepth,         sl::ResourceLifecycle::eOnlyValidNow, &mext },
            { &rMvec,    sl::kBufferTypeMotionVectors, sl::ResourceLifecycle::eOnlyValidNow, &mext },
            { &rHudless, sl::kBufferTypeHUDLessColor,  sl::ResourceLifecycle::eOnlyValidNow, &ext },
        };
        sl::ViewportHandle v = vp;
        sl::Result r = g_slSetTagForFrame(*g_fgToken, v, tags, _countof(tags), cmdList);
        g_cl->clearState();
        if (r != sl::Result::eOk) {
            fail("framegen-set-tag-failed: " + slResultReason(r));
        }
    });
    return;
}

Napi::Value FrameGenSetTags(const Napi::CallbackInfo& i) {
    recordFrameGenSetTags(i[0].As<Napi::Object>());
    return i.Env().Undefined();
}

void RegisterFrameGen(Napi::Env env, Napi::Object exports) {
    exports["queryFrameGen"] = Napi::Function::New(env, QueryFrameGen);
    exports["setFrameGen"] = Napi::Function::New(env, SetFrameGen);
    exports["setReflex"] = Napi::Function::New(env, SetReflex);
    exports["frameGenBeginFrame"] = Napi::Function::New(env, FrameGenBeginFrame);
    exports["frameGenMark"] = Napi::Function::New(env, FrameGenMark);
    exports["frameGenSetTags"] = Napi::Function::New(env, FrameGenSetTags);
}
