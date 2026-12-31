// Render-graph transient RT memory aliasing (G3 / ADR-004 P0-2).
// Under ADR-004 P0-2 safety isolation, default mode is Mode::Off (each RT uses independent committed memory)
// because immediate-mode recording cannot prove full lifetimes before first physical binding (early replay,
// uploadArgs baked heap indices, JS-held indices, depth resolve caches).
// Explicit opt-in via THREEDOG_NATIVE_ALIAS=experimental|on enables experimental aliasing (plus clobber when
// THREEDOG_NATIVE_DEBUG contains "clobber"), with atomic two-phase rebuild and honest violation counting.
#include "common.h"
#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
using namespace nvrhi;

namespace {

enum class Mode { Off, Alias, Clobber };

// Default safe isolated Mode::Off unless THREEDOG_NATIVE_ALIAS=experimental|on (and not WARP / off).
Mode mode() {
    if (g_isSoftware || debugAliasOff() || !debugAliasExperimental()) return Mode::Off;
    return debugClobber() ? Mode::Clobber : Mode::Alias;
}

struct Cand {
    ITexture* tex = nullptr;     // current texture in g_res (heap-placed after rebuild)
    bool pinned = false;
    bool history = false;        // sticky: first access was not a full clear (carries previous-frame contents)
    bool multiSeg = false;       // sticky: used across multiple flush segments
    bool placed = false;         // currently placed in g_heap
    uint64_t offset = 0, size = 0;
    uint32_t first = 0, last = 0;   // ranked lifetime used for layout
    uint64_t activeStamp = 0;    // already activated in this frame
};
std::unordered_map<uint32_t, Cand> g_cand;
std::unordered_map<ITexture*, uint32_t> g_byPtr;
std::unordered_set<uint32_t> g_pins;      // pinned textures (tracked regardless of alias mode; cull treats them as external)
std::unordered_set<uint32_t> g_conflict;  // placed textures that violated layout contract during the current frame
// release() retires a handle immediately, but recorded draws can still
// need the placed texture's activation barrier. Keep only those identities
// until the graph is empty, including through synchronous readbacks.
std::unordered_map<uint32_t, TextureHandle> g_retired;
uint32_t g_retiredActivations = 0;

struct Life { uint32_t first = 0, last = 0, seg = 0; bool clearFirst = false, multiSeg = false; };
std::unordered_map<uint32_t, Life> g_life;
uint32_t g_seq = 0, g_seg = 0;
uint64_t g_stamp = 1;

HeapHandle g_heap;
uint64_t g_heapBytes = 0, g_transientBytes = 0;
uint32_t g_placedCount = 0;
uint32_t g_lastCandidates = 0, g_lastOverlaps = 0, g_lastExcluded = 0;
uint64_t g_sig = 0, g_pendingSig = 0;
uint32_t g_pendingFrames = 0, g_rebuilds = 0, g_violations = 0, g_preBlocked = 0;
struct AliasConflict {
    uint32_t id = 0;
    bool pinned = false, history = false, multiSeg = false, indirect = false;
} g_lastConflict;
bool g_forceRebuild = false;

// Deterministic test fault-injection counter: fail on the N-th staged item during rebuild() (0 = disabled).
uint32_t g_injectFailStep = 0;

bool ranges(uint64_t a0, uint64_t a1, uint64_t b0, uint64_t b1) { return a0 < b1 && b0 < a1; }

void touch(uint32_t id, uint32_t seq, bool clear) {
    auto [it, fresh] = g_life.try_emplace(id);
    Life& l = it->second;
    if (fresh) { l.first = seq; l.seg = g_seg; l.clearFirst = clear; }
    else if (l.seg != g_seg) l.multiSeg = true;
    l.last = seq;
}

std::vector<uint32_t> viewsOf(uint32_t id) {
    std::vector<uint32_t> out;
    for (auto& [view, parent] : g_viewParent) if (parent == id) out.push_back(view);
    return out;
}

bool heapIndexHeld(uint32_t id) {
    if (g_indirectIds.count(id)) return true;
    for (uint32_t v : viewsOf(id)) if (g_indirectIds.count(v)) return true;
    return false;
}

struct Item { uint32_t id; uint32_t first, last; TextureHandle tex; uint64_t size, align, offset; };

// Two-phase atomic rebuild: stage every allocation, heap bind, and descriptor slot BEFORE mutating
// g_res / g_cand / g_byPtr / g_fbCache / g_heap. On any failure, cancel staged slots and leave live state untouched.
void rebuild(std::vector<Item>& items) {
    std::sort(items.begin(), items.end(), [](const Item& a, const Item& b) { return a.size != b.size ? a.size > b.size : a.first < b.first; });
    uint64_t heapBytes = 0, sum = 0;
    uint32_t overlapPairs = 0;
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
        for (size_t j = 0; j < k; j++) {
            if (!conflicts(j) && ranges(it.offset, it.offset + it.size, items[j].offset, items[j].offset + items[j].size)) overlapPairs++;
        }
    }

