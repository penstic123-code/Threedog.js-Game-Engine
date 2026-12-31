// 命令流 PATCH（src/scene/records.js 的绘制捷径）：把「代表」的逐 RenderObject uniform 组拷进本物体的组，再写本物体的矩阵。
// 值要与 three 逐位相同：three 用 f64 算（Matrix3.getNormalMatrix = setFromMatrix4 → invert → transpose），写进 Float32Array 时舍入成 f32，
// 这里照同样的运算顺序用 double 算再转 float；关掉浮点收缩（FMA 少一次舍入，结果就和 JS 不同了）。
#include "common.h"
#include "scene_resident.h"
#include <cstring>

#pragma float_control(precise, on)
#pragma fp_contract(off)

static constexpr uint32_t kPatchMat4 = 1, kPatchNormal = 2, kPatchPos = 3, kPatchPrev = 4;

static UniformEntry& uniformAt(uint32_t id) {
    auto it = g_uniforms.find(id);
    if (it == g_uniforms.end()) fail("stream patch on non-uniform buffer " + std::to_string(id));
    return it->second;
}

// The caller drains CommandStream first. These are view-private CPU
// shadows, never Three's live groups or GPU-visible ring allocations.
// Each row is [uniform id, copy count, (source, destination, length)...]
// in 32-bit words. Validate the entire mapping before changing a version.
// No JS array, mapped address or UniformEntry pointer survives the call.
Napi::Value ScenePatchViewGroups(const Napi::CallbackInfo& i) {
    RgCpu t(0);
    const auto rows = typed<uint32_t>(i[0], "view group ranges");
    const auto input = typed<float>(i[1], "view group input");
    const auto* words = rows.Data();
    const auto length = rows.ElementLength();
    for (size_t p = 0; p < length;) {
        if (length - p < 2) fail("incomplete view group header");
        const auto& group = uniformAt(words[p++]);
        const size_t count = words[p++];
        if (!count || count > (length - p) / 3) fail("invalid view group count");
        for (size_t j = 0; j < count; ++j, p += 3) {
            const size_t size = words[p+2];
            if (!size || !inRange(words[p], size, input.ElementLength()) ||
                !inRange(words[p+1], size, group.data.size() / sizeof(float)))
                fail("view group patch out of bounds");
        }
    }
    for (size_t p = 0; p < length;) {
        auto& group = uniformAt(words[p++]);
        const size_t count = words[p++];
        for (size_t j = 0; j < count; ++j, p += 3)
            group.write(size_t(words[p+1]) * sizeof(float), input.Data() + words[p], size_t(words[p+2]) * sizeof(float));
    }
    return i.Env().Undefined();
}

static void patchGroups(uint32_t nGroups, uint32_t nPatches, uint32_t nMats, const uint32_t* pairs,
                        const uint32_t* patches, const void* model, const void* previous);

static size_t patchBytes(uint32_t kind) {
    return sizeof(float) * ((kind == kPatchMat4 || kind == kPatchPrev) ? 16 : kind == kPatchNormal ? 11 : 3);
}

bool SceneMotion::init(const uint32_t* data, uint32_t nGroups, uint32_t nPatches, const std::vector<uint32_t>& draw) {
    // A patch may only target the object group carried by this DRAW.
    // Validate even malformed packets whose pipeline has already died.
    bool live = true;
    size_t sizes[8]{};
    size_t binding = 11 + draw[9];
    for (uint32_t j = 0; j < nGroups; ++j) {
        while (binding < draw.size() && draw[binding] != data[j]) ++binding;
        if (binding == draw.size()) fail("invalid scene motion binding");
        ++binding;
        auto it = g_uniforms.find(data[j]);
        if (it == g_uniforms.end()) live = false;
        else sizes[j] = it->second.data.size();
    }
    const auto* p = data + nGroups;
    for (uint32_t k = 0; k < nPatches; ++k, p += 3) {
        const uint32_t g = p[0], kind = p[1], offset = p[2];
        if (g >= nGroups || kind < kPatchMat4 || kind > kPatchPrev || offset % sizeof(float) ||
            (live && size_t(offset) + patchBytes(kind) > sizes[g])) fail("invalid scene motion patch");
        if (kind == kPatchPrev) velocity = settle = true;
    }
    layout.assign(data, p);
    groups = nGroups;
    return live;
}

void SceneMotion::apply(const ModelMatrix& model, const double* previous) {
    if (layout.size() == groups) return;
    uint32_t pairs[16];
    for (uint32_t j = 0; j < groups; ++j) pairs[2*j] = pairs[2*j + 1] = layout[j];
    patchGroups(groups, uint32_t((layout.size() - groups) / 3), velocity ? 2 : 1,
                pairs, layout.data() + groups, model.data(), previous);
    // VelocityNode can return the same previous pose repeatedly in one
    // frame. Keep asking until that camera really advances to this model.
    settle = velocity && std::memcmp(previous, model.data(), sizeof(double) * 16) != 0;
}

