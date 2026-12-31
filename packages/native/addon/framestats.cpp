// 整帧观测：每帧有哪些 pass、各读写哪些资源、各花多少 GPU 时间。只观测，不改命令怎么执行。
//   - 节点 = 渲染图（graph.cpp）的有名节点：render pass、compute 组、原生活（DLSS/FSR3/TLAS/mip）。
//   - 读写由图在录制时推导（graph.cpp rgBinding 等），节点结束时整份交过来，这里只整理成名字。
//   - 计时：每个节点一对 NVRHI 时间戳（图把开关录成操作，回放时打），整次提交再一对。记录交给 pending 队列，
//     GPU 跑完（pollTimerQuery）才读，所以从不 flushAndWait；describe 给的是最近一条已读到的记录（通常是 2 帧前）。
//   - 嵌套（阴影图、灯分箱插进场景 pass）：图把子节点提前到外层前面，计时器不重叠；只有外层被 framebuffer 拷贝
//     切开时，之后嵌进来的子节点排在外层的计时开头之后，外层的计时才包住它（inside），这时 selfMs = 自己的时间 - 被包住的子节点时间。
#include "common.h"
#include <deque>
#include <algorithm>
#include <cmath>
using namespace nvrhi;

namespace {

constexpr uint32_t kTimerPoolCap = 480;   // NVRHI 设备的 maxTimerQueries（d3d12_ext.cpp）为 512，留余量给 bench 工具以外的用途
constexpr uint32_t kGeometry = 0;         // 合成资源：顶点/索引缓冲合并成一条 "scene geometry"，不逐个列
constexpr size_t kMaxPending = 8;         // 积压超过这个数就阻塞读最老的一条（正常 2～3 条）

struct FsPass {
    std::string name;
    const char* kind = "render";
    uint32_t view = 0;
    int parent = -1;
    uint32_t draws = 0, dispatches = 0;
    std::vector<uint32_t> reads, writes;
    TimerQueryHandle q;
    float ms = -1.f, selfMs = -1.f;       // -1 = 没拿到计时器
    bool inside = false;                  // 计时被外层节点的计时包住
    bool cut = false;                     // 提交时 pass 还开着（同步回读切断了它），只有 begin 没有 end，时间作废
    uint64_t dyn0 = 0;                    // 节点开头时 g_dynResAllocTotal
    uint32_t dynRes = 0;                  // 节点录制期间分配的动态描述符数（含嵌套子节点）；环满报错只发生在一个 pass 之内，看它能不能逼近 kDynResPerFrame
};

struct FsRecord {
    uint64_t serial = 0;
    std::vector<FsPass> passes;
    TimerQueryHandle total;
    uint32_t flushes = 0;
    uint32_t dynResUsed = 0;              // 提交时本帧槽位里已用的动态描述符数
    float totalMs = -1.f;
};

FsRecord g_cur;
std::vector<int> g_stack;
std::deque<FsRecord> g_pending;
std::vector<TimerQueryHandle> g_pool;     // 空闲的
uint32_t g_poolMade = 0;
uint64_t g_serial = 1, g_cpuSerial = 0;
uint64_t g_flushTotal = 0;
uint32_t g_dynPeakEver = 0;               // 启动以来单个节点占动态描述符的最大值（和那个节点的名字），describe 的当前帧读数看不到偶发的峰
std::string g_dynPeakEverName;
bool g_havePub = false;
FsRecord g_pub;                           // 最近一帧（同一 serial 的几段提交合并）
uint32_t g_pubSegments = 0;
float g_pubGpuMs = -1.f;
std::unordered_map<uint32_t, std::string> g_names;   // id 不复用，所以名字不会过期

TimerQueryHandle takeTimer() {
    if (!g_pool.empty()) { auto q = std::move(g_pool.back()); g_pool.pop_back(); return q; }
    if (g_poolMade >= kTimerPoolCap) return nullptr;
    auto q = g_nv->createTimerQuery();
    if (q) g_poolMade++;
    return q;
}

void giveBack(TimerQueryHandle& q) {
    if (!q) return;
    g_nv->resetTimerQuery(q);
    g_pool.push_back(std::move(q));
}

const std::string& nameOf(uint32_t id) {
    auto it = g_names.find(id);
    if (it != g_names.end()) return it->second;
    std::string s;
    auto k = g_handleKind.find(id);
    auto r = g_res.find(id);
    if (id == kGeometry) s = "scene geometry";
    else if (k == g_handleKind.end() || r == g_res.end()) s = "#" + std::to_string(id);
    else if (k->second == HandleKind::TextureSrv || k->second == HandleKind::TextureUav) {
        const auto& d = static_cast<ITexture*>(r->second.Get())->getDesc();
        s = "tex#" + std::to_string(id) + " " + std::to_string(d.width) + "x" + std::to_string(d.height) + " " + getFormatInfo(d.format).name;
        if (k->second == HandleKind::TextureUav) s += " uav" + std::to_string(g_uavMip[id]);
    } else if (HandleKindOf<rt::IAccelStruct>::fits(k->second)) s = "accel#" + std::to_string(id);
    else s = "buf#" + std::to_string(id) + " " + std::to_string(static_cast<IBuffer*>(r->second.Get())->getDesc().byteSize) + "B";
    return g_names[id] = std::move(s);
}

// acc 来自图：(id << 3) | 1 读 | 2 写 | 4 几何。顶点 / 索引缓冲合并成一条 "scene geometry"，不逐个列
void finishAccess(FsPass& p, std::vector<uint64_t>& acc) {
    std::sort(acc.begin(), acc.end());
    bool geometry = false;
    uint32_t last = UINT32_MAX;
    uint32_t flags = 0;
    auto flush = [&] {
        if (last == UINT32_MAX) return;
        if (flags & 1) p.reads.push_back(last);
        if (flags & 2) p.writes.push_back(last);
        if ((flags & 4) && !(flags & 3)) geometry = true;
    };
    for (uint64_t a : acc) {
        uint32_t id = (uint32_t)(a >> 3);
        if (id != last) { flush(); last = id; flags = 0; }
        flags |= (uint32_t)(a & 7);
    }
    flush();
    if (geometry) p.reads.insert(p.reads.begin(), kGeometry);
}

// 读出一条已提交记录的时间（调用方保证 GPU 已跑完，或愿意阻塞）
void harvest(FsRecord& r) {
    if (r.total) { r.totalMs = g_nv->getTimerQueryTime(r.total) * 1000.f; giveBack(r.total); }
    for (auto& p : r.passes) if (p.q) { if (!p.cut) p.ms = g_nv->getTimerQueryTime(p.q) * 1000.f; giveBack(p.q); }
    std::vector<float> childMs(r.passes.size(), 0.f);
    for (size_t i = 0; i < r.passes.size(); i++) {
        const auto& p = r.passes[i];
        if (p.parent >= 0 && p.inside && p.ms >= 0.f) childMs[p.parent] += p.ms;
    }
    for (size_t i = 0; i < r.passes.size(); i++) {
        auto& p = r.passes[i];
        if (p.ms >= 0.f) p.selfMs = std::max(0.f, p.ms - childMs[i]);
    }
    if (g_havePub && g_pub.serial == r.serial) {   // 同一帧中途被同步回读切成几段，合并
        // 后一段里节点的父节点下标是段内的：加上前几段的节点数。这个数要在循环前取一次，循环里 g_pub.passes 每推一个就涨一个
        const int base = (int)g_pub.passes.size();
        for (auto& p : r.passes) {
            if (p.parent >= 0) p.parent += base;
            g_pub.passes.push_back(std::move(p));
        }
        g_pub.flushes += r.flushes;
        g_pub.dynResUsed = std::max(g_pub.dynResUsed, r.dynResUsed);
        g_pub.totalMs = (g_pub.totalMs < 0.f || r.totalMs < 0.f) ? -1.f : g_pub.totalMs + r.totalMs;
        g_pubSegments++;
    } else {
        g_pub = std::move(r);
        g_havePub = true;
        g_pubSegments = 1;
    }
    g_pubGpuMs = g_pub.totalMs;
}

}  // namespace

