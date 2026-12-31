// 渲染图（G1：录制 → 编译 → 回放）。设计见 docs/plans/done/2026-12-04-native-render-graph.md。
//
// 后端所有往 GPU 送活的入口（render pass、dispatch、写缓冲 / 贴图、拷贝、mip、加速结构、DLSS / FSR3 / 帧生成、遮挡查询、回读）
// 不再当场调 NVRHI 命令列表，而是把要做的事录成节点里的操作（RgOp）。uniform 和参数缓冲在录制时就上传到每帧环形缓冲
// （uploadUniform / uploadArgs 只写上传堆，不进命令列表），录下的只是描述符堆索引，所以回放不再读会被改写的 CPU 数据。
//
// 节点：render pass、compute 组、原生活各是一个有名节点（计时、进 describe().frame）；上传、拷贝、回读这类是无名散项。
// 嵌套：three 会在场景 pass 打开时插进阴影 pass、灯分箱 compute、写缓冲、贴图拷贝。嵌进来的东西结束时一律提前到外层节点
// 「还没交出去的那一段」前面，外层节点保持连续。这就是 WebGPU 的顺序：WebGPU 的 render pass 在 end 时才整体提交
// （three WebGPUBackend finishRender），pass 打开期间插进来的 compute、清除、copyTextureToTexture 都当场提交，排在它前面。
// 唯一的例外是 copyFramebufferToTexture：WebGPU 在 pass 打开时会先结束这个 pass、拷贝、再重开一个 pass，
// 对应这里的 rgSplitCurrent（把当前 render pass 已录的部分先交出去，拷贝排在它后面）。
//
// 编译 + 回放：一帧结束（beginFrame / present）或者必须马上执行时（同步回读、WARP 防 TDR、描述符环满）由 submit() 触发，
// 按交出顺序回放。
//
// 屏障（G2）：NVRHI 的自动屏障关掉，由图放。录制时每个 draw / dispatch 把它碰到的资源和要的状态录成 Use（跟读写推导是同一处：
// rgBinding、rgUseTex/Buf、帧缓冲附件），编译时按「用途范围」合成一批：render pass 里各 draw 的 Use 合到 pass 开头一次放
// （WebGPU 只在 pass 边界同步，同一 pass 的 draw 之间不需要屏障，也就不需要 UAV 屏障），dispatch 每次自成一批（WebGPU 每个
// dispatch 是一个用途范围）。同一批里同一资源的只读状态按位合成（hang3 的「顶点 + SRV + 间接参数」合成一个状态），
// 写状态跟别的状态不兼容时在那个位置另起一批，所以合批永远不会让某个 draw 看到错的状态。
//
// 临时贴图别名（G3，graph_alias.cpp）：每段交出时把它的读写和整张清除报过去，帧末算生命周期和布局；
// 回放时某张别名贴图本帧第一次出现的那批屏障之前放别名屏障，之后 DiscardResource。
//
// 出错：能在录制时查的参数都在录制时查（入口先校验、再分配、最后录），回放里会抛异常的只剩少见的原生活（Fn：DLSS / FSR3 /
// 帧生成…）和遮挡查询。某个操作抛了，就跳过它、记下第一个异常，其余照常回放完、该清的表照常清，rgFlush 最后再抛给 JS。
// 这样图永远不会停在「段回放了一半、Fn 已被搬走」的状态（以前下一次提交会重复编译同一段，再调用搬空的 Fn 抛
// bad_function_call，后端从此坏掉）。已经回放进命令列表的活留在里面，随下一次提交执行。
#include "common.h"
#include "scene_frame.h"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <memory>
#include <process.h>
using namespace nvrhi;

