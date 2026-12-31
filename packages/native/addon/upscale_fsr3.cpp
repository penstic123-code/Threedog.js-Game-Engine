// AMD FidelityFX FSR 3 (ffx_api, MIT) temporal upscaler over NVRHI resources (DX12 bridge in d3d12_ext.cpp).
#include "common.h"
#include <unordered_map>
#include <windows.h>
#include <ffx_api/ffx_api.h>
#include <ffx_api/ffx_upscale.h>
#include <cstdio>
using namespace nvrhi;

static HMODULE g_ffxDll = nullptr;
static PfnFfxCreateContext g_ffxCreate = nullptr;
static PfnFfxDestroyContext g_ffxDestroy = nullptr;
static PfnFfxDispatch g_ffxDispatch = nullptr;
static uint32_t g_fsrLoadCalls = 0;
static bool g_fsrQueried = false;
static bool g_fsrSupported = false;
static std::string g_fsrReason;

// 每个 owner（UpscaleNode）一个上下文，各有自己的历史，和 DLSS 的规则一致；上下文按显示尺寸建，换显示尺寸只重建这个 owner 的
struct FsrCtx { ffxContext ctx = nullptr; uint32_t dw = 0, dh = 0; bool inverted = false; };
static std::unordered_map<uint32_t, FsrCtx> g_fsrCtxs;

static bool loadFfx(std::string& reason) {
    if (g_ffxDll) return true;
    g_fsrLoadCalls++;
    auto dllPath = g_dir / L"amd_fidelityfx_dx12.dll";
    g_ffxDll = LoadLibraryW(dllPath.c_str());
    if (!g_ffxDll) {
        reason = "amd_fidelityfx_dx12.dll not found next to addon";
        return false;
    }
    g_ffxCreate = (PfnFfxCreateContext)GetProcAddress(g_ffxDll, "ffxCreateContext");
    g_ffxDestroy = (PfnFfxDestroyContext)GetProcAddress(g_ffxDll, "ffxDestroyContext");
    g_ffxDispatch = (PfnFfxDispatch)GetProcAddress(g_ffxDll, "ffxDispatch");
    if (!g_ffxCreate || !g_ffxDestroy || !g_ffxDispatch) {
        reason = "amd_fidelityfx_dx12.dll missing ffx_api entry points";
        FreeLibrary(g_ffxDll); g_ffxDll = nullptr;
        return false;
    }
    return true;
}

bool queryFsr3(std::string& reason) {
    if (g_fsrQueried) { reason = g_fsrReason; return g_fsrSupported; }
    if (!d3d12HasDevice()) { reason = "D3D12 device not initialized"; return false; }
    g_fsrQueried = true;
    if (g_isSoftware) {
        g_fsrReason = "WARP software adapter does not support FidelityFX FSR 3";
        g_fsrSupported = false;
    } else {
        g_fsrSupported = loadFfx(g_fsrReason);
    }
    reason = g_fsrReason;
    return g_fsrSupported;
}

static void destroyFsrCtx(FsrCtx& c) {
    if (c.ctx && g_ffxDestroy) {
        if (g_nv) flushAndWait();
        g_ffxDestroy(&c.ctx, nullptr);
    }
    c = FsrCtx{};
}

uint32_t fsr3ContextCount() { return (uint32_t)g_fsrCtxs.size(); }

void releaseFsr3Owner(uint32_t owner) {
    auto it = g_fsrCtxs.find(owner);
    if (it == g_fsrCtxs.end()) return;
    destroyFsrCtx(it->second);
    g_fsrCtxs.erase(it);
}

void shutdownFsr3() {
    for (auto& kv : g_fsrCtxs) destroyFsrCtx(kv.second);
    g_fsrCtxs.clear();
    if (g_ffxDll) { FreeLibrary(g_ffxDll); g_ffxDll = nullptr; }
    g_ffxCreate = nullptr; g_ffxDestroy = nullptr; g_ffxDispatch = nullptr;
    g_fsrQueried = false; g_fsrSupported = false; g_fsrReason.clear();
}

