// Graphics pipeline creation using the global SM 6.6 bindless root signature.
#include "common.h"
#include <atomic>
#include <condition_variable>
#include <deque>
#include <memory>
#include <mutex>
#include <thread>
#include <uv.h>
using namespace nvrhi;

static Format vertexFormat(const std::string& f) {
    static const std::map<std::string, Format> m = {
        {"float32", Format::R32_FLOAT}, {"float32x2", Format::RG32_FLOAT}, {"float32x3", Format::RGB32_FLOAT}, {"float32x4", Format::RGBA32_FLOAT},
        {"uint32", Format::R32_UINT}, {"uint32x2", Format::RG32_UINT}, {"uint32x3", Format::RGB32_UINT}, {"uint32x4", Format::RGBA32_UINT},
        {"sint32", Format::R32_SINT}, {"sint32x2", Format::RG32_SINT}, {"sint32x3", Format::RGB32_SINT}, {"sint32x4", Format::RGBA32_SINT},
        {"uint8x2", Format::RG8_UINT}, {"uint8x4", Format::RGBA8_UINT}, {"sint8x2", Format::RG8_SINT}, {"sint8x4", Format::RGBA8_SINT},
        {"unorm8x2", Format::RG8_UNORM}, {"unorm8x4", Format::RGBA8_UNORM}, {"snorm8x2", Format::RG8_SNORM}, {"snorm8x4", Format::RGBA8_SNORM},
        {"uint16x2", Format::RG16_UINT}, {"uint16x4", Format::RGBA16_UINT}, {"sint16x2", Format::RG16_SINT}, {"sint16x4", Format::RGBA16_SINT},
        {"unorm16x2", Format::RG16_UNORM}, {"unorm16x4", Format::RGBA16_UNORM}, {"snorm16x2", Format::RG16_SNORM}, {"snorm16x4", Format::RGBA16_SNORM},
        {"float16x2", Format::RG16_FLOAT}, {"float16x4", Format::RGBA16_FLOAT}};
    auto it = m.find(f);
    if (it == m.end()) fail("vertex format '" + f + "'");
    return it->second;
}

static BlendFactor blendFactor(const std::string& f) {
    static const std::map<std::string, BlendFactor> m = {
        {"zero", BlendFactor::Zero}, {"one", BlendFactor::One}, {"src", BlendFactor::SrcColor}, {"one-minus-src", BlendFactor::InvSrcColor},
        {"src-alpha", BlendFactor::SrcAlpha}, {"one-minus-src-alpha", BlendFactor::InvSrcAlpha}, {"dst", BlendFactor::DstColor}, {"one-minus-dst", BlendFactor::InvDstColor},
        {"dst-alpha", BlendFactor::DstAlpha}, {"one-minus-dst-alpha", BlendFactor::InvDstAlpha}, {"src-alpha-saturated", BlendFactor::SrcAlphaSaturate},
        {"constant", BlendFactor::ConstantColor}, {"one-minus-constant", BlendFactor::InvConstantColor}};
    auto it = m.find(f);
    if (it == m.end()) fail("blend factor '" + f + "'");
    return it->second;
}

static BlendOp blendOp(const std::string& f) {
    static const std::map<std::string, BlendOp> m = {{"add", BlendOp::Add}, {"subtract", BlendOp::Subtract}, {"reverse-subtract", BlendOp::ReverseSubtract}, {"min", BlendOp::Min}, {"max", BlendOp::Max}};
    auto it = m.find(f);
    if (it == m.end()) fail("blend op '" + f + "'");
    return it->second;
}

SamplerAddressMode samplerAddressMode(const std::string& s) {
    if (s == "repeat") return SamplerAddressMode::Wrap;
    if (s == "mirror-repeat") return SamplerAddressMode::Mirror;
    if (s == "clamp-to-edge") return SamplerAddressMode::Clamp;
    fail("sampler address mode '" + s + "'");
}

ComparisonFunc comparisonFunc(const std::string& f) {
    static const std::map<std::string, ComparisonFunc> m = {
        {"never", ComparisonFunc::Never}, {"less", ComparisonFunc::Less}, {"equal", ComparisonFunc::Equal}, {"less-equal", ComparisonFunc::LessOrEqual},
        {"greater", ComparisonFunc::Greater}, {"not-equal", ComparisonFunc::NotEqual}, {"greater-equal", ComparisonFunc::GreaterOrEqual}, {"always", ComparisonFunc::Always}};
    auto it = m.find(f);
    if (it == m.end()) fail("compare function '" + f + "'");
    return it->second;
}

