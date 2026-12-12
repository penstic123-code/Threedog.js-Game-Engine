// 渲染图 G3：临时贴图按生命周期共用显存。设计见 docs/plans/done/2026-12-04-native-render-graph.md「临时贴图别名」。
//
// 谁是临时的（按规则判断，不猜）：
//   - 候选：JS 建的单层、单 mip 的 2D 渲染目标（含 MSAA）。软渲染（WARP）不做别名；
//   - 本帧第一次被访问是「整张清除」（render pass 的 clear；深度带模板时深度和模板都清），所以上一帧留下的内容没人读；
//     任何一帧第一次访问不是整张清除的（乒乓历史缓冲：这帧写、下帧读），永远不当临时（Cand::history）；
//   - 本帧只在一段里用（中途同步回读、描述符环满会把一帧切成几段，段末 NVRHI 会把贴图转回初始状态，跨段的不当临时）；
//   - 没被钉住：有存储视图、CPU 回读过、帧生成要读到 present、光追按堆索引间接读（g_indirectIds）。
//
// 布局：帧末把每个临时贴图的生命周期（按回放顺序的段号，压成名次）连同 id 算成签名。签名跟当前布局一样就什么都不做；
// 新签名连续两帧不变才重排（换档、改尺寸时只重排一次）。重排：按大小从大到小首次适配进一个 NVRHI 堆（isVirtual +
// bindTextureMemory），JS 的 id 不变，id 背后的贴图换成堆里那张：重写 SRV 槽（新槽，旧槽延迟释放，在途帧还在读）、
// 作废相关帧缓冲和深度 resolve 缓存，旧贴图进延迟释放。placed 资源建好就不能挪，所以布局只在帧边界换。
//
// 每帧：回放到某个别名贴图本帧第一次出现的那批屏障时，先放别名屏障（d3d12_ext.cpp），转到 RT / DS 后 DiscardResource，
// 然后才是 pass 自己的清除。
//
// 调试：THREEDOG_NATIVE_DEBUG 的值里含 clobber 时（解析在 device.cpp debugClobber），每次激活后先填一遍垃圾
// （浮点 NaN、整数 0x5A、深度 0.37），画面一变就是有人读到了上一个主人的内容。
#include "common.h"
#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
using namespace nvrhi;

