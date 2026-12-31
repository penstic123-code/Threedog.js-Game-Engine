// sceneCull：一次 render 的视锥剔除、z 与排序，给 src/scene/NativeDrawingPipeline.js 用。
// 常驻场景和原数组入口共用遍历、矩阵、投影和排序。普通相机只提供视图参数，动态边界在同步时更新。
// 结果必须与 three 的 StandardDrawingPipeline.project 逐位相同：剔除判定照搬 Frustum.intersectsObject / intersectsSprite（Sphere.applyMatrix4 →
// Vector3.applyMatrix4 带 w 除法、半径乘 getMaxScaleOnAxis、Plane.distanceToPoint），z 照搬 Vector4.applyMatrix4 两次，运算顺序与 three 的源码一致；
// 关掉浮点收缩，保持排序键与 Three 一致。标准不透明列表可直接使用此顺序。
#include "common.h"
#include "scene_resident.h"
#include "scene_planes.h"
#include <algorithm>
#include <bit>
#include <cmath>
#include <cstring>
#include <vector>

#pragma float_control(precise, on)
#pragma fp_contract(off)

namespace {

// gather.js 的布局，两边一起改
constexpr int MAT = 16;          // matrixWorld.elements
constexpr int SPH = 8;           // 剔除球心 xyz、半径，z 用的几何体球心 xyz，空一格
constexpr int INFO = 4;          // flags、layers.mask、最近 Group 记录下标（-1 没有）、object.id
constexpr int GRP = 3;           // Group 记录：layers.mask、父记录下标、renderOrder
constexpr int CAM = 42;          // _projScreenMatrix 16、6 个平面 (nx, ny, nz, constant) 24、camera.layers.mask、reversedDepth

// three 的 Math.max(a, b, c)：有 NaN 就是 NaN
inline double jsMax3(double a, double b, double c) {
    if (std::isnan(a) || std::isnan(b) || std::isnan(c)) return NAN;
    double m = a;
    if (b > m) m = b;
    if (c > m) m = c;
    return m;
}

struct Key { double go, ro, z; int32_t id, idx; };

// 排序键的全序：NaN 视为彼此相等并排在最后，否则 std::sort 的比较不是严格弱序（three 自己的比较遇到 NaN 怎么排由它决定，它随后还会再排一次）
inline bool same(double a, double b) { return a == b || (std::isnan(a) && std::isnan(b)); }
inline bool less(double a, double b) { return a < b || (std::isnan(b) && !std::isnan(a)); }

}  // namespace

const int32_t* checkTree(const Napi::Int32Array& links, uint32_t n) {
    if (!n || n > INT32_MAX || links.ElementLength() < size_t(n) * 3) fail("sceneWalk invalid links");
    const int32_t* tree = links.Data();
    // Disjoint, ascending child ranges prove that the input is one tree,
    // so corrupt descriptors cannot cause cycles or exponential expansion.
    uint32_t next = 1;
    for (uint32_t k = 0; k < n; ++k) {
        const int32_t* entry = tree + size_t(k) * 3;
        const uint32_t count = uint32_t(entry[1]);
        if (next <= k || uint32_t(entry[0]) != next || count > n - next || uint32_t(entry[2]) > 6)
            fail("sceneWalk invalid child range or role");
        next += count;
    }
    return tree;
}

// A scene's slots are registered breadth first (first child, child count,
// role). Emit Three's depth-first order, including lights and the roots of
// custom subtrees. No JS callback / N-API lookup inside the walk. Groups
// are numbered in visit order, before their descendants, for every view.
Napi::Value SceneWalk(const Napi::CallbackInfo& i) {
    if (i[0].IsObject()) return ResidentWalk(i);
    const uint32_t n = u32(i[0], "sceneWalk count");
    const auto links = typed<int32_t>(i[1], "sceneWalk links");
    auto order = typed<int32_t>(i[2], "sceneWalk order");
    const int32_t* tree = checkTree(links, n);
    if (order.ElementLength() < size_t(n) * 2 || links.ArrayBuffer().StrictEquals(order.ArrayBuffer())) fail("sceneWalk invalid arrays");
    return Napi::Number::New(i.Env(), walkHierarchy(tree, order.Data()));
}

