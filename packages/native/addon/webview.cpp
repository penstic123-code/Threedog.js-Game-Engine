#include <sstream>
// Offscreen WebView2 UI host with WIC PBGRA8 capture, alpha hit-testing, and NVRHI composition.
#include "common.h"
#include <windows.h>
#include <wrl/client.h>
#include <wrl/event.h>
#include <wrl/implements.h>
#include <WebView2.h>
#include <WebView2EnvironmentOptions.h>
#include <dcomp.h>
#include <wincodec.h>
#include <shlwapi.h>
#include <shlobj.h>
#include <atomic>
#include <chrono>
#include <cstdlib>
#include <deque>
#include <filesystem>
#include <memory>
#include <string>
#include <utility>
#include <vector>
using Microsoft::WRL::ComPtr;

static HWND g_wvHost = nullptr;
static ComPtr<IDCompositionDevice> g_dcompDev;
static ComPtr<IDCompositionTarget> g_dcompTarget;
static ComPtr<IDCompositionVisual> g_dcompVisual;
static ComPtr<IDCompositionTarget> g_windowTarget;
static ComPtr<IDCompositionVisual> g_windowVisual;

bool webViewDirect() { return g_windowTarget.Get() != nullptr; }

static bool g_waitingForWindow = false;
static bool g_waitingForMask = false;
static const char* g_overlayReason = "disabled";

static bool wantsWindowOverlay() {
    const auto* option = _wgetenv(L"THREEDOG_WEBVIEW_DIRECT");
    return !option || wcscmp(option, L"1") == 0;
}
static ComPtr<ICoreWebView2Environment> g_wvEnv;
static ComPtr<ICoreWebView2CompositionController> g_wvComp;
static ComPtr<ICoreWebView2Controller> g_wvCtrl;
static ComPtr<ICoreWebView2> g_wv;
static ComPtr<IWICImagingFactory> g_wic;

static int g_wvW = 0, g_wvH = 0;
static bool g_wvClassReg = false;
static bool g_wvNavDone = false;
static UINT64 g_wvPendingNav = 0;
static std::wstring g_wvPendingUrl;
static std::vector<std::pair<std::wstring, std::wstring>> g_wvHostMappings;
static std::deque<std::wstring> g_wvOutQueue;
static std::vector<std::string> g_wvInQueue;
static size_t g_wvInBytes = 0;
// 页面发来的消息队列上限：游戏每帧才取一次，页面（或被攻破的页面）狂发消息不能把内存吃光；超出的丢掉并计数
static constexpr size_t kWvInMaxMessages = 4096;
static constexpr size_t kWvInMaxBytes = 8u << 20;
static uint64_t g_wvInDropped = 0;
// WebView2 环境与控制器是异步建的：失败只会在回调里拿到 HRESULT。记下来，由下一次 syncCapture / pollMessages / isReady
// 抛出（webview-init-failed；起来之后浏览器或渲染进程没了是 webview-process-failed），否则调用方只能干等超时，看不出是哪一步、什么码
static std::string g_wvFailure;
// 每次 destroyWebView 加一。环境/控制器回调可能在 destroy 之后才到（浏览器进程起不来时要等一分钟以上），
// 那时可能已经建了下一个 WebView：只认发起时的那一代，免得旧回调的失败码或旧控制器落到新的 WebView 上
static uint32_t g_wvGen = 0;

static uint64_t g_uiDirtySeq = 0, g_navigationSeq = 0;
static uint64_t g_uiCapturedSeq = 0;
static bool g_captureInFlight = false;
static uint64_t g_observedSeq = 0;
static bool g_boxMode = false;
static std::vector<RECT> g_boxes;
static bool directBoxes() { return g_boxMode && webViewDirect(); }
static uint64_t g_clickSeq = 0, g_maskWaits = 0;
static std::chrono::steady_clock::time_point g_clickStarted;
static double g_lastMaskWaitMs = 0;
static std::chrono::steady_clock::time_point g_changedAt;
static uint64_t g_captureCount = 0;
static double g_lastCaptureMs = 0;
static bool g_softwareUI = true;
static std::vector<uint8_t> g_uiPixels;
static uint32_t g_uiPixW = 0, g_uiPixH = 0;
static bool g_uiHasVisible = false;
static bool g_uiGpuDirty = false;
static nvrhi::TextureHandle g_uiTex;
static nvrhi::SamplerHandle g_uiSampler;
static FullscreenPass g_uiCompPass;

static int g_lastMouseX = 0, g_lastMouseY = 0;
static uint32_t g_uiHeldButtons = 0;

static std::wstring toWide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    std::wstring out(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), out.data(), n);
    return out;
}

static std::string toUtf8(const wchar_t* s) {
    if (!s || !*s) return {};
    int n = WideCharToMultiByte(CP_UTF8, 0, s, -1, nullptr, 0, nullptr, nullptr);
    if (n <= 1) return {};
    std::string out(n, '\0');
    if (WideCharToMultiByte(CP_UTF8, 0, s, -1, out.data(), n, nullptr, nullptr) != n) return {};
    out.pop_back(); // the terminating NUL was part of the requested size
    return out;
}

// HRESULT 的十六进制和一句可能原因；原因按 WebView2 文档（CreateCoreWebView2EnvironmentWithOptions 的错误表）给，其余用系统的错误文本
static std::string describeHr(HRESULT hr) {
    char hex[16];
    snprintf(hex, sizeof hex, "0x%08lX", (unsigned long)hr);
    const char* why = nullptr;
    if (hr == E_ACCESSDENIED) why = "the user data folder is not writable or is locked by another process";
    else if (hr == HRESULT_FROM_WIN32(ERROR_INVALID_STATE)) why = "the user data folder is in use by a WebView2 with different environment options or runtime version";
    else if (hr == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)) why = "the WebView2 Runtime is not installed";
    else if (hr == HRESULT_FROM_WIN32(ERROR_FILE_EXISTS)) why = "a file with the user data folder's name already exists";
    else if (hr == E_FAIL) why = "the WebView2 runtime was unable to start";
    else if (hr == CO_E_SERVER_EXEC_FAILURE) why = "the WebView2 browser process did not start or died while starting";
    else if (hr == HRESULT_FROM_WIN32(ERROR_PATH_NOT_FOUND) || hr == HRESULT_FROM_WIN32(ERROR_DIRECTORY)) why = "the user data folder path cannot be created";
    else if (hr == E_ABORT) why = "the browser process exited or the host window went away during creation";
    else if (hr == HRESULT_FROM_WIN32(ERROR_INVALID_WINDOW_HANDLE)) why = "the host window was destroyed before the controller was created";
    std::string text = std::string("hr=") + hex;
    if (why) return text + " (" + why + ")";
    wchar_t* msg = nullptr;
    FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, nullptr, (DWORD)hr, 0, (LPWSTR)&msg, 0, nullptr);
    std::string sys = toUtf8(msg);
    if (msg) LocalFree(msg);
    while (!sys.empty() && (sys.back() == '\n' || sys.back() == '\r' || sys.back() == ' ' || sys.back() == '.')) sys.pop_back();
    return sys.empty() ? text : text + " (" + sys + ")";
}

static void recordInitFailure(const char* step, HRESULT hr) {
    if (g_wvFailure.empty()) g_wvFailure = std::string("webview-init-failed: ") + step + " failed, " + describeHr(hr);
}

// 起不来或进程没了就报：等页面的几个入口都先过这里
static void throwIfFailed() {
    if (!g_wvFailure.empty()) fail(g_wvFailure);
}

static void pumpWebViewMessages() {
    MSG msg{};
    while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
}

