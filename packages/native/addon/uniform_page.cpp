// GPU-local constants learned from the existing draw stream. This is a
// bounded cache, not another lifetime or binding owner. An immutable CBV
// always points at the same byte range. Replacing *contents* happens via
// the graphics queue, after every earlier draw using that range.
#include "common.h"
#include <array>
#include <cstring>

using namespace nvrhi;

namespace {
constexpr uint32_t bytes = 256;
constexpr uint32_t maxCopies = 128; // bound a submission's staging work to 32 KiB
struct Slot {
    uint64_t token = 0, used = 0;
    uint32_t owner = 0;
    bool bound = false, queued = false;
};
struct Request {
    uint32_t id;
    uint64_t token;
};
struct Copy {
    Request request;
    std::array<uint8_t, bytes> data;
};
BufferHandle page;
std::array<Slot, kUniformPageSlots> slots;
std::vector<Request> pending;
bool unavailable = false;

bool ensurePage() {
    if (page) return true;
    BufferDesc d;
    d.byteSize = size_t(bytes) * kUniformPageSlots;
    d.isConstantBuffer = true;
    d.initialState = ResourceStates::ConstantBuffer;
    d.keepInitialState = true;
    d.debugName = "resident draw constants";
    page = g_nv->createBuffer(d); // default GPU heap, never CPU-mapped
    unavailable = !page;
    return !unavailable;
}
}

uint32_t resolveDrawUniform(uint32_t id, UniformEntry& u, bool& pageDeclared) {
    // The token was assigned only after a real allocation on the ring.
    // A stale version, recreated handle, or larger group uses the ring.
    if (!unavailable && u.data.size() == bytes && u.uploadToken && u.version == u.lastVersion) {
        const uint32_t index = id % kUniformPageSlots;
        auto& s = slots[index];
        if (s.owner == id && s.token == u.uploadToken) {
            if (!pageDeclared) {
                rgUseBuf(0, page, ResourceStates::ConstantBuffer);
                pageDeclared = true;
            }
            s.used = g_frameId;
            ++g_uniformStats.residentHits;
            g_uniformStats.residentBytes += bytes;
            return g_resTable->getFirstDescriptorIndexInHeap() + kUniformPageBase + index;
        }
        // Never evict a different active binding to resolve a collision.
        if (u.lastFrameId != g_frameId && pending.size() < maxCopies && !s.queued &&
            (!s.owner || s.owner == id || g_frameId > s.used + 16)) {
            pending.push_back({ id, u.uploadToken });
            s.queued = true;
        }
    }
    return uploadUniform(u);
}

void recordUniformPage() {
    if (pending.empty()) return;
    std::vector<Copy> copies;
    copies.reserve(pending.size());
    for (const auto& q : pending) {
        const uint32_t index = q.id % kUniformPageSlots;
        auto& slot = slots[index];
        slot.queued = false;
        const auto it = g_uniforms.find(q.id);
        if (it == g_uniforms.end()) continue;
        const auto& u = it->second;
        // The material can change again between two draws, before submit().
        if (u.uploadToken != q.token || u.version != u.lastVersion ||
            (slot.owner && slot.owner != q.id && g_frameId <= slot.used + 16)) continue;
        if (unavailable || !ensurePage()) continue;
        if (!slot.bound) {
            slot.bound = g_nv->writeDescriptorTable(g_resTable, BindingSetItem::ConstantBuffer(
                kUniformPageBase + index, page, BufferRange(size_t(index) * bytes, bytes)));
            if (!slot.bound) continue;
        }
        auto& copy = copies.emplace_back();
        copy.request = q;
        std::memcpy(copy.data.data(), u.data.data(), bytes);
    }
    pending.clear();
    if (copies.empty()) return;
    const size_t total = copies.size() * bytes;
    RgScope upload;
    rgUseBuf(0, page, ResourceStates::CopyDest);
    rgFn([batch = std::move(copies)] {
        for (const auto& copy : batch) {
            const auto& q = copy.request;
            const uint32_t index = q.id % kUniformPageSlots;
            auto& target = slots[index];
            target.token = 0;
            g_cl->writeBuffer(page, copy.data.data(), bytes, size_t(index) * bytes);
            // Publish only on replay. A discarded graph never advertises a hit.
            target.owner = q.id;
            target.token = q.token;
            target.used = g_frameId;
            g_uniformStats.promotedBytes += bytes;
        }
    }, total);
}

void resetUniformPage() {
    page = nullptr;
    pending.clear();
    slots.fill({});
    unavailable = false;
}
