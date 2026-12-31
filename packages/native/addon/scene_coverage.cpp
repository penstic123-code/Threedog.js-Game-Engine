// CPU equivalent of visibleOpaque.js and opaqueInputs.js for certified
// static draws. Positive W throughout a box makes its eight projected
// corners sufficient to bound all enclosed geometry.
#include "scene_coverage.h"
#include "scene_resident.h" // worldProduct, shared with instance selection
#include <algorithm>
#include <cmath>

namespace {
constexpr int N = 16;
using Grid = std::array<double, N*N>;
using Bounds = std::array<double, 6>;
struct Point { double x, y, z; };

int tile(double x) {
    return std::clamp(int(std::floor((x + 1) * N / 2)), 0, N - 1);
}

bool transform(const double* m, double x, double y, double z, Point& p) {
    const double w = m[3]*x + m[7]*y + m[11]*z + m[15];
    if (!(w > 0) || !std::isfinite(w)) return false;
    const double inv = 1 / w;
    p = {(m[0]*x + m[4]*y + m[8]*z + m[12])*inv,
         (m[1]*x + m[5]*y + m[9]*z + m[13])*inv,
         (m[2]*x + m[6]*y + m[10]*z + m[14])*inv};
    return p.z > 0 && p.z < 1 && std::abs(p.x) < 16 && std::abs(p.y) < 16;
}

double support(const double* m, int row, double x, double y, double z) {
    return std::abs(m[row])*x + std::abs(m[row+4])*y + std::abs(m[row+8])*z + std::abs(m[row+12]);
}

bool project(const Bounds& local, const double* model, const double* vp,
             double width, double height, double* clip, Bounds& box) {
    if (model[3] != 0 || model[7] != 0 || model[11] != 0 || model[15] != 1) return false;
    double extent[3];
    for (int k = 0; k < 3; ++k) {
        if (!(local[k] <= local[k+3])) return false;
        extent[k] = std::max({1.0, -local[k], local[k+3]});
        if (!(extent[k] < 1e10)) return false;
    }
    worldProduct(clip, vp, model);
    double w = clip[15];
    for (int k = 0; k < 3; ++k) {
        const double f = clip[4*k + 3];
        w += std::min(f*local[k], f*local[k+3]);
    }
    if (!(w > 0)) return false;
    box = {16, 16, 1, -16, -16, 0};
    for (int i = 0; i < 8; ++i) {
        Point p;
        if (!transform(clip, local[i & 1 ? 3 : 0], local[i & 2 ? 4 : 1], local[i & 4 ? 5 : 2], p)) return false;
        box[0] = std::min(box[0], p.x);
        box[1] = std::min(box[1], p.y);
        box[2] = std::min(box[2], p.z);
        box[3] = std::max(box[3], p.x);
        box[4] = std::max(box[4], p.y);
        box[5] = std::max(box[5], p.z);
    }
    if (box[3] < -1 || box[0] > 1 || box[4] < -1 || box[1] > 1) return false;

    // Preserve the pre-cancellation magnitudes of both matrix products.
    // Reject if the float32 error can consume half a pixel or cross either
    // depth plane. The two participants share a two-pixel raster inset.
    double bound[3], round[4];
    for (int k = 0; k < 3; ++k) {
        bound[k] = support(model, k, extent[0], extent[1], extent[2]);
        if (!(bound[k] < 1e10)) return false;
    }
    for (int k = 0; k < 4; ++k)
        round[k] = (32 * 0x1p-23) * support(vp + 16, k, bound[0], bound[1], bound[2]);
    const double dw = round[3], lower = w - dw;
    return lower > 1e-6 && round[2] + box[5]*dw < lower*std::min({4e-6, box[2], 1 - box[5]}) &&
        round[0] + std::max(-box[0], box[3])*dw < lower / width &&
        round[1] + std::max(-box[1], box[4])*dw < lower / height;
}

// The minimum signed distance over a rectangle is at its support corner.
// This tests the entire expanded tile against all four oriented edges.
bool covers(const Point* corners, double x, double y, double halfX, double halfY) {
    for (int i = 0; i < 4; ++i) {
        const auto& a = corners[i];
        const auto& b = corners[(i+1)&3];
        const double dx = b.x - a.x, dy = b.y - a.y;
        if (!(dx*(y - a.y) - dy*(x - a.x) > std::abs(dx)*halfY + std::abs(dy)*halfX)) return false;
    }
    return true;
}

bool stamp(Grid& grid, const SceneCover& wall, const double* clip, double halfX, double halfY) {
    bool written = false;
    for (size_t j = 0; j < wall.faces.size(); j += 12) {
        Point corners[4];
        double left = 1, bottom = 1, right = -1, top = -1, depth = 1;
        bool valid = true;
        for (int i = 0; i < 4; ++i) {
            const auto* v = wall.faces.data() + j + 3*i;
            auto& p = corners[i];
            for (int k = 0; k < 3; ++k)
                if (!(v[k] >= wall.bounds[k] && v[k] <= wall.bounds[k+3])) valid = false;
            if (!valid || !transform(clip, v[0], v[1], v[2], p)) { valid = false; break; }
            left = std::min(left, p.x);
            bottom = std::min(bottom, p.y);
            right = std::max(right, p.x);
            top = std::max(top, p.y);
            depth = std::min(depth, p.z);
        }
        if (!valid || !(right - left > 2.0/N && top - bottom > 2.0/N)) continue;
        for (int i = 0; i < 4; ++i) {
            const auto& p = corners[i];
            const auto& q = corners[(i+1)&3];
            const auto& s = corners[(i+2)&3];
            if (!((q.x-p.x)*(s.y-p.y) > (q.y-p.y)*(s.x-p.x))) { valid = false; break; }
        }
        if (!valid) continue;
        for (int y = tile(bottom); y <= tile(top); ++y) for (int x = tile(left); x <= tile(right); ++x) {
            auto& d = grid[y*N + x];
            if (depth > d && covers(corners, (2*x+1.0)/N - 1, (2*y+1.0)/N - 1, halfX, halfY)) {
                d = depth;
                written = true;
            }
        }
    }
    return written;
}

bool occluded(const Grid& grid, const Bounds& box) {
    const double depth = box[5] + 4e-5;
    for (int y = tile(box[1]); y <= tile(box[4]); ++y) for (int x = tile(box[0]); x <= tile(box[3]); ++x)
        if (!(grid[y*N + x] > depth)) return false;
    return true;
}
} // namespace

bool SceneCoverage::skip(const SceneCover* cover, const double* model, const double* projection,
                         double width, double height, std::size_t index) {
    if (stopped) return false;
    Bounds box;
    double clip[16];
    if (cover && model && projection && projection[32] == 0 && width > 0 && height > 0 &&
        cover->faces.size() <= 12*12 && cover->faces.size() % 12 == 0 &&
        project(cover->bounds, model, projection, width, height, clip, box)) {
        if (sources) {
            ++tests;
            if (occluded(grid, box)) {
                ++hidden;
                return true;
            }
        }
        if (walls < 8 && (cover->wall || !cover->faces.empty()) &&
            box[3] - box[0] > .25 && box[4] - box[1] > .25) {
            if (!walls) grid.fill(0);
            ++walls;
            if (stamp(grid, *cover, clip, 1.0/N + 4/width, 1.0/N + 4/height)) ++sources;
        }
    }
    stopped = (!sources && index >= 15) || (!hidden && index >= 63);
    return false;
}