static LRESULT CALLBACK WebViewOffscreenProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_ERASEBKGND) return 1;
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static void flushOutgoing() {
    if (!g_wv || !g_wvNavDone) return;
    while (!g_wvOutQueue.empty()) {
        g_wv->PostWebMessageAsJson(g_wvOutQueue.front().c_str());
        g_wvOutQueue.pop_front();
    }
}

static void applyHostMappings() {
    if (!g_wv || g_wvHostMappings.empty()) return;
    ComPtr<ICoreWebView2_3> wv3;
    if (SUCCEEDED(g_wv.As(&wv3))) {
        for (const auto& [host, folder] : g_wvHostMappings) {
            wv3->SetVirtualHostNameToFolderMapping(host.c_str(), folder.c_str(), COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW);
        }
    }
}

static void kickCaptureIfNeeded(bool demand = false);

struct CaptureHandler final : ICoreWebView2CapturePreviewCompletedHandler {
    std::atomic<ULONG> ref{1};
    ComPtr<IStream> stream;
    uint32_t gen = g_wvGen;
    std::chrono::steady_clock::time_point started = std::chrono::steady_clock::now();
    uint64_t targetSeq = 0;
    CaptureHandler(ComPtr<IStream> s, uint64_t seq) : stream(std::move(s)), targetSeq(seq) {}
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2CapturePreviewCompletedHandler) { *ppv = this; AddRef(); return S_OK; }
        *ppv = nullptr; return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE Invoke(HRESULT hr) override {
        if (gen != g_wvGen) return S_OK;
        g_captureInFlight = false;
        if (SUCCEEDED(hr) && g_wvHost && stream) {
            LARGE_INTEGER zero{};
            stream->Seek(zero, STREAM_SEEK_SET, nullptr);
            if (!g_wic) {
                CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&g_wic));
            }
            ComPtr<IWICBitmapDecoder> dec;
            ComPtr<IWICBitmapFrameDecode> frame;
            ComPtr<IWICFormatConverter> conv;
            UINT fw = 0, fh = 0;
            if (g_wic &&
                SUCCEEDED(g_wic->CreateDecoderFromStream(stream.Get(), nullptr, WICDecodeMetadataCacheOnDemand, &dec)) &&
                SUCCEEDED(dec->GetFrame(0, &frame)) &&
                SUCCEEDED(frame->GetSize(&fw, &fh)) &&
                fw > 0 && fh > 0 &&
                SUCCEEDED(g_wic->CreateFormatConverter(&conv)) &&
                SUCCEEDED(conv->Initialize(frame.Get(), GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone, nullptr, 0.0, WICBitmapPaletteTypeCustom))) {
                size_t total = (size_t)fw * fh * 4;
                g_uiPixels.resize(total);
                if (SUCCEEDED(conv->CopyPixels(nullptr, fw * 4, (UINT)total, g_uiPixels.data()))) {
                    bool vis = false;
                    for (size_t k = 3; k < total; k += 4) {
                        if (g_uiPixels[k] > 0) { vis = true; break; }
                    }
                    g_uiPixW = fw;
                    g_uiPixH = fh;
                    g_uiHasVisible = vis;
                    g_uiGpuDirty = vis;
                    g_uiCapturedSeq = targetSeq;
                    ++g_captureCount;
                    g_lastCaptureMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
                }
            }
        }
        if (g_wvHost && g_uiCapturedSeq < g_uiDirtySeq) {
            kickCaptureIfNeeded();
        }
        return S_OK;
    }
};

static void kickCaptureIfNeeded(bool demand) {
    // Prefetch one hit mask after a burst, never an image for every animation frame.
    if (directBoxes() && !demand) return;
    if (webViewDirect() && !demand) {
        const auto now = std::chrono::steady_clock::now();
        if (g_observedSeq != g_uiDirtySeq) {
            g_observedSeq = g_uiDirtySeq;
            const bool firstChange = now - g_changedAt >= std::chrono::milliseconds(80);
            g_changedAt = now;
            if (firstChange) demand = true;
        }
        if (!demand && now - g_changedAt < std::chrono::milliseconds(80)) return;
    }
    if (!g_wv || !g_wvNavDone || g_captureInFlight || g_uiCapturedSeq == g_uiDirtySeq || g_wvW <= 0 || g_wvH <= 0) return;
    ComPtr<IStream> stream;
    stream.Attach(SHCreateMemStream(nullptr, 0));
    if (!stream) return;
    g_captureInFlight = true;
    uint64_t targetSeq = g_uiDirtySeq;
    ComPtr<CaptureHandler> ch;
    ch.Attach(new CaptureHandler(stream, targetSeq));
    HRESULT hr = g_wv->CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, stream.Get(), ch.Get());
    if (FAILED(hr)) {
        g_captureInFlight = false;
    }
}

struct NavHandler final : ICoreWebView2NavigationCompletedEventHandler {
    std::atomic<ULONG> ref{1};
    uint32_t gen = g_wvGen;
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2NavigationCompletedEventHandler) { *ppv = this; AddRef(); return S_OK; }
        *ppv = nullptr; return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) override {
        UINT64 id = 0;
        if (gen != g_wvGen || !args || FAILED(args->get_NavigationId(&id)) || !g_wvPendingNav || id != g_wvPendingNav) return S_OK;
        g_wvPendingNav = 0;
        BOOL ok = FALSE;
        HRESULT hr = args->get_IsSuccess(&ok);
        ComPtr<ICoreWebView2NavigationCompletedEventArgs2> detail;
        int status = 0;
        if (SUCCEEDED(args->QueryInterface(IID_PPV_ARGS(&detail)))) detail->get_HttpStatusCode(&status);
        if (FAILED(hr) || !ok || status >= 400) {
            COREWEBVIEW2_WEB_ERROR_STATUS reason{};
            args->get_WebErrorStatus(&reason);
            if (FAILED(hr)) recordInitFailure("Navigate", hr);
            else if (g_wvFailure.empty()) {
                g_wvFailure = "webview-init-failed: Navigate failed for " + toUtf8(g_wvPendingUrl.c_str())
                    + " (HTTP " + std::to_string(status) + ", WebErrorStatus " + std::to_string((int)reason) + ")";
            }
            return S_OK;
        }
        g_wvNavDone = true;
        g_navigationSeq = ++g_uiDirtySeq;
        flushOutgoing();
        kickCaptureIfNeeded();
        return S_OK;
    }
};

// 只许导航到映射的虚拟主机（https://<host>/...）和 about:blank：file://、外部网站一律取消。
// 页面能 postMessage 给游戏，外部页面进来就等于外人能给游戏发消息；file:// 页面还能读本机别的文件
static bool navAllowed(const std::wstring& uri) {
    if (uri == L"about:blank") return true;
    for (const auto& m : g_wvHostMappings) {
        std::wstring prefix = L"https://" + m.first;
        if (uri.size() < prefix.size() || _wcsnicmp(uri.c_str(), prefix.c_str(), prefix.size()) != 0) continue;
        if (uri.size() == prefix.size()) return true;
        wchar_t c = uri[prefix.size()];
        if (c == L'/' || c == L'?' || c == L'#') return true;
    }
    return false;
}

struct NavStartHandler final : ICoreWebView2NavigationStartingEventHandler {
    std::atomic<ULONG> ref{1};
    uint32_t gen = g_wvGen;
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2NavigationStartingEventHandler) { *ppv = this; AddRef(); return S_OK; }
        *ppv = nullptr; return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) override {
        LPWSTR uri = nullptr;
        bool ok = false;
        if (SUCCEEDED(args->get_Uri(&uri)) && uri) { ok = navAllowed(uri); CoTaskMemFree(uri); }
        // A blocked link must leave the current local page usable. Ignore its
        // completion and any late completion from a replaced WebView.
        UINT64 id = 0;
        if (gen != g_wvGen || !ok || FAILED(args->get_NavigationId(&id))) args->put_Cancel(TRUE);
        else {
            g_wvPendingNav = id;
            g_wvNavDone = false;
            g_boxMode = false;
            g_boxes.clear();
            clearDeferredPointer();
        }
        return S_OK;
    }
};