static StencilOp stencilOp(const std::string& f) {
    static const std::map<std::string, StencilOp> m = {
        {"keep", StencilOp::Keep}, {"zero", StencilOp::Zero}, {"replace", StencilOp::Replace},
        {"invert", StencilOp::Invert}, {"increment-clamp", StencilOp::IncrementAndClamp},
        {"decrement-clamp", StencilOp::DecrementAndClamp}, {"increment-wrap", StencilOp::IncrementAndWrap},
        {"decrement-wrap", StencilOp::DecrementAndWrap}};
    auto it = m.find(f);
    if (it == m.end()) fail("stencil op '" + f + "'");
    return it->second;
}

static std::string optStr(const Napi::Value& v, const char* def) {
    return v.IsString() ? v.As<Napi::String>().Utf8Value() : std::string(def);
}

static void parseGraphicsPipelineDesc(const Napi::Object& o, GraphicsPipelineDesc& d, FramebufferInfo& fi) {
    d.VS = get<IShader>((uint32_t)num(at(o, "vs")));
    if (at(o, "fs").IsNumber()) d.PS = get<IShader>((uint32_t)num(at(o, "fs")));
    d.bindingLayouts = { g_pushLayout, g_resLayout, g_sampLayout };

    std::vector<VertexAttributeDesc> attrs;   // semantic "LOC<n>X": D3D12 input layouts always start semantic index at 0, so each location gets its own name
    auto vb = at(o, "vertexBuffers").As<Napi::Array>();
    for (uint32_t b = 0; b < vb.Length(); b++) {
        auto e = vb.Get(b).As<Napi::Object>(); auto as = at(e, "attributes").As<Napi::Array>();
        for (uint32_t k = 0; k < as.Length(); k++) {
            auto a = as.Get(k).As<Napi::Object>(); VertexAttributeDesc v;
            v.name = "LOC" + std::to_string((uint32_t)num(at(a, "shaderLocation"))) + "X"; v.format = vertexFormat(str(at(a, "format"))); v.bufferIndex = b;
            v.offset = (uint32_t)num(at(a, "offset")); v.elementStride = (uint32_t)num(at(e, "arrayStride")); v.isInstanced = optStr(at(e, "stepMode"), "vertex") == "instance";
            attrs.push_back(v);
        }
    }
    if (attrs.size() > c_MaxVertexAttributes) fail("too many vertex attributes (max 16)");
    d.inputLayout = g_nv->createInputLayout(attrs.data(), (uint32_t)attrs.size());
    if (!attrs.empty() && !d.inputLayout) fail("createInputLayout failed");

    auto pr = at(o, "primitive").As<Napi::Object>();
    std::string topo = optStr(at(pr, "topology"), "triangle-list"), cull = optStr(at(pr, "cullMode"), "none");
    d.primType = topo == "triangle-list" ? PrimitiveType::TriangleList : topo == "triangle-strip" ? PrimitiveType::TriangleStrip
               : topo == "line-list" ? PrimitiveType::LineList : topo == "line-strip" ? PrimitiveType::LineStrip
               : topo == "point-list" ? PrimitiveType::PointList : (fail("topology '" + topo + "'"), PrimitiveType::TriangleList);
    d.renderState.rasterState.cullMode = cull == "none" ? RasterCullMode::None : cull == "front" ? RasterCullMode::Front : RasterCullMode::Back;
    d.renderState.rasterState.frontCounterClockwise = optStr(at(pr, "frontFace"), "ccw") == "ccw";
    d.renderState.rasterState.depthClipEnable = true;
    d.renderState.rasterState.scissorEnable = true;
    if (at(o, "depthBias").IsNumber()) d.renderState.rasterState.depthBias = (int)num(at(o, "depthBias"));
    if (at(o, "depthBiasSlopeScale").IsNumber()) d.renderState.rasterState.slopeScaledDepthBias = (float)num(at(o, "depthBiasSlopeScale"));

    if (at(o, "sampleCount").IsNumber()) fi.sampleCount = std::max<uint32_t>(1, (uint32_t)num(at(o, "sampleCount")));
    d.renderState.rasterState.multisampleEnable = fi.sampleCount > 1;
    auto ts = at(o, "targets").As<Napi::Array>();
    if (ts.Length() > c_MaxRenderTargets) fail("too many render targets (max 8)");
    for (uint32_t k = 0; k < ts.Length(); k++) {
        auto t = ts.Get(k).As<Napi::Object>(); fi.addColorFormat(textureFormat(str(at(t, "format"))));
        auto& rt = d.renderState.blendState.targets[k]; rt.colorWriteMask = (ColorMask)(uint32_t)num(at(t, "writeMask"));
        auto bl = at(t, "blend");
        if (bl.IsObject()) {
            auto b = bl.As<Napi::Object>(); auto c = at(b, "color").As<Napi::Object>(), a = at(b, "alpha").As<Napi::Object>();
            rt.blendEnable = true; rt.blendOp = blendOp(optStr(at(c, "operation"), "add")); rt.srcBlend = blendFactor(optStr(at(c, "srcFactor"), "one")); rt.destBlend = blendFactor(optStr(at(c, "dstFactor"), "zero"));
            rt.blendOpAlpha = blendOp(optStr(at(a, "operation"), "add")); rt.srcBlendAlpha = blendFactor(optStr(at(a, "srcFactor"), "one")); rt.destBlendAlpha = blendFactor(optStr(at(a, "dstFactor"), "zero"));
        }
    }
    if (at(o, "alphaToCoverage").IsBoolean()) d.renderState.blendState.alphaToCoverageEnable = at(o, "alphaToCoverage").As<Napi::Boolean>().Value();
    auto& ds = d.renderState.depthStencilState;
    if (at(o, "depthFormat").IsString()) {
        fi.setDepthFormat(textureFormat(str(at(o, "depthFormat"))));
        ds.depthTestEnable = true; ds.depthWriteEnable = at(o, "depthWrite").As<Napi::Boolean>().Value(); ds.depthFunc = comparisonFunc(optStr(at(o, "depthCompare"), "always"));
    } else ds.depthTestEnable = ds.depthWriteEnable = false;
    if (at(o, "stencil").IsObject()) {
        auto st = at(o, "stencil").As<Napi::Object>();
        ds.stencilEnable = true;
        if (at(st, "readMask").IsNumber()) ds.stencilReadMask = (uint8_t)num(at(st, "readMask"));
        if (at(st, "writeMask").IsNumber()) ds.stencilWriteMask = (uint8_t)num(at(st, "writeMask"));
        if (at(st, "ref").IsNumber()) ds.stencilRefValue = (uint8_t)num(at(st, "ref"));
        auto loadFace = [](const Napi::Value& v, DepthStencilState::StencilOpDesc& out) {
            if (!v.IsObject()) return;
            auto f = v.As<Napi::Object>();
            out.stencilFunc = comparisonFunc(optStr(at(f, "compare"), "always"));
            out.failOp = stencilOp(optStr(at(f, "failOp"), "keep"));
            out.depthFailOp = stencilOp(optStr(at(f, "depthFailOp"), "keep"));
            out.passOp = stencilOp(optStr(at(f, "passOp"), "keep"));
        };
        loadFace(at(st, "front"), ds.frontFaceStencil);
        loadFace(at(st, "back"), ds.backFaceStencil);
    }
}