namespace {

enum class Op : uint8_t {
    Use,     // 资源要处在某状态（flag：0 贴图 1 缓冲 2 加速结构）；编译后每批的第一条改成 Batch，其余回放时跳过
    Batch,   // 编译出的一批屏障：g_entries[u, u + a)
    HeapGeometry, // After reordering, restore only VB/IBs taken out of their initial SRV state.
    Sync,    // 用途范围边界：后面的 Use 不并进前面那批（pass 里插的 dispatch）
    Gfx, Cmp, Push, Draw, Dispatch, DispatchIndirect,
    ClearColor, ClearDepth, TimerBegin, TimerEnd, OccBegin, OccEnd, Fn,
};

// 32 字节一条：热路径（状态、draw、dispatch）走类型化记录，少见的活（拷贝、DLSS…）走 Fn
struct RgOp {
    Op op;
    uint8_t flag = 0;
    uint8_t uavRead = 0;   // Use：贴图的只读 UAV 视图（着色器只读这张存储贴图），见回放里的 UAV 屏障规则
    uint8_t pad = 0;
    uint32_t u = 0;        // 状态 / 记录下标 / 小参数
    void* p = nullptr;     // 资源
    uint32_t a = 0, b = 0, c = 0, d = 0;   // 子资源范围、偏离初始状态的几何 id (a) 或 dispatch 尺寸
};
static_assert(sizeof(RgOp) == 32, "RgOp stays compact");

using Chunk = std::vector<RgOp>;

struct Node {
    bool named = false;
    bool emittedAny = false;           // 已经交出过一段（计时开头那段已经排进去了）
    Chunk ops;                         // 还没交出去的那一段
    std::vector<uint64_t> acc;         // 本节点的全部读写：(id << 3) | 1 读 | 2 写 | 4 几何（顶点 / 索引，按读算）
    size_t chunkAcc = 0;               // 未交出那一段的读写从 acc[chunkAcc] 开始
    std::vector<uint32_t> attach;      // render pass 的附件：每一段的 draw 都在写它们，切开后的新段也要算上
    IFramebuffer* fb = nullptr;        // render pass 的帧缓冲：切开后的新段重新声明附件状态（中间插进来的活可能转走了它们）
    IFramebuffer* drawFb = nullptr;    // 当前段实际声明过的层，跨 executeStream 保留
    IFramebuffer* deferredIndirectFb = nullptr;  // 只有这张帧缓冲正在写的子资源仍欠一次间接读声明
    std::vector<uint32_t> clears;      // 整张清除的别名候选贴图：清除录在节点开头，属于它交出的第一段
    std::string label;                 // 追踪用：有名节点是名字，无名散项是录它的入口函数（只在 THREEDOG_NATIVE_RG_TRACE 时填）
};

// 编译出的屏障表：一批 = 连续若干条
struct Entry {
    void* p;
    uint8_t type;                      // 0 贴图 1 缓冲 2 加速结构
    ResourceStates state;
    TextureSubresourceSet sub;
    int next;                          // 同一贴图在本批里的上一条（不同子资源各一条）
    bool uavRead;                      // 本批对它的 UAV 用途全是只读（合并时取「与」）
    bool initialGeometry = false;
};

// 录制状态
std::vector<std::unique_ptr<Node>> g_stack, g_nodePool;
std::vector<Chunk> g_emitted;          // 已交出、等回放的段，按顺序
std::vector<Chunk> g_chunkPool;
std::vector<RgDraw> g_draws;
std::vector<ComputeState> g_cmps;
std::vector<uint32_t> g_words;         // push constants、清除值
std::vector<IBuffer*> g_vbs;
std::vector<std::function<void()>> g_fns;
std::exception_ptr g_replayError;      // 本次回放里第一个抛异常的操作（其余照常回放），rgFlush 收尾后再抛
// A JS view may have finished recording before the failed graph ran.
// Reject its retained result even if the next camera and resources match.
uint64_t g_historyRevision = 0;
std::vector<Entry> g_entries;
struct LastUse {
    int head = -1;                       // Entries before the current batch do not participate in merging.
    bool queued = false;                 // At most one pending geometry restore per buffer.
};
std::unordered_map<void*, LastUse> g_batchKey;
// Lives as long as the open command list, including early upload replays.
// Released resources are held by FrameSlot::pendingRelease until its fence.
// Map elements (unlike iterators) stay at stable addresses across rehash.
std::vector<std::pair<IBuffer*, LastUse*>> g_displacedGeometry;
std::unordered_set<void*> g_uavQuiet;  // 回放时：当前命令列表里 UAV 屏障已关的贴图（上一次 UAV 用途是只读）
size_t g_pendingBytes = 0;             // 还没回放的上传数据量（写缓冲 / 贴图在录制时拷了一份）
size_t g_earlyReplayBytes = 256u << 20;   // pending upload bytes above this replay early at a node end (debugEarlyReplayBytes lowers it in tests)

// 统计（每帧）
enum { kRecord = 0, kCompile = 1, kReplay = 2, kNone = SceneStageEnd };
struct FrameCpu {
    double ms[kNone]{};
    bool sceneSample=false;
    uint32_t nodes = 0, batches = 0, states = 0, initialBufferReads = 0;
    uint64_t ops = 0, indirectVisits = 0, readBindingHits = 0;
    uint32_t geometryProbes = 0, geometryRestores = 0;
};
FrameCpu g_cpuCur, g_cpuLast;
int g_cpuCat = kNone;
std::chrono::steady_clock::time_point g_cpuT0;

}  // namespace
// 只为追踪文件头记一行进程命令行（node 走 wmain，CRT 的 __argv / __wargv 在插件里是空的）；不为这一个函数引 windows.h
extern "C" __declspec(dllimport) wchar_t* __stdcall GetCommandLineW();
namespace {

// ---- 切分追踪：THREEDOG_NATIVE_RG_TRACE=<路径> 时，把「framebuffer 拷贝切开 render pass」和「submit 时还有节点开着」
// 逐条写到 <路径>.<pid>。只记录、不改录制和回放；用来核对外层节点只在 WebGPU 也会切开的地方被切开。
// 每个进程先写一行命令行，退出时（cleanupGraph）写一行汇总：帧数、切分次数、flush 时还开着的次数。
FILE* traceFile() {
    static FILE* f = [] () -> FILE* {
        const char* e = getenv("THREEDOG_NATIVE_RG_TRACE");
        if (!e || !*e) return nullptr;
        // 每个进程一个文件（<路径>.<pid>）：记分板并行跑多个子进程，共用一个文件各行会交错
        FILE* t = fopen((std::string(e) + "." + std::to_string(_getpid())).c_str(), "w");
        if (!t) return nullptr;
        // 非 ASCII 记成 '?'（C 区域设置下 %ls 遇到中文路径会整段停掉，后面的场景名就丢了）
        fprintf(t, "proc ");
        for (const wchar_t* c = GetCommandLineW(); c && *c; c++) fputc(*c < 128 ? (char)*c : '?', t);
        fprintf(t, "\n");
        fflush(t);
        return t;
    }();
    return f;
}
uint32_t g_traceFrame = 0, g_traceSplits = 0, g_traceFlushOpen = 0;

// MSVC 的 function_name 是整段签名（「Napi::Value __cdecl CopyTexture(const Napi::CallbackInfo &)」），只留函数名
std::string shortSite(const char* site) {
    if (!site) return "?";
    std::string s(site);
    size_t p = s.find('(');
    if (p != std::string::npos) s.resize(p);
    size_t q = s.find_last_of(" :");
    return q == std::string::npos ? s : s.substr(q + 1);
}

Chunk takeChunk() {
    if (g_chunkPool.empty()) return Chunk();
    Chunk c = std::move(g_chunkPool.back());
    g_chunkPool.pop_back();
    return c;
}

void giveChunk(Chunk&& c) { c.clear(); g_chunkPool.push_back(std::move(c)); }

Node& cur() {
    if (g_stack.empty()) fail("render graph op outside any node");
    return *g_stack.back();
}

RgOp& push(Op op, Node& node = cur()) {
    auto& ops = node.ops;
    ops.push_back(RgOp{op});
    return ops.back();
}

void note(uint32_t id, uint32_t flags) {
    if (g_stack.empty()) return;
    auto& acc = g_stack.back()->acc;
    uint64_t v = (uint64_t)id << 3 | flags;
    if (!acc.empty() && acc.back() == v) return;
    acc.push_back(v);
}

// ---- 回放
// 回放里可能抛异常的操作：跳过它，记下第一个异常，不打断其余的回放
template <class F> void guarded(F&& f) {
    try {
        f();
    } catch (...) {
        ++g_historyRevision;
        if (!g_replayError) g_replayError = std::current_exception();
    }
}

// 存储贴图连续以 UAV 状态使用时要不要 UAV 屏障（NVRHI 的 requireTextureState：UAV → UAV 只在这张贴图开着 UAV 屏障、
// 或关掉后还没放过「第一个」时放；setEnableUavBarriersForTexture 每次调用都把「第一个」重置）。
//   - 写（或读写都可能）的用途：开着屏障。前面是什么都要挡（写后写、读后写）；
//   - 前一次 UAV 用途是写、这次只读：关掉屏障，关的那一下重置了「第一个」，于是这次照样放一个，挡住前面的写；
//   - 前一次也是只读：已经关着、「第一个」已放过，不放：只读之间没有冲突。
// 跟 WebGPU 一样，只读的存储贴图连着读不互相等。返回给追踪日志的记号：U 开着放、R 只读放最后一个、r 只读不放
// （例外：上一次是从别的状态转进 UAV 的，转换不算「第一个」，NVRHI 这次还会多放一个，多放无害）。
// NVRHI keeps these toggles per command list (all back to on when it reopens), so g_uavQuiet is cleared when a replay opens a new
// command list, not at every flush: an early replay (too much pending upload) leaves the list open with its toggles in place.
char uavBarrierMode(ICommandList* cl, ITexture* t, bool readOnly) {
    if (!readOnly) {
        if (g_uavQuiet.erase(t)) cl->setEnableUavBarriersForTexture(t, true);
        return 'U';
    }
    if (!g_uavQuiet.insert(t).second) return 'r';
    cl->setEnableUavBarriersForTexture(t, false);
    return 'R';
}

// 测试用：回放时记下一块缓冲或贴图被放成的状态（U = UAV，S = SRV，o = 其他；存储贴图的只读 UAV 见 uavBarrierMode 的 R / r）
// 和每个 draw / dispatch 的边界（|）。
// GPU 端校验看不到全无绑定（bindless）资源的状态错，屏障规则只能这样直接查（examples/indirect-write-check.mjs）
const void* g_watchRes = nullptr;
std::string g_watchLog;

void replay(const Chunk& ops) {
    if (ops.empty()) return;
    RgCpu t(kReplay);
    if (!g_open) g_uavQuiet.clear();   // a newly opened command list has every UAV barrier toggle on
    ensureOpen();
    ICommandList* cl = g_cl.Get();   // 自动屏障在命令列表打开时就关了（ensureOpen）：所有屏障都由编译出的 Batch 放
    for (const RgOp& o : ops) {
        switch (o.op) {
            case Op::Use: case Op::Sync: case Op::HeapGeometry: break;
            case Op::Batch: {
                // 别名贴图本帧第一次出现：先放别名屏障再转状态，转到 RT / DS 后 Discard（初始化），后面才是 pass 自己的清除。
                // 第一次出现不是附件状态说明本帧用法跟布局对不上，帧末会记成违例并重排，这里不激活
                ITexture* act[32];
                uint32_t nact = 0;
                for (uint32_t k = o.u, e = o.u + o.a; k < e; k++) {
                    const Entry& en = g_entries[k];
                    if (en.type == 0 && (en.state & (ResourceStates::RenderTarget | ResourceStates::DepthWrite)) != 0)
                        nact = aliasPickActivations(static_cast<ITexture*>(en.p), act, nact, 32);
                }
                if (nact) { cl->commitBarriers(); d3d12AliasingBarriers(cl, act, nact); }
                for (uint32_t k = o.u, e = o.u + o.a; k < e; k++) {
                    const Entry& en = g_entries[k];
                    char mark = (en.state & ResourceStates::UnorderedAccess) != 0 ? 'U' : (en.state & ResourceStates::ShaderResource) != 0 ? 'S' : 'o';
                    if (en.type == 0 && mark == 'U') mark = uavBarrierMode(cl, static_cast<ITexture*>(en.p), en.uavRead);
                    if (en.p == g_watchRes && g_watchRes) g_watchLog += mark;
                    if (en.type == 0) cl->setTextureState(static_cast<ITexture*>(en.p), en.sub, en.state);
                    else if (en.type == 1) {
                        auto* buffer = static_cast<IBuffer*>(en.p);
                        // NVRHI lazily starts a kept buffer at initialState. Don't allocate
                        // tracking for an untouched geometry read. Check the command list,
                        // not the frame: a copy or UAV earlier on this list must transition.
                        // Graphics bindings retain the VB/IB through execution.
                        if (en.initialGeometry && cl->getBufferState(buffer) == ResourceStates::Unknown)
                            g_cpuCur.initialBufferReads++;
                        else cl->setBufferState(buffer, en.state);
                    }
                    else cl->setAccelStructState(static_cast<rt::IAccelStruct*>(en.p), en.state);
                }
                cl->commitBarriers();
                if (nact) aliasInitialize(cl, act, nact);
                g_cpuCur.batches++;
                g_cpuCur.states += o.a;
                break;
            }
            case Op::Gfx: {
                const RgDraw& d = g_draws[o.u];
                GraphicsState gs;
                gs.pipeline = d.pso;
                gs.framebuffer = d.fb;
                gs.viewport.addViewport(d.vp);
                gs.viewport.addScissorRect(d.sc);
                gs.bindings = { g_pushSet, g_resTable, g_sampTable };
                for (uint32_t k = 0; k < d.vbCount; k++) gs.vertexBuffers.push_back(VertexBufferBinding{g_vbs[d.vbFirst + k], k, 0});
                if (d.ib) gs.indexBuffer = IndexBufferBinding{d.ib, d.ibFmt, 0};
                gs.indirectParams = d.indirect;
                cl->setGraphicsState(gs);
                break;
            }
            case Op::Cmp: cl->setComputeState(g_cmps[o.u]); break;
            case Op::Push: cl->setPushConstants(g_words.data() + o.u, o.a); break;
            case Op::Draw: {
                if (g_watchRes) g_watchLog += '|';
                const RgDraw& d = g_draws[o.u];
                if (d.indirect) {
                    if (d.ib) cl->drawIndexedIndirect(d.indOff, 1);
                    else cl->drawIndirect(d.indOff, 1);
                } else {
                    DrawArguments da; da.vertexCount = o.a; da.instanceCount = o.b; da.startInstanceLocation = o.d;
                    if (d.ib) { da.startIndexLocation = o.c; cl->drawIndexed(da); }
                    else { da.startVertexLocation = o.c; cl->draw(da); }
                }
                break;
            }
            case Op::Dispatch: if (g_watchRes) g_watchLog += '|'; cl->dispatch(o.a, o.b, o.c); break;
            case Op::DispatchIndirect: if (g_watchRes) g_watchLog += '|'; cl->dispatchIndirect(o.a); break;
            case Op::ClearColor: {
                float c[4]; memcpy(c, g_words.data() + o.u, sizeof(c));
                cl->clearTextureFloat(static_cast<ITexture*>(o.p), TextureSubresourceSet(o.a, o.b, o.c, o.d), Color(c[0], c[1], c[2], c[3]));
                break;
            }
            case Op::ClearDepth: {
                float dv; memcpy(&dv, g_words.data() + o.u, sizeof(dv));
                cl->clearDepthStencilTexture(static_cast<ITexture*>(o.p), TextureSubresourceSet(o.a, o.b, o.c, o.d),
                    (o.flag & 1) != 0, dv, (o.flag & 2) != 0, (uint8_t)g_words[o.u + 1]);
                break;
            }
            case Op::TimerBegin: cl->beginTimerQuery(static_cast<ITimerQuery*>(o.p)); break;
            case Op::TimerEnd: cl->endTimerQuery(static_cast<ITimerQuery*>(o.p)); break;
            case Op::OccBegin: guarded([&] { d3d12BeginOcclusionQuery(cl, o.u); }); break;
            case Op::OccEnd: guarded([&] { d3d12EndOcclusionQuery(cl, o.u); }); break;
            case Op::Fn: {
                // 少见的原生活（拷贝、上传、blit、加速结构、DLSS/FSR、帧生成、present）：要的状态已经由入口录成 Use，
                // 在它前面成批放好了，这里只执行
                auto fn = std::move(g_fns[o.u]);   // 跑完就放掉（上传数据的那份拷贝跟着释放）；每个 Fn 只回放一次
                guarded(fn);
                break;
            }
        }
    }
}

// ---- 编译：把一段里的 Use 按用途范围合成屏障批
const ResourceStates kWriteStates = ResourceStates::UnorderedAccess | ResourceStates::RenderTarget | ResourceStates::DepthWrite |
    ResourceStates::CopyDest | ResourceStates::ResolveDest | ResourceStates::AccelStructWrite | ResourceStates::StreamOut;
inline bool isWrite(ResourceStates s) { return (s & kWriteStates) != 0; }

// 两组子资源有没有重叠（AllSubresources 的个数是 ~0u，按无穷大算）
bool overlaps(const TextureSubresourceSet& x, const TextureSubresourceSet& y) {
    auto hit = [](uint32_t b0, uint32_t n0, uint32_t b1, uint32_t n1) {
        uint64_t e0 = n0 == ~0u ? ~0ull : (uint64_t)b0 + n0, e1 = n1 == ~0u ? ~0ull : (uint64_t)b1 + n1;
        return b0 < e1 && b1 < e0;
    };
    return hit(x.baseMipLevel, x.numMipLevels, y.baseMipLevel, y.numMipLevels) &&
           hit(x.baseArraySlice, x.numArraySlices, y.baseArraySlice, y.numArraySlices);
}

void queueGeometry(IBuffer* buffer, LastUse& last) {
    if (last.queued) return;
    g_displacedGeometry.emplace_back(buffer, &last);
    last.queued = true;
}

// 这条 Use 能不能并进当前批：同一资源（重叠的子资源）要么状态相同，要么都是只读（按位合成）；贴图的只读合成只在子资源完全相同时做
bool addUse(const RgOp& o, size_t start) {
    const TextureSubresourceSet sub(o.a, o.b, o.c, o.d);
    // One lookup per use. Keep the map until dropRecorded() instead of
    // freeing and allocating the same nodes at every pass boundary.
    auto& last = g_batchKey[o.p];
    int& head = last.head;
    int prev = head >= 0 && (size_t)head >= start ? head : -1;
    ResourceStates st = (ResourceStates)o.u;
    int match = -1;
    for (int k = prev; k >= 0; k = g_entries[(size_t)k].next) {
        const Entry& e = g_entries[(size_t)k];
        bool same = o.flag != 0 || e.sub == sub;
        if (same) match = k;
        if (e.state == st || (o.flag == 0 && !overlaps(e.sub, sub))) continue;
        if (!same || isWrite(e.state) || isWrite(st)) return false;
    }
    // No changes until every overlapping subresource has passed the check.
    if (match >= 0) {
        Entry& e = g_entries[(size_t)match];
        e.state = e.state | st;
        e.uavRead = e.uavRead && o.uavRead;
    } else {
        g_entries.push_back(Entry{o.p, o.flag, st, sub, prev, o.uavRead != 0});
        head = (int)g_entries.size() - 1;
    }
    // An already released handle can still be referenced by recorded
    // work. Keep that buffer conservative until submission.
    if (o.flag == 1 && o.a && !last.queued) {
        ++g_cpuCur.geometryProbes;
        if (g_indirectIds.geometry.count(o.a) || !g_res.count(o.a))
            queueGeometry(static_cast<IBuffer*>(o.p), last);
    }
    return true;
}

void compile(Chunk& ops) {
    RgCpu t(kCompile);
    int batchOp = -1;
    size_t start = 0;
    auto close = [&] {
        if (batchOp < 0) return;
        // 缓冲合成出的只读状态如果包含在它的初始状态里（顶点缓冲的初始状态是 VB|SRV），直接要初始状态：
        // 省掉「VB|SRV → VB」再在命令列表结束时转回去的两次转换
        for (size_t k = start; k < g_entries.size(); k++) {
            Entry& e = g_entries[k];
            if (e.type != 1 || isWrite(e.state)) continue;
            const auto& desc = static_cast<IBuffer*>(e.p)->getDesc();
            ResourceStates init = desc.initialState;
            if (!isWrite(init) && (init & e.state) == e.state) {
                e.initialGeometry = desc.keepInitialState &&
                    (e.state & (ResourceStates::VertexBuffer | ResourceStates::IndexBuffer)) != 0;
                e.state = init;
            }
        }
        RgOp& b = ops[(size_t)batchOp];
        b.op = Op::Batch;
        b.u = (uint32_t)start;
        b.a = (uint32_t)(g_entries.size() - start);
        batchOp = -1;
    };
    auto use = [&](const RgOp& o, size_t i) {
        if (batchOp >= 0 && addUse(o, start)) return;
        close();
        batchOp = (int)i;
        start = g_entries.size();
        addUse(o, start);
    };
    for (size_t i = 0; i < ops.size(); i++) {
        RgOp& o = ops[i];
        switch (o.op) {
            case Op::Use: {
                use(o, i);
                break;
            }
            case Op::HeapGeometry: {
                // A later upload can run before an earlier outer draw. Decide
                // here in playback order, never from record-time dirty bits.
                g_cpuCur.indirectVisits += g_displacedGeometry.size();
                for (auto [b, last] : g_displacedGeometry) {
                    last->queued = false;
                    const auto initial = b->getDesc().initialState;
                    if ((g_entries[(size_t)last->head].state & initial) == initial) continue;
                    ++g_cpuCur.geometryRestores;
                    RgOp read{Op::Use};
                    read.flag = 1;
                    read.p = b;
                    read.u = (uint32_t)initial;
                    use(read, i);
                }
                g_displacedGeometry.clear();
                break;
            }
            case Op::Fn: case Op::Dispatch: case Op::DispatchIndirect: case Op::Sync:
                close();
                break;
            default: break;
        }
    }
    close();
}

// 段排进待回放列表。acc 是这一段的读写（排好序，只在别名开着时给），clears 是它的整张清除
void appendRoot(Chunk& ops, const std::vector<uint64_t>& acc, const std::vector<uint32_t>* clears) {
    if (ops.empty()) return;
    g_cpuCur.ops += ops.size();
    aliasNoteChunk(acc, clears);
    g_emitted.push_back(std::move(ops));
    ops = takeChunk();
}

// 节点未交出那一段的读写，排好序去重（别名按段算生命周期用）
std::vector<uint64_t> chunkAccSorted(Node& n) {
    auto b = n.acc.begin() + (ptrdiff_t)n.chunkAcc;
    std::sort(b, n.acc.end());
    n.acc.erase(std::unique(b, n.acc.end()), n.acc.end());
    return std::vector<uint64_t>(n.acc.begin() + (ptrdiff_t)n.chunkAcc, n.acc.end());
}

void useFramebuffer(IFramebuffer* fb, Node& node = cur());

// 把第 l 层节点未交出的那一段交出去（切开它），节点之后录的从新的一段开始。
// render pass 的新段重新声明附件：中间插进来的活可能把附件转到了别的状态，新段的第一批屏障要把它们转回 RT / DS
void emitPart(int l) {
    Node& n = *g_stack[(size_t)l];
    if (n.ops.empty()) { n.chunkAcc = n.acc.size(); return; }
    auto acc = aliasEnabled() ? chunkAccSorted(n) : std::vector<uint64_t>();
    const std::vector<uint32_t>* clears = n.emittedAny ? nullptr : &n.clears;
    n.emittedAny = true;
    appendRoot(n.ops, acc, clears);
    n.chunkAcc = n.acc.size();
    for (uint32_t id : n.attach) n.acc.push_back((uint64_t)id << 3 | 2);
    if (n.fb) useFramebuffer(n.fb, n);
}

// 编译、回放全部已交出的段，段还回池子。回放中出的错由 guarded 记下，这里不会抛（只剩内存不足这类）
void replayEmitted() {
    for (auto& c : g_emitted) compile(c);
    for (auto& c : g_emitted) { replay(c); giveChunk(std::move(c)); }
    g_emitted.clear();
}

// 本次录下的东西全部作废（rgFlush 收尾或出意外时）：已回放的段、屏障表、开着的节点不再引用的记录表
void dropRecorded() {
    // 新命令列表从初始状态开始。若上一次编译抛错，被丢弃的 Use 同样不能算已生效。
    if (!g_indirectIds.empty()) g_indirectDirty = true;
    for (auto& c : g_emitted) giveChunk(std::move(c));
    g_emitted.clear();
    g_pendingBytes = 0;
    g_entries.clear();
    g_batchKey.clear();
    g_displacedGeometry.clear();
    if (g_stack.empty()) {
        // 开着的节点（被同步回读切开的）之后的操作还会引用这些表，只在没有节点开着时清
        g_draws.clear();
        g_cmps.clear();
        g_words.clear();
        g_vbs.clear();
        g_fns.clear();
    }
}

void cpuSwitch(int cat) {
    auto now = std::chrono::steady_clock::now();
    if (g_cpuCat != kNone) g_cpuCur.ms[g_cpuCat] += std::chrono::duration<double, std::milli>(now - g_cpuT0).count();
    g_cpuT0 = now;
    g_cpuCat = cat;
}

}  // namespace