// 页面开新窗口（window.open、target=_blank）一律不开
struct NewWindowHandler final : ICoreWebView2NewWindowRequestedEventHandler {
    std::atomic<ULONG> ref{1};
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2NewWindowRequestedEventHandler) { *ppv = this; AddRef(); return S_OK; }
        *ppv = nullptr; return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) override {
        args->put_Handled(TRUE);
        return S_OK;
    }
};

// 浏览器进程或页面的渲染进程没了：页面再也不会发消息、不会重绘。和起不来一样由下一次 syncCapture / pollMessages 报出
// （webview-process-failed），否则 UI 静悄悄地冻住。GPU / 工具进程退出 WebView2 会自己重启，不算
struct ProcessFailedHandler final : ICoreWebView2ProcessFailedEventHandler {
    std::atomic<ULONG> ref{1};
    uint32_t gen = g_wvGen;
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2ProcessFailedEventHandler) { *ppv = this; AddRef(); return S_OK; }
        *ppv = nullptr; return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2*, ICoreWebView2ProcessFailedEventArgs* args) override {
        COREWEBVIEW2_PROCESS_FAILED_KIND kind{};
        if (gen != g_wvGen || !args || FAILED(args->get_ProcessFailedKind(&kind))) return S_OK;
        const char* what = kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED ? "the WebView2 browser process exited"
            : kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED ? "the page's render process exited" : nullptr;
        if (what && g_wvFailure.empty()) g_wvFailure = std::string("webview-process-failed: ") + what + "; the UI page is gone (load it again)";
        return S_OK;
    }
};

// Composition controls can take keyboard focus after a mouse click. Never activate
// a background app, and leave text fields and other keyboard widgets alone.
static void focusGameWindow() {
    auto* main = findViewport(0);
    if (main && main->hwnd && GetForegroundWindow() == main->hwnd && GetFocus() != main->hwnd)
        SetFocus(main->hwnd);
}

struct MsgHandler final : ICoreWebView2WebMessageReceivedEventHandler {
    std::atomic<ULONG> ref{1};
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2WebMessageReceivedEventHandler) { *ppv = this; AddRef(); return S_OK; }
        *ppv = nullptr; return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) override {
        LPWSTR json = nullptr;
        if (SUCCEEDED(args->get_WebMessageAsJson(&json)) && json) {
            std::string s = toUtf8(json);
            CoTaskMemFree(json);
            // Intercept internal render-dirty ping from the page without exposing it to game message polling.
            if (s == "{\"__wvDirty\":1}" || s.starts_with("{\"__wvDirty\":")) {
                g_boxMode = false;
                g_uiDirtySeq++;
                kickCaptureIfNeeded();
            } else if (s.starts_with(R"({"__wvBoxes":[)")) {
                // Coordinates are millionths of the CSS viewport, independent of monitor DPI.
                auto values = s.substr(s.find('[') + 1);
                std::replace(values.begin(), values.end(), ',', ' ');
                std::istringstream input(values);
                g_boxes.clear();
                RECT r;
                while (input >> r.left >> r.top >> r.right >> r.bottom) {
                    if (g_boxes.size() >= 256) break;
                    g_boxes.push_back(r);
                }
                input.clear();
                std::string tail;
                g_boxMode = (input >> tail) && tail == "]}";
                ++g_uiDirtySeq;
                kickCaptureIfNeeded();
            } else if (s == "{\"__wvReturnFocus\":1}") {
                focusGameWindow();
            } else if (g_wvInQueue.size() >= kWvInMaxMessages || g_wvInBytes + s.size() > kWvInMaxBytes) {
                g_wvInDropped++;
            } else {
                g_wvInBytes += s.size();
                g_wvInQueue.push_back(std::move(s));
            }
        }
        return S_OK;
    }
};

// Presentation can change while a click is in flight. Never reparent keyboard
// input to the invisible capture host when changing the visual target.
static void useCaptureLayer() {
    if (g_windowTarget) g_windowTarget->SetRoot(nullptr);
    g_wvComp->put_RootVisualTarget(g_dcompVisual.Get());
    g_dcompDev->Commit();
    g_windowVisual.Reset();
    g_windowTarget.Reset();
    ++g_uiDirtySeq;
    kickCaptureIfNeeded();
}

static void attachLayer() {
    ComPtr<IDCompositionTarget> target;
    ComPtr<IDCompositionVisual> visual;
    const bool requested = wantsWindowOverlay();
    auto* main = findViewport(0);
    g_waitingForWindow = !main || !main->hwnd;
    g_waitingForMask = false;
    // Even with capture presentation the SDL window receives the input. WebView
    // may have been created before it existed (loading screen).
    if (!g_waitingForWindow) {
        const auto hr = g_wvCtrl->put_ParentWindow(main->hwnd);
        if (FAILED(hr)) { recordInitFailure("set UI input window", hr); return; }
    }
    g_overlayReason = !requested ? "disabled" : g_waitingForWindow ? "no-window" : "attach-failed";
    if (requested && !g_waitingForWindow &&
        SUCCEEDED(g_dcompDev->CreateTargetForHwnd(main->hwnd, TRUE, &target)) &&
        SUCCEEDED(g_dcompDev->CreateVisual(&visual)) &&
        SUCCEEDED(target->SetRoot(visual.Get())) &&
        SUCCEEDED(g_wvComp->put_RootVisualTarget(visual.Get())) &&
        SUCCEEDED(g_dcompDev->Commit())) {
        g_overlayReason = "attached";
        g_windowTarget = std::move(target);
        g_windowVisual = std::move(visual);
        return;
    }
    useCaptureLayer();
}