uint32_t walkHierarchy(const int32_t* tree, int32_t* out) {
    struct Range { uint32_t next, end; int32_t group; };
    static thread_local std::vector<Range> stack;
    stack.clear();
    stack.push_back({0, 1, -1});
    uint32_t visited = 0;
    int32_t groupCount = 0;
    while (!stack.empty()) {
        auto& parent = stack.back();
        if (parent.next == parent.end) { stack.pop_back(); continue; }
        const uint32_t slot = parent.next++;
        const int32_t* entry = tree + size_t(slot) * 3;
        const int32_t role = entry[2];
        if (role == 0) continue;  // invisible or held by an HLOD proxy
        *out++ = int32_t(slot);
        *out++ = parent.group;
        ++visited;
        if (role == 1) continue;  // custom subtree processed by Three
        const int32_t group = role == 2 ? groupCount++ : parent.group;
        if (entry[1]) stack.push_back({uint32_t(entry[0]), uint32_t(entry[0] + entry[1]), group});
    }
    return visited;
}

// Same operations and order as Matrix4.compose, Object3D.updateMatrix
// (including pivot), and Matrix4.multiplyMatrices. Preserve f64 through
// the whole hierarchy. Manual worlds supply the parent matrix unchanged.
void composeLocal(double* m, bool pivot) {
    const double x = m[3], y = m[4], z = m[5], w = m[6], x2 = x + x, y2 = y + y, z2 = z + z;
    const double xx = x*x2, xy = x*y2, xz = x*z2, yy = y*y2, yz = y*z2, zz = z*z2;
    const double wx = w*x2, wy = w*y2, wz = w*z2, sx = m[7], sy = m[8], sz = m[9];
    const double px = m[10], py = m[11], pz = m[12];
    m[12] = m[0]; m[13] = m[1]; m[14] = m[2]; m[15] = 1;
    m[0] = (1 - (yy + zz)) * sx; m[1] = (xy + wz) * sx; m[2] = (xz - wy) * sx; m[3] = 0;
    m[4] = (xy - wz) * sy; m[5] = (1 - (xx + zz)) * sy; m[6] = (yz + wx) * sy; m[7] = 0;
    m[8] = (xz + wy) * sz; m[9] = (yz - wx) * sz; m[10] = (1 - (xx + yy)) * sz; m[11] = 0;
    if (pivot) {
        m[12] += px - m[0]*px - m[4]*py - m[8]*pz;
        m[13] += py - m[1]*px - m[5]*py - m[9]*pz;
        m[14] += pz - m[2]*px - m[6]*py - m[10]*pz;
    }
}

void worldProduct(double* out, const double* parent, const double* m) {
    if (!parent) { std::memcpy(out, m, MAT*sizeof(double)); return; }
    for (int col = 0; col < MAT; col += 4) {
        for (int row = 0; row < 4; ++row) {
            out[col+row] = parent[row]*m[col] + parent[row+4]*m[col+1] + parent[row+8]*m[col+2] + parent[row+12]*m[col+3];
        }
    }
}