namespace {

enum class PoolState { Stopped, Running, Stopping };
enum class DebugHook { None, PauseBeforeCreate, PauseAfterCreate, ForceTsfnFail, FailSubmission, FailCreate };

struct EnvAsyncState;

struct PendingReq {
    napi_deferred deferred = nullptr;
    uint64_t devGen = 0;
    HandleKind kind = HandleKind::GraphicsPipeline;
};

struct CompletedResult {
    uint64_t reqId = 0;
    uint64_t devGen = 0;
    HandleKind kind = HandleKind::GraphicsPipeline;
    DeviceHandle dev;        // Declared before pso so C++ reverse destruction releases pso before dev.
    ResourceHandle pso;
    std::string err;
};

struct EnvAsyncState {
    napi_env env = nullptr;
    bool alive = true;
    bool tsfnRefed = false;
    napi_threadsafe_function tsfn = nullptr;
    std::unordered_map<uint64_t, PendingReq> pending;   // JS-thread only.
    std::deque<CompletedResult> completed;              // Protected by g_envMu.
};

struct PipelineJob {
    uint64_t reqId = 0;
    uint64_t devGen = 0;
    HandleKind kind = HandleKind::GraphicsPipeline;
    DeviceHandle dev;        // Declared before descs so child shader/layout handles release before dev.
    GraphicsPipelineDesc gfxDesc;
    FramebufferInfo fi;
    ComputePipelineDesc csDesc;
    std::shared_ptr<EnvAsyncState> envState;
    napi_threadsafe_function tsfn = nullptr;
};

static std::mutex g_poolMu;
static std::condition_variable g_poolCv;
static std::deque<PipelineJob> g_poolQueue;
// Heap-allocated so raw C exit() static destructors never run ~std::thread() under Windows Loader Lock;
// normal shutdown(), env cleanup, and JS process.on('exit') join and clear *g_poolWorkers cleanly.
static std::vector<std::thread>* g_poolWorkers = new std::vector<std::thread>();
static std::vector<ResourceHandle> g_abortedPsos;
static PoolState g_poolState = PoolState::Stopped;
static uint64_t g_activeDevGen = 0;
static std::atomic<uint64_t> g_nextReqId{1};
static std::atomic<int> g_debugHook{(int)DebugHook::None};
static std::atomic<uint32_t> g_hookParkedCount{0};
static std::atomic<uint32_t> g_inFlightCount{0};

static std::mutex g_envMu;
static std::unordered_map<napi_env, std::shared_ptr<EnvAsyncState>> g_envStates;

static void updateTsfnRef(EnvAsyncState* st) {
    if (!st || !st->alive || !st->tsfn) return;
    bool want = !st->pending.empty();
    if (want && !st->tsfnRefed) {
        napi_ref_threadsafe_function(st->env, st->tsfn);
        st->tsfnRefed = true;
    } else if (!want && st->tsfnRefed) {
        napi_unref_threadsafe_function(st->env, st->tsfn);
        st->tsfnRefed = false;
    }
}

static napi_value makeJsError(napi_env env, std::string msg) {
    if (msg.rfind("NativeBackend: ", 0) != 0) msg.insert(0, "NativeBackend: ");
    napi_value s = nullptr, e = nullptr;
    napi_create_string_utf8(env, msg.c_str(), msg.size(), &s);
    napi_create_error(env, nullptr, s, &e);
    return e;
}

static void drainCompletedForEnv(EnvAsyncState* st) {
    if (!st) return;
    std::deque<CompletedResult> batch;
    {
        std::lock_guard<std::mutex> lk(g_envMu);
        if (!st->alive) {
            st->completed.clear();
            return;
        }
        batch.swap(st->completed);
    }
    PoolState state;
    uint64_t activeGen;
    {
        std::lock_guard<std::mutex> lk(g_poolMu);
        state = g_poolState;
        activeGen = g_activeDevGen;
    }
    for (auto& res : batch) {
        auto pit = st->pending.find(res.reqId);
        if (pit == st->pending.end()) {
            res.pso = nullptr;
            continue;
        }
        PendingReq req = pit->second;
        st->pending.erase(pit);
        const bool current = g_nv && state == PoolState::Running && req.devGen == activeGen && res.devGen == activeGen;
        if (current && res.pso) {
            uint32_t id = put(std::move(res.pso), res.kind);
            napi_value val = nullptr;
            napi_create_uint32(st->env, id, &val);
            napi_resolve_deferred(st->env, req.deferred, val);
        } else {
            res.pso = nullptr;
            std::string msg = res.err.empty()
                ? (res.kind == HandleKind::ComputePipeline ? "createComputePipeline failed" : "createGraphicsPipeline failed")
                : res.err;
            // As in synchronous creation, check loss on the device owner thread.
            // Never attribute a cancelled job to a replacement device.
            if (current) {
                try { d3d12FailIfDeviceRemoved(msg); }
                catch (const std::exception& e) { msg = e.what(); }
            } else {
                msg = "device shut down during async pipeline creation";
            }
            napi_reject_deferred(st->env, req.deferred, makeJsError(st->env, std::move(msg)));
        }
    }
    updateTsfnRef(st);
}

static void onTsfnCallJs(napi_env env, napi_value, void* context, void*) {
    auto* holder = static_cast<std::shared_ptr<EnvAsyncState>*>(context);
    EnvAsyncState* st = holder ? holder->get() : nullptr;
    if (!env || !st) {
        if (st) {
            std::deque<CompletedResult> dropped;
            std::lock_guard<std::mutex> lk(g_envMu);
            dropped.swap(st->completed);
        }
        return;
    }
    drainCompletedForEnv(st);
}

static void onTsfnFinalize(napi_env, void* finalizeData, void*) {
    auto* holder = static_cast<std::shared_ptr<EnvAsyncState>*>(finalizeData);
    delete holder;
}

static void onEnvCleanup(void* arg) {
    auto* st = static_cast<EnvAsyncState*>(arg);
    if (!st) return;
    std::shared_ptr<EnvAsyncState> keepAlive;
    napi_threadsafe_function tsfn = nullptr;
    std::deque<CompletedResult> dropped;
    bool noLiveEnvs = false;
    {
        std::lock_guard<std::mutex> lk(g_envMu);
        auto it = g_envStates.find(st->env);
        if (it != g_envStates.end()) {
            keepAlive = it->second;
            g_envStates.erase(it);
        }
        st->alive = false;
        dropped.swap(st->completed);
        tsfn = st->tsfn;
        st->tsfn = nullptr;
        noLiveEnvs = g_envStates.empty();
    }
    // Cancel any unpopped jobs belonging to this closing env so they release their TSFN acquires promptly.
    std::deque<PipelineJob> envCancelled;
    {
        std::lock_guard<std::mutex> lk(g_poolMu);
        for (auto it = g_poolQueue.begin(); it != g_poolQueue.end(); ) {
            if (it->envState.get() == st) {
                envCancelled.push_back(std::move(*it));
                it = g_poolQueue.erase(it);
            } else {
                ++it;
            }
        }
    }
    for (auto& job : envCancelled) {
        napi_threadsafe_function jtsfn = job.tsfn;
        job.gfxDesc = GraphicsPipelineDesc{};
        job.csDesc = ComputePipelineDesc{};
        job.dev = nullptr;
        job.tsfn = nullptr;
        job.envState.reset();
        if (jtsfn) napi_release_threadsafe_function(jtsfn, napi_tsfn_release);
    }
    envCancelled.clear();
    st->pending.clear();
    dropped.clear();
    if (tsfn) napi_release_threadsafe_function(tsfn, napi_tsfn_abort);
    if (noLiveEnvs) {
        pipelinePoolShutdownForEnvExit();
    }
}

static std::shared_ptr<EnvAsyncState> getOrCreateEnvState(napi_env env) {
    {
        std::lock_guard<std::mutex> lk(g_envMu);
        auto it = g_envStates.find(env);
        if (it != g_envStates.end()) return it->second;
    }
    auto st = std::make_shared<EnvAsyncState>();
    st->env = env;
    auto* holder = new std::shared_ptr<EnvAsyncState>(st);
    napi_value name = nullptr;
    napi_create_string_utf8(env, "threedog-pso-async", NAPI_AUTO_LENGTH, &name);
    napi_status ns = napi_create_threadsafe_function(
        env, nullptr, nullptr, name, 0, 1, holder, onTsfnFinalize, holder, onTsfnCallJs, &st->tsfn);
    if (ns != napi_ok || !st->tsfn) {
        delete holder;
        fail("napi_create_threadsafe_function failed");
    }
    napi_unref_threadsafe_function(env, st->tsfn);
    st->tsfnRefed = false;
    napi_add_env_cleanup_hook(env, onEnvCleanup, st.get());
    {
        std::lock_guard<std::mutex> lk(g_envMu);
        g_envStates[env] = st;
    }
    return st;
}

static void publishResult(const std::shared_ptr<EnvAsyncState>& envState, napi_threadsafe_function tsfn, CompletedResult&& res) {
    bool shouldSignal = false;
    {
        std::lock_guard<std::mutex> lk(g_envMu);
        if (envState && envState->alive) {
            envState->completed.push_back(std::move(res));
            shouldSignal = true;
        }
    }
    if (!tsfn) return;  // Cancelled queue entries are drained by shutdown.
    if (shouldSignal && (DebugHook)g_debugHook.load(std::memory_order_acquire) != DebugHook::ForceTsfnFail) {
        // The TSFN queue is unbounded. Closing consumes this worker's acquire.
        if (napi_call_threadsafe_function(tsfn, nullptr, napi_tsfn_nonblocking) == napi_closing) return;
    }
    napi_release_threadsafe_function(tsfn, napi_tsfn_release);
}

static void runPipelineJob(PipelineJob& job) {
    struct InFlightGuard {
        ~InFlightGuard() { g_inFlightCount.fetch_sub(1, std::memory_order_relaxed); }
    } flightGuard;

    CompletedResult res;
    res.reqId = job.reqId;
    res.devGen = job.devGen;
    res.kind = job.kind;
    res.dev = job.dev;

    auto isStillActive = [&] {
        std::lock_guard<std::mutex> lk(g_poolMu);
        return g_poolState == PoolState::Running && g_activeDevGen == job.devGen;
    };

    if ((DebugHook)g_debugHook.load(std::memory_order_acquire) == DebugHook::PauseBeforeCreate) {
        std::unique_lock<std::mutex> ul(g_poolMu);
        g_hookParkedCount.fetch_add(1, std::memory_order_release);
        g_poolCv.wait(ul, [&] {
            return g_poolState != PoolState::Running || g_activeDevGen != job.devGen ||
                   (DebugHook)g_debugHook.load(std::memory_order_acquire) != DebugHook::PauseBeforeCreate;
        });
        g_hookParkedCount.fetch_sub(1, std::memory_order_release);
    }

    try {
        if (isStillActive() && job.dev) {
            if ((DebugHook)g_debugHook.load(std::memory_order_acquire) == DebugHook::FailCreate)
                throw std::runtime_error("injected async PSO creation failure");
            if (job.kind == HandleKind::ComputePipeline) {
                auto pso = job.dev->createComputePipeline(job.csDesc);
                if (pso) res.pso = std::move(pso);
                else res.err = "createComputePipeline failed";
            } else {
                auto pso = job.dev->createGraphicsPipeline(job.gfxDesc, job.fi);
                if (pso) res.pso = std::move(pso);
                else res.err = "createGraphicsPipeline failed";
            }
        } else {
            res.err = "device shut down during async pipeline creation";
        }
    } catch (const std::exception& e) {
        res.err = e.what();
    }

    if ((DebugHook)g_debugHook.load(std::memory_order_acquire) == DebugHook::PauseAfterCreate) {
        std::unique_lock<std::mutex> ul(g_poolMu);
        g_hookParkedCount.fetch_add(1, std::memory_order_release);
        g_poolCv.wait(ul, [&] {
            return g_poolState != PoolState::Running || g_activeDevGen != job.devGen ||
                   (DebugHook)g_debugHook.load(std::memory_order_acquire) != DebugHook::PauseAfterCreate;
        });
        g_hookParkedCount.fetch_sub(1, std::memory_order_release);
    }

    if (!isStillActive()) {
        if (res.pso) {
            // Defer final ID3D12PipelineState::Release() until after all workers join in pipelinePoolShutdown(),
            // preventing a D3D12 Debug/GBV internal race when another worker is concurrently inside Create*PipelineState
            // for an identical deduplicated shader.
            std::lock_guard<std::mutex> lk(g_poolMu);
            g_abortedPsos.push_back(std::move(res.pso));
        }
        if (res.err.empty()) res.err = "device shut down during async pipeline creation";
    }

    napi_threadsafe_function tsfn = job.tsfn;
    std::shared_ptr<EnvAsyncState> envState = std::move(job.envState);
    // Drop job's shader/layout descriptors while dev is still alive, before releasing TSFN.
    job.gfxDesc = GraphicsPipelineDesc{};
    job.csDesc = ComputePipelineDesc{};
    job.dev = nullptr;
    job.tsfn = nullptr;

    publishResult(envState, tsfn, std::move(res));
}

static void workerLoop() {
    for (;;) {
        PipelineJob job;
        {
            std::unique_lock<std::mutex> ul(g_poolMu);
            g_poolCv.wait(ul, [] { return g_poolState != PoolState::Running || !g_poolQueue.empty(); });
            if (g_poolState != PoolState::Running) return;
            job = std::move(g_poolQueue.front());
            g_poolQueue.pop_front();
            // Transfer demand from the queue to the worker under one lock.
            g_inFlightCount.fetch_add(1, std::memory_order_relaxed);
        }
        runPipelineJob(job);
    }
}

static Napi::Value submitAsyncJob(napi_env env, PipelineJob&& job) {
    std::shared_ptr<EnvAsyncState> st = getOrCreateEnvState(env);
    napi_deferred deferred = nullptr;
    napi_value promise = nullptr;
    if (napi_create_promise(env, &deferred, &promise) != napi_ok) fail("napi_create_promise failed");

    uint64_t reqId = g_nextReqId.fetch_add(1, std::memory_order_relaxed);
    uint64_t devGen = 0;
    bool running = false;
    {
        std::lock_guard<std::mutex> lk(g_poolMu);
        running = (g_poolState == PoolState::Running && g_nv != nullptr);
        devGen = g_activeDevGen;
    }
    if (!running || !st->tsfn) {
        napi_reject_deferred(env, deferred, makeJsError(env, "device is not active for async pipeline creation"));
        return Napi::Value(env, promise);
    }

    if (napi_acquire_threadsafe_function(st->tsfn) != napi_ok) {
        napi_reject_deferred(env, deferred, makeJsError(env, "async pipeline queue is closing"));
        return Napi::Value(env, promise);
    }

    job.reqId = reqId;
    job.devGen = devGen;
    job.dev = g_nv;
    job.envState = st;
    job.tsfn = st->tsfn;

    bool queued = false;
    const char* failure = "device shut down during async pipeline submission";
    try {
        st->pending.emplace(reqId, PendingReq{ deferred, devGen, job.kind });
        updateTsfnRef(st.get());
        std::lock_guard<std::mutex> lk(g_poolMu);
        if (g_poolState == PoolState::Running && g_activeDevGen == devGen) {
            if ((DebugHook)g_debugHook.load(std::memory_order_acquire) == DebugHook::FailSubmission)
                throw std::runtime_error("injected submission failure");
            // Grow only for uncovered work, leaving one logical CPU for the caller.
            static const unsigned cores = uv_available_parallelism();
            static const size_t limit = std::min(8u, cores > 1 ? cores - 1 : 1u);
            const size_t demand = g_poolQueue.size() + g_inFlightCount.load(std::memory_order_relaxed) + 1;
            if (g_poolWorkers->size() < std::min(limit, demand)) {
                g_poolWorkers->reserve(limit);
                g_poolWorkers->emplace_back(workerLoop);
            }
            g_poolQueue.push_back(std::move(job));
            queued = true;
        }
    } catch (const std::exception&) {
        failure = "async pipeline submission failed";
    }
    if (queued) {
        g_poolCv.notify_one();
    } else {
        st->pending.erase(reqId);
        updateTsfnRef(st.get());
        napi_release_threadsafe_function(st->tsfn, napi_tsfn_release);
        napi_reject_deferred(env, deferred, makeJsError(env, failure));
    }
    return Napi::Value(env, promise);
}

} // namespace