void fsOnOpen() {
    g_cur.total = takeTimer();
    if (g_cur.total) g_cl->beginTimerQuery(g_cur.total);
}

void fsBeforeSubmit() {
    g_cur.dynResUsed = g_frames[g_frameIdx].dynResUsed;
    if (g_cur.total) g_cl->endTimerQuery(g_cur.total);
}

void fsAfterSubmit() {
    g_cur.serial = g_serial;
    for (int idx : g_stack) g_cur.passes[idx].cut = true;
    g_pending.push_back(std::move(g_cur));
    g_cur = FsRecord();
    g_stack.clear();
    fsPoll();
}

void fsNextFrame() {
    g_cpuSerial = g_serial++;  // rgNextFrame publishes CPU/graph counters for this serial
    fsPoll();
}

void fsPoll() {
    while (!g_pending.empty()) {
        auto& r = g_pending.front();
        bool done = !r.total || g_nv->pollTimerQuery(r.total);
        if (!done && g_pending.size() <= kMaxPending) break;
        harvest(r);
        g_pending.pop_front();
    }
}

// 关设备前放掉所有计时查询（池里的、在途记录里的）：留着的话设备要到进程退出才释放，退出时 d3d12 已卸载会崩
void fsShutdown() {
    g_cur = FsRecord{};
    g_stack.clear();
    g_pending.clear();
    g_pool.clear();
    g_poolMade = 0;
    g_havePub = false;
    g_cpuSerial = 0;
    g_pub = FsRecord{};
    g_pubSegments = 0;
    g_pubGpuMs = -1.f;
}