namespace {

enum class Mode { Off, Alias, Clobber };

// 每次调用都看 g_isSoftware：它到 Init 建设备时才设，不能缓存进 static
Mode mode() {
    if (g_isSoftware) return Mode::Off;
    return debugClobber() ? Mode::Clobber : Mode::Alias;
}

struct Cand {
    ITexture* tex = nullptr;     // g_res 里当前那张（重排后是堆里的）
    bool pinned = false;
    bool history = false;        // 某一帧第一次被访问不是整张清除：它带着上一帧的内容（读历史的乒乓缓冲）。一旦见过就永远不当临时
    bool placed = false;         // 在当前别名堆里
    uint64_t offset = 0, size = 0;
    uint32_t first = 0, last = 0;   // 布局用的生命周期（名次）
    uint64_t activeStamp = 0;    // 本帧已经激活过
};
std::unordered_map<uint32_t, Cand> g_cand;
std::unordered_map<ITexture*, uint32_t> g_byPtr;
std::unordered_set<uint32_t> g_pins;   // 钉住过的贴图，不管别名开没开都记（剪枝把它们当外部资源）

struct Life { uint32_t first = 0, last = 0, seg = 0; bool clearFirst = false, multiSeg = false; };
std::unordered_map<uint32_t, Life> g_life;   // 本帧
uint32_t g_seq = 0, g_seg = 0;
uint64_t g_stamp = 1;

HeapHandle g_heap;
uint64_t g_heapBytes = 0, g_transientBytes = 0;
uint32_t g_placedCount = 0;
uint64_t g_sig = 0, g_pendingSig = 0;
uint32_t g_pendingFrames = 0, g_rebuilds = 0, g_violations = 0;
bool g_forceRebuild = false;

bool ranges(uint64_t a0, uint64_t a1, uint64_t b0, uint64_t b1) { return a0 < b1 && b0 < a1; }

void touch(uint32_t id, uint32_t seq, bool clear) {
    auto [it, fresh] = g_life.try_emplace(id);
    Life& l = it->second;
    if (fresh) { l.first = seq; l.seg = g_seg; l.clearFirst = clear; }
    else if (l.seg != g_seg) l.multiSeg = true;
    l.last = seq;
}

// 贴图的存储视图句柄（和贴图共用 ResourceHandle，描述符各占一槽）
std::vector<uint32_t> viewsOf(uint32_t id) {
    std::vector<uint32_t> out;
    for (auto& [view, parent] : g_viewParent) if (parent == id) out.push_back(view);
    return out;
}

// JS 存过它（或它的视图）的堆索引：搬家时描述符只能原槽重写
bool heapIndexHeld(uint32_t id) {
    if (g_indirectIds.count(id)) return true;
    for (uint32_t v : viewsOf(id)) if (g_indirectIds.count(v)) return true;
    return false;
}

// id 背后的贴图换成 nt：SRV 和各存储视图的描述符一起换到 nt，帧缓冲和深度 resolve 缓存作废，旧贴图进延迟释放。
// 一般换新槽（旧槽等这一帧的栅栏过了再回收，在途帧还在按旧槽读）；JS 存过堆索引的（stableSlots）原槽重写，调用方已等 GPU 空闲
void swapTexture(uint32_t id, Cand& c, TextureHandle nt, bool stableSlots) {
    auto& slot = g_frames[g_frameIdx];
    evictFramebuffers(id);
    evictDepthResolveCache(c.tex);
    g_byPtr.erase(c.tex);
    auto rit = g_res.find(id);
    slot.pendingRelease.push_back(std::move(rit->second));
    rit->second = nt;
    auto rebind = [&](uint32_t h, const SlotWriter& w) { if (stableSlots) rewriteSlot(h, w); else replaceSlot(h, w); };
    rebind(id, textureSrvWriter(nt));
    for (uint32_t v : viewsOf(id)) {
        g_res[v] = nt;
        rebind(v, textureUavWriter(nt, g_uavMip[v]));
    }
    c.tex = nt.Get();
    g_byPtr[c.tex] = id;
}

struct Item { uint32_t id; uint32_t first, last; TextureHandle tex; uint64_t size, align, offset; };

void rebuild(std::vector<Item>& items) {
    g_rebuilds++;
    // 首次适配：大的先放；生命周期重叠的不能占同一段内存
    std::sort(items.begin(), items.end(), [](const Item& a, const Item& b) { return a.size != b.size ? a.size > b.size : a.first < b.first; });
    uint64_t heapBytes = 0, sum = 0;
    for (size_t k = 0; k < items.size(); k++) {
        Item& it = items[k];
        auto conflicts = [&](size_t j) { return it.first <= items[j].last && items[j].first <= it.last; };
        uint64_t off = 0;
        for (bool moved = true; moved;) {
            moved = false;
            for (size_t j = 0; j < k; j++) {
                if (!conflicts(j) || !ranges(off, off + it.size, items[j].offset, items[j].offset + items[j].size)) continue;
                off = (items[j].offset + items[j].size + it.align - 1) / it.align * it.align;
                moved = true;
            }
        }
        it.offset = off;
        heapBytes = std::max(heapBytes, off + it.size);
        sum += it.size;
    }
    HeapHandle heap;
    if (!items.empty()) {
        HeapDesc hd;
        hd.capacity = heapBytes;
        hd.type = HeapType::DeviceLocal;
        hd.debugName = "rg-transient";
        heap = g_nv->createHeap(hd);
        if (!heap) { dumpDebug(); fail("createHeap(rg-transient) failed"); }
    }
    std::unordered_set<uint32_t> inHeap;
    for (Item& it : items) {
        if (!g_nv->bindTextureMemory(it.tex, heap, it.offset)) { dumpDebug(); fail("bindTextureMemory(rg-transient) failed"); }
        Cand& c = g_cand[it.id];
        swapTexture(it.id, c, it.tex, false);   // 进堆的都不是 JS 存过堆索引的（aliasFrameEnd 排除了 g_indirectIds）
        c.placed = true; c.offset = it.offset; c.size = it.size; c.first = it.first; c.last = it.last;
        c.activeStamp = 0;
        inHeap.insert(it.id);
    }
    // 原来在堆里、这次不再是临时的：搬回独立分配（旧堆由还挂在它上面的旧贴图引用着，在途帧用完才释放）。
    // JS 存过堆索引的（光追按堆索引间接读）要原槽重写：先等 GPU 空闲一次，在途帧不再读这些槽
    bool idle = false;
    for (auto& [id, c] : g_cand) {
        if (!c.placed || inHeap.count(id)) continue;
        TextureDesc d = c.tex->getDesc();
        d.isVirtual = false;
        TextureHandle t = g_nv->createTexture(d);
        if (!t) { dumpDebug(); fail("createTexture(rg-unalias) failed"); }
        bool stable = heapIndexHeld(id);
        if (stable && !idle) { flushAndWait(); idle = true; }   // 帧边界，图是空的：只是等完在途帧
        swapTexture(id, c, t, stable);
        c.placed = false;
    }
    g_heap = heap;
    g_heapBytes = heapBytes;
    g_transientBytes = sum;
    g_placedCount = (uint32_t)items.size();
}

}  // namespace