void pipelinePoolInit(uint64_t devGen) {
    std::lock_guard<std::mutex> lk(g_poolMu);
    g_activeDevGen = devGen;
    g_poolState = PoolState::Running;
}

size_t asyncPsoPendingCount() {
    std::lock_guard<std::mutex> lk(g_envMu);
    size_t total = 0;
    for (const auto& [env, st] : g_envStates) {
        if (st && st->alive) total += st->pending.size();
    }
    return total;
}

Napi::Value DebugAsyncPsoHook(const Napi::CallbackInfo& i) {
    std::string mode = i.Length() > 0 && i[0].IsString() ? str(i[0]) : "none";
    DebugHook next = DebugHook::None;
    if (mode == "none") next = DebugHook::None;
    else if (mode == "pause-before-create") next = DebugHook::PauseBeforeCreate;
    else if (mode == "pause-after-create") next = DebugHook::PauseAfterCreate;
    else if (mode == "force-tsfn-fail") next = DebugHook::ForceTsfnFail;
    else if (mode == "fail-create") next = DebugHook::FailCreate;
    else if (mode == "fail-submission") next = DebugHook::FailSubmission;
    else fail("debugAsyncPsoHook unknown mode '" + mode + "'");
    DebugHook previous;
    {
        // Change the pause predicate under the waiters' mutex before notifying.
        std::lock_guard<std::mutex> lk(g_poolMu);
        previous = (DebugHook)g_debugHook.exchange((int)next);
    }
    if (previous == DebugHook::ForceTsfnFail && next != previous) {
        // Wake every owning event loop, even if no subsequent job will signal it.
        std::lock_guard<std::mutex> lk(g_envMu);
        for (const auto& [env, st] : g_envStates) {
            if (st->alive && st->tsfn && !st->completed.empty())
                napi_call_threadsafe_function(st->tsfn, nullptr, napi_tsfn_nonblocking);
        }
    }
    g_poolCv.notify_all();
    return i.Env().Undefined();
}

