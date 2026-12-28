// HLSL -> DXIL compilation via DXC (SM 6.6), cached on disk by content hash.
#include "common.h"
#include <windows.h>
#include <wrl/client.h>
#include <dxcapi.h>
#include <bcrypt.h>
#include <cstring>
#include <cstdio>
#include <fstream>
#include <atomic>
using Microsoft::WRL::ComPtr;
using namespace nvrhi;

static std::atomic<uint64_t> g_dxilHits{0};
static std::atomic<uint64_t> g_dxilMisses{0};

// Read the Win32 environment once at first compile. Node can change it after CRT startup.
static std::filesystem::path isolatedShaderCacheDir() {
    constexpr auto key = L"THREEDOG_NATIVE_SHADER_DIR";
    DWORD size = GetEnvironmentVariableW(key, nullptr, 0);
    if (!size) return {};
    std::wstring dir(size, L'\0');
    DWORD length = GetEnvironmentVariableW(key, dir.data(), size);
    if (!length || length >= size) fail("Shader cache directory changed during initialization");
    dir.resize(length);
    return dir;
}

static std::filesystem::path fallbackShaderCacheDir() {
    const wchar_t* localAppData = _wgetenv(L"LOCALAPPDATA");
    if (!localAppData || !localAppData[0]) return {};
    return std::filesystem::path(localAppData) / L"threedog" / L"shader-cache";
}

static bool tryReadCacheFile(const std::filesystem::path& path, std::vector<uint8_t>& out) {
    if (path.empty()) return false;
    std::ifstream f(path, std::ios::binary | std::ios::ate);
    if (!f) return false;
    const std::streamoff length = f.tellg();
    if (length < 32 || length > UINT32_MAX) return false;
    f.seekg(0);
    // A DXIL object is a DXBC container. Reject partial files and invalid
    // part ranges before treating a disk read as a usable shader.
    uint32_t header[8];
    if (!f.read(reinterpret_cast<char*>(header), sizeof header) ||
        std::memcmp(header, "DXBC", 4) || header[6] != length) return false;
    const size_t count = header[7];
    if (!count || count > (length - sizeof header) / 4) return false;
    out.resize(static_cast<size_t>(length));
    std::memcpy(out.data(), header, sizeof header);
    if (!f.read(reinterpret_cast<char*>(out.data() + sizeof header), length - sizeof header)) return false;
    auto word = [&](size_t offset) {
        uint32_t value;
        std::memcpy(&value, out.data() + offset, sizeof value);
        return value;
    };
    bool hasCode = false;
    for (size_t i = 0; i < count; ++i) {
        const size_t offset = word(sizeof header + i * 4);
        if (offset < sizeof header + count * 4 || offset > out.size() - 8) return false;
        const size_t size = word(offset + 4);
        if (size > out.size() - offset - 8) return false;
        if (size && !std::memcmp(out.data() + offset, "DXIL", 4)) hasCode = true;
    }
    return hasCode;
}

static bool tryWriteCacheFile(const std::filesystem::path& path, const std::vector<uint8_t>& out) {
    if (path.empty()) return false;
    std::error_code ec;
    std::filesystem::create_directories(path.parent_path(), ec);
    if (ec) return false;
    auto tmp = path;
    tmp += "." + std::to_string(GetCurrentProcessId()) + ".tmp";
    {
        std::ofstream f(tmp, std::ios::binary);
        if (!f) return false;
        f.write(reinterpret_cast<const char*>(out.data()), static_cast<std::streamsize>(out.size()));
        if (!f.good()) {
            f.close();
            std::filesystem::remove(tmp, ec);
            return false;
        }
    }
    if (MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING)) return true;
    std::filesystem::remove(tmp, ec);
    return false;
}

std::vector<uint8_t> compileHlsl(const std::string& hlsl, const std::string& entry, const std::string& profile) {
    // 缓存键 = SHA-256（Windows CNG）：shader-cache 会随 exe 发给玩家，键不能被碰撞污染；文件名取前 32 个十六进制字符
    const std::string keyText = hlsl + "\n" + entry + profile + "dxc1.9.2609.5-sm66";
    uint8_t digest[32] = {};
    if (BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0, (PUCHAR)keyText.data(), (ULONG)keyText.size(), digest, sizeof digest) != 0) fail("BCryptHash(SHA-256) failed");
    char name[40]; for (int k = 0; k < 16; k++) snprintf(name + k * 2, 3, "%02x", digest[k]);
    strcpy(name + 32, ".dxil");
    static const auto isolated = isolatedShaderCacheDir();
    const auto primaryCache = isolated.empty() ? g_dir / "shader-cache" / name : isolated / name;
    const auto fallbackDir = isolated.empty() ? fallbackShaderCacheDir() : std::filesystem::path{};
    const auto fallbackCache = fallbackDir.empty() ? std::filesystem::path{} : (fallbackDir / name);
    std::vector<uint8_t> cached;
    if (tryReadCacheFile(primaryCache, cached) || tryReadCacheFile(fallbackCache, cached)) {
        g_dxilHits.fetch_add(1, std::memory_order_relaxed);
        return cached;
    }
    g_dxilMisses.fetch_add(1, std::memory_order_relaxed);
    static HMODULE dll = LoadLibraryW((g_dir / "dxcompiler.dll").c_str());
    if (!dll) fail("dxcompiler.dll not found next to the addon");
    auto create = (DxcCreateInstanceProc)GetProcAddress(dll, "DxcCreateInstance");
    if (!create) fail("dxcompiler.dll missing DxcCreateInstance");
    ComPtr<IDxcCompiler3> compiler;
    if (FAILED(create(CLSID_DxcCompiler, IID_PPV_ARGS(&compiler))) || !compiler) fail("DxcCreateInstance(CLSID_DxcCompiler) failed");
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
    // An isolated run must never populate or reuse either shared cache.
    if (!tryWriteCacheFile(primaryCache, out)) {
        (void)tryWriteCacheFile(fallbackCache, out);
    }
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

Napi::Value CacheStats(const Napi::CallbackInfo& i) {
    uint64_t psoHits = 0, psoMisses = 0, psoFallbacks = 0, psoWrites = 0;
    psoCacheGetStats(psoHits, psoMisses, psoFallbacks, psoWrites);
    auto o = Napi::Object::New(i.Env());
    o.Set("dxilHits", Napi::Number::New(i.Env(), (double)g_dxilHits.load(std::memory_order_relaxed)));
    o.Set("dxilMisses", Napi::Number::New(i.Env(), (double)g_dxilMisses.load(std::memory_order_relaxed)));
    o.Set("psoHits", Napi::Number::New(i.Env(), (double)psoHits));
    o.Set("psoMisses", Napi::Number::New(i.Env(), (double)psoMisses));
    o.Set("psoFallbacks", Napi::Number::New(i.Env(), (double)psoFallbacks));
    o.Set("psoWrites", Napi::Number::New(i.Env(), (double)psoWrites));
    return o;
}
