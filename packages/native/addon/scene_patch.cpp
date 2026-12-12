// 命令流 PATCH（src/scene/records.js 的绘制捷径）：把「代表」的逐 RenderObject uniform 组拷进本物体的组，再写本物体的矩阵。
// 值要与 three 逐位相同：three 用 f64 算（Matrix3.getNormalMatrix = setFromMatrix4 → invert → transpose），写进 Float32Array 时舍入成 f32，
// 这里照同样的运算顺序用 double 算再转 float；关掉浮点收缩（FMA 少一次舍入，结果就和 JS 不同了）。
#include "common.h"
#include <cstring>

#pragma float_control(precise, on)
#pragma fp_contract(off)

static constexpr uint32_t kPatchMat4 = 1, kPatchNormal = 2, kPatchPos = 3, kPatchPrev = 4;

static UniformEntry& uniformAt(uint32_t id) {
    auto it = g_uniforms.find(id);
    if (it == g_uniforms.end()) fail("stream patch on non-uniform buffer " + std::to_string(id));
    return it->second;
}

size_t applyRecordPatch(const uint32_t* words, size_t pos, size_t len) {
    if (pos + 3 > len) fail("corrupt stream (patch header)");
    const uint32_t nGroups = words[pos], nPatches = words[pos + 1], nMats = words[pos + 2];
    pos += 3;
    if (nGroups > 8 || nMats < 1 || nMats > 2 || pos + (size_t)nGroups * 2 + (size_t)nPatches * 3 + nMats * 32 > len) fail("corrupt stream (patch body)");
    const uint32_t* pairs = words + pos;
    const uint32_t* patches = pairs + nGroups * 2;
    double m[16], prev[16];
    memcpy(m, patches + nPatches * 3, sizeof(m));
    if (nMats > 1) memcpy(prev, patches + nPatches * 3 + 32, sizeof(prev));
    UniformEntry* dst[8];
    for (uint32_t g = 0; g < nGroups; g++) {
        UniformEntry& d = uniformAt(pairs[g * 2]);
        if (pairs[g * 2 + 1] != pairs[g * 2]) {
            const UniformEntry& s = uniformAt(pairs[g * 2 + 1]);
            if (s.data.size() != d.data.size()) fail("stream patch: representative uniform group has another size");
            memcpy(d.data.data(), s.data.data(), d.data.size());
        }
        d.version++;
        dst[g] = &d;
    }
    for (uint32_t k = 0; k < nPatches; k++) {
        const uint32_t g = patches[k * 3], kind = patches[k * 3 + 1], off = patches[k * 3 + 2];
        if (g >= nGroups) fail("corrupt stream (patch group)");
        std::vector<uint8_t>& data = dst[g]->data;
        const size_t floats = (kind == kPatchMat4 || kind == kPatchPrev) ? 16 : kind == kPatchNormal ? 11 : 3;
        if (kind == kPatchPrev && nMats < 2) fail("corrupt stream (patch without previous matrix)");
        if ((size_t)off + floats * 4 > data.size()) fail("stream patch out of bounds");
        float* f = reinterpret_cast<float*>(data.data() + off);
        if (kind == kPatchMat4) {
            for (int i = 0; i < 16; i++) f[i] = (float)m[i];
        } else if (kind == kPatchPrev) {
            for (int i = 0; i < 16; i++) f[i] = (float)prev[i];
        } else if (kind == kPatchPos) {
            f[0] = (float)m[12]; f[1] = (float)m[13]; f[2] = (float)m[14];
        } else if (kind == kPatchNormal) {
            // Matrix3.setFromMatrix4 取左上 3x3（列主序），invert，transpose
            const double n11 = m[0], n21 = m[1], n31 = m[2], n12 = m[4], n22 = m[5], n32 = m[6], n13 = m[8], n23 = m[9], n33 = m[10];
            const double t11 = n33 * n22 - n32 * n23, t12 = n32 * n13 - n33 * n12, t13 = n23 * n12 - n22 * n13;
            const double det = n11 * t11 + n21 * t12 + n31 * t13;
            double inv[9] = { 0, 0, 0, 0, 0, 0, 0, 0, 0 };
            if (det != 0) {
                const double detInv = 1 / det;
                inv[0] = t11 * detInv;
                inv[1] = (n31 * n23 - n33 * n21) * detInv;
                inv[2] = (n32 * n21 - n31 * n22) * detInv;
                inv[3] = t12 * detInv;
                inv[4] = (n33 * n11 - n31 * n13) * detInv;
                inv[5] = (n31 * n12 - n32 * n11) * detInv;
                inv[6] = t13 * detInv;
                inv[7] = (n21 * n13 - n23 * n11) * detInv;
                inv[8] = (n22 * n11 - n21 * n12) * detInv;
            }
            // transpose 后按列写进 uniform 缓冲，每列补一个 float（UniformsGroup.updateMatrix3）
            f[0] = (float)inv[0]; f[1] = (float)inv[3]; f[2] = (float)inv[6];
            f[4] = (float)inv[1]; f[5] = (float)inv[4]; f[6] = (float)inv[7];
            f[8] = (float)inv[2]; f[9] = (float)inv[5]; f[10] = (float)inv[8];
        } else {
            fail("corrupt stream (patch kind)");
        }
    }
    return pos + nGroups * 2 + nPatches * 3 + nMats * 32;
}
