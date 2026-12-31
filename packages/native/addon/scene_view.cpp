// A resident view is a sparse set of ordinary direct DRAW packets keyed by
// stable raster slots. No references to JS memory, graph nodes or GPU objects.
#include "scene_resident.h"
#include <cmath>
#include <cstring>
#include <algorithm>
#include <unordered_set>

#pragma float_control(precise, on)
#pragma fp_contract(off)

// Same operation order as Three Matrix4.determinantAffine(). Shear and
// negative axes are fine, but a reflected model needs another pipeline.
static int winding(const ModelMatrix& m) {
    if (m[3] || m[7] || m[11] || m[15] != 1) return 0;
    for (auto v : m) if (!std::isfinite(v)) return 0;
    const double det = m[0]*(m[5]*m[10] - m[9]*m[6]) -
                       m[4]*(m[1]*m[10] - m[9]*m[2]) +
                       m[8]*(m[1]*m[6] - m[5]*m[2]);
    return !std::isfinite(det) || !det ? 0 : det < 0 ? -1 : 1;
}

uint32_t sceneViewIndex(const Napi::Value& value, bool allowZero) {
    if (!value.IsNumber()) fail("scene view id must be an integer");
    const uint32_t id = u32(value, "scene view id");
    if ((!allowZero && !id) || id != num(value)) fail("invalid scene view id");
    return id;
}

bool ScenePacket::valid() {
    if (words.empty()) return false;
    if (checked == g_releaseEpoch) return true;
    const auto kind = [](uint32_t id) {
        auto it = g_handleKind.find(id);
        return it == g_handleKind.end() ? HandleKind::Unknown : it->second;
    };
    const auto buffer = [&](uint32_t id) { return HandleKindOf<nvrhi::IBuffer>::fits(kind(id)); };
    if (kind(words[2]) != HandleKind::GraphicsPipeline || ((words[1] & 1) && !buffer(words[8]))) return false;
    for (size_t j = 11; j < 11 + size_t(words[9]); ++j) if (!buffer(words[j])) return false;
    for (size_t j = 11 + size_t(words[9]); j < words.size(); ++j) {
        const auto id = words[j];
        if (!g_heapIdx.count(id) && !g_uniforms.count(id)) return false;
        auto parent = g_viewParent.find(id);
        if (parent != g_viewParent.end() && !g_handleKind.count(parent->second)) return false;
    }
    checked = g_releaseEpoch;
    return true;
}

static std::unordered_set<uint32_t> removalSlots(const Napi::Value& input, size_t size) {
    const auto slots = typed<uint32_t>(input, "scene view removals");
    std::unordered_set<uint32_t> removals;
    for (size_t j = 0; j < slots.ElementLength(); ++j) {
        const auto slot = slots.Data()[j];
        if (slot >= size || !removals.insert(slot).second) fail("invalid scene removal slot");
    }
    return removals;
}

void SceneView::reindexRuns() {
    memberHead.clear();
    for (auto head : runHeads)
        for (auto member : *packets[head].members) memberHead[member] = head;
}

void SceneView::remove(uint32_t slot) {
    auto& packet = packets[slot];
    covers.erase(slot);
    if (packet.members) {
        runHeads.erase(slot);
        for (auto member : *packet.members) {
            covers.erase(member);
            memberHead.erase(member);
        }
    }
    packet = ScenePacket{};
}

Napi::Value SceneViewRemove(const Napi::CallbackInfo& i) {
    auto& scene = residentScene(i[0]);
    const auto id = sceneViewIndex(i[1]);
    auto found = scene.views.find(id);
    if (found == scene.views.end()) return Napi::Boolean::New(i.Env(), false);
    auto& view = found->second;
    const auto slots = removalSlots(i[2], view.packets.size());
    view.ready = false;
    for (auto slot : slots) view.remove(slot);
    return Napi::Boolean::New(i.Env(), true);
}