RgCpu::RgCpu(int cat) : prev(g_cpuCat) { if (cat != g_cpuCat) cpuSwitch(cat); }
RgCpu::~RgCpu() { if (prev != g_cpuCat) cpuSwitch(prev); }

bool sampleSceneRecord() {
    // Keep normal command recording free of per-draw clock reads.
    if((g_traceFrame&31u)!=0) return false;
    g_cpuCur.sceneSample=true;
    return true;
}

size_t rgDepth() { return g_stack.size(); }

void rgRegisterGeometry(uint32_t id) {
    // Only early replay can have compiled any part of this command list.
    if (g_batchKey.empty()) return;
    auto* b = get<IBuffer>(id);
    auto last = g_batchKey.find(b);
    if (last != g_batchKey.end()) queueGeometry(b, last->second);
}

void rgBegin(const std::string* name, const char* kind, const char* site, uint32_t view) {
    std::unique_ptr<Node> n;
    if (!g_nodePool.empty()) { n = std::move(g_nodePool.back()); g_nodePool.pop_back(); }
    else n = std::make_unique<Node>();
    n->named = name != nullptr;
    n->emittedAny = false;
    n->ops = takeChunk();
    n->acc.clear();
    n->chunkAcc = 0;
    n->attach.clear();
    n->fb = n->drawFb = nullptr;
    n->deferredIndirectFb = nullptr;
    n->clears.clear();
    if (traceFile()) n->label = name ? *name : shortSite(site);
    bool nested = !g_stack.empty();
    g_stack.push_back(std::move(n));
    if (name) {
        g_cpuCur.nodes++;
        if (ITimerQuery* q = fsPassBegin(*name, kind, view)) { auto& o = push(Op::TimerBegin); o.p = q; }
    }
    // A later child (including an upload) can be hoisted before an
    // already recorded outer draw. Neither side can inherit its first
    // indirect read from another node. Draws in one node still share it.
    if ((name || nested) && !g_indirectIds.empty()) g_indirectDirty = true;
}