Napi::Value DebugAsyncPsoStats(const Napi::CallbackInfo& i) {
    auto env = i.Env();
    size_t workers = 0, queued = 0, inFlight = 0;
    {
        std::lock_guard<std::mutex> lk(g_poolMu);
        workers = g_poolWorkers->size();
        queued = g_poolQueue.size();
        inFlight = g_inFlightCount.load(std::memory_order_acquire);
    }
    size_t completedWaiting = 0;
    {
        std::lock_guard<std::mutex> lk(g_envMu);
        for (const auto& [e, st] : g_envStates) {
            if (st && st->alive) completedWaiting += st->completed.size();
        }
    }
    auto out = Napi::Object::New(env);
    out.Set("workers", Napi::Number::New(env, (double)workers));
    out.Set("queued", Napi::Number::New(env, (double)queued));
    out.Set("parked", Napi::Number::New(env, (double)g_hookParkedCount.load(std::memory_order_acquire)));
    out.Set("inFlight", Napi::Number::New(env, (double)inFlight));
    out.Set("completedWaiting", Napi::Number::New(env, (double)completedWaiting));
    return out;
}

Napi::Value OnProcessExit(const Napi::CallbackInfo& i) {
    pipelinePoolShutdownForEnvExit();
    return i.Env().Undefined();
}