    // ---- Phase 1: Stage all fallible work (heap creation, binds, unalias textures, descriptor slots) ----
    HeapHandle heap;
    if (!items.empty()) {
        HeapDesc hd;
        hd.capacity = heapBytes;
        hd.type = HeapType::DeviceLocal;
        hd.debugName = "rg-transient";
        heap = g_nv->createHeap(hd);
        if (!heap) { dumpDebug(); fail("createHeap(rg-transient) failed"); }
    }

    struct StagedSwap {
        uint32_t id = 0;
        TextureHandle tex;
        bool intoHeap = false;
        bool stableSlots = false;
        uint32_t stagedMainSlot = 0;
        std::vector<std::pair<uint32_t, uint32_t>> views; // (viewId, stagedSlot when !stableSlots)
        uint64_t offset = 0, size = 0;
        uint32_t first = 0, last = 0;
    };

    std::vector<StagedSwap> plan;
    std::vector<uint32_t> rollbackSlots;
    auto cancelAllStaged = [&] {
        for (uint32_t s : rollbackSlots) cancelStagedResSlot(s);
        rollbackSlots.clear();
    };

    try {
        std::unordered_set<uint32_t> inHeap;
        plan.reserve(g_cand.size());
        uint32_t stepCounter = 0;

        for (Item& it : items) {
            stepCounter++;
            if (g_injectFailStep > 0 && stepCounter == g_injectFailStep) {
                fail("injected alias rebuild bind failure at step " + std::to_string(stepCounter));
            }
            if (!g_nv->bindTextureMemory(it.tex, heap, it.offset)) {
                dumpDebug();
                fail("bindTextureMemory(rg-transient) failed");
            }
            StagedSwap sw;
            sw.id = it.id;
            sw.tex = it.tex;
            sw.intoHeap = true;
            sw.stableSlots = false;
            sw.offset = it.offset; sw.size = it.size; sw.first = it.first; sw.last = it.last;
            sw.stagedMainSlot = stageResSlot(textureSrvWriter(it.tex));
            rollbackSlots.push_back(sw.stagedMainSlot);
            for (uint32_t v : viewsOf(it.id)) {
                uint32_t vs = stageResSlot(textureUavWriter(it.tex, g_uavMip[v]));
                rollbackSlots.push_back(vs);
                sw.views.emplace_back(v, vs);
            }
            plan.push_back(std::move(sw));
            inHeap.insert(it.id);
        }

        bool needGpuIdle = false;
        for (auto& [id, c] : g_cand) {
            if (!c.placed || inHeap.count(id)) continue;
            stepCounter++;
            if (g_injectFailStep > 0 && stepCounter == g_injectFailStep) {
                fail("injected alias unalias failure at step " + std::to_string(stepCounter));
            }
            TextureDesc d = c.tex->getDesc();
            d.isVirtual = false;
            TextureHandle t = g_nv->createTexture(d);
            if (!t) { dumpDebug(); fail("createTexture(rg-unalias) failed"); }
            bool stable = heapIndexHeld(id);
            if (stable) needGpuIdle = true;
            StagedSwap sw;
            sw.id = id;
            sw.tex = t;
            sw.intoHeap = false;
            sw.stableSlots = stable;
            if (!stable) {
                sw.stagedMainSlot = stageResSlot(textureSrvWriter(t));
                rollbackSlots.push_back(sw.stagedMainSlot);
                for (uint32_t v : viewsOf(id)) {
                    uint32_t vs = stageResSlot(textureUavWriter(t, g_uavMip[v]));
                    rollbackSlots.push_back(vs);
                    sw.views.emplace_back(v, vs);
                }
            } else {
                for (uint32_t v : viewsOf(id)) sw.views.emplace_back(v, 0u);
            }
            plan.push_back(std::move(sw));
        }

        // Wait for GPU idle BEFORE overwriting any stable descriptor slots in place so no in-flight reader sees torn state.
        if (needGpuIdle) flushAndWait();

        // Validate stable-slot rewrites right after idle (still before committing live maps for remaining entries).
        // If any writeDescriptorTable fails on a stable slot, restore previously rewritten stable slots and cancel staged slots.
        std::vector<uint32_t> rewrittenStableIds;
        std::vector<uint32_t> rewrittenStableViews;
        try {
            for (const StagedSwap& sw : plan) {
                if (!sw.stableSlots) continue;
                rewriteSlot(sw.id, textureSrvWriter(sw.tex));
                rewrittenStableIds.push_back(sw.id);
                for (const auto& [v, _] : sw.views) {
                    rewriteSlot(v, textureUavWriter(sw.tex, g_uavMip[v]));
                    rewrittenStableViews.push_back(v);
                }
            }
        } catch (...) {
            for (uint32_t v : rewrittenStableViews) {
                auto vp = g_viewParent.find(v);
                uint32_t pid = vp != g_viewParent.end() ? vp->second : v;
                try { rewriteSlot(v, textureUavWriter(g_cand[pid].tex, g_uavMip[v])); } catch (...) {}
            }
            for (uint32_t id : rewrittenStableIds) {
                try { rewriteSlot(id, textureSrvWriter(g_cand[id].tex)); } catch (...) {}
            }
            throw;
        }
    } catch (...) {
        cancelAllStaged();
        throw;
    }