void rgEnd() {
    if (g_stack.empty()) fail("render graph node end without begin");
    Node& n = *g_stack.back();
    int parent = (int)g_stack.size() - 2;
    // 嵌套节点可能移到外层未提交的写之前。不能让它替外层消耗写后的声明。
    if ((parent >= 0 || n.deferredIndirectFb) && !g_indirectIds.empty()) g_indirectDirty = true;
    n.deferredIndirectFb = nullptr;
    std::vector<uint64_t> acc = aliasEnabled() ? chunkAccSorted(n) : std::vector<uint64_t>();
    if (n.named) {
        // 计时器是否包住了本节点：本节点提前到直接外层未交出那段前面，只有外层已经交出过一段（计时开头在那段里，
        // 外层被 framebuffer 拷贝切开过）时，外层的计时才包住它
        bool inside = parent >= 0 && g_stack[(size_t)parent]->emittedAny;
        if (ITimerQuery* q = fsPassEnd(n.acc, inside)) { auto& o = push(Op::TimerEnd); o.p = q; }
    }
    std::unique_ptr<Node> done = std::move(g_stack.back());
    g_stack.pop_back();
    appendRoot(done->ops, acc, done->emittedAny ? nullptr : &done->clears);
    giveChunk(std::move(done->ops));
    g_nodePool.push_back(std::move(done));
    if (g_pendingBytes > g_earlyReplayBytes) {
        // Early replay runs inside RgScope's destructor: validate placed alias layout without throwing,
        // and leave any replay error to the next rgFlush().
        aliasPreReplayCheck();
        replayEmitted();
        g_pendingBytes = 0;
    }
}

