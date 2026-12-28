// Streamline 相机常量：DLSS（upscale_dlss.cpp）和帧生成（framegen.cpp）从 JS 收到同一组字段（src/slCamera.js 产出），在这里读成 sl::Constants，只此一份。
#pragma once
#include "common.h"
#include <sl.h>
#include <sl_consts.h>

// Three multiplies a column vector. Streamline multiplies a row vector (sl_matrix_helpers.h).
// A stored column is therefore already one SL row. Translation stays at indices 12..14.
inline sl::float4x4 readMat4(const Napi::Object& o, const char* key) {
    sl::float4x4 m{};
    auto a = at(o, key).As<Napi::Array>();
    float f[16];
    for (uint32_t k = 0; k < 16; k++) f[k] = (float)num(a.Get(k));
    for (int r = 0; r < 4; r++) {
        const auto* row = f + 4 * r;
        m.row[r] = { row[0], row[1], row[2], row[3] };
    }
    return m;
}

inline sl::float3 readVec3(const Napi::Object& o, const char* key) {
    auto a = at(o, key).As<Napi::Array>();
    return { (float)num(a.Get(0u)), (float)num(a.Get(1u)), (float)num(a.Get(2u)) };
}

// 一帧的相机常量。three.js 的 VelocityNode 输出 NDC (cur - prev)，Streamline 要 [-1, 1] 的 UV (prev - cur)，所以 mvecScale = (-0.5, 0.5)
inline sl::Constants readSlConstants(const Napi::Object& o) {
    sl::Constants consts{};
    consts.cameraViewToClip = readMat4(o, "cameraViewToClip");
    consts.clipToCameraView = readMat4(o, "clipToCameraView");
    consts.clipToPrevClip = readMat4(o, "clipToPrevClip");
    consts.prevClipToClip = readMat4(o, "prevClipToClip");
    consts.jitterOffset = { (float)num(at(o, "jitterX")), (float)num(at(o, "jitterY")) };
    consts.mvecScale = { -0.5f, 0.5f };
    consts.cameraPinholeOffset = { 0.f, 0.f };
    consts.cameraPos = readVec3(o, "cameraPos");
    consts.cameraUp = readVec3(o, "cameraUp");
    consts.cameraRight = readVec3(o, "cameraRight");
    consts.cameraFwd = readVec3(o, "cameraFwd");
    consts.cameraNear = (float)num(at(o, "near"));
    consts.cameraFar = (float)num(at(o, "far"));
    consts.cameraFOV = (float)num(at(o, "fovY"));
    consts.cameraAspectRatio = (float)num(at(o, "aspect"));
    // 渲染器的反向深度开关（slCamera.js）：必须给，缺了就报错，不默认成正向（填错方向时超分的深度膨胀取到背景，边缘拖影）
    if (!at(o, "depthInverted").IsBoolean()) fail("sl-constants: depthInverted (boolean, renderer.reversedDepthBuffer) is required; src/slCamera.js fills it");
    consts.depthInverted = at(o, "depthInverted").As<Napi::Boolean>().Value() ? sl::Boolean::eTrue : sl::Boolean::eFalse;
    consts.cameraMotionIncluded = sl::Boolean::eTrue;
    consts.motionVectors3D = sl::Boolean::eFalse;
    consts.reset = at(o, "reset").As<Napi::Boolean>().Value() ? sl::Boolean::eTrue : sl::Boolean::eFalse;
    const auto ortho = at(o, "orthographicProjection");
    consts.orthographicProjection = ortho.IsBoolean() && ortho.As<Napi::Boolean>().Value() ? sl::Boolean::eTrue : sl::Boolean::eFalse;
    consts.motionVectorsJittered = sl::Boolean::eFalse;
    return consts;
}
