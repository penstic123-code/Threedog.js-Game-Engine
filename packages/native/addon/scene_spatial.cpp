// Broad phase for the existing resident projection. Leaves are partitioned
// by the longest centroid axis. Keep no second copy of transforms or ordered
// drawables. The exact sphere and layer tests in scene_cull.cpp are final.
#include "scene_resident.h"
#include <algorithm>
#include <cmath>
#include <limits>

#pragma float_control(precise, on)
#pragma fp_contract(off)
namespace {
constexpr uint32_t leaf = 32;

bool indexable(const SceneItem& item) {
    const auto& b = item.bounds;
    return (item.info[0] & FLAG_CULLED) && b.negativeRadius <= 0 && std::isfinite(b.negativeRadius)
        && std::isfinite(b.center[0]) && std::isfinite(b.center[1]) && std::isfinite(b.center[2]);
}

void fit(const ResidentScene& scene, SpatialCell& c) {
    const auto& slots = scene.spatial.slots;
    c.valid = true;
    c.dirty = false;
    c.radius = 0;
    c.mask = 0; c.common = -1; c.nonCasters = c.active = 0;
    for (int a = 0; a < 3; ++a) {
        c.lo[a] = std::numeric_limits<double>::max();
        c.hi[a] = -c.lo[a];
    }
    for (uint32_t j = c.begin; j < c.end; ++j) {
        if (slots[j].dense == UINT32_MAX) continue;
        const auto& item = scene.items[slots[j].slot];
        ++c.active;
        if (!indexable(item)) { c.valid = false; return; }
        const auto& b = item.bounds;
        for (int a = 0; a < 3; ++a) {
            c.lo[a] = std::min(c.lo[a], b.center[a]);
            c.hi[a] = std::max(c.hi[a], b.center[a]);
        }
        c.radius = std::min(c.radius, b.negativeRadius);
        c.mask |= item.info[1];
        c.common &= item.info[1];
        if (item.info[0] & FLAG_NONCASTER) ++c.nonCasters;
    }
}

void partition(ResidentScene& scene, uint32_t begin, uint32_t end) {
    auto& index = scene.spatial;
    SpatialCell c{};
    c.begin = begin; c.end = end;
    fit(scene, c);
    if (end - begin <= leaf) {
        for (uint32_t j = begin; j < end; ++j) index.owner[index.slots[j].slot] = uint32_t(index.cells.size());
        index.cells.push_back(c);
        return;
    }
    int axis = 0;
    for (int a = 1; a < 3; ++a)
        if (c.hi[a] - c.lo[a] > c.hi[axis] - c.lo[axis]) axis = a;
    const uint32_t mid = begin + (end-begin)/2;
    auto start = index.slots.begin();
    if (c.lo[axis] < c.hi[axis]) {
        std::nth_element(start + begin, start + mid, start + end, [&](auto a, auto b) {
            return scene.items[a.slot].bounds.center[axis] < scene.items[b.slot].bounds.center[axis];
        });
    }
    partition(scene, begin, mid);
    partition(scene, mid, end);
}

// Same arithmetic order as the per-sphere predicate. An upper bound for
// the signed distance of every center must fail against the most negative
// radius. NaN/invalid bounds never reject. No normalized plane assumption.
bool outside(const SpatialCell& c, const double* planes) {
    for (int j = 0; j < 6; ++j) {
        const auto* p = planes + j*4;
        const double x = p[0] < 0 ? c.lo[0] : c.hi[0];
        const double y = p[1] < 0 ? c.lo[1] : c.hi[1];
        const double z = p[2] < 0 ? c.lo[2] : c.hi[2];
        if (p[0]*x + p[1]*y + p[2]*z + p[3] < c.radius) return true;
    }
    return false;
}
} // namespace

void syncSpatial(ResidentScene& scene, uint32_t changed) {
    auto& index = scene.spatial;
    const auto& tree = scene.raster;
    const size_t n = tree.draws.size();
    // Even a minority of moving objects can touch most 32-item leaves.
    bool reset = index.topology != tree.topology || changed > n/8;
    if (!reset && tree.version != scene.projectedVersion) {
        size_t active = 0;
        for (auto& member : index.slots) {
            const auto d = scene.items[member.slot].dense;
            const bool live = d < n && tree.draws[d] == member.slot;
            if (live != (member.dense != UINT32_MAX)) index.dirty(member.slot);
            member.dense = live ? d : UINT32_MAX;
            if (live) ++active;
        }
        // Unindexed arrivals are always tested individually. Don't keep a
        // mostly empty partition alive after a wholesale visibility change.
        reset = active * 2 < index.slots.size();
    }
    if (!reset) return;
    // A single frame can project the same changing scene into many views.
    // After churn require a longer useful run, even with no further sync.
    index.required = index.topology ? 32 : 2;
    index.topology = tree.topology;
    index.useful = 0;
    index.slots.clear(); index.owner.clear(); index.cells.clear(); index.mask.clear();
}

bool spatialMask(ResidentScene& scene, const double* planes, int32_t layers, bool casters, uint32_t& skipped, double* counters) {
    std::fill_n(counters, 4, 0.);
    auto& index = scene.spatial;
    const uint32_t n = uint32_t(scene.raster.draws.size());
    if (index.useful < index.required || !n) return false;
    if (index.cells.empty()) {
        index.slots.clear();
        for (uint32_t k : scene.raster.draws) {
            const auto& item = scene.items[k];
            if (indexable(item)) index.slots.push_back({ k, item.dense });
        }
        if (index.slots.size() < leaf*2) { index.slots.clear(); index.useful = 0; return false; }
        index.owner.assign(scene.items.size(), UINT32_MAX);
        partition(scene, 0, uint32_t(index.slots.size()));
        counters[2] = 1;
    }
    auto& mask = index.mask;
    counters[0] = double(index.cells.size());
    for (auto& c : index.cells) {
        if (c.dirty) { fit(scene, c); ++counters[3]; }
        if (!c.valid || !c.active) continue;
        if (c.mask & layers) {
            if (!outside(c, planes)) continue;
            // Non-casters are counted after the layer test, before the
            // frustum. A mixed layer cell still needs individual counts.
            if (casters && c.nonCasters) {
                if (!(c.common & layers)) continue;
                skipped += c.nonCasters;
            }
        }
        if (!counters[1]) {
            mask.assign((n + 63)/64, UINT64_MAX);
            if (n % 64) mask.back() = (uint64_t(1) << (n % 64)) - 1;
        }
        for (uint32_t j = c.begin; j < c.end; ++j) {
            const uint32_t slot = index.slots[j].dense;
            if (slot == UINT32_MAX) continue;
            mask[slot / 64] &= ~(uint64_t(1) << (slot % 64));
        }
        counters[1] += c.active;
    }
    return counters[1] != 0;
}