Napi::Value SceneWorld(const Napi::CallbackInfo& i) {
    if (i[0].IsObject()) return ResidentWorld(i);
    const uint32_t n = u32(i[0], "sceneWorld count");
    const auto links = typed<int32_t>(i[1], "sceneWorld links");
    auto bits = typed<uint32_t>(i[2], "sceneWorld flags");
    auto locals = typed<double>(i[3], "sceneWorld local");
    auto worlds = typed<double>(i[4], "sceneWorld world");
    const int32_t* tree = checkTree(links, n);
    if (bits.ElementLength() < n || locals.ElementLength() < size_t(n)*MAT || worlds.ElementLength() < size_t(n)*MAT ||
        links.ArrayBuffer().StrictEquals(bits.ArrayBuffer()) || links.ArrayBuffer().StrictEquals(locals.ArrayBuffer()) ||
        links.ArrayBuffer().StrictEquals(worlds.ArrayBuffer()) || bits.ArrayBuffer().StrictEquals(locals.ArrayBuffer()) ||
        bits.ArrayBuffer().StrictEquals(worlds.ArrayBuffer()) || locals.ArrayBuffer().StrictEquals(worlds.ArrayBuffer()))
        fail("sceneWorld invalid arrays");
    // Optional retained pose and local matrix per registered slot. The
    // previous world result stays in worlds, which is private to SceneWorld.
    // Manual local/world matrices remain fully writable by the caller.
    double* cache = nullptr;
    if (i.Length() > 5) {
        auto memo = typed<double>(i[5], "sceneWorld cache");
        if (memo.ElementLength() < size_t(n)*2*MAT ||
            memo.ArrayBuffer().StrictEquals(links.ArrayBuffer()) || memo.ArrayBuffer().StrictEquals(bits.ArrayBuffer()) ||
            memo.ArrayBuffer().StrictEquals(locals.ArrayBuffer()) || memo.ArrayBuffer().StrictEquals(worlds.ArrayBuffer()))
            fail("sceneWorld invalid cache");
        cache = memo.Data();
    }
    constexpr uint32_t Auto = 1, World = 2, Dirty = 4, Pivot = 8, Reused = 64;
    uint32_t reused = 0;
    auto* flags = bits.Data();
    auto* local = locals.Data();
    auto* world = worlds.Data();
    const auto update = [&](size_t k, const double* parent, uint32_t inherited) {
        uint32_t& b = flags[k];
        b &= ~Reused;
        double* m = local + k*MAT;
        double* prev = cache ? cache + k*2*MAT : nullptr;
        if (prev && (b & (Auto | World)) == (Auto | World)) {
            const size_t fields = (b & Pivot) ? 13 : 10;
            if (prev[13] == double(fields) && std::memcmp(m, prev, fields * sizeof(double)) == 0) {
                std::memcpy(m, prev + MAT, MAT * sizeof(double));
                // Three forces every auto node dirty. Keep propagation
                // even on a hit: a manual descendant may have been edited.
                if (!parent || (inherited & Reused)) {
                    b |= Dirty | Reused;
                    ++reused;
                    return;
                }
            } else {
                std::memcpy(prev, m, fields * sizeof(double));
                prev[13] = double(fields);
                composeLocal(m, (b & Pivot) != 0);
                std::memcpy(prev + MAT, m, MAT * sizeof(double));
            }
            b |= Dirty;
        } else {
            if (prev) prev[13] = 0;
            if (b & Auto) { composeLocal(m, (b & Pivot) != 0); b |= Dirty; }
        }
        b |= inherited & Dirty;
        if ((b & (World | Dirty)) != (World | Dirty)) return;
        worldProduct(world + k*MAT, parent, m);
    };
    update(0, nullptr, 0);
    for (size_t p = 0; p < n; ++p) {
        const size_t first = tree[3*p], end = first + tree[3*p+1];
        for (size_t k = first; k < end; ++k) update(k, world + p*MAT, flags[p]);
    }
    if (cache) return Napi::Number::New(i.Env(), reused);
    return i.Env().Undefined();
}

// Read type, span and data together. This path can run several times per
// visible batch, so avoid constructing intermediate typed-array wrappers.
template<class T> static const T* edgeInput(const Napi::Value& v, size_t required) {
    napi_typedarray_type type;
    size_t length;
    void* ptr;
    if (napi_get_typedarray_info(v.Env(), v, &type, &length, &ptr, nullptr, nullptr) != napi_ok ||
        type != TypedKind<T>::v || length < required || (required && !ptr))
        fail("instanceEdges invalid array");
    return static_cast<const T*>(ptr);
}