void rgAbandon() {
    if (g_stack.empty()) return;
    if (!g_indirectIds.empty()) g_indirectDirty = true;
    g_stack.back()->deferredIndirectFb = nullptr;
    ++g_historyRevision;
    std::unique_ptr<Node> done = std::move(g_stack.back());
    g_stack.pop_back();
    if (done->named) fsPassAbandon();
    giveChunk(std::move(done->ops));
    g_nodePool.push_back(std::move(done));
}

void rgRead(uint32_t id) { note(id, 1); }
void rgWrite(uint32_t id) { note(id, 2); }
void rgGeometry(uint32_t id) { note(id, 4); }

namespace {

IFramebuffer* g_activeDrawFb = nullptr;

static bool subresourcesOverlap(const TextureDesc& td, TextureSubresourceSet a, TextureSubresourceSet b) {
    a = a.resolve(td, false);
    b = b.resolve(td, false);
    bool mipOverlap = a.baseMipLevel < b.baseMipLevel + b.numMipLevels && b.baseMipLevel < a.baseMipLevel + a.numMipLevels;
    bool sliceOverlap = a.baseArraySlice < b.baseArraySlice + b.numArraySlices && b.baseArraySlice < a.baseArraySlice + a.numArraySlices;
    return mipOverlap && sliceOverlap;
}

static bool fbWritesSubresource(IFramebuffer* fb, ITexture* tex, const TextureDesc& td, const TextureSubresourceSet& sub) {
    if (!fb || !tex) return false;
    const auto& fbd = fb->getDesc();
    for (const auto& a : fbd.colorAttachments) {
        if (a.texture == tex && subresourcesOverlap(td, a.subresources, sub)) return true;
    }
    if (fbd.depthAttachment.texture == tex && !fbd.depthAttachment.isReadOnly &&
        subresourcesOverlap(td, fbd.depthAttachment.subresources, sub)) {
        return true;
    }
    return false;
}

// 本次 draw / dispatch 里被 UAV 绑定的资源本体（视图已换成本体）：rgCompute / rgGfx 开头清空，rgBinding 记入，
// rgIndirectRefs 用它跳过同一资源的间接 id 并在写后置脏。通常只有几块，线性查找比哈希集合快
std::vector<uint32_t> g_uavThisCall;

bool uavThisCall(uint32_t res) {
    for (uint32_t r : g_uavThisCall) if (r == res) return true;
    return false;
}

// 读写推导的标志由状态定：写状态算写（UAV 读写都可能），顶点 / 索引算几何，其余算读
uint32_t accessOf(ResourceStates st) {
    if ((st & ResourceStates::UnorderedAccess) != 0) return 3;
    if (isWrite(st)) return 2;
    if ((st & (ResourceStates::VertexBuffer | ResourceStates::IndexBuffer)) != 0) return 4;
    return 1;
}

RgOp& pushUse(uint8_t type, void* p, ResourceStates st, const TextureSubresourceSet& s = AllSubresources, bool uavRead = false, Node& node = cur()) {
    auto& o = push(Op::Use, node);
    o.flag = type; o.p = p; o.u = (uint32_t)st; o.uavRead = uavRead;
    o.a = type == 0 ? s.baseMipLevel : 0; o.b = s.numMipLevels; o.c = s.baseArraySlice; o.d = s.numArraySlices;
    return o;
}

void useFramebuffer(IFramebuffer* fb, Node& node) {
    node.drawFb = fb;
    const auto& d = fb->getDesc();
    for (const auto& a : d.colorAttachments) if (a.texture) pushUse(0, a.texture, ResourceStates::RenderTarget, a.subresources, false, node);
    if (d.depthAttachment.texture)
        pushUse(0, d.depthAttachment.texture, d.depthAttachment.isReadOnly ? ResourceStates::DepthRead : ResourceStates::DepthWrite,
                d.depthAttachment.subresources, false, node);
}

// 句柄要的状态，跟 rgBinding 的读写是同一张表
void useHandle(uint32_t id, HandleKind kind) {
    switch (kind) {
        case HandleKind::StructuredBuffer: case HandleKind::StorageSrv:
            pushUse(1, get<IBuffer>(id), ResourceStates::ShaderResource); break;
        case HandleKind::RawBuffer: {
            auto* b = get<IBuffer>(id);
            pushUse(1, b, b->getDesc().initialState); break;
        }
        case HandleKind::StorageUav:
            pushUse(1, get<IBuffer>(id), ResourceStates::UnorderedAccess); break;
        case HandleKind::TextureSrv:
            pushUse(0, get<ITexture>(id), ResourceStates::ShaderResource); break;
        case HandleKind::TextureUav: {
            auto* t = get<ITexture>(id);
            const auto& td = t->getDesc();
            uint32_t slices = td.dimension == TextureDimension::Texture3D ? 1 : td.arraySize;
            pushUse(0, t, ResourceStates::UnorderedAccess, TextureSubresourceSet(g_uavMip[id], 1, 0, slices), g_uavReadOnly.count(id) != 0);
            break;
        }
        case HandleKind::AccelStruct:
            pushUse(2, get<rt::IAccelStruct>(id), ResourceStates::AccelStructRead); break;
        default: break;   // 存储缓冲本体（无描述符）、uniform、采样器：不经绑定表要状态
    }
}

}  // namespace