size_t applyRecordPatch(const uint32_t* words, size_t pos, size_t len) {
    if (pos + 3 > len) fail("corrupt stream (patch header)");
    const uint32_t nGroups = words[pos], nPatches = words[pos + 1], nMats = words[pos + 2];
    pos += 3;
    if (nGroups > 8 || nMats < 1 || nMats > 2 || pos + (size_t)nGroups * 2 + (size_t)nPatches * 3 + nMats * 32 > len) fail("corrupt stream (patch body)");
    const uint32_t* pairs = words + pos;
    const uint32_t* patches = pairs + nGroups * 2;
    const auto* model = patches + size_t(nPatches) * 3;
    patchGroups(nGroups, nPatches, nMats, pairs, patches, model, nMats == 2 ? model+32 : nullptr);
    return pos + nGroups * 2 + size_t(nPatches) * 3 + nMats * 32;
}

// Consume the dynamic part of one ordered entry and return its immutable
// DRAW payload. A resident matrix reference points to a projection, never
// to the mutable hierarchy. Inline data still works for custom draws.
size_t drawListItem(const uint32_t* words, size_t& pos, size_t len, const uint32_t* templates, size_t used, const ResidentScene* scene) {
    if (pos + 4 > len) fail("corrupt stream (draw list item)");
    size_t t = words[pos];
    const uint32_t header = words[pos + 3], nMats = header & 3u, parts = header >> 16;
    const bool linked = (header & 0x100u) != 0, still = (header & 0x200u) != 0;
    pos += 4;
    if (t + 2 > used || nMats > 2 || parts > 4 || (header & 0xfcfcu) ||
        (linked && (!scene || !nMats)) || (still && (!linked || nMats != 2))) fail("corrupt stream (draw list template)");
    if (parts) {
        // The first instance pair is already in the fixed header. Its
        // vertex window and any further four-word ranges precede matrices.
        const uint32_t extra = 4 * parts - 2;
        if (pos + extra > len) fail("corrupt stream (draw list sections)");
        pos += extra;
    }
    const uint32_t nGroups = templates[t++], nPatches = templates[t++];
    const size_t draw = t + nGroups + size_t(nPatches) * 3;
    if (nGroups > 8 || draw >= used || templates[draw] != 5) fail("corrupt stream (draw list layout)");
    if (nMats) {
        const uint32_t modelWords = linked ? 1 : 32;
        const uint32_t prevWords = nMats == 2 && !still ? 32 : 0;
        if (pos + nGroups + modelWords + prevWords > len) fail("corrupt stream (draw list matrices)");
        uint32_t pairs[16];
        for (uint32_t g = 0; g < nGroups; ++g) {
            pairs[g * 2] = templates[t++];
            pairs[g * 2 + 1] = words[pos++];
        }
        const void* model = words + pos;
        if (linked) {
            const auto slot = words[pos];
            if (slot >= scene->models.size()) fail("corrupt stream (draw list scene slot)");
            model = scene->models[slot].data();
        }
        pos += modelWords;
        const void* previous = prevWords ? static_cast<const void*>(words + pos) : model;
        patchGroups(nGroups, nPatches, nMats, pairs, templates + t, model, previous);
        pos += prevWords;
    }
    return draw + 1;
}

static void patchGroups(uint32_t nGroups, uint32_t nPatches, uint32_t nMats, const uint32_t* pairs,
                        const uint32_t* patches, const void* model, const void* previous) {
    double m[16], prev[16];
    memcpy(m, model, sizeof(m));
    if (nMats > 1) memcpy(prev, previous, sizeof(prev));
    UniformEntry* dst[8];
    // The source normally contains a different model. Compare only after
    // *all* matrix writes. Keep small groups on the stack; unusually large
    // groups still invalidate conservatively. No heap reads or allocation.
    uint8_t saved[1024];
    size_t savedBytes = 0;
    const uint8_t* original[8]{};
    for (uint32_t g = 0; g < nGroups; g++) {
        UniformEntry& d = uniformAt(pairs[g * 2]);
        if (d.data.size() <= sizeof(saved) - savedBytes) {
            original[g] = saved + savedBytes;
            memcpy(saved + savedBytes, d.data.data(), d.data.size());
            savedBytes += d.data.size();
        }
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
        if (kind == kPatchPrev && nMats < 2) fail("corrupt stream (patch without previous matrix)");
        if (off % sizeof(float) || size_t(off) + patchBytes(kind) > data.size()) fail("stream patch out of bounds");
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
    // Invalidate before patching so a rejected stream never leaves stale
    // handles. Only undo this patch's bump after complete byte equality.
    for (uint32_t g = 0; g < nGroups; ++g) {
        auto& d = *dst[g];
        if (original[g] && !memcmp(original[g], d.data.data(), d.data.size())) --d.version;
    }
}