// Spatial bounds in the mesh's local space for runs of 32 adjacent IDs.
// Keep the instance order, base instance, colors and temporal data intact.
// A sheared sphere's axis support is the length of the corresponding row.
static constexpr uint32_t kBlock = SceneInstanceBlock;
static void instanceBox(double* box, const float* m, const double* sphere, uint32_t count) {
    for (uint32_t k = 0; k < count; ++k, m += MAT) {
        if (m[3] || m[7] || m[11] || m[15] != 1) { box[0] = NAN; return; }
        for (int j = 0; j < 3; ++j) {
            const double a = m[j], b = m[j+4], c = m[j+8];
            const double center = a*sphere[0] + b*sphere[1] + c*sphere[2] + m[j+12];
            const double radius = sphere[3]*std::sqrt(a*a + b*b + c*c);
            if (!std::isfinite(center) || !std::isfinite(radius)) { box[0] = NAN; return; }
            const double lo = center - radius, hi = center + radius;
            if (!k || lo < box[j]) box[j] = lo;
            if (!k || hi > box[j+3]) box[j+3] = hi;
        }
    }
}


// One call per eligible instance buffer, never per instance. Plane support
// in the original mesh space is r * |M^T n|, including for shear. Preserve
// order, instance IDs and every non-affine or boundary case.
struct InstanceTest {
    const float* instances;
    const double* c;
    double planes[6][4];
    InstanceTest(const float* stream, const double* clip) : instances(stream), c(clip + MAT) {
        scenePlanes(clip, planes);
    }
    bool operator()(uint32_t index) const {
        const float* m = instances + size_t(index)*MAT;
        if (m[3] || m[7] || m[11] || m[15] != 1) return false;
        const double x = m[0]*c[0] + m[4]*c[1] + m[8]*c[2] + m[12];
        const double y = m[1]*c[0] + m[5]*c[1] + m[9]*c[2] + m[13];
        const double z = m[2]*c[0] + m[6]*c[1] + m[10]*c[2] + m[14];
        for (const auto& p : planes) {
            const double d = p[0]*x + p[1]*y + p[2]*z + p[3];
            if (d >= 0) continue;
            const double u = p[0]*m[0] + p[1]*m[1] + p[2]*m[2];
            const double v = p[0]*m[4] + p[1]*m[5] + p[2]*m[6];
            const double w = p[0]*m[8] + p[1]*m[9] + p[2]*m[10];
            if (d < -c[3]*std::sqrt(u*u + v*v + w*w) - 1e-5*(1 + std::abs(p[3]))) return true;
        }
        return false;
    }
    void edges(uint32_t count, uint32_t& first, uint32_t& tail) const {
        constexpr uint32_t maxPerEnd = 1024;
        first = tail = 0;
        while (first < count && first < maxPerEnd && (*this)(first)) ++first;
        while (tail < count - first && tail < maxPerEnd && (*this)(count - tail - 1)) ++tail;
    }
};

void SceneEdges::select(const double* projection, const double* model) {
    double clip[21];
    worldProduct(clip, projection, model);
    std::memcpy(clip + MAT, support, 4 * sizeof(double));
    clip[20] = projection[32];
    // Same two-step support product as clipRoundoff and conservativeClip.
    const auto* a = projection + MAT;
    const auto error = [&](int k) {
        return a[k]*support[4] + a[k+4]*support[5] + a[k+8]*support[6] + a[k+12]*support[7];
    };
    const double z = error(2);
    if (!clip[20]) clip[14] += z;
    clip[15] += error(3) + jsMax3(error(0), error(1), clip[20] ? z : 2*z);
    const uint32_t count = uint32_t(matrices.size() / MAT);
    uint32_t tail;
    InstanceTest(matrices.data(), clip).edges(count, range[0], tail);
    range[1] = count - range[0] - tail;
}