void fsCountFlush() { g_cur.flushes++; g_flushTotal++; }

ITimerQuery* fsPassBegin(const std::string& name, const char* kind, uint32_t view) {
    FsPass p;
    p.name = name;
    p.kind = kind;
    p.view = view;
    p.parent = g_stack.empty() ? -1 : g_stack.back();
    p.q = takeTimer();
    p.dyn0 = g_dynResAllocTotal;
    ITimerQuery* q = p.q.Get();
    g_cur.passes.push_back(std::move(p));
    g_stack.push_back((int)g_cur.passes.size() - 1);
    return q;
}

// 节点被同步回读切开过（提交时还开着）时 g_stack 已清空，这里什么也不做：它的时间作废（cut）
ITimerQuery* fsPassEnd(std::vector<uint64_t>& acc, bool insideParent) {
    if (g_stack.empty()) return nullptr;
    auto& p = g_cur.passes[g_stack.back()];
    g_stack.pop_back();
    p.inside = insideParent;
    p.dynRes = (uint32_t)(g_dynResAllocTotal - p.dyn0);
    if (p.dynRes > g_dynPeakEver) { g_dynPeakEver = p.dynRes; g_dynPeakEverName = p.name; }
    finishAccess(p, acc);
    for (uint32_t id : p.reads) nameOf(id);
    for (uint32_t id : p.writes) nameOf(id);
    cullNotePass(p.name, p.reads, p.writes);
    return p.q.Get();
}

// 描述符环在 pass 内满时报错用：当前最内层打开的节点名、已录的 draw 数、它自己已占的描述符数（环满时看每个 draw 占几个，推出整次需求）
std::string fsOpenPassInfo() {
    if (g_stack.empty()) return "no named node open";
    const auto& p = g_cur.passes[g_stack.back()];
    return "node '" + p.name + "': " + std::to_string(p.draws) + " draws, " + std::to_string(g_dynResAllocTotal - p.dyn0) + " descriptors since it began";
}

// Keep parent indices and the timer alive for chunks already submitted.
// The discarded tail supplies neither a timer end nor access information.
void fsPassAbandon() {
    if (g_stack.empty()) return;
    g_cur.passes[g_stack.back()].cut = true;
    g_stack.pop_back();
}

void fsDraw() { if (!g_stack.empty()) g_cur.passes[g_stack.back()].draws++; }
void fsDispatch() { if (!g_stack.empty()) g_cur.passes[g_stack.back()].dispatches++; }

void fsForget(uint32_t id) { g_names.erase(id); }

// 显存：所有存活纹理 / 缓冲的估算字节（mip 链按 4/3，MSAA 乘样本数）。G3 别名以后拿 renderTarget 这一项当对比基线。
static double texBytes(const TextureDesc& d) {
    const auto& fi = getFormatInfo(d.format);
    double texels = (double)d.width * d.height * std::max(d.depth, d.arraySize) * std::max(1u, d.sampleCount);
    if (fi.blockSize > 1) texels /= (double)fi.blockSize * fi.blockSize;
    return texels * fi.bytesPerBlock * (d.mipLevels > 1 ? 4.0 / 3.0 : 1.0);
}

Napi::Value FrameGpuMs(const Napi::CallbackInfo& i) {
    if (g_pubGpuMs < 0.f) return i.Env().Null();
    return Napi::Number::New(i.Env(), g_pubGpuMs);
}

