// Frustum culling inside a dense, static triangle list. Keep the original
// vertices, indices, primitive order and base instances. Only the ranges of
// ordinary Draw[Indexed]Instanced calls change. No GPU buffer is created.
#include "common.h"
#include "scene_planes.h"
#include <algorithm>
#include <cmath>
#include <limits>

#pragma float_control(precise, on)
#pragma fp_contract(off)

namespace {
constexpr uint32_t kEntries = 256 * 3, kCopies = 32, kDraws = 4, kBudget = 8192;
constexpr uint32_t kPrice = 65536 * 3;
struct Box {
    double* p;
    void add(const double* point, bool first) {
        for (int d = 0; d < 3; ++d) {
            if (first || point[d] < p[d]) p[d] = point[d];
            if (first || point[d] > p[d+3]) p[d+3] = point[d];
        }
    }
};

// Bounds for a fixed number of consecutive triangles. Box zero encloses
// the entire draw. Read actual indexed vertices, never the unused tail of a
// position attribute. Reject invalid indices before dereferencing them.
template<typename T>
bool buildBoxes(double* boxes, uint32_t entries, const float* pos, size_t points, const T* index) {
    Box all{boxes};
    for (uint32_t base = 0; base < entries; base += kEntries) {
        Box b{boxes + 6 * (1 + base / kEntries)};
        const uint32_t end = std::min(entries, base + kEntries);
        for (uint32_t j = base; j < end; ++j) {
            const size_t v = index ? index[j] : j;
            if (v >= points) return false;
            const float* a = pos + v * 3;
            if (!std::isfinite(a[0]) || !std::isfinite(a[1]) || !std::isfinite(a[2])) return false;
            const double point[3] = {a[0], a[1], a[2]};
            b.add(point, j == base);
        }
        all.add(b.p, base == 0);
        all.add(b.p+3, false);
    }
    return true;
}

struct Visible {
    uint32_t id, begin, end, gap, length;
};

// A mesh can be partly visible even if its origin is outside the frustum.
// Pull clipping planes back through the instance transform (works for
// mirrored and sheared instances). Never reject a non-affine instance.
Visible selectBlocks(const double* boxes, const double (&planes)[6][4],
                     const float* m, uint32_t id, uint32_t entries) {
    const Visible full{id, 0, entries, 0, 0};
    const Visible empty{id, 0, 0, 0, 0};
    double local[6][4];
    if (m) {
        if (m[3] || m[7] || m[11] || m[15] != 1) return full;
        for (int h = 0; h < 6; ++h) {
            const auto* p = planes[h];
            for (int j = 0; j < 4; ++j) {
                const auto* col = m + 4*j;
                local[h][j] = p[0]*col[0] + p[1]*col[1] + p[2]*col[2] + p[3]*col[3];
                if (!std::isfinite(local[h][j])) return full;
            }
        }
    }
    const auto& clip = m ? local : planes;
    const int where = blockLocation(boxes, clip);
    if (where < 0) return empty;
    if (where > 0) return full;
    const uint32_t n = (entries + kEntries - 1) / kEntries;
    auto outside = [&](uint32_t j) { return blockLocation(boxes + (j+1)*6, clip) < 0; };
    uint32_t first = 0, last = n - 1;
    while (first < n && outside(first)) ++first;
    if (first == n) return empty;
    while (last > first && outside(last)) --last;
    Visible result{id, first*kEntries, std::min(entries, (last+1)*kEntries), 0, 0};

    // The endpoints are visible. Any interior gap worth a draw must
    // contain more than 256 consecutive *whole* blocks. A visible probe
    // rules out all earlier gaps up to that length, even when all the
    // intervening blocks were off screen. Only expand a rejected probe.
    // Each step consumes everything through the next visible block.
    uint32_t known = first;
    while (known < last) {
        const uint32_t beat = std::max(kPrice, result.length) / kEntries;
        if (last - known <= beat + 1) break;
        const uint32_t probe = known + beat + 1;
        if (!outside(probe)) {
            known = probe;
            continue;
        }
        uint32_t lo = probe, hi = probe+1;
        while (lo > known+1 && outside(lo-1)) --lo;
        while (hi < last && outside(hi)) ++hi;
        if (hi - lo > beat) {
            result.gap = lo*kEntries;
            result.length = (hi-lo)*kEntries;
        }
        known = hi;
    }
    return result;
}

// Minimum cost for the first n visible instances with k draws. Each draw
// uses the union of the group's source windows. It may include a cheap
// hidden gap, but it can never exclude a visible primitive. Charge each
// extra submission the cost of 65,536 triangles. At most 32 instances.
struct Plan {
    uint32_t cost, from, begin, end;
    bool split;
};
static void emit(uint32_t* out, uint32_t first, uint32_t copies, uint32_t begin, uint32_t end) {
    out[0] = first; out[1] = copies; out[2] = begin; out[3] = end - begin;
}
static uint32_t partition(const Visible* v, uint32_t n, uint32_t* out) {
    if (!n) { emit(out, 0, 0, 0, 0); return 1; }
    // Most views keep a single contiguous group, often the full window.
    // No partition can beat one draw when each copy needs the same range.
    bool same = true;
    for (uint32_t i = 0; i < n; ++i) {
        if (v[i].id != v[0].id+i || v[i].begin != v[0].begin ||
            v[i].end != v[0].end || v[i].length > kPrice) { same = false; break; }
    }
    if (same) { emit(out, v[0].id, n, v[0].begin, v[0].end); return 1; }
    constexpr uint32_t inf = UINT32_MAX;
    Plan plan[kDraws+1][kCopies+1];
    plan[0][0].cost = 0;
    for (uint32_t j = 1; j <= n; j++) plan[0][j].cost = inf;
    uint32_t best = 1;
    for (uint32_t k = 1; k <= kDraws; k++) {
        plan[k][0].cost = inf;
        for (uint32_t j = 1; j <= n; j++) {
            auto& p = plan[k][j];
            const auto& last = v[j-1];
            uint32_t lo = last.begin, hi = last.end;
            p.cost = inf;
            for (uint32_t h = j; h > 0; --h) {
                const auto& first = v[h-1];
                lo = std::min(lo, first.begin);
                hi = std::max(hi, first.end);
                const uint32_t prefix = plan[k-1][h-1].cost;
                if (prefix == inf) continue;
                const uint32_t cost = prefix + kPrice + (hi-lo) * (last.id - first.id + 1);
                if (cost < p.cost) p = {cost, h-1, lo, hi, false};
            }
            if (k >= 2 && last.length > kPrice && plan[k-2][j-1].cost != inf) {
                const uint32_t cost = plan[k-2][j-1].cost + 2*kPrice + last.end - last.begin - last.length;
                if (cost < p.cost) p = {cost, j-1, last.begin, last.end, true};
            }
        }
        if (plan[k][n].cost < plan[best][n].cost) best = k;
    }
    for (uint32_t k = best, j = n; k;) {
        const auto& p = plan[k][j];
        const auto& a = v[p.from];
        if (p.split) {
            emit(out + (k-2)*4, a.id, 1, p.begin, a.gap);
            emit(out + (k-1)*4, a.id, 1, a.gap + a.length, p.end);
            k -= 2;
        } else {
            emit(out + (k-1)*4, a.id, v[j-1].id - a.id + 1, p.begin, p.end);
            --k;
        }
        j = p.from;
    }
    return best;
}
} // namespace