void pipelinePoolShutdownForEnvExit() {
    g_debugHook.store((int)DebugHook::None, std::memory_order_release);
    pipelinePoolShutdown();
}

void pipelinePoolShutdown() {
    std::vector<std::thread> workers;
    std::deque<PipelineJob> cancelled;
    {
        std::lock_guard<std::mutex> lk(g_poolMu);
        if (g_poolState == PoolState::Stopped && g_poolWorkers->empty() && g_poolQueue.empty()) {
            g_activeDevGen = 0;
        } else {
            g_poolState = PoolState::Stopping;
            g_activeDevGen = 0;
            workers.swap(*g_poolWorkers);
            cancelled.swap(g_poolQueue);
        }
    }
    g_poolCv.notify_all();

    for (auto& job : cancelled) {
        CompletedResult res;
        res.reqId = job.reqId;
        res.devGen = job.devGen;
        res.kind = job.kind;
        res.err = "device shut down before async pipeline started";
        napi_threadsafe_function tsfn = job.tsfn;
        std::shared_ptr<EnvAsyncState> envState = std::move(job.envState);
        job.gfxDesc = GraphicsPipelineDesc{};
        job.csDesc = ComputePipelineDesc{};
        job.dev = nullptr;
        job.tsfn = nullptr;
        publishResult(envState, nullptr, std::move(res));
        if (tsfn) napi_release_threadsafe_function(tsfn, napi_tsfn_release);
    }
    cancelled.clear();

    for (auto& t : workers) {
        if (t.joinable()) t.join();
    }

    std::vector<ResourceHandle> abortedPsos;
    {
        std::lock_guard<std::mutex> lk(g_poolMu);
        abortedPsos.swap(g_abortedPsos);
        g_poolState = PoolState::Stopped;
    }
    abortedPsos.clear();

    // Drain all completed and remaining stale pending requests on the JS thread before tearing down g_nv.
    std::vector<std::shared_ptr<EnvAsyncState>> liveEnvs;
    {
        std::lock_guard<std::mutex> lk(g_envMu);
        for (const auto& [env, st] : g_envStates) {
            if (st && st->alive) liveEnvs.push_back(st);
        }
    }
    for (const auto& st : liveEnvs) {
        drainCompletedForEnv(st.get());
        if (!st->pending.empty()) {
            std::vector<std::pair<uint64_t, PendingReq>> leftover(st->pending.begin(), st->pending.end());
            st->pending.clear();
            for (auto& [reqId, req] : leftover) {
                napi_reject_deferred(st->env, req.deferred, makeJsError(st->env, "device shut down during async pipeline creation"));
            }
            updateTsfnRef(st.get());
        }
    }
}

