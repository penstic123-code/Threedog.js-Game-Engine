// N-API module registration only. Implementations live in device.cpp, resources.cpp, shader.cpp, pipeline.cpp, commands.cpp, compute.cpp, accel.cpp, scene_cull.cpp, window.cpp, swapchain.cpp, input.cpp.
#include "common.h"
#include "scene_resident.h"
#include <windows.h>
#include <dbghelp.h>
#include <cstdio>
#include <mutex>

static wchar_t g_crashDir[MAX_PATH] = {};
static LPTOP_LEVEL_EXCEPTION_FILTER g_prevFilter = nullptr;

static LONG WINAPI crashFilter(EXCEPTION_POINTERS* ep) {
    wchar_t dir[MAX_PATH] = {};
    if (g_crashDir[0]) {
        wcsncpy_s(dir, g_crashDir, _TRUNCATE);
    } else if (!GetEnvironmentVariableW(L"THREEDOG_CRASH_DIR", dir, MAX_PATH)) {
        GetTempPathW(MAX_PATH, dir);
    }
    CreateDirectoryW(dir, nullptr);
    size_t len = wcslen(dir);
    if (len > 0 && dir[len - 1] != L'\\' && dir[len - 1] != L'/' && len + 1 < MAX_PATH) {
        dir[len] = L'\\'; dir[len + 1] = L'\0';
    }
    wchar_t path[MAX_PATH] = {};
    swprintf_s(path, L"%sthreedog-crash-%lu.dmp", dir, GetCurrentProcessId());
    HANDLE h = CreateFileW(path, GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h != INVALID_HANDLE_VALUE) {
        MINIDUMP_EXCEPTION_INFORMATION mei{ GetCurrentThreadId(), ep, FALSE };
        MINIDUMP_TYPE ty = (MINIDUMP_TYPE)(MiniDumpWithIndirectlyReferencedMemory | MiniDumpScanMemory);
        const BOOL written = MiniDumpWriteDump(GetCurrentProcess(), GetCurrentProcessId(), h, ty, ep ? &mei : nullptr, nullptr, nullptr);
        const DWORD error = written ? ERROR_SUCCESS : GetLastError();
        CloseHandle(h);
        if (written) {
            fwprintf(stderr, L"[threedog-native] fatal exception 0x%08lX; minidump written to %s\n",
                ep && ep->ExceptionRecord ? ep->ExceptionRecord->ExceptionCode : 0UL, path);
        } else {
            fwprintf(stderr, L"[threedog-native] MiniDumpWriteDump failed (0x%08lX): %s\n", error, path);
        }
    } else {
        fwprintf(stderr, L"[threedog-native] cannot open minidump (error %lu): %s\n", GetLastError(), path);
    }
    return g_prevFilter ? g_prevFilter(ep) : EXCEPTION_CONTINUE_SEARCH;
}

static Napi::Value SetCrashDumpDir(const Napi::CallbackInfo& i) {
    std::string s = str(i[0]);
    if (s.empty()) { g_crashDir[0] = L'\0'; return i.Env().Undefined(); }
    int n = MultiByteToWideChar(CP_UTF8, 0, s.c_str(), -1, g_crashDir, MAX_PATH);
    if (n <= 0) g_crashDir[0] = L'\0';
    return i.Env().Undefined();
}

// Puts this process in a kill-on-close job. The NVIDIA driver spawns nvngx_update.exe helpers under us when Streamline/NGX
// starts, and they never exit; the job handle stays open until the process ends (even by a crash), so the OS then kills them.
// BREAKAWAY_OK lets a child that is spawned with CREATE_BREAKAWAY_FROM_JOB survive on purpose.
static void killChildrenOnExit() {
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    const char* step = "CreateJobObject";
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info{};
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
    bool ok = job != nullptr;
    if (ok) { step = "SetInformationJobObject"; ok = SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info, sizeof info) != 0; }
    if (ok) { step = "AssignProcessToJobObject"; ok = AssignProcessToJobObject(job, GetCurrentProcess()) != 0; }
    if (!ok) {
        fprintf(stderr, "threedog-native: job object not set up (%s, error %lu); driver helper processes may outlive this process\n", step, GetLastError());
        if (job) CloseHandle(job);
    }
}