extern bool g_slDeviceBound;

Napi::Value QueryVendorStats(const Napi::CallbackInfo& i) {
    const bool initialized = slReady();
    auto env = i.Env();
    auto out = Napi::Object::New(env);
    out.Set("slInitCalls", Napi::Number::New(env, slInitCallCount()));
    out.Set("slBindCalls", Napi::Number::New(env, slBindCallCount()));
    out.Set("fsrLoadCalls", Napi::Number::New(env, g_fsrLoadCalls));
    out.Set("slInitialized", Napi::Boolean::New(env, initialized));
    out.Set("slDeviceBound", Napi::Boolean::New(env, g_slDeviceBound));
    out.Set("slProxyRequested", Napi::Boolean::New(env, g_slProxyRequested));
    out.Set("fsrLoaded", Napi::Boolean::New(env, g_ffxDll != nullptr));

    static const wchar_t* kVendorDlls[] = {
        L"sl.interposer.dll", L"sl.common.dll", L"sl.dlss.dll", L"sl.dlss_d.dll",
        L"sl.dlss_g.dll", L"sl.reflex.dll", L"sl.pcl.dll",
        L"amd_fidelityfx_dx12.dll", L"amd_fidelityfx_upscaler_dx12.dll", L"amd_fidelityfx_loader_dx12.dll",
    };
    auto loaded = Napi::Array::New(env);
    uint32_t idx = 0;
    for (const wchar_t* name : kVendorDlls) {
        if (GetModuleHandleW(name) != nullptr) {
            std::string utf8;
            for (const wchar_t* p = name; *p; ++p) utf8.push_back((char)*p);
            loaded.Set(idx++, Napi::String::New(env, utf8));
        }
    }
    out.Set("loadedVendorDlls", loaded);
    return out;
}

static FfxApiResource makeFfxResource(ITexture* tex, uint32_t state, bool isDepth = false) {
    FfxApiResource r{};
    d3d12FillFfxResource(tex, state, isDepth, &r);
    return r;
}

static Napi::Value triVal(Napi::Env env, bool queried, bool supported) {
    if (!queried) return Napi::String::New(env, "unknown");
    return Napi::Boolean::New(env, supported);
}

Napi::Value QueryUpscale(const Napi::CallbackInfo& i) {
    auto env = i.Env();
    bool wantFsr = true, wantDlss = true, wantRR = true;
    if (i.Length() > 0 && i[0].IsObject()) {
        auto o = i[0].As<Napi::Object>();
        bool allowProbe = !at(o, "probe").IsBoolean() || at(o, "probe").As<Napi::Boolean>().Value();
        wantFsr = allowProbe && at(o, "fsr3").IsBoolean() && at(o, "fsr3").As<Napi::Boolean>().Value();
        wantDlss = allowProbe && at(o, "dlss").IsBoolean() && at(o, "dlss").As<Napi::Boolean>().Value();
        wantRR = allowProbe && at(o, "dlssRR").IsBoolean() && at(o, "dlssRR").As<Napi::Boolean>().Value();
    }
    std::string fsrReason = g_fsrReason, dlssReason = dlssReasonCached(), rrReason = dlssRRReasonCached();
    if (wantFsr) queryFsr3(fsrReason);
    if (wantDlss) queryDlss(dlssReason);
    if (wantRR) queryDlssRR(rrReason);
    auto out = Napi::Object::New(env);
    out.Set("fsr3", triVal(env, g_fsrQueried, g_fsrSupported));
    out.Set("dlss", triVal(env, dlssQueried(), dlssSupportedCached()));
    out.Set("dlaa", triVal(env, dlssQueried(), dlssSupportedCached()));
    out.Set("dlssRR", triVal(env, dlssRRQueried(), dlssRRSupportedCached()));
    std::string reason;
    if (dlssQueried() && !dlssSupportedCached() && !dlssReason.empty()) reason = dlssReason;
    else if (g_fsrQueried && !g_fsrSupported && !fsrReason.empty()) reason = fsrReason;
    else if (dlssRRQueried() && !dlssRRSupportedCached() && !rrReason.empty()) reason = rrReason;
    out.Set("reason", Napi::String::New(env, reason));
    return out;
}