bool aliasEnabled() { return mode() != Mode::Off; }

void aliasTextureCreated(uint32_t id, ITexture* tex) {
    if (mode() == Mode::Off) return;
    const auto& d = tex->getDesc();
    if (!d.isRenderTarget || d.mipLevels != 1 || d.arraySize != 1) return;
    if (d.dimension != TextureDimension::Texture2D && d.dimension != TextureDimension::Texture2DMS) return;
    Cand c;
    c.tex = tex;
    g_cand[id] = c;
    g_byPtr[tex] = id;
}

void aliasForget(uint32_t id) {
    g_pins.erase(id);
    auto it = g_cand.find(id);
    if (it == g_cand.end()) return;
    g_byPtr.erase(it->second.tex);
    g_cand.erase(it);
    g_life.erase(id);
}

void aliasPin(uint32_t id) {
    g_pins.insert(id);
    auto it = g_cand.find(id);
    if (it == g_cand.end() || it->second.pinned) return;
    it->second.pinned = true;
    if (it->second.placed) g_forceRebuild = true;   // 帧末搬出堆
}

bool aliasPinned(uint32_t id) { return g_pins.count(id) > 0; }

uint32_t aliasClearTarget(ITexture* t, const TextureSubresourceSet& s, bool allAspects) {
    if (!allAspects || s.baseMipLevel != 0 || s.baseArraySlice != 0 || s.numMipLevels == 0 || s.numArraySlices == 0) return 0;
    auto it = g_byPtr.find(t);
    return it == g_byPtr.end() ? 0 : it->second;
}

void aliasNoteChunk(const std::vector<uint64_t>& acc, const std::vector<uint32_t>* clears) {
    if (g_cand.empty()) return;
    uint32_t seq = g_seq++;
    if (clears) for (uint32_t id : *clears) touch(id, seq, true);
    for (uint64_t v : acc) {
        uint32_t id = (uint32_t)(v >> 3);
        if (g_cand.count(id)) touch(id, seq, false);
    }
}

void aliasSegmentEnd() { g_seg++; }

uint32_t aliasPickActivations(ITexture* tex, ITexture** out, uint32_t n, uint32_t cap) {
    if (!g_heap || n >= cap) return n;
    auto it = g_byPtr.find(tex);
    if (it == g_byPtr.end()) return n;
    Cand& c = g_cand[it->second];
    if (!c.placed || c.activeStamp == g_stamp) return n;
    c.activeStamp = g_stamp;
    out[n] = tex;
    return n + 1;
}

void aliasInitialize(ICommandList* cl, ITexture* const* texs, uint32_t n) {
    for (uint32_t k = 0; k < n; k++) {
        ITexture* t = texs[k];
        d3d12DiscardTexture(cl, t);
        if (mode() != Mode::Clobber) continue;
        const auto& fi = getFormatInfo(t->getDesc().format);
        if (fi.hasDepth || fi.hasStencil) cl->clearDepthStencilTexture(t, AllSubresources, fi.hasDepth, 0.37f, fi.hasStencil, 0xA5);
        else if (fi.kind == FormatKind::Integer) cl->clearTextureUInt(t, AllSubresources, 0x5A5A5A5Au);
        else if (fi.kind == FormatKind::Float) {
            float nan = std::numeric_limits<float>::quiet_NaN();
            cl->clearTextureFloat(t, AllSubresources, Color(nan, nan, nan, nan));
        } else cl->clearTextureFloat(t, AllSubresources, Color(0.73f, 0.11f, 0.97f, 0.5f));
    }
}

