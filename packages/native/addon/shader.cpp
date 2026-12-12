// HLSL -> DXIL compilation via DXC (SM 6.6), cached on disk by content hash.
#include "common.h"
#include <windows.h>
#include <wrl/client.h>
#include <dxcapi.h>
#include <bcrypt.h>
#include <cstring>
#include <cstdio>
#include <fstream>
using Microsoft::WRL::ComPtr;
using namespace nvrhi;

std::vector<uint8_t> compileHlsl(const std::string& hlsl, const std::string& entry, const std::string& profile) {
    // 缓存键 = SHA-256（Windows CNG）：shader-cache 会随 exe 发给玩家，键不能被碰撞污染；文件名取前 32 个十六进制字符
    const std::string keyText = hlsl + "\n" + entry + profile + "dxc1.9.2609.5-sm66";
    uint8_t digest[32] = {};
    if (BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0, (PUCHAR)keyText.data(), (ULONG)keyText.size(), digest, sizeof digest) != 0) fail("BCryptHash(SHA-256) failed");
    char name[40]; for (int k = 0; k < 16; k++) snprintf(name + k * 2, 3, "%02x", digest[k]);
    strcpy(name + 32, ".dxil");
    auto cache = g_dir / "shader-cache" / name;
    if (std::filesystem::exists(cache)) {
        std::ifstream f(cache, std::ios::binary);
        std::vector<uint8_t> cached((std::istreambuf_iterator<char>(f)), {});
        if (!cached.empty()) return cached;
    }
    static HMODULE dll = LoadLibraryW((g_dir / "dxcompiler.dll").c_str());
    if (!dll) fail("dxcompiler.dll not found next to the addon");
    auto create = (DxcCreateInstanceProc)GetProcAddress(dll, "DxcCreateInstance");
    if (!create) fail("dxcompiler.dll missing DxcCreateInstance");
    ComPtr<IDxcCompiler3> compiler; ComPtr<IDxcUtils> utils;
    if (FAILED(create(CLSID_DxcCompiler, IID_PPV_ARGS(&compiler))) || !compiler) fail("DxcCreateInstance(CLSID_DxcCompiler) failed");
    if (FAILED(create(CLSID_DxcUtils, IID_PPV_ARGS(&utils))) || !utils) fail("DxcCreateInstance(CLSID_DxcUtils) failed");
    std::wstring we(entry.begin(), entry.end()), wp(profile.begin(), profile.end());
    LPCWSTR args[] = {L"-E", we.c_str(), L"-T", wp.c_str(), L"-HV", L"2021", L"-O3"};
    DxcBuffer buf{hlsl.data(), hlsl.size(), DXC_CP_UTF8};
    ComPtr<IDxcResult> result;
    if (FAILED(compiler->Compile(&buf, args, _countof(args), nullptr, IID_PPV_ARGS(&result))) || !result) fail("IDxcCompiler3::Compile failed");
    HRESULT status = E_FAIL;
    if (FAILED(result->GetStatus(&status)) || FAILED(status)) {
        ComPtr<IDxcBlobUtf8> err; result->GetOutput(DXC_OUT_ERRORS, IID_PPV_ARGS(&err), nullptr);
        fail(std::string("DXC failed:\n") + (err ? err->GetStringPointer() : "?") + "\n--- HLSL\n" + hlsl);
    }
    ComPtr<IDxcBlob> obj;
    if (FAILED(result->GetOutput(DXC_OUT_OBJECT, IID_PPV_ARGS(&obj), nullptr)) || !obj || !obj->GetBufferPointer() || obj->GetBufferSize() == 0) {
        fail("DXC produced empty DXIL object");
    }
    std::vector<uint8_t> out((uint8_t*)obj->GetBufferPointer(), (uint8_t*)obj->GetBufferPointer() + obj->GetBufferSize());
    std::filesystem::create_directories(cache.parent_path());
    auto tmp = cache;
    tmp += "." + std::to_string(GetCurrentProcessId()) + ".tmp";
    { std::ofstream f(tmp, std::ios::binary); f.write((const char*)out.data(), out.size()); }
    MoveFileExW(tmp.c_str(), cache.c_str(), MOVEFILE_REPLACE_EXISTING);
    return out;
}

Napi::Value CreateShader(const Napi::CallbackInfo& i) {
    std::string stage = str(i[2]);
    ShaderType st = stage == "vertex" ? ShaderType::Vertex : stage == "fragment" ? ShaderType::Pixel : stage == "compute" ? ShaderType::Compute : (fail("shader stage '" + stage + "'"), ShaderType::Vertex);
    const char* prof = stage == "vertex" ? "vs_6_6" : stage == "fragment" ? "ps_6_6" : "cs_6_6";
    ShaderDesc d(st);
    std::string entry = str(i[1]);
    d.entryName = entry;
    auto bin = compileHlsl(str(i[0]), entry, prof);
    auto sh = g_nv->createShader(d, bin.data(), bin.size());
    if (!sh) { dumpDebug(); fail("createShader failed"); }
    return Napi::Number::New(i.Env(), put(sh, HandleKind::Shader));
}