// surfaceRanges(boxes, clip, matrices | null, copies, entries, result,
//               [positions, indices | null]) -> number of 4-word records.
// Supplying positions rebuilds the cache. The fast call requires no JS
// vertex work. The caller owns the bounds, keyed by attributes and version.
Napi::Value SurfaceRanges(const Napi::CallbackInfo& i) {
    if (i.Length() != 6 && i.Length() != 8) fail("surfaceRanges invalid arguments");
    const uint32_t copies = u32(i[3], "surfaceRanges copies");
    const uint32_t entries = u32(i[4], "surfaceRanges entries");
    if (!copies || copies > kCopies || !entries || entries % 3 || entries > kEntries*kBudget ||
        ((entries+kEntries-1)/kEntries)*copies > kBudget) fail("surfaceRanges invalid workload");
    const uint32_t parts = (entries+kEntries-1)/kEntries;
    auto boxes = typed<double>(i[0], "surfaceRanges boxes");
    auto clip = typed<double>(i[1], "surfaceRanges clip");
    auto out = typed<uint32_t>(i[5], "surfaceRanges result");
    if (boxes.ElementLength() < (parts+1)*6 || clip.ElementLength() < 21 || out.ElementLength() < kDraws*4)
        fail("surfaceRanges arrays too short");
    const auto b = boxes.ArrayBuffer(), o = out.ArrayBuffer();
    auto protect = [&](const Napi::Value& buffer) {
        if (buffer.StrictEquals(b) || buffer.StrictEquals(o)) fail("surfaceRanges overlapping arrays");
    };
    if (b.StrictEquals(o)) fail("surfaceRanges overlapping outputs");
    protect(clip.ArrayBuffer());
    const float* matrices = nullptr;
    if (i[2].IsNull()) {
        if (copies != 1) fail("surfaceRanges requires instance matrices");
    } else {
        auto a = typed<float>(i[2], "surfaceRanges matrices");
        if (a.ElementLength() < size_t(copies)*16) fail("surfaceRanges matrices too short");
        protect(a.ArrayBuffer());
        matrices = a.Data();
    }
    if (i.Length() == 8) {
        auto pos = typed<float>(i[6], "surfaceRanges positions");
        if (!pos.ElementLength() || pos.ElementLength() % 3) fail("surfaceRanges invalid positions");
        protect(pos.ArrayBuffer());
        const size_t points = pos.ElementLength()/3;
        bool ok = false;
        if (i[7].IsNull()) {
            if (entries > points) fail("surfaceRanges positions too short");
            ok = buildBoxes<uint32_t>(boxes.Data(), entries, pos.Data(), points, nullptr);
        } else {
            if (!i[7].IsTypedArray()) fail("surfaceRanges expected indices");
            auto ix = i[7].As<Napi::TypedArray>();
            if (ix.ElementLength() < entries) fail("surfaceRanges indices too short");
            protect(ix.ArrayBuffer());
            if (ix.TypedArrayType() == napi_uint16_array)
                ok = buildBoxes(boxes.Data(), entries, pos.Data(), points, i[7].As<Napi::Uint16Array>().Data());
            else if (ix.TypedArrayType() == napi_uint32_array)
                ok = buildBoxes(boxes.Data(), entries, pos.Data(), points, i[7].As<Napi::Uint32Array>().Data());
            else fail("surfaceRanges invalid indices");
        }
        if (!ok) return Napi::Number::New(i.Env(), 0);
    }
    double planes[6][4];
    scenePlanes(clip.Data(), planes);
    Visible visible[kCopies];
    uint32_t used = 0;
    for (uint32_t k = 0; k < copies; ++k) {
        const auto v = selectBlocks(boxes.Data(), planes, matrices ? matrices + k*16 : nullptr, k, entries);
        if (v.end) visible[used++] = v;
    }
    return Napi::Number::New(i.Env(), partition(visible, used, out.Data()));
}
