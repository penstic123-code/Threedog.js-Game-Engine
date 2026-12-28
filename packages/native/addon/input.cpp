// SDL3 input polling (keyboard, mouse, gamepad, window resize/quit/blur) -> JS event array.
#include "common.h"
#include <SDL3/SDL.h>
#include <string>
#include <deque>
#include <unordered_map>

static std::unordered_map<SDL_JoystickID, SDL_Gamepad*> g_pads;

static std::string scancodeToCode(SDL_Scancode sc) {
    if (sc >= SDL_SCANCODE_A && sc <= SDL_SCANCODE_Z) {
        return std::string("Key") + char('A' + (sc - SDL_SCANCODE_A));
    }
    if (sc >= SDL_SCANCODE_1 && sc <= SDL_SCANCODE_9) {
        return std::string("Digit") + char('1' + (sc - SDL_SCANCODE_1));
    }
    if (sc == SDL_SCANCODE_0) return "Digit0";
    if (sc >= SDL_SCANCODE_F1 && sc <= SDL_SCANCODE_F12) {
        return "F" + std::to_string(1 + (sc - SDL_SCANCODE_F1));
    }
    switch (sc) {
        case SDL_SCANCODE_SPACE: return "Space";
        case SDL_SCANCODE_RETURN: return "Enter";
        case SDL_SCANCODE_ESCAPE: return "Escape";
        case SDL_SCANCODE_TAB: return "Tab";
        case SDL_SCANCODE_BACKSPACE: return "Backspace";
        case SDL_SCANCODE_DELETE: return "Delete";
        case SDL_SCANCODE_UP: return "ArrowUp";
        case SDL_SCANCODE_DOWN: return "ArrowDown";
        case SDL_SCANCODE_LEFT: return "ArrowLeft";
        case SDL_SCANCODE_RIGHT: return "ArrowRight";
        case SDL_SCANCODE_LSHIFT: return "ShiftLeft";
        case SDL_SCANCODE_RSHIFT: return "ShiftRight";
        case SDL_SCANCODE_LCTRL: return "ControlLeft";
        case SDL_SCANCODE_RCTRL: return "ControlRight";
        case SDL_SCANCODE_LALT: return "AltLeft";
        case SDL_SCANCODE_RALT: return "AltRight";
        case SDL_SCANCODE_GRAVE: return "Backquote";
        case SDL_SCANCODE_MINUS: return "Minus";
        case SDL_SCANCODE_EQUALS: return "Equal";
        case SDL_SCANCODE_LEFTBRACKET: return "BracketLeft";
        case SDL_SCANCODE_RIGHTBRACKET: return "BracketRight";
        case SDL_SCANCODE_BACKSLASH: return "Backslash";
        case SDL_SCANCODE_SEMICOLON: return "Semicolon";
        case SDL_SCANCODE_APOSTROPHE: return "Quote";
        case SDL_SCANCODE_COMMA: return "Comma";
        case SDL_SCANCODE_PERIOD: return "Period";
        case SDL_SCANCODE_SLASH: return "Slash";
        case SDL_SCANCODE_NONUSBACKSLASH: return "IntlBackslash";
        default: return "";
    }
}

static const char* mouseButtonToCode(Uint8 btn) {
    switch (btn) {
        case SDL_BUTTON_LEFT: return "Mouse0";
        case SDL_BUTTON_MIDDLE: return "Mouse1";
        case SDL_BUTTON_RIGHT: return "Mouse2";
        default: return "";
    }
}

static const char* padButtonToCode(Uint8 btn) {
    switch (btn) {
        case SDL_GAMEPAD_BUTTON_SOUTH: return "PadA";
        case SDL_GAMEPAD_BUTTON_EAST: return "PadB";
        case SDL_GAMEPAD_BUTTON_WEST: return "PadX";
        case SDL_GAMEPAD_BUTTON_NORTH: return "PadY";
        case SDL_GAMEPAD_BUTTON_LEFT_SHOULDER: return "PadLB";
        case SDL_GAMEPAD_BUTTON_RIGHT_SHOULDER: return "PadRB";
        case SDL_GAMEPAD_BUTTON_BACK: return "PadSelect";
        case SDL_GAMEPAD_BUTTON_START: return "PadStart";
        case SDL_GAMEPAD_BUTTON_LEFT_STICK: return "PadL3";
        case SDL_GAMEPAD_BUTTON_RIGHT_STICK: return "PadR3";
        case SDL_GAMEPAD_BUTTON_DPAD_UP: return "PadUp";
        case SDL_GAMEPAD_BUTTON_DPAD_DOWN: return "PadDown";
        case SDL_GAMEPAD_BUTTON_DPAD_LEFT: return "PadLeft";
        case SDL_GAMEPAD_BUTTON_DPAD_RIGHT: return "PadRight";
        default: return "";
    }
}