struct CompCtrlHandler final : ICoreWebView2CreateCoreWebView2CompositionControllerCompletedHandler {
    std::atomic<ULONG> ref{1};
    uint32_t gen = g_wvGen;
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2CreateCoreWebView2CompositionControllerCompletedHandler) { *ppv = this; AddRef(); return S_OK; }
        *ppv = nullptr; return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE Invoke(HRESULT hr, ICoreWebView2CompositionController* compCtrl) override {
        if (gen != g_wvGen || !g_wvHost) return S_OK;   // 发起它的 WebView 已经 destroy：晚到的回调不算失败
        if (FAILED(hr) || !compCtrl) { recordInitFailure("CreateCoreWebView2CompositionController", FAILED(hr) ? hr : E_POINTER); return S_OK; }
        g_wvComp = compCtrl;
        HRESULT qhr = g_wvComp.As(&g_wvCtrl);
        if (FAILED(qhr)) { recordInitFailure("ICoreWebView2Controller query", qhr); return S_OK; }
        HRESULT ghr = g_wvCtrl->get_CoreWebView2(&g_wv);
        if (FAILED(ghr) || !g_wv) { recordInitFailure("get_CoreWebView2", FAILED(ghr) ? ghr : E_POINTER); return S_OK; }

        // Keep WebView background transparent so the 3D scene composites behind it.
        ComPtr<ICoreWebView2Controller2> ctrl2;
        if (SUCCEEDED(g_wvCtrl.As(&ctrl2))) {
            COREWEBVIEW2_COLOR transparent{ 0, 0, 0, 0 };
            ctrl2->put_DefaultBackgroundColor(transparent);
        }

        attachLayer();

        RECT bounds{ 0, 0, g_wvW, g_wvH };
        g_wvCtrl->put_Bounds(bounds);
        g_wvCtrl->put_IsVisible(TRUE);

        if (g_wv) {
            ComPtr<ICoreWebView2Settings> settings;
            if (SUCCEEDED(g_wv->get_Settings(&settings)) && settings) {
                settings->put_AreDefaultContextMenusEnabled(FALSE);
                settings->put_IsStatusBarEnabled(FALSE);
                settings->put_IsZoomControlEnabled(FALSE);
                // DevTools 能在页面里跑任意脚本；只在调试环境变量下开
                settings->put_AreDevToolsEnabled(_wgetenv(L"THREEDOG_WEBVIEW_DEVTOOLS") ? TRUE : FALSE);
            }
            applyHostMappings();

            EventRegistrationToken tok{};
            ComPtr<MsgHandler> mh; mh.Attach(new MsgHandler());
            g_wv->add_WebMessageReceived(mh.Get(), &tok);
            // 导航限制必须在第一次 Navigate 之前挂上
            ComPtr<NavStartHandler> nsh; nsh.Attach(new NavStartHandler());
            g_wv->add_NavigationStarting(nsh.Get(), &tok);
            ComPtr<NewWindowHandler> nwh; nwh.Attach(new NewWindowHandler());
            g_wv->add_NewWindowRequested(nwh.Get(), &tok);
            ComPtr<NavHandler> nh; nh.Attach(new NavHandler());
            g_wv->add_NavigationCompleted(nh.Get(), &tok);
            ComPtr<ProcessFailedHandler> pfh; pfh.Attach(new ProcessFailedHandler());
            g_wv->add_ProcessFailed(pfh.Get(), &tok);

            // Install before navigation so even the first game message can update a custom page.
            static constexpr auto observe = LR"JS(
                if (window === window.top) (() => {
                    let pending = false;
                    function flushDirty() {
                        if (!pending) return;
                        pending = false;
                        const nodes = document.querySelectorAll('[data-threedog-hit]');
                        if (!nodes.length || nodes.length > 256 || !innerWidth || !innerHeight) {
                            chrome.webview.postMessage({ __wvDirty: 1 });
                            return;
                        }
                        const boxes = [];
                        for (const node of nodes) {
                            const r = node.getBoundingClientRect();
                            if (!r.width || !r.height || getComputedStyle(node).visibility !== 'visible') continue;
                            boxes.push(r.left / innerWidth, r.top / innerHeight, r.right / innerWidth, r.bottom / innerHeight);
                        }
                        chrome.webview.postMessage({ __wvBoxes: boxes.map(v => Math.round(v * 1e6)) });
                    }
                    function markDirty() {
                        if (pending) return;
                        pending = true;
                        requestAnimationFrame(flushDirty);
                    }
                    document.addEventListener('click', event => {
                        const active = document.activeElement;
                        if (!event.detail || active?.isContentEditable) return;
                        if (active === document.body || (active instanceof HTMLButtonElement && event.composedPath().includes(active)))
                            chrome.webview.postMessage({ __wvReturnFocus: 1 });
                    }, true);
                    const observeLayout = () => {
                        if (!document.querySelector('[data-threedog-hit]')) return;
                        window.addEventListener('resize', markDirty);
                        document.addEventListener('scroll', markDirty, true);
                        const observer = new ResizeObserver(markDirty);
                        document.querySelectorAll('[data-threedog-hit]').forEach(n => observer.observe(n));
                    };
                    document.addEventListener('DOMContentLoaded', observeLayout);
                    window.__threedogCapture = { markDirty, flushDirty };
                    new MutationObserver(markDirty).observe(document, {
                        childList: true, subtree: true, attributes: true, characterData: true
                    });
                })();
            )JS";
            auto installed = Microsoft::WRL::Callback<ICoreWebView2AddScriptToExecuteOnDocumentCreatedCompletedHandler>(
                [generation = gen](HRESULT result, LPCWSTR) -> HRESULT {
                    if (generation != g_wvGen || !g_wv) return S_OK;
                    if (FAILED(result)) recordInitFailure("install UI observer", result);
                    else if (!g_wvPendingUrl.empty()) {
                        g_wvNavDone = false;
                        HRESULT nav = g_wv->Navigate(g_wvPendingUrl.c_str());
                        if (FAILED(nav)) recordInitFailure("Navigate", nav);
                    }
                    return S_OK;
                });
            HRESULT install = g_wv->AddScriptToExecuteOnDocumentCreated(observe, installed.Get());
            if (FAILED(install)) recordInitFailure("install UI observer", install);
        }
        return S_OK;
    }
};

struct EnvHandler final : ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler {
    std::atomic<ULONG> ref{1};
    uint32_t gen = g_wvGen;
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler) { *ppv = this; AddRef(); return S_OK; }
        *ppv = nullptr; return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE Invoke(HRESULT hr, ICoreWebView2Environment* env) override {
        if (gen != g_wvGen || !g_wvHost) return S_OK;   // 发起它的 WebView 已经 destroy：晚到的回调不算失败
        if (FAILED(hr) || !env) { recordInitFailure("CreateCoreWebView2EnvironmentWithOptions (async)", FAILED(hr) ? hr : E_POINTER); return S_OK; }
        g_wvEnv = env;
        ComPtr<ICoreWebView2Environment3> env3;
        HRESULT qhr = g_wvEnv.As(&env3);
        if (FAILED(qhr)) { recordInitFailure("ICoreWebView2Environment3 query (WebView2 Runtime too old for composition hosting)", qhr); return S_OK; }
        ComPtr<CompCtrlHandler> ch; ch.Attach(new CompCtrlHandler());
        HRESULT chr = env3->CreateCoreWebView2CompositionController(g_wvHost, ch.Get());
        if (FAILED(chr)) recordInitFailure("CreateCoreWebView2CompositionController", chr);
        return S_OK;
    }
};

bool webViewHasVisiblePixels() {
    kickCaptureIfNeeded();
    return g_uiHasVisible && g_uiPixW > 0 && g_uiPixH > 0;
}