void recordUpscaleFsr3(const Napi::Object& o) {
    std::string reason;
    if (!queryFsr3(reason)) fail("fsr3-unsupported: adapter \"" + g_adapterName + "\" (" + reason + ")");

    auto* colorTex = get<ITexture>((uint32_t)num(at(o, "color")));
    auto* depthTex = get<ITexture>((uint32_t)num(at(o, "depth")));
    auto* velTex = get<ITexture>((uint32_t)num(at(o, "velocity")));
    auto* outTex = get<ITexture>((uint32_t)num(at(o, "output")));
    uint32_t rw = (uint32_t)num(at(o, "renderWidth"));
    uint32_t rh = (uint32_t)num(at(o, "renderHeight"));
    uint32_t dw = (uint32_t)num(at(o, "displayWidth"));
    uint32_t dh = (uint32_t)num(at(o, "displayHeight"));
    const uint32_t owner = (uint32_t)num(at(o, "owner"));
    // 渲染器的反向深度开关；FSR 只在建上下文时认这个标志。必须给，缺了报错，不默认成正向
    if (!at(o, "depthInverted").IsBoolean()) fail("upscaleFsr3: depthInverted (boolean, renderer.reversedDepthBuffer) is required; src/upscale/UpscaleNode.js fills it");
    const bool inverted = at(o, "depthInverted").As<Napi::Boolean>().Value();

    // The context is sized for the display only: maxRenderSize = display size covers every preset of the ladder (FSR takes any
    // render size up to it per dispatch), so a preset switch never rebuilds it; only a new display size (or a depth direction change) does
    FsrCtx& fc = g_fsrCtxs[owner];
    if (!fc.ctx || fc.dw != dw || fc.dh != dh || fc.inverted != inverted) {
        destroyFsrCtx(fc);
        ffxCreateContextDescUpscale upDesc{};
        upDesc.header.type = FFX_API_CREATE_CONTEXT_DESC_TYPE_UPSCALE;
        upDesc.header.pNext = static_cast<ffxApiHeader*>(d3d12GetFfxBackendDesc());
        // no FFX_UPSCALE_ENABLE_AUTO_EXPOSURE: the engine's exposure comes in per dispatch (disp.exposure below)
        // DEPTH_INVERTED: reversed depth (1 at near, 0 at far); FSR picks its depth -> view-z transform from this flag and orders near / far itself.
        // No DEPTH_INFINITE: three's projection keeps a finite far plane
        upDesc.flags = FFX_UPSCALE_ENABLE_HIGH_DYNAMIC_RANGE | (inverted ? FFX_UPSCALE_ENABLE_DEPTH_INVERTED : 0);
        upDesc.maxRenderSize = { dw, dh };
        upDesc.maxUpscaleSize = { dw, dh };

        ffxReturnCode_t rc = g_ffxCreate(&fc.ctx, &upDesc.header, nullptr);
        if (rc != FFX_API_RETURN_OK) {
            fail("fsr3-create-failed: ffxCreateContext returned " + std::to_string(rc) + " on \"" + g_adapterName + "\"");
        }
        fc.dw = dw; fc.dh = dh; fc.inverted = inverted;
    }

    // 图里的一个原生节点：参数在这里定好，FFX 的 dispatch 在回放时拿当时的原生命令列表执行
    RgScope node(std::string("fsr3"), "native");
    auto* expTex = get<ITexture>((uint32_t)num(at(o, "exposure")));
    for (const char* k : { "color", "depth", "velocity", "exposure" }) rgRead((uint32_t)num(at(o, k)));
    uint32_t outId = (uint32_t)num(at(o, "output"));
    rgWrite(outId);
    touchIndirectParent(outId);

    ffxDispatchDescUpscale disp{};
    disp.header.type = FFX_API_DISPATCH_DESC_TYPE_UPSCALE;
    disp.color = makeFfxResource(colorTex, FFX_API_RESOURCE_STATE_COMPUTE_READ);
    disp.depth = makeFfxResource(depthTex, FFX_API_RESOURCE_STATE_COMPUTE_READ, true);
    disp.motionVectors = makeFfxResource(velTex, FFX_API_RESOURCE_STATE_COMPUTE_READ);
    disp.output = makeFfxResource(outTex, FFX_API_RESOURCE_STATE_UNORDERED_ACCESS);
    // The engine's exposure, a 1x1 texture (first channel read). What FSR wants there (FidelityFX SDK v1.1.4, docs/techniques/super-resolution-upscaler.md,
    // sections "Exposure" and the input resource table): the linear exposure of the current frame, multiplied into the colour after the colour is divided by
    // preExposure, and matching the exposure the application's tone mapping uses; FSR uses it for its internal tone mapping only and writes its output back in
    // the input's domain. That is the engine's exposure (key / log-average luminance, engine/render/exposureCore.js), applied after the upscaler.
    // The table names R32_FLOAT; FSR reads the first channel, so the engine's RGBA32F target serves. Why not FSR's own auto exposure: one meter per frame,
    // so the history's tone mapping follows the adaptation the screen shows. preExposure stays 1: the input colour is raw scene light, not pre-multiplied.
    disp.exposure = makeFfxResource(expTex, FFX_API_RESOURCE_STATE_COMPUTE_READ);
    disp.jitterOffset = { (float)num(at(o, "jitterX")), (float)num(at(o, "jitterY")) };
    // three.js VelocityNode outputs NDC (cur - prev); FSR 3 expects pixel (prev - cur) with Y-down
    disp.motionVectorScale = { -0.5f * (float)rw, 0.5f * (float)rh };
    disp.renderSize = { rw, rh };
    disp.upscaleSize = { dw, dh };
    disp.enableSharpening = false;
    disp.sharpness = 0.0f;
    disp.frameTimeDelta = (float)num(at(o, "frameTimeMs"));
    disp.preExposure = 1.0f;
    disp.reset = at(o, "reset").As<Napi::Boolean>().Value();
    disp.cameraNear = (float)num(at(o, "near"));
    disp.cameraFar = (float)num(at(o, "far"));
    disp.cameraFovAngleVertical = (float)num(at(o, "fovY"));
    disp.viewSpaceToMetersFactor = 1.0f;
    disp.flags = 0;

    // FFX 要的状态：输入 SRV、输出 UAV，图在 dispatch 前成批放好
    for (auto* t : { colorTex, depthTex, velTex, expTex }) rgUseTex(0, t, AllSubresources, ResourceStates::ShaderResource);
    rgUseTex(0, outTex, AllSubresources, ResourceStates::UnorderedAccess);
    rgFn([=]() mutable {
        disp.commandList = d3d12GetNativeCommandList(g_cl.Get());
        if (!disp.commandList) fail("upscaleFsr3 missing D3D12 command list");
        auto it = g_fsrCtxs.find(owner);   // looked up at replay: the context may have been rebuilt or released since recording
        if (it == g_fsrCtxs.end() || !it->second.ctx) fail("fsr3-context-released: the owner's context was released before its dispatch ran");
        ffxReturnCode_t rc = g_ffxDispatch(&it->second.ctx, &disp.header);
        g_cl->clearState();
        if (rc != FFX_API_RETURN_OK) {
            fail("fsr3-dispatch-failed: ffxDispatch returned " + std::to_string(rc));
        }
    });
    return;
}

Napi::Value UpscaleFsr3(const Napi::CallbackInfo& i) {
    recordUpscaleFsr3(i[0].As<Napi::Object>());
    return i.Env().Undefined();
}