// The keyboard layout as the player has it: { KeyW: "Z", ... } for every key that types a character (the JS side keeps the printable ones) (what is printed on the cap, per SDL's keymap). Labels show this, bindings keep the code
static Napi::Value KeyLayout(const Napi::CallbackInfo& i) {
    auto env = i.Env();
    auto out = Napi::Object::New(env);
    if (!SDL_WasInit(SDL_INIT_VIDEO)) return out;   // headless: no keyboard to ask
    for (int sc = SDL_SCANCODE_A; sc < SDL_SCANCODE_COUNT; sc++) {
        std::string code = scancodeToCode((SDL_Scancode)sc);
        if (code.empty()) continue;   // JS keeps the printable ones (inputLayout.js PRINTABLE_CODE is the one list)
        SDL_Keycode k = SDL_GetKeyFromScancode((SDL_Scancode)sc, SDL_KMOD_NONE, false);
        if (k & SDLK_SCANCODE_MASK) continue;   // not a character key on this layout
        if (k <= 32) continue;
        out[code] = SDL_GetKeyName(k);
    }
    return out;
}

// Window units -> CSS px (what the browser's clientX / movementX are in): the window's pixel density over its display scale (the browser's devicePixelRatio).
// Windows at 150%: density 1, scale 1.5, a window unit is 1/1.5 CSS px; macOS retina: density 2, scale 2, a window unit (a point) is 1 CSS px
static double cssPerWindowUnit(SDL_Window* win) {
    float scale = SDL_GetWindowDisplayScale(win);
    float density = SDL_GetWindowPixelDensity(win);
    return scale > 0.f && density > 0.f ? (double)density / (double)scale : 1.0;
}

// 窗口与鼠标事件带上它所在的窗口号（o.window）：0 号窗口的事件和单窗口时一样给引擎，别的窗口的由 JS 交给那个窗口的渲染器。
// 键盘和手柄是玩家的，不分窗口、不带窗口号。WebView 界面层只盖在 0 号窗口上，别的窗口的鼠标不送去命中测试

// Only window-zero mouse events have value-only payloads queued here. Keyboard, quit,
// resize and the other windows keep running while a WebView capture is in flight.
static std::deque<SDL_Event> deferred;
void clearDeferredPointer() { deferred.clear(); }

