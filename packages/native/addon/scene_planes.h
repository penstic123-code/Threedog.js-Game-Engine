#pragma once
#include <cmath>
#include <cstdint>

inline constexpr uint32_t SceneInstanceBlock=32, SceneFineBudget=1024;

inline constexpr uint32_t kMaxSpans=4;
struct VisibleSpans {
    struct Gap { uint32_t start, length; };
    Gap gaps[kMaxSpans-1] = {};
    uint32_t first = UINT32_MAX, end = 0, used = 0;
    void accept(uint32_t start, uint32_t after, uint32_t minGap) {
        if (first == UINT32_MAX) first = start;
        else if (start > end && start - end >= minGap) {
            // Keep only the largest gaps, in draw order. Missing a small
            // gap costs triangles, never a visible instance or an extra sort.
            const Gap gap{end, start-end};
            if (used < kMaxSpans-1) gaps[used++] = gap;
            else {
                uint32_t least = 0;
                for (uint32_t j = 1; j < used; ++j) if (gaps[j].length < gaps[least].length) least = j;
                if (gap.length > gaps[least].length) {
                    for (uint32_t j = least; j + 1 < used; ++j) gaps[j] = gaps[j+1];
                    gaps[used-1] = gap;
                }
            }
        }
        end = after;
    }
    uint32_t emit(uint32_t* out) const {
        uint32_t start = end ? first : 0;
        for (uint32_t j = 0; j < used; ++j) {
            *out++ = start; *out++ = gaps[j].start - start;
            start = gaps[j].start + gaps[j].length;
        }
        *out++ = start; *out = end - start;
        return used + 1;
    }
};

// Local clip half-spaces shared by the instance and triangle range paths.
// A degenerate plane (e.g. an infinite far plane) cannot reject anything.
inline void scenePlanes(const double* clip, double (&planes)[6][4]) {
    // WebGL uses w+z for its near plane. WebGPU and reversed depth use z.
    // Swapping near and far does not affect the outside predicate.
    for (int k = 0; k < 6; ++k) {
        auto* p = planes[k];
        for (int j = 0; j < 4; ++j) {
            const auto* v = clip + 4*j;
            if (k == 5 && !clip[20]) p[j] = v[2];
            else if (k == 0 || k == 3 || k == 4) p[j] = v[3] - v[k/2];
            else p[j] = v[3] + v[k/2];
        }
        const double scale = 1.0 / std::sqrt(p[0]*p[0] + p[1]*p[1] + p[2]*p[2]);
        if (!std::isfinite(scale)) { p[0] = p[1] = p[2] = p[3] = 0; continue; }
        for (int j = 0; j < 4; ++j) p[j] *= scale;
    }
}

// -1 outside, 0 intersects or unknown, 1 wholly inside. Keep a margin
// for cancellation in single-precision GPU transforms near the clip edge.
inline int blockLocation(const double* box, const double (&planes)[6][4]) {
    if (!std::isfinite(box[0])) return 0;
    int inside = 1;
    for (const auto& p : planes) {
        double lo = p[3], hi = p[3], magnitude = 1.0 + std::abs(p[3]);
        for (int j = 0; j < 3; j++) {
            lo += p[j] * box[p[j] < 0 ? j+3 : j];
            const double term = p[j] * box[p[j] < 0 ? j : j+3];
            hi += term;
            magnitude += std::abs(term);
        }
        if (hi < -1e-5*magnitude) return -1;
        if (!(lo >= 0)) inside = 0;
    }
    return inside;
}