    // ---- Phase 2: Atomic non-throwing publish at frame boundary ----
    auto& frameSlot = g_frames[g_frameIdx];
    for (StagedSwap& sw : plan) {
        Cand& c = g_cand[sw.id];
        evictFramebuffers(sw.id);
        evictDepthResolveCache(c.tex);
        g_byPtr.erase(c.tex);
        auto rit = g_res.find(sw.id);
        frameSlot.pendingRelease.push_back(std::move(rit->second));
        rit->second = sw.tex;
        if (!sw.stableSlots) {
            commitStagedResSlot(sw.id, sw.stagedMainSlot);
            for (const auto& [v, vs] : sw.views) {
                g_res[v] = sw.tex;
                commitStagedResSlot(v, vs);
            }
        } else {
            for (const auto& [v, _] : sw.views) g_res[v] = sw.tex;
        }
        c.tex = sw.tex.Get();
        g_byPtr[c.tex] = sw.id;
        c.placed = sw.intoHeap;
        if (sw.intoHeap) {
            c.offset = sw.offset; c.size = sw.size; c.first = sw.first; c.last = sw.last; c.activeStamp = 0;
        } else {
            c.offset = 0; c.size = 0; c.activeStamp = 0;
        }
    }
    g_rebuilds++;
    g_heap = heap;
    g_heapBytes = heapBytes;
    g_transientBytes = sum;
    g_placedCount = (uint32_t)items.size();
    g_lastOverlaps = overlapPairs;
}

}  // namespace

Napi::Value DebugAliasFailStep(const Napi::CallbackInfo& i) {
    g_injectFailStep = i.Length() > 0 && i[0].IsNumber() ? u32(i[0], "debugAliasFailStep") : 0;
    return i.Env().Undefined();
}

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
    auto it = g_cand.find(id);
    if (it != g_cand.end() && it->second.placed) {
        g_retired.try_emplace(id, it->second.tex);
        return;
    }
    g_pins.erase(id);
    g_conflict.erase(id);
    if (it == g_cand.end()) return;
    g_byPtr.erase(it->second.tex);
    g_cand.erase(it);
    g_life.erase(id);
}