void webViewCompositeOver(nvrhi::ITexture* sceneSrc, uint32_t srcId, nvrhi::ITexture* dst, uint32_t dstId) {
    if (!webViewHasVisiblePixels() || !g_nv) return;
    if (!g_uiTex || g_uiTex->getDesc().width != g_uiPixW || g_uiTex->getDesc().height != g_uiPixH) {
        if (g_uiTex) g_frames[g_frameIdx].pendingRelease.push_back(std::move(g_uiTex));
        nvrhi::TextureDesc td;
        td.width = g_uiPixW;
        td.height = g_uiPixH;
        td.format = nvrhi::Format::BGRA8_UNORM;
        td.initialState = nvrhi::ResourceStates::ShaderResource;
        td.keepInitialState = true;
        td.debugName = "webview-ui";
        g_uiTex = g_nv->createTexture(td);
        if (!g_uiTex) fail("createTexture(webview-ui) failed");
        g_uiGpuDirty = true;
    }
    nvrhi::ITexture* uiTex = g_uiTex.Get();
    if (g_uiGpuDirty) {
        g_uiGpuDirty = false;
        RgScope up;
        rgUseTex(0, uiTex, nvrhi::TextureSubresourceSet(0, 1, 0, 1), nvrhi::ResourceStates::CopyDest);
        size_t row = (size_t)g_uiPixW * 4;
        size_t total = row * g_uiPixH;
        std::vector<uint8_t> copy(g_uiPixels.data(), g_uiPixels.data() + total);
        rgFn([uiTex, copy = std::move(copy), row, total] {
            g_cl->writeTexture(uiTex, 0, 0, copy.data(), row, total);
        }, total);
    }
    const auto& dd = dst->getDesc();
    auto pipeline = fullscreenPipeline(g_uiCompPass, "webviewComposite",
        nvrhi::BindingLayoutDesc().setVisibility(nvrhi::ShaderType::Pixel).setRegisterSpace(0)
            .addItem(nvrhi::BindingLayoutItem::Texture_SRV(0))
            .addItem(nvrhi::BindingLayoutItem::Texture_SRV(1))
            .addItem(nvrhi::BindingLayoutItem::Sampler(0)),
        R"(
Texture2D<float4> sceneTex : register(t0);
Texture2D<float4> uiTex : register(t1);
SamplerState linSamp : register(s0);
float4 main(float4 pos : SV_Position) : SV_Target0 {
    int3 p = int3(int2(pos.xy), 0);
    float4 bg = sceneTex.Load(p);
    uint uw, uh, sw, sh;
    uiTex.GetDimensions(uw, uh);
    sceneTex.GetDimensions(sw, sh);
    float4 ui = (uw == sw && uh == sh) ? uiTex.Load(p) : uiTex.SampleLevel(linSamp, pos.xy / float2(sw, sh), 0);
    return float4(ui.rgb + bg.rgb * (1.0 - ui.a), ui.a + bg.a * (1.0 - ui.a));
})", dd.format, false);
    if (!g_uiSampler) {
        nvrhi::SamplerDesc sdesc;
        sdesc.setAllAddressModes(nvrhi::SamplerAddressMode::Clamp);
        sdesc.setAllFilters(true);
        g_uiSampler = g_nv->createSampler(sdesc);
    }
    nvrhi::FramebufferDesc fd;
    fd.addColorAttachment(nvrhi::FramebufferAttachment().setTexture(dst));
    auto fb = g_nv->createFramebuffer(fd);
    auto bs = g_nv->createBindingSet(nvrhi::BindingSetDesc()
        .addItem(nvrhi::BindingSetItem::Texture_SRV(0, sceneSrc))
        .addItem(nvrhi::BindingSetItem::Texture_SRV(1, uiTex))
        .addItem(nvrhi::BindingSetItem::Sampler(0, g_uiSampler)), g_uiCompPass.layout);
    RgScope comp("ui-composite", "render");
    rgUseTex(srcId, sceneSrc, nvrhi::TextureSubresourceSet(0, 1, 0, 1), nvrhi::ResourceStates::ShaderResource);
    rgUseTex(0, uiTex, nvrhi::TextureSubresourceSet(0, 1, 0, 1), nvrhi::ResourceStates::ShaderResource);
    if (dstId) rgWrite(dstId);
    rgUseFramebuffer(fb);
    float w = (float)dd.width, h = (float)dd.height;
    rgFn([pipeline, fb, bs, w, h] {
        nvrhi::GraphicsState gs;
        gs.pipeline = pipeline.Get(); gs.framebuffer = fb; gs.bindings = { bs };
        gs.viewport.addViewportAndScissorRect(nvrhi::Viewport(0.f, w, 0.f, h, 0.f, 1.f));
        g_cl->setGraphicsState(gs);
        nvrhi::DrawArguments da; da.vertexCount = 3; da.instanceCount = 1;
        g_cl->draw(da);
    });
}

MaskStatus webViewPointerMask(bool start) {
    if (!webViewDirect() || !g_wvNavDone) return start ? MaskStatus::Ready : MaskStatus::Cancel;
    const auto now = std::chrono::steady_clock::now();
    if (directBoxes()) return MaskStatus::Ready;
    if (start) {
        if (g_uiCapturedSeq == g_uiDirtySeq) return MaskStatus::Ready;
        g_clickSeq = g_uiDirtySeq;
        g_clickStarted = now;
        ++g_maskWaits;
    }
    // Target a fixed revision so a continuously updating page cannot starve a click.
    if (g_uiCapturedSeq >= g_clickSeq) {
        g_lastMaskWaitMs = std::chrono::duration<double, std::milli>(now - g_clickStarted).count();
        return MaskStatus::Ready;
    }
    if (now - g_clickStarted >= std::chrono::milliseconds(100)) {
        g_overlayReason = "mask-timeout";
        g_waitingForMask = true;
        useCaptureLayer();
        return MaskStatus::Cancel;
    }
    kickCaptureIfNeeded(true);
    return MaskStatus::Pending;
}

static bool hitTestAlpha(int x, int y) {
    if (directBoxes() && g_wvW > 0 && g_wvH > 0) {
        if (x < 0 || y < 0 || x >= g_wvW || y >= g_wvH) return false;
        POINT p{ LONG((x + 0.5) * 1e6 / g_wvW), LONG((y + 0.5) * 1e6 / g_wvH) };
        for (const auto& box : g_boxes) if (PtInRect(&box, p)) return true;
        return false;
    }
    if (!g_uiHasVisible || g_uiPixW == 0 || g_uiPixH == 0 || g_wvW <= 0 || g_wvH <= 0) return false;
    if (x < 0 || y < 0 || x >= g_wvW || y >= g_wvH) return false;
    uint32_t px = (uint32_t)((uint64_t)x * g_uiPixW / (uint64_t)g_wvW);
    uint32_t py = (uint32_t)((uint64_t)y * g_uiPixH / (uint64_t)g_wvH);
    if (px >= g_uiPixW) px = g_uiPixW - 1;
    if (py >= g_uiPixH) py = g_uiPixH - 1;
    return g_uiPixels[((size_t)py * g_uiPixW + px) * 4 + 3] > 8;
}

static COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS heldToVKeys(uint32_t held) {
    COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS vk = COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_NONE;
    if (held & 1u) vk = (COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS)(vk | COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_LEFT_BUTTON);
    if (held & 2u) vk = (COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS)(vk | COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_MIDDLE_BUTTON);
    if (held & 4u) vk = (COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS)(vk | COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_RIGHT_BUTTON);
    return vk;
}

bool webViewRouteMouse(const char* type, int button, int x, int y, double wheelY, double wheelX) {
    if (!g_wvComp || !g_wvNavDone || !type) return false;
    if (strcmp(type, "mousemove") == 0) {
        g_lastMouseX = x;
        g_lastMouseY = y;
        g_wvComp->SendMouseInput(COREWEBVIEW2_MOUSE_EVENT_KIND_MOVE, heldToVKeys(g_uiHeldButtons), 0, POINT{ x, y });
        // Consume motion while a UI button drag is active so the 3D camera does not rotate underneath.
        return g_uiHeldButtons != 0;
    }
    if (strcmp(type, "mousedown") == 0) {
        if (button < 0 || button > 2) return false;
        if (!hitTestAlpha(x, y)) {
            focusGameWindow();
            return false;
        }
        g_lastMouseX = x;
        g_lastMouseY = y;
        g_uiHeldButtons |= (1u << button);
        COREWEBVIEW2_MOUSE_EVENT_KIND kind = button == 0 ? COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_DOWN
            : button == 1 ? COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_DOWN
            : COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_DOWN;
        g_wvComp->SendMouseInput(kind, heldToVKeys(g_uiHeldButtons), 0, POINT{ x, y });
        // Coalesce burst input events; capture kicks on poll/present/sync.
        g_uiDirtySeq++;
        return true;
    }
    if (strcmp(type, "mouseup") == 0) {
        if (button < 0 || button > 2) return false;
        uint32_t mask = 1u << button;
        if ((g_uiHeldButtons & mask) == 0) return false;
        g_lastMouseX = x;
        g_lastMouseY = y;
        g_uiHeldButtons &= ~mask;
        COREWEBVIEW2_MOUSE_EVENT_KIND kind = button == 0 ? COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_UP
            : button == 1 ? COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_UP
            : COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_UP;
        g_wvComp->SendMouseInput(kind, heldToVKeys(g_uiHeldButtons), 0, POINT{ x, y });
        g_uiDirtySeq++;
        return true;
    }
    if (strcmp(type, "wheel") == 0) {
        if (!hitTestAlpha(x, y)) return false;
        const auto keys = heldToVKeys(g_uiHeldButtons);
        if (wheelY) g_wvComp->SendMouseInput(COREWEBVIEW2_MOUSE_EVENT_KIND_WHEEL, keys,
            (UINT32)(int32_t)(wheelY * 120.0), POINT{ x, y });
        if (wheelX) g_wvComp->SendMouseInput(COREWEBVIEW2_MOUSE_EVENT_KIND_HORIZONTAL_WHEEL, keys,
            (UINT32)(int32_t)(wheelX * 120.0), POINT{ x, y });
        g_uiDirtySeq++;
        return true;
    }
    return false;
}