// 帧末：本帧谁是临时的、跟当前布局对不对得上，必要时重排（这时图是空的，没有录下的操作还指着旧贴图）
void aliasFrameEnd() {
    g_stamp++;
    if (mode() == Mode::Off) return;
    std::vector<Item> items;
    std::vector<uint32_t> ends;
    for (auto& [id, l] : g_life) {
        auto c = g_cand.find(id);
        if (c == g_cand.end()) continue;
        if (!l.clearFirst) c->second.history = true;
        if (c->second.history || l.multiSeg || c->second.pinned || g_indirectIds.count(id)) continue;
        items.push_back(Item{id, l.first, l.last, nullptr, 0, 0, 0});
        ends.push_back(l.first);
        ends.push_back(l.last);
    }
    // 当前布局这一帧安全吗：堆里的贴图被当成非临时用了，或者共用内存的两张生命周期重叠了。
    // 发现时这一帧已经回放过了，只能马上重排，不等签名稳定。
    // shortcut: 违例只在帧末发现，违例的那一帧可能已经读到别人的内容（画面错一帧）；
    // 要是稳态 aliasViolations 不为 0，或者出现一帧闪烁，改成 rgFlush 编译时按本段用法先查布局、对不上就这一段不激活别名
    bool violated = false;
    for (auto& [id, l] : g_life) {
        auto c = g_cand.find(id);
        if (c == g_cand.end() || !c->second.placed) continue;
        bool ok = !c->second.history && !l.multiSeg && !c->second.pinned && !g_indirectIds.count(id);
        if (!ok) { violated = true; break; }
        for (auto& [id2, l2] : g_life) {
            if (id2 <= id) continue;
            auto c2 = g_cand.find(id2);
            if (c2 == g_cand.end() || !c2->second.placed) continue;
            if (ranges(c->second.offset, c->second.offset + c->second.size, c2->second.offset, c2->second.offset + c2->second.size) &&
                l.first <= l2.last && l2.first <= l.last) { violated = true; break; }
        }
        if (violated) break;
    }
    if (violated) g_violations++;
    // 签名：id 加生命周期名次（按段号压缩，插进来几段无关的上传不改变它）
    std::sort(ends.begin(), ends.end());
    ends.erase(std::unique(ends.begin(), ends.end()), ends.end());
    auto rank = [&](uint32_t s) { return (uint32_t)(std::lower_bound(ends.begin(), ends.end(), s) - ends.begin()); };
    std::sort(items.begin(), items.end(), [](const Item& a, const Item& b) { return a.id < b.id; });
    Fnv1a64 fnv;
    for (Item& it : items) { it.first = rank(it.first); it.last = rank(it.last); fnv.mix(it.id); fnv.mix(it.first); fnv.mix(it.last); }
    uint64_t sig = fnv.h;
    g_life.clear();
    g_seq = 0;
    g_seg = 0;

    bool same = items.empty() ? !g_heap : sig == g_sig;
    if (same && !g_forceRebuild && !violated) { g_pendingFrames = 0; return; }
    if (!violated && !g_forceRebuild) {
        if (sig != g_pendingSig) { g_pendingSig = sig; g_pendingFrames = 1; return; }
        if (++g_pendingFrames < 2) return;
    }
    for (Item& it : items) {
        TextureDesc d = g_cand[it.id].tex->getDesc();
        d.isVirtual = true;
        it.tex = g_nv->createTexture(d);
        if (!it.tex) { dumpDebug(); fail("createTexture(rg-transient) failed"); }
        MemoryRequirements req = g_nv->getTextureMemoryRequirements(it.tex);
        it.size = req.size;
        it.align = std::max<uint64_t>(req.alignment, 1);
    }
    rebuild(items);
    g_sig = items.empty() ? 0 : sig;
    g_pendingFrames = 0;
    g_forceRebuild = false;
}

void aliasStats(Napi::Env env, Napi::Object& mem) {
    auto mb = [&](uint64_t b) { return Napi::Number::New(env, std::round((double)b / 1048576.0 * 10.0) / 10.0); };
    const char* names[] = { "off", "alias", "clobber" };
    mem["aliasMode"] = Napi::String::New(env, names[(int)mode()]);
    mem["transientMB"] = mb(g_transientBytes);   // 临时贴图各自的大小之和（不别名时要占的）
    mem["peakMB"] = mb(g_heapBytes);             // 别名堆的实际大小
    mem["savedMB"] = mb(g_transientBytes - std::min(g_transientBytes, g_heapBytes));
    mem["transients"] = Napi::Number::New(env, g_placedCount);
    mem["heaps"] = Napi::Number::New(env, g_heap ? 1 : 0);
    mem["aliasRebuilds"] = Napi::Number::New(env, g_rebuilds);     // 布局重排次数（稳态不该再涨）
    mem["aliasViolations"] = Napi::Number::New(env, g_violations); // 某帧的用法跟当前布局对不上的次数（应为 0）
}

void cleanupAlias() {
    g_cand.clear(); g_byPtr.clear(); g_life.clear(); g_pins.clear();
    g_heap = nullptr;
    g_heapBytes = g_transientBytes = 0;
    g_placedCount = 0;
    g_sig = g_pendingSig = 0;
    g_pendingFrames = 0;
    g_seq = g_seg = 0;
    g_forceRebuild = false;
}