// A potential history needs its own storage before the alias planner
// learns a layout. Only an actual history request is an external read
// for graph culling. Until that point, the pass can still be pruned.
bool aliasRetain(uint32_t id, bool requested) {
    if (requested) g_pins.insert(id);
    auto it = g_cand.find(id);
    if (it == g_cand.end()) return requested;
    it->second.pinned = true;
    if (it->second.placed) g_forceRebuild = true;
    return requested && !it->second.placed;
}

void aliasPin(uint32_t id) { aliasRetain(id, true); }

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

// Non-throwing pre-replay check (safe in rgEnd early-replay path as well as rgFlush).
// Never disables aliasing barriers or masks violation counters; records conflicts honestly so
// aliasFrameEnd counts every violation and triggers rebuild.
void aliasPreReplayCheck() {
    if (mode() == Mode::Off || !g_heap) return;
    for (auto& [id, l] : g_life) {
        auto c = g_cand.find(id);
        if (c == g_cand.end() || !c->second.placed) continue;
        if (!l.clearFirst && !c->second.history) {
            c->second.history = true;
            if (g_conflict.insert(id).second) g_preBlocked++;
            g_forceRebuild = true;
        }
        if (l.multiSeg && !c->second.multiSeg) {
            c->second.multiSeg = true;
            if (g_conflict.insert(id).second) g_preBlocked++;
            g_forceRebuild = true;
        }
        if (c->second.pinned || g_indirectIds.count(id)) {
            if (g_conflict.insert(id).second) g_preBlocked++;
            g_forceRebuild = true;
        }
    }
    for (auto& [id, l] : g_life) {
        auto c = g_cand.find(id);
        if (c == g_cand.end() || !c->second.placed) continue;
        for (auto& [id2, l2] : g_life) {
            if (id2 <= id) continue;
            auto c2 = g_cand.find(id2);
            if (c2 == g_cand.end() || !c2->second.placed) continue;
            if (ranges(c->second.offset, c->second.offset + c->second.size, c2->second.offset, c2->second.offset + c2->second.size) &&
                l.first <= l2.last && l2.first <= l.last) {
                // Non-short-circuiting insertion: record BOTH conflicting texture IDs.
                bool a = g_conflict.insert(id).second;
                bool b = g_conflict.insert(id2).second;
                if (a || b) g_preBlocked++;
                g_forceRebuild = true;
            }
        }
    }
}

void aliasSegmentEnd() { g_seg++; }

