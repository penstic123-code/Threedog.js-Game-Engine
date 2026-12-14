// 交换链的 N-API 入口与渲染图里的呈现拷贝；一个窗口一条交换链（状态在 WindowViewport 上，common.h），DXGI 调用全在 d3d12_ext.cpp。
#include "common.h"
#include <windows.h>
#include <string>
using namespace nvrhi;

bool hasSwapChain() {
    WindowViewport* v = findViewport(0);
    return v && v->swapChain;
}
uint32_t swapChainBufferCount() { return kSwapBufferCount; }

static void releaseBackbuffers(WindowViewport& v) {
    for (uint32_t i = 0; i < kSwapBufferCount; i++) {
        v.nvBackbuffers[i] = nullptr;
        d3d12ReleaseUnknown(v.backbuffers[i]);
    }
}

static void wrapBackbuffers(WindowViewport& v, uint32_t w, uint32_t h) {
    nvrhi::TextureDesc desc;
    desc.width = w;
    desc.height = h;
    desc.format = nvrhi::Format::BGRA8_UNORM;
    desc.isRenderTarget = true;
    desc.initialState = nvrhi::ResourceStates::Present;
    desc.keepInitialState = true;
    desc.debugName = "swapchain-backbuffer";
    for (uint32_t i = 0; i < kSwapBufferCount; i++) {
        v.nvBackbuffers[i] = d3d12WrapSwapChainBuffer(v.swapChain, i, desc, &v.backbuffers[i]);
    }
    v.w = w;
    v.h = h;
}

void ShutdownSwapChain(WindowViewport& v) {
    if (v.swapChain && g_nv) {
        try { flushAndWait(); } catch (...) {}   // 设备丢失时 flush 会抛：关闭路径照样要放掉后台缓冲
    }
    releaseBackbuffers(v);
    d3d12DestroySwapChain(v.swapChain);
    v.w = v.h = 0;
}

static Napi::Value CreateSwapChain(const Napi::CallbackInfo& i) {
    uint32_t w = i[0].As<Napi::Number>().Uint32Value();
    uint32_t h = i[1].As<Napi::Number>().Uint32Value();
    WindowViewport* v = findViewport(windowArg(i, 2));
    if (!v || !v->hwnd) fail("createSwapChain called without a window");
    if (w == 0 || h == 0) fail("createSwapChain with zero dimensions");
    ShutdownSwapChain(*v);
    v->swapChain = d3d12CreateSwapChain(v->hwnd, w, h, kSwapBufferCount, v->streamline(), v->tearing);
    try {
        wrapBackbuffers(*v, w, h);
    } catch (...) {
        ShutdownSwapChain(*v);   // 半包好的后台缓冲不留
        throw;
    }
    return i.Env().Undefined();
}

static Napi::Value ResizeSwapChain(const Napi::CallbackInfo& i) {
    uint32_t w = i[0].As<Napi::Number>().Uint32Value();
    uint32_t h = i[1].As<Napi::Number>().Uint32Value();
    WindowViewport* v = findViewport(windowArg(i, 2));
    if (!v || !v->swapChain || w == 0 || h == 0) return i.Env().Undefined();
    if (w == v->w && h == v->h) return i.Env().Undefined();

    flushAndWait();
    releaseBackbuffers(*v);
    // 后台缓冲此刻已放掉：改尺寸或重包失败就把尺寸清零，present 见零尺寸直接跳过，不会拿空指针去拷
    v->w = v->h = 0;
    d3d12ResizeSwapChain(v->swapChain, v->tearing, kSwapBufferCount, w, h);
    wrapBackbuffers(*v, w, h);
    return i.Env().Undefined();
}

static Napi::Value Present(const Napi::CallbackInfo& i) {
    WindowViewport* v = findViewport(windowArg(i, 2));
    if (!v || !v->swapChain) fail("present called without swapchain");
    if (d3d12DeviceLost()) d3d12CheckDeviceRemoved();   // 粘性丢失：直接报同一个错
    if (v->w == 0 || v->h == 0) return i.Env().Undefined();
    uint32_t texId = i[0].As<Napi::Number>().Uint32Value();
    nvrhi::ITexture* src = get<ITexture>(texId);
    auto sd = src->getDesc();
    // CopyTextureRegion 要求格式兼容、非多重采样；不符在 D3D12 里是未定义行为，这里先明确拒绝
    if (sd.format != nvrhi::Format::BGRA8_UNORM || sd.sampleCount != 1)
        fail("present texture must be BGRA8_UNORM with 1 sample (got format " + std::to_string((int)sd.format) + ", " + std::to_string(sd.sampleCount) + " samples)");
    if (sd.width != v->w || sd.height != v->h) {
        fail("present texture size mismatch (" + std::to_string(sd.width) + "x" + std::to_string(sd.height) +
             " vs swapchain " + std::to_string(v->w) + "x" + std::to_string(v->h) + ")");
    }

    // 帧生成、PCL 标记、WebView 界面层只属于 0 号窗口（common.h 的 WindowViewport）
    const bool main = v->streamline();
    bool vsync = (i.Length() >= 2 && i[1].IsBoolean()) ? i[1].As<Napi::Boolean>().Value() : !(main && frameGenActive());
    uint32_t idx = d3d12SwapChainCurrentIndex(v->swapChain);
    nvrhi::ITexture* back = v->nvBackbuffers[idx];
    if (!back) fail("present: swapchain backbuffer is missing");
    if (main && !webViewDirect() && webViewHasVisiblePixels()) {
        // Composite UI into backbuffer so scene src stays untouched for Streamline HUDLessColor
        webViewCompositeOver(src, texId, back, 0);
        RgScope scope;
        rgUseTex(0, back, nvrhi::AllSubresources, nvrhi::ResourceStates::Present);
    } else {
        // present 是每段图的终点：拷到后台缓冲作为最后一项录下，submit 把整帧回放、提交
        RgScope scope;
        rgUseTex(texId, src, nvrhi::TextureSubresourceSet(0, 1, 0, 1), nvrhi::ResourceStates::CopySource);
        rgUseTex(0, back, nvrhi::TextureSubresourceSet(0, 1, 0, 1), nvrhi::ResourceStates::CopyDest);
        rgFn([back, src] { g_cl->copyTexture(back, nvrhi::TextureSlice(), src, nvrhi::TextureSlice()); });
        rgUseTex(0, back, nvrhi::AllSubresources, nvrhi::ResourceStates::Present);   // 拷完转成 Present，作为这一段的最后一批
    }
    submit();
    if (main) frameGenMarkPresentStart();
    try {
        d3d12Present(v->swapChain, v->tearing, vsync);
    } catch (...) {
        if (main) frameGenMarkPresentEnd();
        throw;
    }
    if (main) frameGenMarkPresentEnd();
    advanceFrame();
    return i.Env().Undefined();
}

void RegisterSwapChain(Napi::Env env, Napi::Object exports) {
    exports["createSwapChain"] = Napi::Function::New(env, CreateSwapChain);
    exports["resizeSwapChain"] = Napi::Function::New(env, ResizeSwapChain);
    exports["present"] = Napi::Function::New(env, Present);
}