void rgUseTex(uint32_t id, ITexture* t, const TextureSubresourceSet& s, ResourceStates st) {
    if (id) note(id, accessOf(st));
    // 异步回读还在同一条命令列表。CopySource 不改数据，但会取代 ShaderResource。
    if (id && st == ResourceStates::CopySource) touchIndirectParent(id);
    pushUse(0, t, st, s);
}
void rgUseBuf(uint32_t id, IBuffer* b, ResourceStates st) {
    if (id) note(id, accessOf(st));
    auto& use = pushUse(1, b, st);
    if (!id) return;
    const auto& desc = b->getDesc();
    // A raw buffer may acquire a heap index after its upload, even after
    // an early replay. Keep its ID only on a non-initial use.
    if ((desc.initialState & st) != st && desc.keepInitialState && !desc.canHaveUAVs &&
        (desc.initialState & (ResourceStates::VertexBuffer | ResourceStates::IndexBuffer)) != 0 &&
        (desc.initialState & ResourceStates::ShaderResource) != 0)
        use.a = id;
    // 普通几何的初始状态已经含 VB/IB 和 SRV，存储缓冲兼作顶点或间接参数时则需合成读状态。
    if (!g_indirectDirty && !g_indirectIds.empty() &&
        (use.a || st == ResourceStates::CopySource || st == ResourceStates::IndirectArgument ||
         ((st == ResourceStates::VertexBuffer || st == ResourceStates::IndexBuffer) && desc.canHaveUAVs))) {
        touchIndirectParent(id);
    }
}
void rgUseAccel(uint32_t id, rt::IAccelStruct* as, ResourceStates st) {
    if (id) note(id, accessOf(st));
    pushUse(2, as, st);
}

void rgAttachment(uint32_t id) { note(id, 2); cur().attach.push_back(id); }

void rgPassFramebuffer(IFramebuffer* fb) {
    cur().fb = fb;
    useFramebuffer(fb);
}

void rgUseFramebuffer(IFramebuffer* fb) { useFramebuffer(fb); }

void rgSync() { push(Op::Sync); }
void rgSetActiveDrawFb(IFramebuffer* fb) { g_activeDrawFb = fb; }

// 绑定表里的句柄：读写推导和要的状态一次给出。SRV 是读，UAV 读写都可能（不知道着色器怎么用，两边都记）。
// 视图（存储缓冲的 SRV / UAV 视图、贴图的 UAV 视图）的读写记在资源本体上，同一资源的不同视图在图里是同一个资源
HandleKind rgBinding(uint32_t id) {
    if (g_stack.empty()) return HandleKind::Unknown;
    auto k = g_handleKind.find(id);
    if (k == g_handleKind.end()) return HandleKind::Unknown;
    auto vp = g_viewParent.find(id);
    uint32_t res = vp != g_viewParent.end() ? vp->second : id;
    if (g_activeDrawFb && (k->second == HandleKind::TextureSrv || k->second == HandleKind::TextureUav)) {
        ITexture* tex = get<ITexture>(id);
        const auto& td = tex->getDesc();
        TextureSubresourceSet sub = AllSubresources;
        if (k->second == HandleKind::TextureUav) {
            uint32_t slices = td.dimension == TextureDimension::Texture3D ? 1 : td.arraySize;
            sub = TextureSubresourceSet(g_uavMip[id], 1, 0, slices);
        }
        if (fbWritesSubresource(g_activeDrawFb, tex, td, sub)) {
            fail("simultaneous read/write binding of active render-pass attachment subresource (handle " + std::to_string(id) + ")");
        }
    }
    switch (k->second) {
        case HandleKind::TextureSrv: case HandleKind::StructuredBuffer: case HandleKind::RawBuffer: case HandleKind::AccelStruct:
        case HandleKind::StorageSrv:
            note(res, 1); break;
        case HandleKind::TextureUav: case HandleKind::StorageUav:
            note(res, 3);
            if (!uavThisCall(res)) g_uavThisCall.push_back(res);
            break;
        default: break;
    }
    useHandle(id, k->second);
    return k->second;
}

void rgReadBindingHits(uint32_t hits) { g_cpuCur.readBindingHits += hits; }

// 光追按实例表里的堆索引间接读的资源（getHeapIndex 登记的 g_indirectIds）：不在绑定列表里，推导不出来，
// 所以它们变脏（新登记、被写、新命令列表、嵌套节点开始）后的第一个 draw / dispatch 把状态补上。只要状态，不进读写集合。
// 「绑定写、间接读」的资源（例如一个 pass 用 UAV 写、下一个 pass 按堆索引读的存储缓冲）要两条额外规则：
//   - 本次已被 UAV 绑定的资源，不补它间接视图的 SRV 状态：同一次调用里先 UAV 后 SRV 会被编译拆成两批屏障，
//     dispatch / draw 执行时资源停在 SRV，UAV 写在错误的状态下。这样的 id 被跳过时脏标记保持为真，下一次 draw / dispatch 再补。
//   - 本次 UAV 写到的资源只要有间接视图就置脏：下一次使用前补上 UAV -> SRV 屏障，否则下一个 pass 读到的是没挡住的写。
// 其他置脏时刻（新登记、writeBuffer、嵌套节点开始、提交换命令列表）都只会把标记设为真，这里是唯一清掉它的地方，
// 所以「跳过就保持为真」和它们不冲突
static bool handleActiveAttachmentIndirect(uint32_t id, uint32_t resId, HandleKind kind) {
    // An inline dispatch may read the open pass's last attachment.
    // Only a graphics draw is actively writing it.
    IFramebuffer* fb = g_activeDrawFb;
    if (!fb) return false;
    if (kind != HandleKind::TextureSrv && kind != HandleKind::TextureUav) return false;
    auto it = g_res.find(resId);
    if (it == g_res.end()) return false;
    ITexture* tex = static_cast<ITexture*>(it->second.Get());
    const auto& td = tex->getDesc();
    if (kind == HandleKind::TextureUav) {
        uint32_t slices = td.dimension == TextureDimension::Texture3D ? 1 : td.arraySize;
        TextureSubresourceSet sub(g_uavMip[id], 1, 0, slices);
        return fbWritesSubresource(fb, tex, td, sub);
    }
    if (!fbWritesSubresource(fb, tex, td, AllSubresources)) return false;
    if (td.mipLevels > 1 || td.arraySize > 1) {
        uint32_t slices = td.dimension == TextureDimension::Texture3D ? 1 : td.arraySize;
        for (uint32_t m = 0; m < td.mipLevels; m++) {
            for (uint32_t s = 0; s < slices; s++) {
                TextureSubresourceSet one(m, 1, s, 1);
                if (!fbWritesSubresource(fb, tex, td, one)) {
                    pushUse(0, tex, ResourceStates::ShaderResource, one);
                }
            }
        }
    }
    return true;
}