void webViewCancelMouseHold() {
    if (!g_uiHeldButtons) return;
    if (g_wvComp && g_wvNavDone) {
        for (int b = 0; b < 3; b++) {
            uint32_t mask = 1u << b;
            if ((g_uiHeldButtons & mask) == 0) continue;
            g_uiHeldButtons &= ~mask;
            COREWEBVIEW2_MOUSE_EVENT_KIND kind = b == 0 ? COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_UP
                : b == 1 ? COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_UP
                : COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_UP;
            g_wvComp->SendMouseInput(kind, heldToVKeys(g_uiHeldButtons), 0, POINT{ g_lastMouseX, g_lastMouseY });
        }
    }
    g_uiHeldButtons = 0;
}

void ShutdownWebView() {
    clearDeferredPointer();
    g_waitingForWindow = false;
    g_waitingForMask = false;
    g_overlayReason = "disabled";
    g_changedAt = {};
    g_boxMode = false;
    g_boxes.clear();
    g_clickSeq = g_maskWaits = 0;
    g_lastMaskWaitMs = 0;
    g_wvNavDone = false;
    g_wvPendingNav = 0;
    g_wvFailure.clear();
    g_wvGen++;
    g_wvPendingUrl.clear();
    g_wvHostMappings.clear();
    g_wvOutQueue.clear();
    g_wvInQueue.clear();
    g_wvInBytes = 0;
    g_uiDirtySeq = g_navigationSeq = 0;
    g_uiCapturedSeq = 0;
    g_observedSeq = 0;
    g_captureCount = 0;
    g_lastCaptureMs = 0;
    g_captureInFlight = false;
    g_uiPixels.clear();
    g_uiPixW = 0;
    g_uiPixH = 0;
    g_uiHasVisible = false;
    g_uiGpuDirty = false;
    g_lastMouseX = 0;
    g_lastMouseY = 0;
    g_uiHeldButtons = 0;

    g_uiCompPass = FullscreenPass{};
    g_uiSampler = nullptr;
    if (g_uiTex) {
        if (g_nv) g_frames[g_frameIdx].pendingRelease.push_back(std::move(g_uiTex));
        else g_uiTex = nullptr;
    }
    g_wic.Reset();

    if (g_wvCtrl) {
        g_wvCtrl->Close();
        g_wvCtrl.Reset();
    }
    g_wvComp.Reset();
    g_wv.Reset();
    g_wvEnv.Reset();
    g_windowVisual.Reset();
    g_windowTarget.Reset();
    g_dcompVisual.Reset();
    g_dcompTarget.Reset();
    g_dcompDev.Reset();
    if (g_wvHost) {
        DestroyWindow(g_wvHost);
        g_wvHost = nullptr;
    }
}

// 进程的创建时间（FILETIME 的 64 位值）：和 pid 一起认一个进程，pid 被重用也认得出
static uint64_t processStartTime(HANDLE proc) {
    FILETIME c{}, e{}, k{}, u{};
    if (!GetProcessTimes(proc, &c, &e, &k, &u)) return 0;
    return ((uint64_t)c.dwHighDateTime << 32) | c.dwLowDateTime;
}

// 每个宿主进程一个用户数据目录 <base>\<pid>-<创建时间>。
// 为什么不共用一个：WebView2 里同一个用户数据目录就是同一个会话、同一个浏览器进程，别的宿主进程用同一目录时会接到
// 已经在跑的那个浏览器进程上（learn.microsoft.com/microsoft-edge/webview2/concepts/user-data-folder「How many UDFs are created?」、
// concepts/process-model）。浏览器进程是第一个宿主起的子进程，落在它的 kill-on-close Job 里（addon.cpp killChildrenOnExit）：
// 第一个宿主一退，浏览器进程跟着被杀，接在上面的其他宿主的页面就静悄悄地停了（正在起的那个永远等不到 NavigationCompleted）。
// 文档对不需要共享数据的 WebView 推荐用不同的目录（同页「Avoid running too many folders at once」）；一个游戏进程只有一个，不算多。
// 页面没有要跨次保留的数据（存档、设置走 Node 侧的文件），所以按进程分开不丢东西。
// Reclaim only a directory we created. A PID prefix, an inaccessible process
// or a relative fallback next to the game does not establish ownership.
static constexpr auto kWebViewOwner = L".3dog-webview-owner-v1";

static std::wstring sessionFolderName(DWORD pid, uint64_t start) {
    wchar_t name[48];
    swprintf_s(name, L"%lu-%llx", pid, (unsigned long long)start);
    return name;
}

static bool ordinaryPath(const std::filesystem::path& p, bool directory) {
    const DWORD attr = GetFileAttributesW(p.c_str());
    return attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_REPARSE_POINT)
        && !!(attr & FILE_ATTRIBUTE_DIRECTORY) == directory;
}

static bool exitedSession(const std::wstring& name) {
    unsigned long pid = 0;
    unsigned long long start = 0;
    if (swscanf_s(name.c_str(), L"%lu-%llx", &pid, &start) != 2 || !pid || !start ||
        name != sessionFolderName(pid, start)) return false;
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!h) return GetLastError() == ERROR_INVALID_PARAMETER;
    const auto actual = processStartTime(h);
    DWORD code = 0;
    const bool exited = GetExitCodeProcess(h, &code) && (code != STILL_ACTIVE || (actual && actual != start));
    CloseHandle(h);
    return exited;
}

static std::wstring perProcessUserDataFolder(const std::filesystem::path& base) {
    namespace fs = std::filesystem;
    if (base.is_absolute() && ordinaryPath(base.parent_path(), true) && ordinaryPath(base, true)) {
        std::error_code ec;
        for (fs::directory_iterator it(base, ec), end; !ec && it != end; it.increment(ec)) {
            const auto& p = it->path();
            if (!ordinaryPath(p, true) || !ordinaryPath(p / kWebViewOwner, false) ||
                !exitedSession(p.filename().wstring())) continue;
            // Browser shutdown may still lock a child. Leave the marker for a later retry.
            std::error_code cleanup;
            for (fs::directory_iterator child(p, cleanup); !cleanup && child != end; child.increment(cleanup)) {
                if (child->path().filename() == kWebViewOwner) continue;
                fs::remove_all(child->path(), cleanup);
                if (cleanup) break;
            }
            if (!cleanup && fs::remove(p / kWebViewOwner, cleanup)) fs::remove(p, cleanup);
        }
    }
    return (base / sessionFolderName(GetCurrentProcessId(), processStartTime(GetCurrentProcess()))).wstring();
}