Napi::Value CreatePipeline(const Napi::CallbackInfo& i) {
    GraphicsPipelineDesc d;
    FramebufferInfo fi;
    parseGraphicsPipelineDesc(i[0].As<Napi::Object>(), d, fi);
    auto pso = g_nv->createGraphicsPipeline(d, fi);
    if (!pso) { dumpDebug(); fail("createGraphicsPipeline failed"); }
    return Napi::Number::New(i.Env(), put(pso, HandleKind::GraphicsPipeline));
}

Napi::Value CreatePipelineAsync(const Napi::CallbackInfo& i) {
    PipelineJob job;
    job.kind = HandleKind::GraphicsPipeline;
    parseGraphicsPipelineDesc(i[0].As<Napi::Object>(), job.gfxDesc, job.fi);
    return submitAsyncJob(i.Env(), std::move(job));
}

Napi::Value CreateComputePipelineAsync(const Napi::CallbackInfo& i) {
    auto* cs = get<IShader>(u32(i[0], "createComputePipelineAsync shader"));
    PipelineJob job;
    job.kind = HandleKind::ComputePipeline;
    job.csDesc.CS = cs;
    job.csDesc.bindingLayouts = { g_pushLayout, g_resLayout, g_sampLayout };
    return submitAsyncJob(i.Env(), std::move(job));
}

