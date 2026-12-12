// sceneCull：一次 render 的视锥剔除、z 与排序，给 src/scene/NativeDrawingPipeline.js 用。
// 输入是 JS 每次最外层 render 采集一次的常驻数组（src/scene/gather.js），输出是可见物体的下标（已按 three 的 painterSortStable 键排好）、z 和 groupOrder。
// 结果必须与 three 的 StandardDrawingPipeline.project 逐位相同：剔除判定照搬 Frustum.intersectsObject / intersectsSprite（Sphere.applyMatrix4 →
// Vector3.applyMatrix4 带 w 除法、半径乘 getMaxScaleOnAxis、Plane.distanceToPoint），z 照搬 Vector4.applyMatrix4 两次，运算顺序与 three 的源码一致；
// 关掉浮点收缩（FMA 会少一次舍入，相等附近的排序就和 three 不一样了）。three 随后仍对列表自己排序，这里排好只是让它的 TimSort 近 O(n)。
#include "common.h"
#include <algorithm>
#include <cmath>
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
constexpr int FLAG_SPRITE = 1, FLAG_CULLED = 2;   // FLAG_CULLED = object.frustumCulled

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

// sceneCull(n, mats, spheres, info, renderOrder, groups, cam, outIdx, outZ, outGroupOrder) -> 可见数
Napi::Value SceneCull(const Napi::CallbackInfo& i) {
    uint32_t n = u32(i[0], "sceneCull count");
    auto mats = typed<double>(i[1], "sceneCull arg 1");
    auto sph = typed<double>(i[2], "sceneCull arg 2");
    auto info = typed<int32_t>(i[3], "sceneCull arg 3");
    auto ord = typed<double>(i[4], "sceneCull arg 4");
    auto grp = typed<double>(i[5], "sceneCull arg 5");
    auto cam = typed<double>(i[6], "sceneCull arg 6");
    auto outIdx = typed<int32_t>(i[7], "sceneCull arg 7");
    auto outZ = typed<double>(i[8], "sceneCull arg 8");
    auto outGo = typed<double>(i[9], "sceneCull arg 9");
    if (mats.ElementLength() < (size_t)n * MAT || sph.ElementLength() < (size_t)n * SPH || info.ElementLength() < (size_t)n * INFO || ord.ElementLength() < n ||
        cam.ElementLength() < (size_t)CAM || outIdx.ElementLength() < n || outZ.ElementLength() < n || outGo.ElementLength() < n)
        fail("sceneCull arrays are shorter than count");
    const double* M = mats.Data();
    const double* S = sph.Data();
    const int32_t* I = info.Data();
    const double* R = ord.Data();
    const double* G = grp.Data();
    const size_t groupCount = grp.ElementLength() / GRP;
    const double* C = cam.Data();
    const double* P = C;               // _projScreenMatrix
    const double* PL = C + 16;         // 平面
    const int32_t camMask = (int32_t)C[40];
    const bool reversed = C[41] != 0;

    static std::vector<Key> keys;      // 常驻：每帧几千项，不每次分配
    keys.clear();
    for (uint32_t o = 0; o < n; o++) {
        const int32_t* in = I + (size_t)o * INFO;
        if ((in[1] & camMask) == 0) continue;   // layers.test
        const double* e = M + (size_t)o * MAT;
        const double* s = S + (size_t)o * SPH;
        const bool sprite = (in[0] & FLAG_SPRITE) != 0;
        if (in[0] & FLAG_CULLED) {
            // Sphere.applyMatrix4：Vector3.applyMatrix4（带 w 除法）+ 半径 × getMaxScaleOnAxis
            const double x = s[0], y = s[1], z = s[2];
            const double w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
            const double cx = (e[0] * x + e[4] * y + e[8] * z + e[12]) * w;
            const double cy = (e[1] * x + e[5] * y + e[9] * z + e[13]) * w;
            const double cz = (e[2] * x + e[6] * y + e[10] * z + e[14]) * w;
            const double sx = e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
            const double sy = e[4] * e[4] + e[5] * e[5] + e[6] * e[6];
            const double sz = e[8] * e[8] + e[9] * e[9] + e[10] * e[10];
            const double negRadius = -(s[3] * std::sqrt(jsMax3(sx, sy, sz)));
            bool inside = true;
            for (int p = 0; p < 6; p++) {
                const double* pl = PL + p * 4;
                const double d = pl[0] * cx + pl[1] * cy + pl[2] * cz + pl[3];   // Plane.distanceToPoint
                if (d < negRadius) { inside = false; break; }
            }
            if (!inside) continue;
        }
        double z;
        if (sprite) {
            // Vector4.setFromMatrixPosition(matrixWorld).applyMatrix4(projScreen)
            z = P[2] * e[12] + P[6] * e[13] + P[10] * e[14] + P[14] * e[15];
        } else {
            // Vector4(几何体球心, 1).applyMatrix4(matrixWorld).applyMatrix4(projScreen)
            const double x = s[4], y = s[5], zz = s[6], w = 1;
            const double x1 = e[0] * x + e[4] * y + e[8] * zz + e[12] * w;
            const double y1 = e[1] * x + e[5] * y + e[9] * zz + e[13] * w;
            const double z1 = e[2] * x + e[6] * y + e[10] * zz + e[14] * w;
            const double w1 = e[3] * x + e[7] * y + e[11] * zz + e[15] * w;
            z = P[2] * x1 + P[6] * y1 + P[10] * z1 + P[14] * w1;
        }
        // groupOrder：最近一个 layers 过了相机测试的 Group 祖先的 renderOrder（three 的 project 只在 layers 通过时改 groupOrder）
        double go = 0;
        for (int32_t g = in[2]; g >= 0 && (size_t)g < groupCount; g = (int32_t)G[(size_t)g * GRP + 1]) {
            if (((int32_t)G[(size_t)g * GRP] & camMask) != 0) { go = G[(size_t)g * GRP + 2]; break; }
        }
        keys.push_back({ go, R[o], z, in[3], (int32_t)o });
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
    return Napi::Number::New(i.Env(), (double)keys.size());
}