uint32_t aliasPickActivations(ITexture* tex, ITexture** out, uint32_t n, uint32_t cap) {
    if (!g_heap || n >= cap) return n;
    auto it = g_byPtr.find(tex);
    if (it == g_byPtr.end()) return n;
    Cand& c = g_cand[it->second];
    if (!c.placed || c.activeStamp == g_stamp) return n;
    if (!g_retired.empty() && g_retired.count(it->second)) ++g_retiredActivations;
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

void aliasFrameEnd() {
    g_stamp++;
    if (mode() == Mode::Off) {
        g_life.clear();
        g_conflict.clear();
        g_seq = 0;
        g_seg = 0;
        return;
    }
    std::vector<Item> items;
    std::vector<uint32_t> ends;
    uint32_t excluded = 0;
    for (auto& [id, l] : g_life) {
        auto c = g_cand.find(id);
        if (c == g_cand.end()) continue;
        if (!l.clearFirst) c->second.history = true;
        if (l.multiSeg) c->second.multiSeg = true;
        if (!g_retired.empty() && g_retired.count(id)) continue;
        if (c->second.history || c->second.multiSeg || c->second.pinned || g_indirectIds.count(id)) {
            excluded++;
            continue;
        }
        items.push_back(Item{id, l.first, l.last, nullptr, 0, 0, 0});
        ends.push_back(l.first);
        ends.push_back(l.last);
    }
    g_lastCandidates = (uint32_t)items.size();
    g_lastExcluded = excluded;

    // Honest violation check: NEVER mask violations detected in g_conflict.
    bool violated = !g_conflict.empty();
    if (!violated) {
        for (auto& [id, l] : g_life) {
            auto c = g_cand.find(id);
            if (c == g_cand.end() || !c->second.placed) continue;
            bool ok = !c->second.history && !c->second.multiSeg && !c->second.pinned && !g_indirectIds.count(id);
            if (!ok) { violated = true; break; }
            for (auto& [id2, l2] : g_life) {
                if (id2 <= id) continue;
                auto c2 = g_cand.find(id2);
                if (c2 == g_cand.end() || !c2->second.placed) continue;
                if (ranges(c->second.offset, c->second.offset + c->second.size, c2->second.offset, c2->second.offset + c2->second.size) &&
                    l.first <= l2.last && l2.first <= l.last) {
                    violated = true;
                    break;
                }
            }
            if (violated) break;
        }
    }
    if (violated) {
        ++g_violations;
        g_lastConflict = {};
        // Keep no texture references. The first conflicting handle is
        // sufficient to map the hazard to a pass in a frame capture.
        for (auto id : g_conflict) {
            const auto found = g_cand.find(id);
            if (found == g_cand.end() || (g_lastConflict.id && id >= g_lastConflict.id)) continue;
            const auto& c = found->second;
            g_lastConflict = { id, c.pinned, c.history, c.multiSeg, g_indirectIds.count(id) != 0 };
        }
    }
    g_conflict.clear();
    // Validation has consumed the old lifetimes. Rebuild must not try
    // to replace a handle that has already left the resource table.
    for (const auto& [id, tex] : g_retired) {
        g_pins.erase(id);
        g_byPtr.erase(tex.Get());
        g_cand.erase(id);
    }
    g_retired.clear();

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
    const char* names[] = { "off", "experimental-alias", "experimental-clobber" };
    mem["aliasMode"] = Napi::String::New(env, names[(int)mode()]);
    mem["transientMB"] = mb(g_transientBytes);
    mem["peakMB"] = mb(g_heapBytes);
    mem["savedMB"] = mb(g_transientBytes - std::min(g_transientBytes, g_heapBytes));
    mem["transients"] = Napi::Number::New(env, g_placedCount);
    mem["aliasCandidates"] = Napi::Number::New(env, g_lastCandidates);
    mem["aliasOverlaps"] = Napi::Number::New(env, g_lastOverlaps);
    mem["aliasExcluded"] = Napi::Number::New(env, g_lastExcluded);
    mem["heaps"] = Napi::Number::New(env, g_heap ? 1 : 0);
    mem["aliasRebuilds"] = Napi::Number::New(env, g_rebuilds);
    mem["aliasViolations"] = Napi::Number::New(env, g_violations);
    mem["aliasPreBlocked"] = Napi::Number::New(env, g_preBlocked);
    mem["aliasRetiredActivations"] = Napi::Number::New(env, g_retiredActivations);
    if (g_lastConflict.id) {
        auto detail = Napi::Object::New(env);
        detail["texture"] = Napi::Number::New(env, g_lastConflict.id);
        detail["pinned"] = Napi::Boolean::New(env, g_lastConflict.pinned);
        detail["history"] = Napi::Boolean::New(env, g_lastConflict.history);
        detail["multipleSubmissions"] = Napi::Boolean::New(env, g_lastConflict.multiSeg);
        detail["indirect"] = Napi::Boolean::New(env, g_lastConflict.indirect);
        mem["aliasLastConflict"] = detail;
    }
}

void cleanupAlias() {
    g_retired.clear();
    g_retiredActivations = 0;
    g_cand.clear(); g_byPtr.clear(); g_life.clear(); g_pins.clear(); g_conflict.clear();
    g_heap = nullptr;
    g_heapBytes = g_transientBytes = 0;
    g_placedCount = 0;
    g_lastCandidates = g_lastOverlaps = g_lastExcluded = 0;
    g_sig = g_pendingSig = 0;
    g_pendingFrames = 0;
    g_preBlocked = 0;
    g_violations = 0;
    g_lastConflict = {};
    g_rebuilds = 0;
    g_seq = g_seg = 0;
    g_forceRebuild = false;
    g_injectFailStep = 0;
}