Napi::Value SceneViewInstall(const Napi::CallbackInfo& i) {
    auto& scene = residentScene(i[0]);
    const auto id = sceneViewIndex(i[1]);
    const auto input = typed<uint32_t>(i[2], "scene view packets");
    const auto* data = input.Data();
    const size_t len = input.ElementLength();
    if (len < 2 || !data || (data[0] != 1 && data[0] != 2)) fail("invalid scene view header");
    const size_t count = data[1];
    if (!scene.projected || scene.projectedVersion != scene.raster.version) fail("scene view missing projection");
    if (count > (len - 2) / 2) fail("invalid scene view entry count");
    // Parse into owned storage and commit only after the whole delta is valid.
    std::vector<std::pair<uint32_t, ScenePacket>> updates;
    bool live = true;
    size_t p = 2;
    for (size_t k = 0; k < count; ++k) {
        if (len - p < 2) fail("short scene view entry");
        const uint32_t slot = data[p++];
        const size_t size = data[p++];
        if (size < 11 || size > len - p) fail("invalid scene view entry size");
        if (slot >= scene.items.size() || scene.items[slot].topology != scene.raster.topology)
            fail("invalid scene view slot");
        ScenePacket packet;
        packet.words.assign(data + p, data + p + size);
        p += size;
        const auto& w = packet.words;
        if (w[0] != kCmdDraw || (w[1] & ~0x13u) || !w[3] || !w[4] ||
            w[5] > UINT32_MAX - (w[3] - 1) || ((w[1] & 16) && w[6] > UINT32_MAX - (w[4] - 1)) ||
            w[9] > nvrhi::c_MaxVertexAttributes || size != 11 + size_t(w[9]) + w[10])
            fail("invalid scene view DRAW");
        if (data[0] == 2) {
            if (p == len) fail("missing scene view metadata");
            const size_t words = data[p++];
            if (words) {
                if (words > len - p || w[4] < 2 || w[6] || (w[1] & 16) ||
                    words != 16 + size_t(w[4]) * 16) fail("invalid scene view instances");
                auto& edges = *(packet.edges = std::make_unique<SceneEdges>());
                std::memcpy(edges.support, data + p, sizeof(edges.support));
                for (size_t j = 0; j < 8; ++j)
                    if (!std::isfinite(edges.support[j]) || (j >= 3 && edges.support[j] < 0))
                        fail("invalid scene view support");
                edges.matrices.resize(words - 16);
                std::memcpy(edges.matrices.data(), data + p + 16, (words - 16) * sizeof(float));
                p += words;
            }
        }
        if (!packet.valid()) live = false;
        updates.emplace_back(slot, std::move(packet));
    }
    if (p != len) fail("trailing scene view words");
    // Only cold registration carries the immutable local bounds and face
    // vertices. The current camera must still prove coverage on every use.
    std::unordered_map<uint32_t, SceneCover> covers;
    uint32_t background = 0;
    if (!i[3].IsUndefined()) {
        const auto input = typed<double>(i[3], "scene view coverage");
        const auto* a = input.Data();
        const size_t end = input.ElementLength();
        if (!end || !(a[0] == 0 || a[0] == 1)) fail("invalid coverage header");
        background = uint32_t(a[0]);
        for (size_t at = 1; at < end;) {
            if (end - at < 8 || !(a[at] >= 0 && a[at] < scene.items.size() && a[at] == std::floor(a[at])))
                fail("invalid coverage slot");
            const auto slot = uint32_t(a[at++]);
            const double n = a[at++];
            if (!(n >= -1 && n <= 12 && n == std::floor(n)) || covers.count(slot))
                fail("invalid coverage faces");
            const size_t words = n > 0 ? size_t(n) * 12 : 0;
            if (words > end - at - 6) fail("short coverage entry");
            auto& c = covers[slot];
            c.wall = n != 0;
            for (auto& v : c.bounds) v = a[at++];
            c.faces.assign(a + at, a + at + words);
            at += words;
            for (int k = 0; k < 3; ++k) {
                const auto lo = c.bounds[k], hi = c.bounds[k + 3];
                if (!(lo <= hi && std::isfinite(lo) && std::isfinite(hi))) fail("invalid coverage bounds");
                for (size_t j = k; j < words; j += 3)
                    if (!(c.faces[j] >= lo && c.faces[j] <= hi)) fail("invalid coverage vertex");
            }
        }
    }
    // A retained run owns one ordinary instanced packet at its first
    // source slot. Every source must survive in precisely the same order.
    const bool dynamic = !i[5].IsUndefined();
    std::unordered_map<uint32_t, ScenePacket*> bySlot;
    if (!i[4].IsUndefined() || dynamic) {
        bySlot.reserve(updates.size());
        for (auto& [slot, packet] : updates)
            if (!bySlot.emplace(slot, &packet).second) fail("duplicate scene run packet");
    }
    if (!i[4].IsUndefined()) {
        const auto input = typed<uint32_t>(i[4], "scene view runs");
        const auto* a = input.Data();
        const size_t end = input.ElementLength();
        std::unordered_set<uint32_t> used;
        for (size_t at = 0; at < end;) {
            const size_t n = a[at++];
            if (n < 2 || n > end - at) fail("invalid scene run size");
            auto* packet = bySlot[a[at]];
            if (!packet || packet->edges || packet->words[4] != n || packet->words[6]) fail("invalid scene run draw");
            for (size_t j = 0; j < n; ++j) {
                const auto slot = a[at + j];
                if (slot >= scene.items.size() || scene.items[slot].topology != scene.raster.topology ||
                    !used.insert(slot).second || (j && bySlot.count(slot))) fail("invalid scene run member");
            }
            packet->members = std::make_unique<std::vector<uint32_t>>(a + at, a + at + n);
            packet->modelVersion = scene.revision;
            at += n;
        }
    }
    std::unordered_set<uint32_t> removals;
    if (dynamic) {
        const auto input = typed<uint32_t>(i[5], "scene motion");
        const auto* a = input.Data();
        const size_t end = input.ElementLength();
        for (size_t at = 0; at < end;) {
            if (end - at < 3) fail("short scene motion entry");
            const auto slot = a[at++], groups = a[at++], patches = a[at++];
            const size_t words = size_t(groups) + size_t(patches)*3;
            if (groups > 8 || words > end - at) fail("invalid scene motion layout");
            auto found = bySlot.find(slot);
            if (found == bySlot.end() || found->second->members || found->second->motion)
                fail("invalid scene motion slot");
            auto& packet = *found->second;
            auto& motion = *(packet.motion = std::make_unique<SceneMotion>());
            if (!motion.init(a + at, groups, patches, packet.words)) live = false;
            const auto direction = winding(scene.models[slot]);
            if (!direction) live = false;
            motion.clockwise = direction < 0;
            packet.modelVersion = scene.items[slot].modelVersion;
            at += words;
        }
        for (const auto& [slot, packet] : updates)
            if (!packet.members && !packet.motion) fail("missing scene motion slot");
        if (!i[6].IsUndefined()) removals = removalSlots(i[6], scene.items.size());
    }
    auto old = scene.views.find(id);
    if (old != scene.views.end() && old->second.dynamic != dynamic) fail("mixed scene view protocols");
    if (!live) return Napi::Boolean::New(i.Env(), false);
    auto& view = scene.views[id];
    view.ready = false;
    view.dynamic = dynamic;
    view.packets.resize(scene.items.size());
    for (auto slot : removals) view.remove(slot);
    view.background = background;
    for (const auto& [slot, packet] : updates) {
        view.remove(slot);
        if (packet.members) {
            view.runHeads.insert(slot);
            for (auto member : *packet.members) {
                view.covers.erase(member);
                view.memberHead[member] = slot;
            }
        }
    }
    for (auto& [slot, cover] : covers) view.covers.insert_or_assign(slot, std::move(cover));
    for (auto& [slot, packet] : updates) view.packets[slot] = std::move(packet);
    return Napi::Boolean::New(i.Env(), true);
}