static Napi::Value JsCreateWebView(const Napi::CallbackInfo& i) {
    std::wstring url = toWide(str(i[0]));
    int w = i[1].As<Napi::Number>().Int32Value();
    int h = i[2].As<Napi::Number>().Int32Value();
    if (w <= 0 || h <= 0) fail("createWebView width and height must be positive");

    if (i.Length() >= 4 && i[3].IsObject() && !i[3].IsNull()) {
        g_wvHostMappings.clear();
        auto obj = i[3].As<Napi::Object>();
        auto keys = obj.GetPropertyNames();
        for (uint32_t k = 0; k < keys.Length(); k++) {
            std::string host = keys.Get(k).As<Napi::String>().Utf8Value();
            std::string folder = obj.Get(host).As<Napi::String>().Utf8Value();
            g_wvHostMappings.emplace_back(toWide(host), toWide(folder));
        }
    }

    g_wvW = w;
    g_wvH = h;
    clearDeferredPointer();
    g_wvPendingUrl = url;

    if (g_wv) {
        if (g_wvHost) SetWindowPos(g_wvHost, HWND_BOTTOM, 0, 0, w, h, SWP_NOACTIVATE);
        if (g_wvCtrl) g_wvCtrl->put_Bounds(RECT{ 0, 0, w, h });
        applyHostMappings();
        g_wvNavDone = false;
        g_wvPendingNav = 0;
        const HRESULT hr = g_wv->Navigate(url.c_str());
        if (FAILED(hr)) { recordInitFailure("Navigate", hr); throwIfFailed(); }
        return i.Env().Undefined();
    }

    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

    HINSTANCE hInst = GetModuleHandleW(nullptr);
    if (!g_wvClassReg) {
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = WebViewOffscreenProc;
        wc.hInstance = hInst;
        wc.lpszClassName = L"ThreedogWebViewOffscreen";
        RegisterClassExW(&wc);
        g_wvClassReg = true;
    }

    if (!g_wvHost) {
        // Keep host at (0,0) with alpha=1 at HWND_BOTTOM so DWM ticks vsync BeginFrame at 60/120Hz without stealing input or focus.
        g_wvHost = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_LAYERED,
            L"ThreedogWebViewOffscreen", L"",
            WS_POPUP,
            0, 0, w, h, nullptr, nullptr, hInst, nullptr);
        if (!g_wvHost) fail("CreateWindowExW for WebView2 offscreen host failed");
        SetLayeredWindowAttributes(g_wvHost, 0, 1, LWA_ALPHA);
        SetWindowPos(g_wvHost, HWND_BOTTOM, 0, 0, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);

        if (FAILED(DCompositionCreateDevice(nullptr, IID_PPV_ARGS(&g_dcompDev))) ||
            FAILED(g_dcompDev->CreateTargetForHwnd(g_wvHost, TRUE, &g_dcompTarget)) ||
            FAILED(g_dcompDev->CreateVisual(&g_dcompVisual)) ||
            FAILED(g_dcompTarget->SetRoot(g_dcompVisual.Get())) ||
            FAILED(g_dcompDev->Commit())) {
            fail("DirectComposition setup for WebView2 failed");
        }
    }

    std::wstring userData;
    // THREEDOG_WEBVIEW_DATA_DIR 指定用户数据目录（原样用，不按进程分；测试用它给一个建不出来的目录、或给子进程一个认得出的目录）
    // 用 GetEnvironmentVariableW 而不是 _wgetenv：Node 改 process.env 走的是 Win32 环境块，CRT 的副本看不到删除
    wchar_t forced[MAX_PATH * 4];
    DWORD fn = GetEnvironmentVariableW(L"THREEDOG_WEBVIEW_DATA_DIR", forced, (DWORD)std::size(forced));
    const bool managed = fn == 0;
    if (!managed) {
        if (fn >= std::size(forced)) {
            recordInitFailure("WebView data directory", HRESULT_FROM_WIN32(ERROR_FILENAME_EXCED_RANGE));
            throwIfFailed();
        }
        userData = forced;
    } else {
        wchar_t root[MAX_PATH * 4];
        DWORD size = GetEnvironmentVariableW(L"LOCALAPPDATA", root, (DWORD)std::size(root));
        if (!size || size >= std::size(root) || !std::filesystem::path(root).is_absolute())
            size = GetTempPathW((DWORD)std::size(root), root);
        if (!size || size >= std::size(root) || !std::filesystem::path(root).is_absolute()) {
            recordInitFailure("WebView cache root", HRESULT_FROM_WIN32(ERROR_BAD_PATHNAME));
            throwIfFailed();
        }
        userData = perProcessUserDataFolder(std::filesystem::path(root) / L"threedog-native" / L"webview2");
    }

    // 先自己把目录建出来：目录建不出来（没有写权限、路径上有同名文件）时 WebView2 不会马上报错，
    // 而是浏览器进程起不来，一分多钟后控制器回调才给 CO_E_SERVER_EXEC_FAILURE；这里当场带系统错误码报出来
    {
        wchar_t full[MAX_PATH * 4];
        DWORD n = GetFullPathNameW(userData.c_str(), (DWORD)std::size(full), full, nullptr);
        int err = (n > 0 && n < std::size(full)) ? SHCreateDirectoryExW(nullptr, full, nullptr) : ERROR_FILENAME_EXCED_RANGE;
        if (err != ERROR_SUCCESS && err != ERROR_ALREADY_EXISTS) {
            recordInitFailure(("create user data folder " + toUtf8(userData.c_str())).c_str(), HRESULT_FROM_WIN32(err));
            throwIfFailed();
        }
        userData = full;
        if (managed && err == ERROR_SUCCESS && ordinaryPath(full, true)) {
            const auto marker = std::filesystem::path(full) / kWebViewOwner;
            HANDLE f = CreateFileW(marker.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_HIDDEN, nullptr);
            if (f != INVALID_HANDLE_VALUE) CloseHandle(f);
        }
    }

    auto opts = Microsoft::WRL::Make<CoreWebView2EnvironmentOptions>();
    // Prevent Chromium from throttling or pausing offscreen rendering when occluded.
    std::wstring flags = L"--disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-features=CalculateNativeWinOcclusion";
    // CapturePreview can stall for seconds on GPU-backed offscreen pages. This only affects WebView2.
    const wchar_t* gpu = _wgetenv(L"THREEDOG_WEBVIEW_GPU");
    g_softwareUI = !(gpu && wcscmp(gpu, L"1") == 0);
    if (g_softwareUI) flags += L" --disable-gpu";
    opts->put_AdditionalBrowserArguments(flags.c_str());

    ComPtr<EnvHandler> eh; eh.Attach(new EnvHandler());
    HRESULT hr = CreateCoreWebView2EnvironmentWithOptions(nullptr, userData.c_str(), opts.Get(), eh.Get());
    if (FAILED(hr)) {
        recordInitFailure("CreateCoreWebView2EnvironmentWithOptions", hr);
        throwIfFailed();
    }
    return i.Env().Undefined();
}

static Napi::Value JsWebViewResize(const Napi::CallbackInfo& i) {
    int w = i[0].As<Napi::Number>().Int32Value();
    int h = i[1].As<Napi::Number>().Int32Value();
    if (w <= 0 || h <= 0) return i.Env().Undefined();
    g_wvW = w;
    g_wvH = h;
    if (g_wvHost) SetWindowPos(g_wvHost, HWND_BOTTOM, 0, 0, w, h, SWP_NOACTIVATE);
    if (g_wvCtrl) {
        RECT bounds{ 0, 0, w, h };
        g_wvCtrl->put_Bounds(bounds);
    }
    g_uiDirtySeq++;
    kickCaptureIfNeeded();
    return i.Env().Undefined();
}

static Napi::Value JsWebViewPostMessage(const Napi::CallbackInfo& i) {
    std::wstring json = toWide(str(i[0]));
    if (g_wv && g_wvNavDone) {
        g_wv->PostWebMessageAsJson(json.c_str());
    } else {
        g_wvOutQueue.push_back(std::move(json));
    }
    return i.Env().Undefined();
}