GraphicsPipelineHandle fullscreenPipeline(FullscreenPass& p, const char* name, const BindingLayoutDesc& layoutDesc,
                                      const char* psSrc, Format targetFormat, bool depthTarget) {
    const std::string n = name;
    if (!p.layout) {
        auto layout = g_nv->createBindingLayout(layoutDesc);
        if (!layout) fail("createBindingLayout(" + n + ") failed");
        const char* vsSrc = R"(
float4 main(uint id : SV_VertexID) : SV_Position {
    float2 p = float2((id << 1) & 2, id & 2);
    return float4(p * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0);
})";
        auto vsBin = compileHlsl(vsSrc, "main", "vs_6_6");
        auto psBin = compileHlsl(psSrc, "main", "ps_6_6");
        auto vs = g_nv->createShader(ShaderDesc(ShaderType::Vertex), vsBin.data(), vsBin.size());
        auto ps = g_nv->createShader(ShaderDesc(ShaderType::Pixel), psBin.data(), psBin.size());
        if (!vs || !ps) fail("createShader(" + n + ") failed");
        p.vs = std::move(vs);
        p.ps = std::move(ps);
        p.layout = std::move(layout);
    }
    auto& pso = p.pso[(int)targetFormat];
    if (!pso) {
        GraphicsPipelineDesc pd;
        pd.VS = p.vs; pd.PS = p.ps;
        pd.bindingLayouts = { p.layout };
        pd.primType = PrimitiveType::TriangleList;
        pd.renderState.rasterState.cullMode = RasterCullMode::None;
        pd.renderState.depthStencilState.depthTestEnable = depthTarget;
        pd.renderState.depthStencilState.depthWriteEnable = depthTarget;
        pd.renderState.depthStencilState.depthFunc = ComparisonFunc::Always;
        FramebufferInfo fi;
        if (depthTarget) fi.setDepthFormat(targetFormat); else fi.addColorFormat(targetFormat);
        pso = g_nv->createGraphicsPipeline(pd, fi);
        if (!pso) fail("createGraphicsPipeline(" + n + ") failed");
    }
    return pso;
}