void rgIndirectRefs() {
    auto& deferred = cur().deferredIndirectFb;
    if (!g_indirectDirty && (!deferred || deferred == g_activeDrawFb)) {
        // rgBinding 已将 UAV 视图换成本体。只看本次写入，不枚举全场景的间接读表。
        for (uint32_t res : g_uavThisCall) {
            if (g_indirectParents.count(res)) { g_indirectDirty = true; break; }
        }
        g_uavThisCall.clear();
        return;
    }
    // 同一帧缓冲一直在写的部分可以延至换附件或结束节点。其余 mip / slice 仍在本次声明。
    deferred = nullptr;
    bool pendingUav = false;
    if (!g_indirectIds.geometry.empty()) push(Op::HeapGeometry);
    g_cpuCur.indirectVisits += g_indirectIds.views.size();
    for (uint32_t id : g_indirectIds.views) {
        auto vp = g_viewParent.find(id);
        uint32_t res = vp != g_viewParent.end() ? vp->second : id;
        auto k = g_handleKind.find(id);
        if (k == g_handleKind.end()) continue;
        if (uavThisCall(res)) { pendingUav = true; continue; }
        if (handleActiveAttachmentIndirect(id, res, k->second)) {
            deferred = g_activeDrawFb;
            continue;
        }
        useHandle(id, k->second);
    }
    g_indirectDirty = pendingUav;
    g_uavThisCall.clear();
}

uint32_t rgGfx(const RgDraw& d) {
    g_uavThisCall.clear();   // 一次 draw 的开头（绑定在这之后解析）
    // A different layer may have read this attachment as an SRV. The
    // pass's initial framebuffer is not necessarily the last draw's.
    if (d.fb != cur().drawFb) {
        useFramebuffer(d.fb);
        // An inline dispatch may have consumed the last deferred read.
        // The new write must be visible to the next dispatch or pass.
        if (!g_indirectIds.empty()) g_indirectDirty = true;
    }
    uint32_t idx = (uint32_t)g_draws.size();
    g_draws.push_back(d);
    push(Op::Gfx).u = idx;
    return idx;
}
uint32_t rgVbs(IBuffer* const* vbs, uint32_t n) {
    uint32_t first = (uint32_t)g_vbs.size();
    g_vbs.insert(g_vbs.end(), vbs, vbs + n);
    return first;
}
// Multiple contiguous ranges of one original draw share its graphics
// state, bindings and resource declarations. RgOp already has four slots.
void rgDrawCall(uint32_t idx, uint32_t count, uint32_t inst, uint32_t first, uint32_t firstInst) {
    auto& o = push(Op::Draw);
    o.u = idx; o.a = count; o.b = inst; o.c = first; o.d = firstInst;
}

void rgPush(const void* data, uint32_t bytes) {
    uint32_t off = (uint32_t)g_words.size();
    g_words.resize(off + (bytes + 3) / 4);
    memcpy(g_words.data() + off, data, bytes);
    auto& o = push(Op::Push);
    o.u = off; o.a = bytes;
}

void rgCompute(const ComputeState& cs) {
    g_uavThisCall.clear();   // 一次 dispatch 的开头（绑定在这之后解析）
    cur().drawFb = nullptr;
    uint32_t idx = (uint32_t)g_cmps.size();
    g_cmps.push_back(cs);
    push(Op::Cmp).u = idx;
}
void rgDispatch(uint32_t x, uint32_t y, uint32_t z) { auto& o = push(Op::Dispatch); o.a = x; o.b = y; o.c = z; }
void rgDispatchIndirect(uint32_t offset) { push(Op::DispatchIndirect).a = offset; }

void rgClearColor(ITexture* t, const TextureSubresourceSet& s, const Color& c) {
    uint32_t off = (uint32_t)g_words.size();
    g_words.resize(off + 4);
    float f[4] = { c.r, c.g, c.b, c.a };
    memcpy(g_words.data() + off, f, sizeof(f));
    auto& o = push(Op::ClearColor);
    o.p = t; o.u = off; o.a = s.baseMipLevel; o.b = s.numMipLevels; o.c = s.baseArraySlice; o.d = s.numArraySlices;
    if (uint32_t id = aliasClearTarget(t, s, true)) cur().clears.push_back(id);
}

void rgClearDepth(ITexture* t, const TextureSubresourceSet& s, bool clearDepth, float depth, bool clearStencil, uint8_t stencil) {
    uint32_t off = (uint32_t)g_words.size();
    g_words.resize(off + 2);
    memcpy(g_words.data() + off, &depth, sizeof(depth));
    g_words[off + 1] = stencil;
    auto& o = push(Op::ClearDepth);
    o.p = t; o.u = off; o.flag = (clearDepth ? 1 : 0) | (clearStencil ? 2 : 0);
    o.a = s.baseMipLevel; o.b = s.numMipLevels; o.c = s.baseArraySlice; o.d = s.numArraySlices;
    // 带模板的格式只清深度不算整张：模板里还是上一帧的内容
    bool all = clearDepth && (clearStencil || !getFormatInfo(t->getDesc().format).hasStencil);
    if (uint32_t id = aliasClearTarget(t, s, all)) cur().clears.push_back(id);
}

void rgOcclusion(bool begin, uint32_t idx) { push(begin ? Op::OccBegin : Op::OccEnd).u = idx; }

void rgFn(std::function<void()> fn, size_t uploadBytes) {
    uint32_t idx = (uint32_t)g_fns.size();
    g_fns.push_back(std::move(fn));
    push(Op::Fn).u = idx;
    g_pendingBytes += uploadBytes;
}

// copyFramebufferToTexture 在 render pass 打开时调用（WebGPU 在这里结束 pass、拷贝、再重开 pass）：把当前 render pass
// 已录的部分交出去，拷贝和之后的活排在它后面。只切 pass 自己那一层：它上面若还压着 JS 开的 compute 节点，那个节点照常提前。
// 没有开着的 pass 时什么都不做
void rgSplitCurrent() {
    if (g_passes.empty()) return;
    size_t depth = g_passes.back().node;   // pass 开始时的 rgDepth()，节点在栈里的下标是 depth - 1
    if (depth == 0 || depth > g_stack.size()) return;
    Node& n = *g_stack[depth - 1];
    if (FILE* f = traceFile(); f && !n.ops.empty()) {
        g_traceSplits++;
        fprintf(f, "split frame=%u outer=%s(L%zu,ops=%zu,emitted=%d)\n", g_traceFrame, n.label.c_str(), depth - 1, n.ops.size(),
                n.emittedAny ? 1 : 0);
        fflush(f);
    }
    emitPart((int)depth - 1);
}