static Napi::Uint32Array copySlots(napi_env env, const std::vector<uint32_t>& slots) {
    auto result = Napi::Uint32Array::New(env, slots.size());
    if (!slots.empty()) std::memcpy(result.Data(), slots.data(), slots.size() * sizeof(uint32_t));
    return result;
}

Napi::Value SceneViewSelect(const Napi::CallbackInfo& i) {
    auto& scene = residentScene(i[0]);
    const auto id = sceneViewIndex(i[1]);
    const auto version = sceneViewIndex(i[2], true);
    const Napi::Value miss = Napi::Boolean::New(i.Env(), false);
    const bool ordered = i[9].IsBoolean() && i[9].As<Napi::Boolean>().Value();
    auto found = scene.views.find(id);
    if (found == scene.views.end()) {
        if (ordered) return Napi::Number::New(i.Env(), -7);
        return miss;
    }
    auto& view = found->second;
    view.ready = false;
    if (!i[7].IsUndefined() && !i[7].IsBoolean()) fail("invalid scene run motion");
    const bool patchRuns = view.dynamic && i[7].IsBoolean() && i[7].As<Napi::Boolean>().Value();
    // Compatibility draws may have advanced Three's camera history even
    // for a currently hidden slot. Refresh each on its next real draw.
    if (view.dynamic && !i[6].IsUndefined()) {
        if (!i[6].IsBoolean()) fail("invalid scene history reset");
        if (i[6].As<Napi::Boolean>().Value()) ++view.historyVersion;
    }
    const auto reject = [&](unsigned reason, uint32_t slot = 0) -> Napi::Value {
        if (!view.dynamic) return miss;
        return Napi::Number::New(i.Env(), -(reason + 8.0 * slot));
    };
    if (!scene.hasOrder || !scene.projected || scene.projectedVersion != scene.raster.version ||
        !version || version != scene.orderVersion) return reject(1);
    const double* projection = nullptr;
    if (!i[3].IsUndefined()) {
        const auto input = typed<double>(i[3], "scene view projection");
        if (input.ElementLength() != 33) fail("invalid scene view projection");
        projection = input.Data();
        for (size_t j = 0; j < 33; ++j)
            if (!std::isfinite(projection[j]) || (j >= 16 && projection[j] < 0)) return reject(1);
    }
    const auto* order = &scene.drawOrder;
    const bool mixed = view.dynamic && !i[8].IsUndefined();
    if (mixed) {
        const auto mask = typed<uint32_t>(i[8], "scene transparent mask");
        const auto* bits = mask.Data();
        const auto length = mask.ElementLength();
        view.transparent.clear();
        view.visible.clear();
        for (size_t j = 0; j < order->size(); ++j) {
            const auto slot = (*order)[j];
            if ((slot >> 5) < length && (bits[slot >> 5] & (1u << (slot & 31))))
                view.transparent.push_back(uint32_t(j));
            else view.visible.push_back(slot);
        }
        order = &view.visible;
    }
    view.sources = view.tests = view.hidden = view.merged = 0;
    if (!view.covers.empty() && order->size() + view.background >= 16) {
        if (!projection || projection[32] || !i[4].IsNumber() || !i[5].IsNumber()) return reject(1);
        const double width = num(i[4]), height = num(i[5]);
        if (!(width > 0 && height > 0 && std::isfinite(width) && std::isfinite(height))) return reject(1);
        SceneCoverage coverage{};
        if (!mixed) view.visible.resize(order->size());
        size_t index = view.background;
        size_t kept = 0;
        for (auto slot : *order) {
            if (slot >= scene.models.size()) return ordered ? reject(7, 2) : miss;
            auto it = view.covers.find(slot);
            const auto* cover = it == view.covers.end() ? nullptr : &it->second;
            if (!coverage.skip(cover, scene.models[slot].data(), projection, width, height, index++))
                view.visible[kept++] = slot;
        }
        view.visible.resize(kept);
        view.sources = coverage.sources;
        view.tests = coverage.tests;
        view.hidden = coverage.hidden;
        order = &view.visible;
    }
    double triangles = 0, trimmed = 0;
    uint32_t draws = 0;
    view.selected.clear();
    view.cuts.clear();
    view.cursor = 0;
    // Only missing packets require a lookup in the pre-coverage order.
    // The cursor advances monotonically even in a mixed transparent view.
    std::vector<uint32_t> gaps, ends;
    size_t source = 0;
    view.updates.clear();
    view.history.clear();
    view.runChanges.clear();
    for (size_t at = 0; at < order->size();) {
        const auto slot = (*order)[at];
        if (slot >= view.packets.size()) return ordered ? reject(7, 2) : miss;
        const auto& packet = view.packets[slot];
        const auto* members = packet.members.get();
        const bool broken = members && (members->size() > order->size() - at ||
            !std::equal(members->begin(), members->end(), order->begin() + at));
        if (packet.words.empty() || broken) {
            if (!ordered || !view.dynamic) {
                if (broken) return reject(3, slot);
                return miss;
            }
            // A visible non-head cannot be treated as an independent new
            // packet. The owning run must retire in the same installation.
            if (gaps.size() + 1 > order->size() / 2) {
                const auto head = view.memberHead.find(slot);
                return head == view.memberHead.end() ? reject(7, 1) : reject(3, head->second);
            }
            if (order == &scene.drawOrder) gaps.push_back(uint32_t(at));
            else {
                while (source < scene.drawOrder.size() && scene.drawOrder[source] != slot) ++source;
                if (source == scene.drawOrder.size()) return reject(7, 2);
                gaps.push_back(uint32_t(source++));
            }
            if (view.cuts.empty() || view.cuts.back() != view.selected.size()) {
                view.cuts.push_back(uint32_t(view.selected.size()));
                ends.push_back(0);
            }
            ends.back() = uint32_t(gaps.size());
            ++at;
            continue;
        }
        if (!view.packets[slot].valid()) return reject(2, ordered ? slot : 0);
        if (packet.members) {
            const auto& m = *packet.members;
            if (view.dynamic && packet.modelVersion != scene.revision) {
                bool moved = false;
                for (size_t j = 0; j < m.size(); ++j) {
                    if (scene.items[m[j]].modelVersion <= packet.modelVersion) continue;
                    moved = true;
                    if (patchRuns) {
                        view.runChanges.push_back(slot);
                        view.runChanges.push_back(uint32_t(j));
                    }
                }
                if (!moved) view.packets[slot].modelVersion = scene.revision;
                else if (!patchRuns) return reject(6, slot);
            }
            at += m.size();
            view.merged += uint32_t(m.size() - 1);
        } else {
            ++at;
            const auto* motion = packet.motion.get();
            if (motion && (packet.modelVersion != scene.items[slot].modelVersion || motion->settle ||
                (motion->velocity && motion->historyVersion != view.historyVersion))) {
                const auto& model = scene.models[slot];
                if (packet.modelVersion != scene.items[slot].modelVersion) {
                    const auto direction = winding(model);
                    if (!direction) return reject(5, slot);
                    if (motion->clockwise != (direction < 0)) return reject(4, slot);
                    // Instance support includes roundoff from the published model.
                    if (packet.edges) return reject(5, slot);
                }
                // Nested shadow/guide passes can overwrite scene.models
                // before draw. Copy only the sparse set requiring a patch.
                view.updates.push_back({slot, scene.items[slot].modelVersion, model});
                if (motion->velocity) view.history.push_back(slot);
            }
        }
        view.selected.push_back(slot);
        const auto& w = packet.words;
        uint32_t count = w[4];
        if (packet.edges) {
            if (!projection || slot >= scene.models.size()) return reject(1);
            packet.edges->select(projection, scene.models[slot].data());
            count = packet.edges->range[1];
            trimmed += w[4] - count;
        }
        if (count) ++draws;
        triangles += (w[3] / 3.0) * count;
    }
    view.selectedAt = g_releaseEpoch;
    view.triangles = triangles;
    view.trimmedInstances = trimmed;
    view.draws = draws;
    if (mixed || !view.runChanges.empty() || !gaps.empty()) {
        // No inherited setter may run while a view is borrowed. A declined
        // patch remains dirty until the caller actually records the view.
        auto result = Napi::Object::New(i.Env());
        auto put = [&](const char* key, const auto& slots) {
            result.DefineProperty(Napi::PropertyDescriptor::Value(key, copySlots(i.Env(), slots), napi_enumerable));
        };
        if (mixed) put("transparent", view.transparent);
        if (!gaps.empty()) {
            if (!++view.ticket) ++view.ticket;
            put("gaps", gaps);
            put("ends", ends);
            result.DefineProperty(Napi::PropertyDescriptor::Value("ticket", Napi::Number::New(i.Env(), view.ticket), napi_enumerable));
        }
        if (!view.runChanges.empty()) put("runs", view.runChanges);
        if (!view.history.empty()) put("history", view.history);
        view.runRevision = scene.revision;
        view.ready = true;
        return result;
    }
    view.ready = true;
    if (!view.history.empty()) return copySlots(i.Env(), view.history);
    return Napi::Boolean::New(i.Env(), true);
}

Napi::Value SceneViewStamp(const Napi::CallbackInfo& i) {
    const auto& scene = residentScene(i[0]);
    if (i.Length() == 1) {
        auto dst = Napi::Float64Array::New(i.Env(), scene.drawnAt.size());
        if (!scene.drawnAt.empty()) std::memcpy(dst.Data(), scene.drawnAt.data(), scene.drawnAt.size() * sizeof(double));
        return dst;
    }
    const auto slot = sceneViewIndex(i[1], true);
    return Napi::Number::New(i.Env(), slot < scene.drawnAt.size() ? scene.drawnAt[slot] : -1.0);
}

Napi::Value SceneViewDrop(const Napi::CallbackInfo& i) {
    auto& scene = residentScene(i[0]);
    const auto id = sceneViewIndex(i[1], true);
    if (id) scene.views.erase(id);
    else scene.views.clear();
    return i.Env().Undefined();
}