static Napi::Value PollEvents(const Napi::CallbackInfo& i) {
    auto env = i.Env();
    auto out = Napi::Array::New(env);
    uint32_t n = 0;
    if (!findViewport(0)) return out;

    SDL_Event ev;
    bool replay = false;
    if (!deferred.empty()) {
        auto status = webViewPointerMask(false);
        if (status == MaskStatus::Cancel || SDL_GetWindowRelativeMouseMode(findViewport(0)->win)) {
            deferred.clear();
            webViewCancelMouseHold();
        } else replay = status == MaskStatus::Ready;
    }
    for (;;) {
        const bool queued = replay && !deferred.empty();
        if (queued) {
            ev = deferred.front();
            deferred.pop_front();
            if (deferred.empty()) replay = false;
        } else if (!SDL_PollEvent(&ev)) break;
        // 事件所在的窗口。SDL 给 0（鼠标不在任何窗口上）时算 0 号窗口，和单窗口时一样照送；已关的窗口还没取完的事件丢掉
        auto windowOf = [](SDL_WindowID sdlId) { return sdlId ? findViewportBySdlId((uint32_t)sdlId) : findViewport(0); };
        const bool down = ev.type == SDL_EVENT_MOUSE_BUTTON_DOWN;
        const bool wheel = ev.type == SDL_EVENT_MOUSE_WHEEL;
        const bool motion = ev.type == SDL_EVENT_MOUSE_MOTION;
        if (!queued && webViewDirect() && (down || wheel || motion || ev.type == SDL_EVENT_MOUSE_BUTTON_UP)) {
            auto* view = windowOf(motion ? ev.motion.windowID : wheel ? ev.wheel.windowID : ev.button.windowID);
            if (view && view->id == 0 && !SDL_GetWindowRelativeMouseMode(view->win) &&
                (!deferred.empty() || ((down || wheel) && webViewPointerMask(true) == MaskStatus::Pending))) {
                if (motion && !deferred.empty() && deferred.back().type == SDL_EVENT_MOUSE_MOTION) {
                    ev.motion.xrel += deferred.back().motion.xrel;
                    ev.motion.yrel += deferred.back().motion.yrel;
                    deferred.pop_back();
                }
                deferred.push_back(ev);
                continue;
            }
        }
        switch (ev.type) {
            case SDL_EVENT_QUIT: {
                auto o = Napi::Object::New(env);
                o["type"] = "quit";
                o["window"] = 0;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_WINDOW_CLOSE_REQUESTED: {
                // 关 0 号窗口就是退出；别的窗口只报 close，关不关由那个窗口的主人定（destroyWindow）
                WindowViewport* v = windowOf(ev.window.windowID);
                if (!v) break;
                auto o = Napi::Object::New(env);
                o["type"] = v->id == 0 ? "quit" : "close";
                o["window"] = v->id;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED:
            case SDL_EVENT_WINDOW_RESIZED: {
                WindowViewport* v = windowOf(ev.window.windowID);
                if (!v) break;
                if (v->id == 0 && !deferred.empty()) { deferred.clear(); webViewCancelMouseHold(); }
                int w = 0, h = 0;
                SDL_GetWindowSizeInPixels(v->win, &w, &h);
                auto o = Napi::Object::New(env);
                o["type"] = "resize";
                o["width"] = w;
                o["height"] = h;
                o["window"] = v->id;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_WINDOW_MINIMIZED:
            case SDL_EVENT_WINDOW_RESTORED:
            case SDL_EVENT_WINDOW_MAXIMIZED: {
                // A minimised window shows nothing, so the engine stops drawing it (nativeHost.js). Restoring a window that was maximised before it was
                // minimised sends MAXIMIZED, not RESTORED, so the state is read from the window flags rather than from the event type.
                WindowViewport* v = windowOf(ev.window.windowID);
                if (!v) break;
                auto o = Napi::Object::New(env);
                o["type"] = "minimized";
                o["minimized"] = (SDL_GetWindowFlags(v->win) & SDL_WINDOW_MINIMIZED) != 0;
                o["window"] = v->id;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_WINDOW_FOCUS_LOST: {
                WindowViewport* v = windowOf(ev.window.windowID);
                if (!v) break;
                // Release held UI mouse buttons so losing focus mid-drag never leaves g_uiHeldButtons stuck.
                if (v->id == 0) { deferred.clear(); webViewCancelMouseHold(); }
                auto o = Napi::Object::New(env);
                o["type"] = "blur";
                o["window"] = v->id;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_WINDOW_FOCUS_GAINED: {
                WindowViewport* v = windowOf(ev.window.windowID);
                if (!v) break;
                auto o = Napi::Object::New(env);
                o["type"] = "focus";
                o["window"] = v->id;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_KEY_DOWN:
            case SDL_EVENT_KEY_UP: {
                if (ev.type == SDL_EVENT_KEY_DOWN && ev.key.repeat) break;
                std::string code = scancodeToCode(ev.key.scancode);
                if (code.empty()) break;
                auto o = Napi::Object::New(env);
                o["type"] = ev.type == SDL_EVENT_KEY_DOWN ? "keydown" : "keyup";
                o["code"] = code;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_MOUSE_BUTTON_DOWN:
            case SDL_EVENT_MOUSE_BUTTON_UP: {
                WindowViewport* v = windowOf(ev.button.windowID);
                if (!v) break;
                // Bypass WebView hit testing during pointer lock so gameplay clicks are never swallowed by HUD alpha pixels.
                if (v->id == 0) {
                    if (SDL_GetWindowRelativeMouseMode(v->win)) {
                        webViewCancelMouseHold();
                    } else if (webViewRouteMouse(ev.type == SDL_EVENT_MOUSE_BUTTON_DOWN ? "mousedown" : "mouseup", (int)ev.button.button - 1, (int)ev.button.x, (int)ev.button.y, 0.0)) {
                        break;
                    }
                }
                const char* code = mouseButtonToCode(ev.button.button);
                if (!code[0]) break;
                auto o = Napi::Object::New(env);
                o["type"] = ev.type == SDL_EVENT_MOUSE_BUTTON_DOWN ? "mousedown" : "mouseup";
                o["code"] = code;
                o["button"] = (int)ev.button.button - 1;
                o["x"] = (double)ev.button.x;
                o["y"] = (double)ev.button.y;
                o["scale"] = cssPerWindowUnit(v->win);
                o["window"] = v->id;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_MOUSE_MOTION: {
                WindowViewport* v = windowOf(ev.motion.windowID);
                if (!v) break;
                if (v->id == 0 && !SDL_GetWindowRelativeMouseMode(v->win) && webViewRouteMouse("mousemove", 0, (int)ev.motion.x, (int)ev.motion.y, 0.0)) break;
                auto o = Napi::Object::New(env);
                o["type"] = "mousemove";
                o["x"] = (double)ev.motion.x;
                o["y"] = (double)ev.motion.y;
                o["dx"] = (double)ev.motion.xrel;
                o["dy"] = (double)ev.motion.yrel;
                o["scale"] = cssPerWindowUnit(v->win);   // x, y, xrel are in window units; JS multiplies the drag and the locked motion to CSS px
                o["window"] = v->id;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_MOUSE_WHEEL: {
                WindowViewport* v = windowOf(ev.wheel.windowID);
                if (!v) break;
                if (v->id == 0 && !SDL_GetWindowRelativeMouseMode(v->win) && webViewRouteMouse("wheel", 0, (int)ev.wheel.mouse_x, (int)ev.wheel.mouse_y, ev.wheel.y, ev.wheel.x)) break;
                auto o = Napi::Object::New(env);
                o["type"] = "wheel";
                o["dx"] = (double)ev.wheel.x;
                o["dy"] = (double)ev.wheel.y;
                o["flipped"] = ev.wheel.direction == SDL_MOUSEWHEEL_FLIPPED;   // the values are already inverted by the OS's natural scrolling
                o["window"] = v->id;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_KEYMAP_CHANGED: {
                auto o = Napi::Object::New(env);
                o["type"] = "keymap";
                out[n++] = o;
                break;
            }
            case SDL_EVENT_GAMEPAD_ADDED: {
                if (auto* pad = SDL_OpenGamepad(ev.gdevice.which)) {
                    g_pads[ev.gdevice.which] = pad;
                    auto o = Napi::Object::New(env);
                    o["type"] = "padadded";
                    out[n++] = o;
                }
                break;
            }
            case SDL_EVENT_GAMEPAD_REMOVED: {
                auto it = g_pads.find(ev.gdevice.which);
                if (it != g_pads.end()) {
                    SDL_CloseGamepad(it->second);
                    g_pads.erase(it);
                    auto o = Napi::Object::New(env);
                    o["type"] = "padremoved";
                    out[n++] = o;
                }
                break;
            }
            case SDL_EVENT_GAMEPAD_BUTTON_DOWN:
            case SDL_EVENT_GAMEPAD_BUTTON_UP: {
                const char* code = padButtonToCode(ev.gbutton.button);
                if (!code[0]) break;
                auto o = Napi::Object::New(env);
                o["type"] = ev.type == SDL_EVENT_GAMEPAD_BUTTON_DOWN ? "paddown" : "padup";
                o["code"] = code;
                out[n++] = o;
                break;
            }
            case SDL_EVENT_GAMEPAD_AXIS_MOTION: {
                auto o = Napi::Object::New(env);
                o["type"] = "padaxis";
                o["axis"] = (int)ev.gaxis.axis;
                o["value"] = (double)ev.gaxis.value / 32767.0;
                out[n++] = o;
                break;
            }
            default:
                break;
        }
    }
    return out;
}

void ShutdownInput() {
    for (auto& kv : g_pads) SDL_CloseGamepad(kv.second);
    g_pads.clear();
}

void RegisterInput(Napi::Env env, Napi::Object exports) {
    exports["pollEvents"] = Napi::Function::New(env, PollEvents);
    exports["keyLayout"] = Napi::Function::New(env, KeyLayout);
}