Napi::Value FrameStats(const Napi::CallbackInfo& i) {
    auto env = i.Env();
    fsPoll();
    auto out = Napi::Object::New(env);
    auto round = [&](double v) { return Napi::Number::New(env, std::round(v * 1000.0) / 1000.0); };
    out["flushAndWait"] = Napi::Number::New(env, (double)g_flushTotal);
    out["dynResTotal"] = Napi::Number::New(env, (double)g_dynResAllocTotal);
    out["slotWaitTotalMs"] = round(g_slotWaitTotalMs);
    const bool totalsOnly = i[0].IsBoolean() && i[0].As<Napi::Boolean>().Value();
    const bool trace = totalsOnly && i[1].IsBoolean() && i[1].As<Napi::Boolean>().Value();
    const bool compact = totalsOnly && i[2].IsBoolean() && i[2].As<Napi::Boolean>().Value();
    if (compact) {
        // Live sampling never enumerates resources or builds pass descriptors.
        out["handles"] = Napi::Number::New(env, double(g_res.size()));
    } else {
    auto uniforms = Napi::Object::New(env);
    uniforms["uniformUploadBytes"] = Napi::Number::New(env, (double)(g_uniformStats.uploadBytes - g_uniformFrameStart.uploadBytes));
    uniforms["uniformReuseBytes"] = Napi::Number::New(env, (double)(g_uniformStats.reuseBytes - g_uniformFrameStart.reuseBytes));
    uniforms["uniformDescriptorReuses"] = Napi::Number::New(env, (double)(g_uniformStats.descriptorReuses - g_uniformFrameStart.descriptorReuses));
    uniforms["uniformResidentHits"] = Napi::Number::New(env, (double)(g_uniformStats.residentHits - g_uniformFrameStart.residentHits));
    uniforms["uniformResidentBytes"] = Napi::Number::New(env, (double)(g_uniformStats.residentBytes - g_uniformFrameStart.residentBytes));
    uniforms["uniformPromotedBytes"] = Napi::Number::New(env, (double)(g_uniformStats.promotedBytes - g_uniformFrameStart.promotedBytes));
    out["uniformWork"] = uniforms;

    // Handles are monotonic (put), and release removes a resource. Checking
    // both catches same-size replacements. Aliasing changes the backing heap
    // with the same descriptor. The alias and context counters below stay live.
    static uint32_t next = 0;
    static size_t count = 0;
    static double rtB = 0, texB = 0, bufB = 0;
    if (next != g_next || count != g_res.size()) {
        rtB = texB = bufB = 0;
        for (const auto& [id, kind] : g_handleKind) {
            if (kind != HandleKind::TextureSrv && kind != HandleKind::StructuredBuffer &&
                kind != HandleKind::RawBuffer && kind != HandleKind::StorageBuffer) continue;
            auto it = g_res.find(id);
            if (it == g_res.end()) continue;
            if (kind == HandleKind::TextureSrv) {
                const auto& d = static_cast<ITexture*>(it->second.Get())->getDesc();
                (d.isRenderTarget ? rtB : texB) += texBytes(d);
            } else {
                bufB += (double)static_cast<IBuffer*>(it->second.Get())->getDesc().byteSize;
            }
        }
        next = g_next;
        count = g_res.size();
    }
    auto mem = Napi::Object::New(env);
    mem["renderTargetMB"] = round(rtB / 1048576.0);
    mem["textureMB"] = round(texB / 1048576.0);
    mem["bufferMB"] = round(bufB / 1048576.0);
    mem["handles"] = Napi::Number::New(env, (double)g_res.size());
    mem["dlssViewports"] = Napi::Number::New(env, dlssViewportCount());
    mem["fsr3Contexts"] = Napi::Number::New(env, fsr3ContextCount());
    mem["scratch2d"] = Napi::Number::New(env, scratch2DCount());
    aliasStats(env, mem);
    out["memory"] = mem;
    }
    // JS observes the currently recorded scene. The render graph and
    // asynchronous GPU query each refer to their own, earlier serial.
    if (trace || compact) out["recordingFrame"] = Napi::Number::New(env, double(g_serial));
    if (!g_havePub) {
        if (!totalsOnly) out["passes"] = Napi::Array::New(env);
        return out;
    }
    const FsRecord& r = g_pub;
    out["frame"] = Napi::Number::New(env, (double)r.serial);
    out["segments"] = Napi::Number::New(env, g_pubSegments);
    out["flushes"] = Napi::Number::New(env, r.flushes);   // 这一帧里同步等 GPU 的次数，稳态应为 0
    if (r.totalMs >= 0.f) out["gpuMs"] = round(r.totalMs); else out["gpuMs"] = env.Null();
    out["cpuFrame"] = Napi::Number::New(env, (double)g_cpuSerial);
    if (!compact) {
        rgStats(env, out);
        out["barriers"] = out.Get("graph").As<Napi::Object>().Get("barrierBatches");
    }
    // Reuse the harvested exclusive timers. A cut or incomplete frame
    // has no breakdown. No extra queries, waits or resource inspection.
    // IDs 1..4 come from NativeRenderer.render, independent of target names.
    bool complete = r.totalMs >= 0.f && !r.passes.empty() && !r.flushes && g_pubSegments == 1;
    if (complete || compact) {
        double ms[5] = {};
        double draws = 0, dispatches = 0;
        for (const auto& p : r.passes) {
            if (compact) { draws += p.draws; dispatches += p.dispatches; }
            if (p.cut || !(p.selfMs >= 0.f)) { complete = false; if (!compact) break; }
            if (p.view > 0 && p.view <= 4) ms[p.view] += p.selfMs;
        }
        if (compact) {
            out["draws"] = Napi::Number::New(env, draws);
            out["dispatches"] = Napi::Number::New(env, dispatches);
        }
        if (complete) {
            auto views = Napi::Object::New(env);
            views["main"] = round(ms[1]); views["aoGuide"] = round(ms[2]);
            views["shadow"] = round(ms[3]); views["reflection"] = round(ms[4]);
            views["other"] = round(std::max(0.0, r.totalMs-ms[1]-ms[2]-ms[3]-ms[4]));
            out["gpuViewsMs"] = views;
            if (trace && !compact) {
                // --bench alone requests compact labels and exclusive
                // durations. Ordinary frame counters keep their old cost.
                auto names = Napi::Array::New(env, r.passes.size());
                auto times = Napi::Float64Array::New(env, 2*r.passes.size());
                for (size_t k = 0; k < r.passes.size(); ++k) {
                    const auto& p = r.passes[k];
                    names[uint32_t(k)] = Napi::String::New(env, p.name);
                    times[2*k] = double(p.view);
                    times[2*k+1] = double(p.selfMs);
                }
                out["gpuPassNames"] = names;
                out["gpuPassTimes"] = times;
            }
        }
    }
    // A benchmark needs the same counters, without allocating a JS object,
    // access arrays and resource names for every pass in every sample.
    if (totalsOnly) return out;
    auto arr = Napi::Array::New(env, r.passes.size());
    double covered = 0;
    uint32_t peakDyn = 0;
    std::string peakName;
    for (size_t k = 0; k < r.passes.size(); k++) {
        const auto& p = r.passes[k];
        auto o = Napi::Object::New(env);
        o["name"] = Napi::String::New(env, p.name);
        o["kind"] = Napi::String::New(env, p.kind);
        o["queue"] = Napi::String::New(env, "graphics");
        if (p.parent >= 0) o["parent"] = Napi::String::New(env, r.passes[p.parent].name);
        if (p.draws) o["draws"] = Napi::Number::New(env, p.draws);
        if (p.dispatches) o["dispatches"] = Napi::Number::New(env, p.dispatches);
        if (p.dynRes) o["dynRes"] = Napi::Number::New(env, p.dynRes);
        if (p.dynRes > peakDyn) { peakDyn = p.dynRes; peakName = p.name; }
        auto rd = Napi::Array::New(env, p.reads.size());
        for (size_t j = 0; j < p.reads.size(); j++) rd[(uint32_t)j] = Napi::String::New(env, nameOf(p.reads[j]));
        auto wr = Napi::Array::New(env, p.writes.size());
        for (size_t j = 0; j < p.writes.size(); j++) wr[(uint32_t)j] = Napi::String::New(env, nameOf(p.writes[j]));
        o["reads"] = rd;
        o["writes"] = wr;
        if (p.ms >= 0.f) { o["gpuMs"] = round(p.ms); o["selfMs"] = round(p.selfMs); covered += p.selfMs; }
        arr[(uint32_t)k] = o;
    }
    out["passes"] = arr;
    // 动态描述符环：这一帧槽位里最多用了多少、环有多大，以及单个节点用得最多的是哪个（环满只在 pass 之内才报错）
    auto dyn = Napi::Object::New(env);
    dyn["used"] = Napi::Number::New(env, r.dynResUsed);
    dyn["cap"] = Napi::Number::New(env, kDynResPerFrame);
    dyn["peakPass"] = Napi::String::New(env, peakName);
    dyn["peakPassCount"] = Napi::Number::New(env, peakDyn);
    dyn["peakEver"] = Napi::Number::New(env, g_dynPeakEver);
    dyn["peakEverPass"] = Napi::String::New(env, g_dynPeakEverName);
    out["dynRes"] = dyn;
    // 没被任何节点包住的 GPU 时间（拷贝、清除、resolve、回读、屏障空泡）；各节点 selfMs 之和 + otherMs = gpuMs
    if (r.totalMs >= 0.f) out["otherMs"] = round(std::max(0.0, r.totalMs - covered));

    cullStats(env, out);
    return out;
}