static Napi::Value instanceVisibility(const Napi::CallbackInfo& i, bool spans) {
    const uint32_t count = u32(i[2], "instanceEdges count");
    const auto* instances = edgeInput<float>(i[0], size_t(count)*MAT);
    const auto* clip = edgeInput<double>(i[1], 21);
    const auto* c = clip + MAT;
    const InstanceTest outside(instances, clip);
    const auto& planes = outside.planes;
    if (spans) {
        const uint32_t minGap = u32(i[3], "instanceRanges minimum gap");
        if (count > 32768 || !minGap) fail("instanceRanges invalid count or gap");
        const auto input = i[0].As<Napi::TypedArray>().ArrayBuffer();
        const auto camera = i[1].As<Napi::TypedArray>().ArrayBuffer();
        auto ranges = typed<uint32_t>(i[4], "instanceRanges output");
        const auto out = ranges.ArrayBuffer();
        if (ranges.ElementLength() < 2*kMaxSpans || out.StrictEquals(input) || out.StrictEquals(camera))
            fail("instanceRanges invalid output");
        double* boxes = nullptr;
        bool rebuild = false;
        if (count > 512) {
            auto blocks = typed<double>(i[5], "instanceRanges blocks");
            const auto buf = blocks.ArrayBuffer();
            if (!i[6].IsBoolean() || blocks.ElementLength() < ((count+kBlock-1)/kBlock)*6 ||
                buf.StrictEquals(input) || buf.StrictEquals(camera) || buf.StrictEquals(out))
                fail("instanceRanges invalid blocks");
            rebuild = i[6].As<Napi::Boolean>().Value();
            boxes = blocks.Data();
        }
        VisibleSpans result;
        uint32_t scans = 0;
        for (uint32_t first = 0; first < count; first += kBlock) {
            const uint32_t end = std::min(first+kBlock, count);
            if (boxes) {
                auto* box = boxes + (first/kBlock)*6;
                if (rebuild) instanceBox(box, instances + size_t(first)*MAT, c, end-first);
                const int side = blockLocation(box, planes);
                if (side < 0) continue;
                // Bound fine tests on long, spatially mixed buffers.
                if (side > 0 || scans >= SceneFineBudget) { result.accept(first, end, minGap); continue; }
            }
            scans += end-first;
            for (uint32_t k = first; k < end; ++k) if (!outside(k)) result.accept(k, k+1, minGap);
        }
        return Napi::Number::New(i.Env(), result.emit(ranges.Data()));
    }
    uint32_t first, tail;
    outside.edges(count, first, tail);
    // Keep the ordinary return value in the low 32 bits. For small dense
    // batches, optionally report the largest invisible interior gap in two
    // 10-bit fields above it. All 52 bits are exact in a JS Number.
    double result = first | (tail << 16);
    if (i.Length() > 3 && count <= 512 && count - first - tail > 2) {
        const uint32_t minGap = u32(i[3], "instanceEdges minGap");
        const uint32_t end = count - tail - 1;
        uint32_t best = 0, pos = 0, len = 0;
        for (uint32_t k = first + 1; k < end; ++k) {
            if (!outside(k)) { len = 0; continue; }
            if (++len > best) { best = len; pos = k + 1 - len; }
        }
        if (best && best >= minGap) result += double((best << 10) | pos) * 4294967296.0;
    }
    return Napi::Number::New(i.Env(), result);
}

Napi::Value InstanceEdges(const Napi::CallbackInfo& i) { return instanceVisibility(i, false); }
Napi::Value InstanceRanges(const Napi::CallbackInfo& i) { return instanceVisibility(i, true); }

// Camera-independent projection. Keep Three's f64 operation order for
// clipping and depth, even with a non-affine transform or reversed Z.
ProjectedBounds projectBounds(const double* e, const double* s, int32_t flags) {
    ProjectedBounds b{};
    if (flags & FLAG_CULLED) {
        const double x = s[0], y = s[1], z = s[2];
        const double w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
        for (int j = 0; j < 3; ++j)
            b.center[j] = (e[j]*x + e[j+4]*y + e[j+8]*z + e[j+12])*w;
        const double sx = e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
        const double sy = e[4] * e[4] + e[5] * e[5] + e[6] * e[6];
        const double sz = e[8] * e[8] + e[9] * e[9] + e[10] * e[10];
        b.negativeRadius = -(s[3] * std::sqrt(jsMax3(sx, sy, sz)));
    }
    if (flags & FLAG_SPRITE) std::memcpy(b.depth, e+12, 4*sizeof(double));
    else for (int j = 0; j < 4; ++j)
        b.depth[j] = e[j]*s[4] + e[j+4]*s[5] + e[j+8]*s[6] + e[j+12];
    return b;
}

