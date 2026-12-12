// N-API module registration only. Implementations live in device.cpp, resources.cpp, shader.cpp, pipeline.cpp, commands.cpp, compute.cpp, accel.cpp, scene_cull.cpp, window.cpp, swapchain.cpp, input.cpp.
#include "common.h"
#include <windows.h>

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
    killChildrenOnExit();
    setAddonDir();
    exports["init"] = Napi::Function::New(env, Init);
    exports["beginFrame"] = Napi::Function::New(env, BeginFrame);
    exports["shutdown"] = Napi::Function::New(env, Shutdown);
    exports["createBuffer"] = Napi::Function::New(env, CreateBuffer);
    exports["writeBuffer"] = Napi::Function::New(env, WriteBuffer);
    exports["createTexture"] = Napi::Function::New(env, CreateTexture);
    exports["createTextureUav"] = Napi::Function::New(env, CreateTextureUav);
    exports["writeTexture"] = Napi::Function::New(env, WriteTexture);
    exports["copyTexture"] = Napi::Function::New(env, CopyTexture);
    exports["generateMipmaps"] = Napi::Function::New(env, GenerateMipmaps);
    exports["createSampler"] = Napi::Function::New(env, CreateSampler);
    exports["readTexture"] = Napi::Function::New(env, ReadTexture);
    exports["release"] = Napi::Function::New(env, Release);
    exports["createShader"] = Napi::Function::New(env, CreateShader);
    exports["createPipeline"] = Napi::Function::New(env, CreatePipeline);
    exports["beginPass"] = Napi::Function::New(env, BeginPass);
    exports["executeStream"] = Napi::Function::New(env, ExecuteStream);
    exports["endPass"] = Napi::Function::New(env, EndPass);
    exports["resolveOcclusionQueries"] = Napi::Function::New(env, ResolveOcclusionQueries);
    exports["frameStats"] = Napi::Function::New(env, FrameStats);
    exports["frameGpuMs"] = Napi::Function::New(env, FrameGpuMs);
    exports["rgGates"] = Napi::Function::New(env, RgGates);
    exports["rgPrunable"] = Napi::Function::New(env, RgPrunable);
    exports["beginNode"] = Napi::Function::New(env, BeginNode);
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
    exports["sceneCull"] = Napi::Function::New(env, SceneCull);
    exports["compactBLAS"] = Napi::Function::New(env, CompactBLAS);
    RegisterWindow(env, exports);
    RegisterSwapChain(env, exports);
    RegisterInput(env, exports);
    RegisterWebView(env, exports);
    RegisterFrameGen(env, exports);
    exports["queryUpscale"] = Napi::Function::New(env, QueryUpscale);
    exports["slStart"] = Napi::Function::New(env, SlStart);
    exports["slTiming"] = Napi::Function::New(env, SlTiming);
    exports["upscaleFsr3"] = Napi::Function::New(env, UpscaleFsr3);
    exports["upscaleDlss"] = Napi::Function::New(env, UpscaleDlss);
    exports["releaseUpscaleOwner"] = Napi::Function::New(env, ReleaseUpscaleOwner);
    return exports;
}
NODE_API_MODULE(threedog_native, Setup)
