// SDL3 窗口：建、关、全屏、相对鼠标。每个窗口一个 WindowViewport（common.h），按窗口号查；0 号是第一个窗口，活到 shutdown。
#include "common.h"
#include <windows.h>
#include <SDL3/SDL.h>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>

// unique_ptr：别处拿着的 WindowViewport* 在别的窗口增删时不失效
static std::map<uint32_t, std::unique_ptr<WindowViewport>> g_viewports;
static uint32_t g_nextWindowId = 0;
static bool g_sdlInit = false;

WindowViewport* findViewport(uint32_t id) {
    auto it = g_viewports.find(id);
    return it == g_viewports.end() ? nullptr : it->second.get();
}

WindowViewport* findViewportBySdlId(uint32_t sdlId) {
    for (auto& kv : g_viewports) if (kv.second->sdlId == sdlId) return kv.second.get();
    return nullptr;
}

uint32_t windowArg(const Napi::CallbackInfo& i, size_t k) {
    if (i.Length() <= k || i[k].IsUndefined()) return 0;
    return (uint32_t)unum(i[k], "window id", UINT32_MAX);
}

void ShutdownSwapChains() {
    for (auto& kv : g_viewports) ShutdownSwapChain(*kv.second);
}

static void destroyViewport(WindowViewport& v) {
    ShutdownSwapChain(v);
    if (v.win) SDL_DestroyWindow(v.win);
    v.win = nullptr;
    v.hwnd = nullptr;
}

// 拆除顺序：依附在窗口上的 WebView 和交换链先走，再毁窗口，最后关 SDL（手柄在 SDL_Quit 前关掉，否则指针悬空）
void ShutdownWindow() {
    ShutdownWebView();
    ShutdownSwapChains();
    ShutdownInput();
    for (auto& kv : g_viewports) destroyViewport(*kv.second);
    g_viewports.clear();
    g_nextWindowId = 0;
    if (g_sdlInit) {
        SDL_Quit();
        g_sdlInit = false;
    }
}

// 返回 { width, height, id }：第一个窗口是 0 号，之后的依次编号（关掉的号不再用）
static Napi::Value JsCreateWindow(const Napi::CallbackInfo& i) {
    auto env = i.Env();
    std::string title = i[0].As<Napi::String>().Utf8Value();
    int w = i[1].As<Napi::Number>().Int32Value();
    int h = i[2].As<Napi::Number>().Int32Value();
    if (!g_sdlInit) {
        if (!SDL_Init(SDL_INIT_VIDEO | SDL_INIT_GAMEPAD)) fail(std::string("SDL_Init failed: ") + SDL_GetError());
        g_sdlInit = true;
    }
    SDL_Window* win = SDL_CreateWindow(title.c_str(), w, h, SDL_WINDOW_RESIZABLE);
    if (!win) fail(std::string("SDL_CreateWindow failed: ") + SDL_GetError());
    HWND hwnd = (HWND)SDL_GetPointerProperty(SDL_GetWindowProperties(win), SDL_PROP_WINDOW_WIN32_HWND_POINTER, nullptr);
    if (!hwnd) { SDL_DestroyWindow(win); fail("failed to get Win32 HWND from SDL window"); }
    auto v = std::make_unique<WindowViewport>();
    v->id = g_nextWindowId++;
    v->sdlId = SDL_GetWindowID(win);
    v->win = win;
    v->hwnd = hwnd;
    SDL_RaiseWindow(win);
    ShowWindow(hwnd, SW_SHOWNORMAL);
    SwitchToThisWindow(hwnd, TRUE);
    SetForegroundWindow(hwnd);
    SetFocus(hwnd);
    int pw = w, ph = h;
    SDL_GetWindowSizeInPixels(win, &pw, &ph);
    uint32_t id = v->id;
    g_viewports[id] = std::move(v);
    auto out = Napi::Object::New(env);
    out["width"] = Napi::Number::New(env, pw);
    out["height"] = Napi::Number::New(env, ph);
    out["id"] = Napi::Number::New(env, id);
    return out;
}

// 关掉 0 号以外的一个窗口（先放它的交换链和后台缓冲）；0 号窗口跟设备一起在 shutdown 时关
static Napi::Value JsDestroyWindow(const Napi::CallbackInfo& i) {
    uint32_t id = windowArg(i, 0);
    if (id == 0) fail("destroyWindow: window 0 lives until shutdown");
    WindowViewport* v = findViewport(id);
    if (!v) return i.Env().Undefined();   // 已关：重复关无害
    destroyViewport(*v);
    g_viewports.erase(id);
    return i.Env().Undefined();
}

static Napi::Value JsIsFullscreen(const Napi::CallbackInfo& i) {
    WindowViewport* v = findViewport(windowArg(i, 0));
    return Napi::Boolean::New(i.Env(), v && (SDL_GetWindowFlags(v->win) & SDL_WINDOW_FULLSCREEN) != 0);
}

static Napi::Value JsSetFullscreen(const Napi::CallbackInfo& i) {
    WindowViewport* v = findViewport(windowArg(i, 1));
    if (!v) return Napi::Boolean::New(i.Env(), false);
    bool on = i[0].As<Napi::Boolean>().Value();
    bool ok = SDL_SetWindowFullscreen(v->win, on);
    SDL_SyncWindow(v->win);
    return Napi::Boolean::New(i.Env(), ok);
}

static Napi::Value JsIsRelativeMouse(const Napi::CallbackInfo& i) {
    WindowViewport* v = findViewport(windowArg(i, 0));
    return Napi::Boolean::New(i.Env(), v && SDL_GetWindowRelativeMouseMode(v->win));
}

static Napi::Value JsSetRelativeMouse(const Napi::CallbackInfo& i) {
    WindowViewport* v = findViewport(windowArg(i, 1));
    if (!v) return Napi::Boolean::New(i.Env(), false);
    bool on = i[0].As<Napi::Boolean>().Value();
    return Napi::Boolean::New(i.Env(), SDL_SetWindowRelativeMouseMode(v->win, on));
}

// 系统消息框（致命错误时给玩家看：设备丢了，画不出提示层）；阻塞到玩家点掉，只在有窗口的运行里用；挂在 0 号窗口上
static Napi::Value JsMessageBox(const Napi::CallbackInfo& i) {
    auto wide = [](const std::string& u) {
        int n = MultiByteToWideChar(CP_UTF8, 0, u.c_str(), -1, nullptr, 0);
        std::wstring w(n > 0 ? n : 1, L' ');
        if (n > 0) MultiByteToWideChar(CP_UTF8, 0, u.c_str(), -1, w.data(), n);
        return w;
    };
    std::wstring title = wide(i[0].As<Napi::String>().Utf8Value()), text = wide(i[1].As<Napi::String>().Utf8Value());
    WindowViewport* v = findViewport(0);
    MessageBoxW(v ? v->hwnd : nullptr, text.c_str(), title.c_str(), MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
    return i.Env().Undefined();
}

void RegisterWindow(Napi::Env env, Napi::Object exports) {
    exports["createWindow"] = Napi::Function::New(env, JsCreateWindow);
    exports["destroyWindow"] = Napi::Function::New(env, JsDestroyWindow);
    exports["isFullscreen"] = Napi::Function::New(env, JsIsFullscreen);
    exports["setFullscreen"] = Napi::Function::New(env, JsSetFullscreen);
    exports["isRelativeMouse"] = Napi::Function::New(env, JsIsRelativeMouse);
    exports["setRelativeMouse"] = Napi::Function::New(env, JsSetRelativeMouse);
    exports["messageBox"] = Napi::Function::New(env, JsMessageBox);
}
