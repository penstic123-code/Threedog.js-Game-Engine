#pragma once
#include <cstdint>
#include <cstring>
#include <vector>

struct UniformEntry {
    std::vector<uint8_t> data;
    uint64_t version = 1;
    uint64_t lastFrameId = 0;
    uint64_t lastVersion = 0;
    uint64_t uploadToken = 0;
    uint32_t lastHeapIdx = 0;

    // Both writers validate the range first. Compare the CPU shadow only, never the upload heap.
    void write(size_t offset, const void* src, size_t bytes) {
        if (!bytes || std::memcmp(data.data() + offset, src, bytes) == 0) return;
        std::memcpy(data.data() + offset, src, bytes);
        ++version;
    }
};

struct UniformStats {
    uint64_t uploadBytes = 0;
    uint64_t reuseBytes = 0;
    uint64_t descriptorReuses = 0;
    uint64_t residentHits = 0;
    uint64_t residentBytes = 0;
    uint64_t promotedBytes = 0;
};
extern UniformStats g_uniformStats, g_uniformFrameStart;

// One record per used dynamic descriptor in this frame slot. After the fence, a
// matching allocation still addresses the same CBV. Earlier allocations cannot
// overlap it because the ring grows monotonically and replacement clears all records.
class UniformRing {
    struct Stamp {
        size_t offset = 0, bytes = 0;
        uint64_t token = 0;
    };
    std::vector<Stamp> slots;
public:
    void replaceBuffer() { slots.clear(); }
    void reclaim(size_t used) {
        // An args write can extend past the last CBV. Discard the unused suffix.
        // A second reclaim without intervening allocations leaves the ring intact.
        if (used && used < slots.size()) slots.resize(used);
    }
    void args(size_t slot) {
        if (slot < slots.size()) slots[slot] = {};
    }
    template<class Copy, class Write>
    void upload(size_t slot, size_t offset, size_t bytes, uint64_t token,
                UniformStats& stats, Copy copy, Write write) {
        if (slot >= slots.size()) slots.resize(slot + 1);
        auto& old = slots[slot];
        const bool sameRange = old.offset == offset && old.bytes == bytes;
        if (sameRange && old.token == token) {
            stats.reuseBytes += bytes;
        } else {
            old = {}; // a failed descriptor write must not validate the overwritten bytes
            copy();
            stats.uploadBytes += bytes;
            if (!sameRange) write();
            old = { offset, bytes, token };
        }
        if (sameRange) ++stats.descriptorReuses;
    }
};