bool rgPending() {
    if (!g_emitted.empty()) return true;
    for (auto& n : g_stack) if (!n->ops.empty()) return true;
    return false;
}

// submit() 开头调用：还开着的节点从里往外把已录的部分交出去（里层排在外层前面，跟嵌套提前同一个方向），然后编译、回放全部已交出的段
void rgFlush() {
    try {
        if (FILE* f = traceFile()) {
            // submit 时还有节点开着（同步回读、WARP 防 TDR、描述符环满…）：这些节点被强制切开，WebGPU 上没有对应的情形
            bool open = false;
            for (auto& n : g_stack) open = open || !n->ops.empty();
            if (open) {
                g_traceFlushOpen++;
                fprintf(f, "flush-open frame=%u stack=", g_traceFrame);
                for (size_t k = 0; k < g_stack.size(); k++)
                    fprintf(f, "%s%s(ops=%zu)", k ? ">" : "", g_stack[k]->label.c_str(), g_stack[k]->ops.size());
                fprintf(f, "\n");
                fflush(f);
            }
        }
        for (int l = (int)g_stack.size() - 1; l >= 0; l--) emitPart(l);
        if (!g_emitted.empty()) {
            // Check placed alias layout safety before replaying commands (ADR-003 / F-011).
            aliasPreReplayCheck();
            replayEmitted();
            aliasSegmentEnd();
        }
    } catch (...) {
        ++g_historyRevision;
        dropRecorded();   // 意外（内存不足等）：本次录的整批作废，不留下半编译的段给下一次
        throw;
    }
    dropRecorded();
    if (g_replayError) {
        std::exception_ptr e = g_replayError;
        g_replayError = nullptr;
        std::rethrow_exception(e);
    }
}

void rgNextFrame() {
    evictScratch2D();   // 久未用的临时 RT（resources.cpp）
    aliasFrameEnd();   // 图这时是空的（上一帧已提交），别名布局只在这里换
    cullFrameEnd();    // 上一帧谁读了谁已经齐了：算下一帧可剪的候选
    if (g_cpuCat != kNone) cpuSwitch(g_cpuCat);
    g_cpuLast = g_cpuCur;
    g_cpuCur = FrameCpu();
    g_traceFrame++;
}

void rgStats(Napi::Env env, Napi::Object& out) {
    auto round = [&](double v) { return Napi::Number::New(env, std::round(v * 1000.0) / 1000.0); };
    auto cpu = Napi::Object::New(env);
    const auto& ms=g_cpuLast.ms;
    cpu["record"] = round(ms[kRecord]+ms[SceneEncode]+ms[SceneDrawRecord]+ms[SceneBind]);
    if(g_cpuLast.sceneSample) {
        cpu["sceneEncode"]=round(ms[SceneEncode]);
        cpu["sceneDraw"]=round(ms[SceneDrawRecord]);
        cpu["sceneBind"]=round(ms[SceneBind]);
        cpu["otherRecord"]=round(ms[kRecord]);
    }
    cpu["compile"] = round(g_cpuLast.ms[kCompile]);
    cpu["replay"] = round(g_cpuLast.ms[kReplay]);
    out["cpuMs"] = cpu;
    auto g = Napi::Object::New(env);
    g["nodes"] = Napi::Number::New(env, g_cpuLast.nodes);
    g["ops"] = Napi::Number::New(env, (double)g_cpuLast.ops);
    g["indirectVisits"] = Napi::Number::New(env, (double)g_cpuLast.indirectVisits);
    g["geometryProbes"] = Napi::Number::New(env, g_cpuLast.geometryProbes);
    g["geometryRestores"] = Napi::Number::New(env, g_cpuLast.geometryRestores);
    g["readBindingHits"] = Napi::Number::New(env, (double)g_cpuLast.readBindingHits);
    g["barrierBatches"] = Napi::Number::New(env, g_cpuLast.batches);   // 图放的屏障批数（每批一次 commitBarriers）
    g["barrierStates"] = Napi::Number::New(env, g_cpuLast.states);     // 各批合成后的状态声明条数
    g["initialBufferReads"] = Napi::Number::New(env, g_cpuLast.initialBufferReads);
    out["graph"] = g;
}

void cleanupGraph() {
    if (FILE* f = traceFile()) {
        fprintf(f, "summary frames=%u splits=%u flushOpen=%u\n", g_traceFrame, g_traceSplits, g_traceFlushOpen);
        fflush(f);
        g_traceSplits = g_traceFlushOpen = 0;
    }
    g_stack.clear(); g_nodePool.clear(); g_emitted.clear(); g_chunkPool.clear();
    g_draws.clear(); g_cmps.clear(); g_words.clear(); g_vbs.clear(); g_fns.clear(); g_entries.clear(); g_batchKey.clear();
    g_displacedGeometry.clear();
    g_pendingBytes = 0;
    g_replayError = nullptr;
    cleanupAlias();
    cleanupCull();
}

// JS 后端的 compute 组（beginCompute / finishCompute）
Napi::Value BeginNode(const Napi::CallbackInfo& i) {
    std::string name = str(i[0]);
    rgBegin(&name, "compute");
    if (i.Length() > 1 && i[1].IsBoolean() && i[1].As<Napi::Boolean>().Value())
        return Napi::Number::New(i.Env(), double(rgDepth()));
    return i.Env().Undefined();
}

Napi::Value EndNode(const Napi::CallbackInfo& i) {
    rgEnd();
    return i.Env().Undefined();
}

// 测试用故障注入：录一个回放时抛异常的操作（npm test 的 examples/graph-fault-check.mjs 用它锁住「回放出错后下一帧照常提交」）
uint64_t graphHistoryRevision() { return g_historyRevision; }

Napi::Value HistoryRevision(const Napi::CallbackInfo& i) {
    return Napi::Number::New(i.Env(), double(graphHistoryRevision()));
}

Napi::Value DebugReplayFault(const Napi::CallbackInfo& i) {
    RgScope scope;
    rgFn([] { fail("debug replay fault"); });
    return i.Env().Undefined();
}

// Test hook: debugEarlyReplayBytes(bytes) sets the early-replay threshold (default 256 MiB) and returns the old one. storage-texture-barrier-check
// uses it to replay part of a submit early, command list left open, and the rest at the submit.
Napi::Value DebugEarlyReplayBytes(const Napi::CallbackInfo& i) {
    size_t prev = g_earlyReplayBytes;
    g_earlyReplayBytes = (size_t)u64(i[0], "debugEarlyReplayBytes bytes");
    return Napi::Number::New(i.Env(), (double)prev);
}

// 测试用：debugWatchStates(handle) 从现在起记这块缓冲或贴图（贴图本体的句柄）在回放时被放成的状态（格式见 g_watchLog），返回上一段记录；
// handle 为 0 停止记录
Napi::Value DebugWatchStates(const Napi::CallbackInfo& i) {
    uint32_t id = u32(i[0], "debugWatchStates handle");
    std::string prev = std::move(g_watchLog);
    g_watchLog.clear();
    // 跟 pushUse 记的是同一个指针（缓冲 get<IBuffer>，贴图 get<ITexture>）
    auto k = g_handleKind.find(id);
    g_watchRes = !id ? nullptr : k != g_handleKind.end() && k->second == HandleKind::TextureSrv ? (const void*)get<ITexture>(id) : (const void*)get<IBuffer>(id);
    return Napi::String::New(i.Env(), prev);
}