// sceneCull(handle, cam, outIdx, outZ, outGroupOrder, orders, rootOrder, castersOnly, keepOrder)
// Also support the original array interface for tools and isolated projections.
Napi::Value SceneCull(const Napi::CallbackInfo& i) {
    ResidentScene* scene = i[0].IsObject() ? &residentScene(i[0]) : nullptr;
    const SceneItem* items = nullptr;
    const double *M = nullptr, *S = nullptr, *R = nullptr, *G = nullptr;
    const int32_t* I = nullptr;
    uint32_t n;
    size_t groupCount;
    const size_t base = scene ? 1 : 6;
    if (scene) {
        scene->hasOrder = false;
        if (!scene->projected || scene->projectedVersion != scene->raster.version) fail("sceneCull no resident projection");
        n = uint32_t(scene->raster.draws.size());
        items = scene->items.data();
        groupCount = scene->groups.size()/GRP;
        G = scene->groups.data();
    } else {
        n = u32(i[0], "sceneCull count");
        auto mats = typed<double>(i[1], "sceneCull arg 1");
        auto sph = typed<double>(i[2], "sceneCull arg 2");
        auto info = typed<int32_t>(i[3], "sceneCull arg 3");
        auto ord = typed<double>(i[4], "sceneCull arg 4");
        auto grp = typed<double>(i[5], "sceneCull arg 5");
        if (mats.ElementLength() < size_t(n)*MAT || sph.ElementLength() < size_t(n)*SPH ||
            info.ElementLength() < size_t(n)*INFO || ord.ElementLength() < n) fail("sceneCull arrays are shorter than count");
        M = mats.Data(); S = sph.Data(); I = info.Data(); R = ord.Data(); G = grp.Data();
        groupCount = grp.ElementLength()/GRP;
    }
    auto cam = typed<double>(i[base], "sceneCull arg 6");
    auto outIdx = typed<int32_t>(i[base+1], "sceneCull arg 7");
    auto outZ = typed<double>(i[base+2], "sceneCull arg 8");
    auto outGo = typed<double>(i[base+3], "sceneCull arg 9");
    if (cam.ElementLength() < (size_t)CAM || outIdx.ElementLength() < n || outZ.ElementLength() < n || outGo.ElementLength() < n)
        fail("sceneCull arrays are shorter than count");
    const double* C = cam.Data();
    const double* P = C;               // _projScreenMatrix
    const double* PL = C + 16;         // 平面
    const int32_t camMask = (int32_t)C[40];
    const bool reversed = C[41] != 0;
    // Optional camera suffix, only set for verified stock CSM depth views.
    const size_t root = scene ? 6 : 12;
    const bool castersOnly = i[root+1].IsBoolean() && i[root+1].As<Napi::Boolean>().Value();
    if (castersOnly && cam.ElementLength() < 43) fail("sceneCull missing shadow counter");
    uint32_t skipped = 0;

    // A group always precedes its children in SceneWalk order. Resolve each
    // group once per camera instead of walking back up the tree per mesh.
    // Also expose those values to the custom subtrees left to Three.
    double* resolved = nullptr;
    double rootOrder = 0;
    if (scene || i.Length() > 10) {
        auto orders = typed<double>(i[base+4], "sceneCull group orders");
        const size_t used = scene ? groupCount : u32(i[11], "sceneCull group count");
        if (!i[root].IsNumber() || used > groupCount || orders.ElementLength() < used)
            fail("sceneCull invalid groups");
        groupCount = used;
        rootOrder = i[root].As<Napi::Number>().DoubleValue();
        resolved = orders.Data();
        for (size_t j = 0; j < groupCount; ++j) {
            const auto* g = G + j * GRP;
            const double p = g[1];
            if (!(p >= -1 && p < double(j)) || p != std::floor(p) ||
                !(g[0] >= INT32_MIN && g[0] <= INT32_MAX)) fail("sceneCull invalid group parent or mask");
            resolved[j] = (int32_t(g[0]) & camMask) ? g[2] : (p < 0 ? rootOrder : resolved[size_t(p)]);
        }
    }
    static thread_local std::vector<Key> keys;
    keys.clear();
    // Preserve compact traversal order even when keys compare equal.
    // Legacy 42/43-word callers keep the original projection ABI.
    auto* counters = scene && cam.ElementLength() >= 47 ? cam.Data()+43 : nullptr;
    const bool masked = counters && spatialMask(*scene, PL, camMask, castersOnly, skipped, counters);
    uint32_t outside = 0;
    const auto project = [&](uint32_t o) {
        const auto* item = items ? &items[scene->raster.draws[o]] : nullptr;
        const int32_t* in = item ? item->info : I + (size_t)o * INFO;
        if ((in[1] & camMask) == 0) return;   // layers.test
        if (castersOnly && (in[0] & FLAG_NONCASTER)) { ++skipped; return; }
        ProjectedBounds scratch;
        const auto& bounds = item ? item->bounds :
            (scratch = projectBounds(M+size_t(o)*MAT, S+size_t(o)*SPH, in[0]));
        if (in[0] & FLAG_CULLED) {
            bool inside = true;
            const double* c = bounds.center;
            for (int p = 0; p < 6; ++p) {
                const double* pl = PL+p*4;
                if (pl[0]*c[0] + pl[1]*c[1] + pl[2]*c[2] + pl[3] < bounds.negativeRadius) { inside = false; break; }
            }
            if (!inside) { ++outside; return; }
        }
        const auto* d = bounds.depth;
        const double z = P[2]*d[0] + P[6]*d[1] + P[10]*d[2] + P[14]*d[3];
        // groupOrder：最近一个 layers 过了相机测试的 Group 祖先的 renderOrder（three 的 project 只在 layers 通过时改 groupOrder）
        double go = rootOrder;
        if (in[2] >= 0 && size_t(in[2]) < groupCount) {
            if (resolved) go = resolved[in[2]];
            else { // Original 10-argument interface.
                for (int32_t j = in[2]; j >= 0; ) {
                    const auto* g = G + size_t(j) * GRP;
                    if (int32_t(g[0]) & camMask) { go = g[2]; break; }
                    if (!(g[1] >= -1 && g[1] < j) || g[1] != std::floor(g[1])) fail("sceneCull invalid group parent");
                    j = int32_t(g[1]);
                }
            }
        }
        keys.push_back({ go, item ? item->renderOrder : R[o], z, in[3], (int32_t)o });
    };
    if (masked) {
        const auto& mask = scene->spatial.mask;
        for (size_t word = 0; word < mask.size(); ++word)
            for (auto bits = mask[word]; bits; bits &= bits-1)
                project(uint32_t(word*64) + std::countr_zero(bits));
    } else {
        for (uint32_t o = 0; o < n; ++o) project(o);
        if (counters && n >= 256 && outside >= n/4 && scene->spatial.cells.empty())
            ++scene->spatial.useful;
    }
    // painterSortStable 的键：groupOrder、renderOrder、z、id；反向深度时 RenderList.push 把 z 取反，排序按取反后的
    const double zs = reversed ? -1.0 : 1.0;
    std::sort(keys.begin(), keys.end(), [zs](const Key& a, const Key& b) {
        if (!same(a.go, b.go)) return less(a.go, b.go);
        if (!same(a.ro, b.ro)) return less(a.ro, b.ro);
        if (!same(a.z, b.z)) return less(a.z * zs, b.z * zs);
        return a.id < b.id;
    });
    int32_t* oi = outIdx.Data();
    double* oz = outZ.Data();
    double* og = outGo.Data();
    for (size_t k = 0; k < keys.size(); k++) { oi[k] = keys[k].idx; oz[k] = keys[k].z; og[k] = keys[k].go; }
    if (scene) {
        scene->drawOrder.clear();
        if (i[8].IsBoolean() && i[8].As<Napi::Boolean>().Value() && cam.ElementLength() >= 48) {
            if (!++scene->orderVersion) ++scene->orderVersion;
            scene->drawOrder.resize(keys.size());
            for (size_t k = 0; k < keys.size(); ++k) scene->drawOrder[k] = scene->raster.draws[keys[k].idx];
            scene->hasOrder = true;
            cam.Data()[47] = scene->orderVersion;
        }
    }
    if (castersOnly) cam.Data()[42] = skipped;
    return Napi::Number::New(i.Env(), (double)keys.size());
}