static Napi::Object Setup(Napi::Env env, Napi::Object exports) {
    static std::once_flag processSetup;
    std::call_once(processSetup, [] {
        killChildrenOnExit();
        g_prevFilter = SetUnhandledExceptionFilter(crashFilter);
        setAddonDir();
    });
    exports["init"] = Napi::Function::New(env, Init);
    exports["beginFrame"] = Napi::Function::New(env, BeginFrame);
    exports["shutdown"] = Napi::Function::New(env, Shutdown);
    exports["gpuValidationReceipt"] = Napi::Function::New(env, GpuValidationReceiptFn);
    exports["debugAliasFailStep"] = Napi::Function::New(env, DebugAliasFailStep);
    exports["debugAsyncPsoHook"] = Napi::Function::New(env, DebugAsyncPsoHook);
    exports["debugAsyncPsoStats"] = Napi::Function::New(env, DebugAsyncPsoStats);
    exports["onProcessExit"] = Napi::Function::New(env, OnProcessExit);
    exports["debugReadbackFailNext"] = Napi::Function::New(env, DebugReadbackFailNext);
    napi_add_env_cleanup_hook(env, [](void*) { pipelinePoolShutdownForEnvExit(); }, nullptr);
    exports["createBuffer"] = Napi::Function::New(env, CreateBuffer);
    exports["writeBuffer"] = Napi::Function::New(env, WriteBuffer);
    exports["createTexture"] = Napi::Function::New(env, CreateTexture);
    exports["createTextureUav"] = Napi::Function::New(env, CreateTextureUav);
    exports["writeTexture"] = Napi::Function::New(env, WriteTexture);
    exports["copyTexture"] = Napi::Function::New(env, CopyTexture);
    exports["generateMipmaps"] = Napi::Function::New(env, GenerateMipmaps);
    exports["createSampler"] = Napi::Function::New(env, CreateSampler);
    exports["readTexture"] = Napi::Function::New(env, ReadTexture);
    exports["readTextureAsync"] = Napi::Function::New(env, ReadTextureAsync);
    exports["readTexturePoll"] = Napi::Function::New(env, ReadTexturePoll);
    exports["cancelTextureReadback"] = Napi::Function::New(env, CancelTextureReadback);
    exports["setCrashDumpDir"] = Napi::Function::New(env, SetCrashDumpDir);
    exports["release"] = Napi::Function::New(env, Release);
    exports["createShader"] = Napi::Function::New(env, CreateShader);
    exports["cacheStats"] = Napi::Function::New(env, CacheStats);
    exports["flushPsoCache"] = Napi::Function::New(env, FlushPsoCache);
    exports["createPipeline"] = Napi::Function::New(env, CreatePipeline);
    exports["createPipelineAsync"] = Napi::Function::New(env, CreatePipelineAsync);
    exports["createComputePipelineAsync"] = Napi::Function::New(env, CreateComputePipelineAsync);
    exports["beginPass"] = Napi::Function::New(env, BeginPass);
    exports["executeStream"] = Napi::Function::New(env, ExecuteStream);
    exports["endPass"] = Napi::Function::New(env, EndPass);
    exports["resolveOcclusionQueries"] = Napi::Function::New(env, ResolveOcclusionQueries);
    exports["frameStats"] = Napi::Function::New(env, FrameStats);
    exports["frameGpuMs"] = Napi::Function::New(env, FrameGpuMs);
    exports["rgGates"] = Napi::Function::New(env, RgGates);
    exports["historyRevision"] = Napi::Function::New(env, HistoryRevision);
    exports["rgPrunable"] = Napi::Function::New(env, RgPrunable);
    exports["beginNode"] = Napi::Function::New(env, BeginNode);
    exports["abortNode"] = Napi::Function::New(env, AbortNode);
    exports["endNode"] = Napi::Function::New(env, EndNode);
    exports["debugMarker"] = Napi::Function::New(env, DebugMarker);
    exports["debugReplayFault"] = Napi::Function::New(env, DebugReplayFault);
    exports["debugWatchStates"] = Napi::Function::New(env, DebugWatchStates);
    exports["debugEarlyReplayBytes"] = Napi::Function::New(env, DebugEarlyReplayBytes);
    exports["createStorageBuffer"] = Napi::Function::New(env, CreateStorageBuffer);
    exports["createStorageView"] = Napi::Function::New(env, CreateStorageView);
    exports["createComputePipeline"] = Napi::Function::New(env, CreateComputePipeline);
    exports["readBuffer"] = Napi::Function::New(env, ReadBuffer);
    exports["readBufferAsync"] = Napi::Function::New(env, ReadBufferAsync);
    exports["readbackPoll"] = Napi::Function::New(env, ReadbackPoll);
    exports["cancelReadback"] = Napi::Function::New(env, CancelReadback);
    exports["queryRaytracing"] = Napi::Function::New(env, QueryRaytracing);
    exports["queryAdapter"] = Napi::Function::New(env, QueryAdapter);
    exports["queryVideoMemory"] = Napi::Function::New(env, QueryVideoMemory);
    exports["getHeapIndex"] = Napi::Function::New(env, GetHeapIndex);
    exports["resourceStats"] = Napi::Function::New(env, ResourceStats);
    exports["createBLAS"] = Napi::Function::New(env, CreateBLAS);
    exports["updateBLAS"] = Napi::Function::New(env, UpdateBLAS);
    exports["buildTLAS"] = Napi::Function::New(env, BuildTLAS);
    exports["sceneFrames"] = Napi::Function::New(env, SceneFrames);
    exports["residentRaySelection"] = Napi::Boolean::New(env, true);
    exports["sceneFrameVersion"] = Napi::Number::New(env, 11);
    exports["sceneCreate"] = Napi::Function::New(env, SceneCreate);
    exports["sceneRelease"] = Napi::Function::New(env, SceneRelease);
    exports["sceneViewInstall"] = Napi::Function::New(env, SceneViewInstall);
    exports["sceneViewRemove"] = Napi::Function::New(env, SceneViewRemove);
    exports["sceneViewSelect"] = Napi::Function::New(env, SceneViewSelect);
    exports["sceneViewDraw"] = Napi::Function::New(env, SceneViewDraw);
    exports["sceneViewStamp"] = Napi::Function::New(env, SceneViewStamp);
    exports["sceneViewDrop"] = Napi::Function::New(env, SceneViewDrop);
    exports["sceneSync"] = Napi::Function::New(env, SceneSync);
    exports["drawStoreCreate"] = Napi::Function::New(env, DrawStoreCreate);
    exports["residentDrawSpans"] = Napi::Boolean::New(env, true);
    exports["projectedDrawSpans"] = Napi::Boolean::New(env, true);
    exports["residentVelocitySpans"] = Napi::Boolean::New(env, true);
    exports["residentWorldSlots"] = Napi::Boolean::New(env, true);
    exports["residentMotionSlots"] = Napi::Boolean::New(env, true);
    exports["residentLocalSlots"] = Napi::Boolean::New(env, true);
    exports["residentOrderedSlots"] = Napi::Boolean::New(env, true);
    exports["scenePatchViewGroups"] = Napi::Function::New(env, ScenePatchViewGroups);
    exports["residentShadowSlots"] = Napi::Boolean::New(env, true);
    exports["residentRangeSpans"] = Napi::Boolean::New(env, true);
    exports["residentSpatial"] = Napi::Boolean::New(env, true);
    exports["drawStoreRelease"] = Napi::Function::New(env, DrawStoreRelease);
    exports["sceneWalk"] = Napi::Function::New(env, SceneWalk);
    exports["sceneWorld"] = Napi::Function::New(env, SceneWorld);
    exports["instanceEdges"] = Napi::Function::New(env, InstanceEdges);
    exports["instanceRanges"] = Napi::Function::New(env, InstanceRanges);
    exports["surfaceRanges"] = Napi::Function::New(env, SurfaceRanges);
    exports["sceneCull"] = Napi::Function::New(env, SceneCull);
    exports["compactBLAS"] = Napi::Function::New(env, CompactBLAS);
    RegisterWindow(env, exports);
    RegisterSwapChain(env, exports);
    RegisterInput(env, exports);
    RegisterWebView(env, exports);
    RegisterFrameGen(env, exports);
    exports["queryUpscale"] = Napi::Function::New(env, QueryUpscale);
    exports["queryVendorStats"] = Napi::Function::New(env, QueryVendorStats);
    exports["slStart"] = Napi::Function::New(env, SlStart);
    exports["slTiming"] = Napi::Function::New(env, SlTiming);
    exports["upscaleFsr3"] = Napi::Function::New(env, UpscaleFsr3);
    exports["upscaleDlss"] = Napi::Function::New(env, UpscaleDlss);
    exports["releaseUpscaleOwner"] = Napi::Function::New(env, ReleaseUpscaleOwner);
    return exports;
}
NODE_API_MODULE(threedog_native, Setup)