static Napi::Value JsWebViewPollMessages(const Napi::CallbackInfo& i) {
    // The engine's loading overlay can boot before SDL creates window zero.
    if (g_waitingForWindow && g_wvComp && findViewport(0) && findViewport(0)->hwnd) attachLayer();
    pumpWebViewMessages();
    throwIfFailed();
    // The timeout cancels stale input, not direct presentation for the entire
    // session. Resume it after the page settles or supplies explicit hit boxes.
    if (g_waitingForMask && g_wvNavDone && (g_boxMode || g_uiCapturedSeq == g_uiDirtySeq)) attachLayer();
    kickCaptureIfNeeded();
    auto env = i.Env();
    auto arr = Napi::Array::New(env, g_wvInQueue.size());
    for (size_t idx = 0; idx < g_wvInQueue.size(); idx++) {
        arr.Set((uint32_t)idx, Napi::String::New(env, g_wvInQueue[idx]));
    }
    g_wvInQueue.clear();
    g_wvInBytes = 0;
    return arr;
}

static Napi::Value JsWebViewHitTest(const Napi::CallbackInfo& i) {
    // Snapshot query. Synchronous tools can explicitly call webviewSyncCapture first.
    if (webViewDirect() && !directBoxes()) kickCaptureIfNeeded(true);
    int x = i[0].As<Napi::Number>().Int32Value();
    int y = i[1].As<Napi::Number>().Int32Value();
    return Napi::Boolean::New(i.Env(), hitTestAlpha(x, y));
}

static Napi::Value JsWebViewSendMouse(const Napi::CallbackInfo& i) {
    std::string type = str(i[0]);
    int button = i[1].As<Napi::Number>().Int32Value();
    const bool fallback = type == "wheel" && (!i[2].IsNumber() || !i[3].IsNumber());
    int x = fallback ? g_lastMouseX : i[2].As<Napi::Number>().Int32Value();
    int y = fallback ? g_lastMouseY : i[3].As<Napi::Number>().Int32Value();
    double wheelY = (i.Length() >= 5 && i[4].IsNumber()) ? i[4].As<Napi::Number>().DoubleValue() : 0.0;
    double wheelX = i[5].IsNumber() ? i[5].As<Napi::Number>().DoubleValue() : 0.0;
    return Napi::Boolean::New(i.Env(), webViewRouteMouse(type.c_str(), button, x, y, wheelY, wheelX));
}

static Napi::Value JsWebViewSyncCapture(const Napi::CallbackInfo& i) {
    int timeoutMs = (i.Length() >= 1 && i[0].IsNumber()) ? i[0].As<Napi::Number>().Int32Value() : 5000;
    bool force = (i.Length() >= 2 && i[1].IsBoolean()) ? i[1].As<Napi::Boolean>().Value() : false;
    // Drain queued page changes first. Wait for this page's requested image,
    // not for an animation to stop producing newer revisions.
    uint64_t requested = 0;
    const auto generation = g_wvGen;
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs > 0 ? timeoutMs : 0);
    for (;;) {
        pumpWebViewMessages();
        throwIfFailed();
        if (!g_wvHost) return Napi::Boolean::New(i.Env(), true);
        if (generation != g_wvGen) return Napi::Boolean::New(i.Env(), false);
        flushOutgoing();
        if (g_wvNavDone && g_wvOutQueue.empty()) {
            if (!requested || requested < g_navigationSeq) {
                if (force || !g_uiDirtySeq) ++g_uiDirtySeq;
                requested = g_uiDirtySeq;
            }
            if (g_uiCapturedSeq >= requested) return Napi::Boolean::New(i.Env(), true);
            kickCaptureIfNeeded(true);
        }
        if (std::chrono::steady_clock::now() >= deadline) return Napi::Boolean::New(i.Env(), false);
        Sleep(2);
    }
}

static Napi::Value JsWebViewMarkDirty(const Napi::CallbackInfo& i) {
    g_uiDirtySeq++;
    kickCaptureIfNeeded(true);
    return i.Env().Undefined();
}

static Napi::Value JsWebViewIsReady(const Napi::CallbackInfo& i) {
    pumpWebViewMessages();
    throwIfFailed();
    return Napi::Boolean::New(i.Env(), !g_wvHost || g_wvNavDone);
}

static Napi::Value JsWebViewEval(const Napi::CallbackInfo& i) {
    const char* packed = std::getenv("THREEDOG_PACKED");
    const char* dev = std::getenv("THREEDOG_DEV");
    if ((packed && std::string(packed) == "1") || !(dev && std::string(dev) == "1")) {
        fail("webviewEval disabled outside dev mode");
    }
    pumpWebViewMessages();
    throwIfFailed();
    if (!g_wv || !g_wvNavDone) return i.Env().Null();
    std::wstring script = toWide(str(i[0]));
    int timeoutMs = (i.Length() > 1 && i[1].IsNumber()) ? i[1].As<Napi::Number>().Int32Value() : 3000;
    if (timeoutMs < 10) timeoutMs = 10;
    if (timeoutMs > 30000) timeoutMs = 30000;
    struct State { bool done = false; HRESULT hr = S_OK; std::string result; };
    auto st = std::make_shared<State>();
    auto cb = Microsoft::WRL::Callback<ICoreWebView2ExecuteScriptCompletedHandler>(
        [st](HRESULT hr, LPCWSTR json) -> HRESULT {
            st->hr = hr;
            st->result = json ? toUtf8(json) : "null";
            st->done = true;
            return S_OK;
        });
    HRESULT hr = g_wv->ExecuteScript(script.c_str(), cb.Get());
    if (FAILED(hr)) fail("webviewEval ExecuteScript failed");
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    while (!st->done) {
        pumpWebViewMessages();
        throwIfFailed();
        if (st->done) break;
        if (std::chrono::steady_clock::now() >= deadline) fail("webviewEval timed out");
        Sleep(1);
    }
    if (FAILED(st->hr)) fail("webviewEval callback failed");
    return Napi::String::New(i.Env(), st->result);
}

static Napi::Value JsDestroyWebView(const Napi::CallbackInfo& i) {
    ShutdownWebView();
    return i.Env().Undefined();
}

void RegisterWebView(Napi::Env env, Napi::Object exports) {
    exports["createWebView"] = Napi::Function::New(env, JsCreateWebView);
    exports["webviewResize"] = Napi::Function::New(env, JsWebViewResize);
    exports["webviewPostMessage"] = Napi::Function::New(env, JsWebViewPostMessage);
    exports["webviewPollMessages"] = Napi::Function::New(env, JsWebViewPollMessages);
    exports["webviewCaptureStats"] = Napi::Function::New(env, [](const Napi::CallbackInfo& i) {
        auto stats = Napi::Object::New(i.Env());
        stats["overlayReason"] = Napi::String::New(i.Env(), g_overlayReason);
        stats["directBoxes"] = directBoxes();
        stats["maskWaits"] = (double)g_maskWaits;
        stats["lastMaskWaitMs"] = g_lastMaskWaitMs;
        stats["direct"] = webViewDirect();
        stats["captures"] = (double)g_captureCount;
        stats["lastCaptureMs"] = g_lastCaptureMs;
        stats["softwareRequested"] = g_softwareUI;
        return stats;
    });
    exports["webviewDroppedMessages"] = Napi::Function::New(env, [](const Napi::CallbackInfo& i) { return Napi::Number::New(i.Env(), (double)g_wvInDropped); });
    exports["webviewHitTest"] = Napi::Function::New(env, JsWebViewHitTest);
    exports["webviewSendMouse"] = Napi::Function::New(env, JsWebViewSendMouse);
    exports["webviewSyncCapture"] = Napi::Function::New(env, JsWebViewSyncCapture);
    exports["webviewMarkDirty"] = Napi::Function::New(env, JsWebViewMarkDirty);
    exports["webviewIsReady"] = Napi::Function::New(env, JsWebViewIsReady);
    exports["webviewEval"] = Napi::Function::New(env, JsWebViewEval);
    exports["destroyWebView"] = Napi::Function::New(env, JsDestroyWebView);
}
