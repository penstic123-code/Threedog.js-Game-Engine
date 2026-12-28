// D3D12 Graphics & Compute PSO disk cache backed by ID3D12PipelineLibrary1.
// Loads share the library lock. Publish successful misses to the in-memory
// library immediately; only flush/shutdown serializes the library to disk.
#include "common.h"
#include <windows.h>
#include <wrl/client.h>
#include <d3d12.h>
#include <bcrypt.h>
#include <atomic>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <mutex>
#include <shared_mutex>
#include <utility>
#include <vector>

using Microsoft::WRL::ComPtr;

namespace {

struct AdapterKey {
    uint32_t vendorId = 0;
    uint32_t deviceId = 0;
    uint32_t subSysId = 0;
    uint32_t revision = 0;
    uint64_t driverVersion = 0;
};

static std::shared_mutex g_psoMutex;
static AdapterKey g_adapterKey{};
static std::filesystem::path g_libPath;
static std::vector<uint8_t> g_libBlob;           // Must stay alive while g_lib exists (D3D12 contract)
static ComPtr<ID3D12PipelineLibrary1> g_lib;
static bool g_libDirty = false;
static std::unordered_set<std::wstring> g_storedKeys;

static std::atomic<uint64_t> g_psoHits{0};
static std::atomic<uint64_t> g_psoMisses{0};
static std::atomic<uint64_t> g_psoFallbacks{0};
static std::atomic<uint64_t> g_psoWrites{0};

static bool psoCacheDisabled() {
    static const bool off = [] {
        const char* e = getenv("THREEDOG_NATIVE_NO_PSO_CACHE");
        return e && (strcmp(e, "1") == 0 || strcmp(e, "true") == 0);
    }();
    return off || g_isSoftware || g_dir.empty();
}

struct HashBuf {
    std::vector<uint8_t> buf;
    void addBytes(const void* p, size_t n) {
        if (!p || n == 0) return;
        const auto* b = static_cast<const uint8_t*>(p);
        buf.insert(buf.end(), b, b + n);
    }
    template <class T> void addPod(const T& v) { addBytes(&v, sizeof(T)); }
    void addStr(const char* s) {
        uint32_t len = s ? (uint32_t)strlen(s) : 0;
        addPod(len);
        if (len) addBytes(s, len);
    }
    void addShader(const D3D12_SHADER_BYTECODE& bc) {
        uint64_t sz = (uint64_t)bc.BytecodeLength;
        addPod(sz);
        if (bc.pShaderBytecode && sz > 0) addBytes(bc.pShaderBytecode, (size_t)sz);
    }
    std::wstring finishWideHex32(wchar_t prefix) const {
        uint8_t digest[32] = {};
        if (BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0,
                       (PUCHAR)buf.data(), (ULONG)buf.size(), digest, sizeof digest) != 0) {
            return {};
        }
        wchar_t hex[35];
        hex[0] = prefix;
        hex[1] = L'_';
        static const wchar_t kHex[] = L"0123456789abcdef";
        for (int k = 0; k < 16; k++) {
            hex[2 + k * 2] = kHex[digest[k] >> 4];
            hex[2 + k * 2 + 1] = kHex[digest[k] & 0xF];
        }
        hex[34] = L'\0';
        return std::wstring(hex);
    }
};

// Private-data GUID storing the 32-byte SHA-256 of each serialized ID3D12RootSignature blob.
// {6D4B83E1-9F1A-4D87-A20E-7C55D1B4E901}
static const GUID kRootSigHashGuid = {
    0x6d4b83e1, 0x9f1a, 0x4d87, { 0xa2, 0x0e, 0x7c, 0x55, 0xd1, 0xb4, 0xe9, 0x01 }
};

static std::string hashAdapterKey(const AdapterKey& k) {
    HashBuf h;
    h.addStr("threedog-pipelib-v3");
    h.addPod(k);
    uint8_t digest[32] = {};
    if (BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0,
                   (PUCHAR)h.buf.data(), (ULONG)h.buf.size(), digest, sizeof digest) != 0) {
        return "default";
    }
    char hex[17];
    for (int i = 0; i < 8; i++) snprintf(hex + i * 2, 3, "%02x", digest[i]);
    hex[16] = '\0';
    return std::string(hex);
}

static void addRootSignatureHash(HashBuf& h, ID3D12RootSignature* rs) {
    if (!rs) {
        uint8_t zero = 0;
        h.addPod(zero);
        return;
    }
    uint8_t digest[32] = {};
    UINT sz = sizeof(digest);
    if (SUCCEEDED(rs->GetPrivateData(kRootSigHashGuid, &sz, digest)) && sz == sizeof(digest)) {
        uint8_t tag = 1;
        h.addPod(tag);
        h.addBytes(digest, sizeof(digest));
    } else {
        uint8_t tag = 2;
        h.addPod(tag);
    }
}

static void addBlendDesc(HashBuf& h, const D3D12_BLEND_DESC& b) {
    h.addPod(b.AlphaToCoverageEnable);
    h.addPod(b.IndependentBlendEnable);
    const UINT n = b.IndependentBlendEnable ? 8u : 1u;
    for (UINT k = 0; k < n; k++) {
        const auto& rt = b.RenderTarget[k];
        h.addPod(rt.BlendEnable);
        h.addPod(rt.LogicOpEnable);
        h.addPod(rt.SrcBlend);
        h.addPod(rt.DestBlend);
        h.addPod(rt.BlendOp);
        h.addPod(rt.SrcBlendAlpha);
        h.addPod(rt.DestBlendAlpha);
        h.addPod(rt.BlendOpAlpha);
        h.addPod(rt.LogicOp);
        h.addPod(rt.RenderTargetWriteMask);
    }
}

static void addDepthStencilOp(HashBuf& h, const D3D12_DEPTH_STENCILOP_DESC& op) {
    h.addPod(op.StencilFailOp);
    h.addPod(op.StencilDepthFailOp);
    h.addPod(op.StencilPassOp);
    h.addPod(op.StencilFunc);
}

static void addDepthStencilDesc(HashBuf& h, const D3D12_DEPTH_STENCIL_DESC& ds) {
    h.addPod(ds.DepthEnable);
    h.addPod(ds.DepthWriteMask);
    h.addPod(ds.DepthFunc);
    h.addPod(ds.StencilEnable);
    h.addPod(ds.StencilReadMask);
    h.addPod(ds.StencilWriteMask);
    addDepthStencilOp(h, ds.FrontFace);
    addDepthStencilOp(h, ds.BackFace);
}

static std::wstring hashGraphicsDesc(const D3D12_GRAPHICS_PIPELINE_STATE_DESC& d) {
    HashBuf h;
    h.buf.reserve(4096 + d.VS.BytecodeLength + d.PS.BytecodeLength);
    h.addStr("threedog-pso-v3-gfx");
    addRootSignatureHash(h, d.pRootSignature);
    h.addShader(d.VS);
    h.addShader(d.HS);
    h.addShader(d.DS);
    h.addShader(d.GS);
    h.addShader(d.PS);
    const UINT soEntries = d.StreamOutput.pSODeclaration ? d.StreamOutput.NumEntries : 0u;
    const UINT soStrides = d.StreamOutput.pBufferStrides ? d.StreamOutput.NumStrides : 0u;
    h.addPod(soEntries);
    h.addPod(soStrides);
    h.addPod(d.StreamOutput.RasterizedStream);
    for (UINT k = 0; k < soEntries; k++) {
        const auto& so = d.StreamOutput.pSODeclaration[k];
        h.addPod(so.Stream);
        h.addStr(so.SemanticName);
        h.addPod(so.SemanticIndex);
        h.addPod(so.StartComponent);
        h.addPod(so.ComponentCount);
        h.addPod(so.OutputSlot);
    }
    for (UINT k = 0; k < soStrides; k++) {
        h.addPod(d.StreamOutput.pBufferStrides[k]);
    }
    addBlendDesc(h, d.BlendState);
    h.addPod(d.SampleMask);
    h.addPod(d.RasterizerState);
    addDepthStencilDesc(h, d.DepthStencilState);
    const UINT ilCount = d.InputLayout.pInputElementDescs ? d.InputLayout.NumElements : 0u;
    h.addPod(ilCount);
    for (UINT k = 0; k < ilCount; k++) {
        const auto& e = d.InputLayout.pInputElementDescs[k];
        h.addStr(e.SemanticName);
        h.addPod(e.SemanticIndex);
        h.addPod(e.Format);
        h.addPod(e.InputSlot);
        h.addPod(e.AlignedByteOffset);
        h.addPod(e.InputSlotClass);
        h.addPod(e.InstanceDataStepRate);
    }
    h.addPod(d.IBStripCutValue);
    h.addPod(d.PrimitiveTopologyType);
    h.addPod(d.NumRenderTargets);
    for (UINT k = 0; k < 8; k++) h.addPod(d.RTVFormats[k]);
    h.addPod(d.DSVFormat);
    h.addPod(d.SampleDesc);
    h.addPod(d.NodeMask);
    h.addPod(d.Flags);
    return h.finishWideHex32(L'g');
}

static std::wstring hashComputeDesc(const D3D12_COMPUTE_PIPELINE_STATE_DESC& d) {
    HashBuf h;
    h.buf.reserve(1024 + d.CS.BytecodeLength);
    h.addStr("threedog-pso-v3-cs");
    addRootSignatureHash(h, d.pRootSignature);
    h.addShader(d.CS);
    h.addPod(d.NodeMask);
    h.addPod(d.Flags);
    return h.finishWideHex32(L'c');
}

static void storePipeline(const std::wstring& key, ID3D12PipelineState* pso) {
    if (key.empty() || !pso) return;
    std::unique_lock<std::shared_mutex> lk(g_psoMutex);
    // Concurrent misses may compile the same key before the first store.
    if (!g_lib || g_storedKeys.count(key)) return;
    if (SUCCEEDED(g_lib->StorePipeline(key.c_str(), pso))) {
        g_storedKeys.insert(key);
        g_libDirty = true;
    }
}

static std::filesystem::path fallbackPsoCachePath(const std::string& filename) {
    const wchar_t* isolated = _wgetenv(L"THREEDOG_NATIVE_PSO_DIR");
    if (isolated && *isolated) return {}; // Never read or write the user's fallback for an isolated run.
    const wchar_t* localAppData = _wgetenv(L"LOCALAPPDATA");
    if (!localAppData || !localAppData[0]) return {};
    return std::filesystem::path(localAppData) / L"threedog" / L"pso-cache" / filename;
}

static bool writePsoFile(const std::filesystem::path& target, const std::vector<uint8_t>& out) {
    if (target.empty()) return false;
    std::error_code ec;
    std::filesystem::create_directories(target.parent_path(), ec);
    if (ec) return false;
    auto tmp = target;
    tmp += "." + std::to_string(GetCurrentProcessId()) + ".tmp";
    {
        std::ofstream f(tmp, std::ios::binary);
        if (!f) return false;
        f.write(reinterpret_cast<const char*>(out.data()), (std::streamsize)out.size());
        if (!f.good()) { f.close(); std::filesystem::remove(tmp, ec); return false; }
    }
    if (MoveFileExW(tmp.c_str(), target.c_str(), MOVEFILE_REPLACE_EXISTING)) return true;
    std::filesystem::remove(tmp, ec);
    return false;
}

static bool serializeLibraryLocked() {
    if (!g_lib || !g_libDirty || g_libPath.empty()) return false;
    SIZE_T sz = g_lib->GetSerializedSize();
    if (sz == 0 || sz > 512ull * 1024 * 1024) return false;
    std::vector<uint8_t> out(sz);
    if (FAILED(g_lib->Serialize(out.data(), sz))) return false;
    if (writePsoFile(g_libPath, out)) {
        g_libDirty = false;
        g_psoWrites.fetch_add(1, std::memory_order_relaxed);
        return true;
    }
    auto fb = fallbackPsoCachePath(g_libPath.filename().string());
    if (!fb.empty() && fb != g_libPath && writePsoFile(fb, out)) {
        g_libPath = fb;
        g_libDirty = false;
        g_psoWrites.fetch_add(1, std::memory_order_relaxed);
        return true;
    }
    return false;
}

} // namespace

void psoCacheInit(void* nativeDevice, uint32_t vendorId, uint32_t deviceId, uint32_t subSysId, uint32_t revision, uint64_t driverVersion) {
    std::unique_lock<std::shared_mutex> lk(g_psoMutex);
    g_lib.Reset();
    g_libBlob.clear();
    g_libDirty = false;
    g_storedKeys.clear();
    g_adapterKey = { vendorId, deviceId, subSysId, revision, driverVersion };
    if (psoCacheDisabled() || !nativeDevice) return;

    auto* dev = static_cast<ID3D12Device*>(nativeDevice);
    ComPtr<ID3D12Device1> dev1;
    if (FAILED(dev->QueryInterface(IID_PPV_ARGS(&dev1))) || !dev1) return;

    const std::string libName = "lib-" + hashAdapterKey(g_adapterKey) + ".pipelib";
    const wchar_t* isolated = _wgetenv(L"THREEDOG_NATIVE_PSO_DIR");
    const auto cacheDir = isolated && *isolated ? std::filesystem::path(isolated) : g_dir / "pso-cache";
    g_libPath = cacheDir / libName;
    const auto fbPath = fallbackPsoCachePath(libName);
    std::error_code ec;

    auto tryLoadLibrary = [&](const std::filesystem::path& path) -> bool {
        if (path.empty() || !std::filesystem::exists(path, ec)) return false;
        std::vector<uint8_t> blob;
        std::ifstream f(path, std::ios::binary | std::ios::ate);
        if (!f) return false;
        auto sz = f.tellg();
        if (sz <= 0 || sz > 512ll * 1024 * 1024) return false;
        blob.resize((size_t)sz);
        f.seekg(0, std::ios::beg);
        if (!f.read(reinterpret_cast<char*>(blob.data()), sz)) return false;
        ComPtr<ID3D12PipelineLibrary1> loaded;
        HRESULT hr = dev1->CreatePipelineLibrary(blob.data(), blob.size(), IID_PPV_ARGS(&loaded));
        if (SUCCEEDED(hr) && loaded) {
            g_libBlob = std::move(blob);
            g_lib = std::move(loaded);
            return true;
        }
        g_psoFallbacks.fetch_add(1, std::memory_order_relaxed);
        return false;
    };

    if (tryLoadLibrary(g_libPath)) return;
    if (!fbPath.empty() && fbPath != g_libPath && tryLoadLibrary(fbPath)) {
        g_libPath = fbPath;
        return;
    }
    if (SUCCEEDED(dev1->CreatePipelineLibrary(nullptr, 0, IID_PPV_ARGS(&g_lib))) && g_lib) {
        g_libDirty = false;
    }
}

void psoCacheFlush() {
    std::unique_lock<std::shared_mutex> lk(g_psoMutex);
    serializeLibraryLocked();
}

void psoCacheShutdown() {
    std::unique_lock<std::shared_mutex> lk(g_psoMutex);
    serializeLibraryLocked();
    g_lib.Reset();
    g_libBlob.clear();
    g_libDirty = false;
    g_storedKeys.clear();
}

void psoCacheGetStats(uint64_t& hits, uint64_t& misses, uint64_t& fallbacks, uint64_t& writes) {
    hits = g_psoHits.load(std::memory_order_relaxed);
    misses = g_psoMisses.load(std::memory_order_relaxed);
    fallbacks = g_psoFallbacks.load(std::memory_order_relaxed);
    writes = g_psoWrites.load(std::memory_order_relaxed);
}

Napi::Value FlushPsoCache(const Napi::CallbackInfo& i) {
    psoCacheFlush();
    return i.Env().Undefined();
}

extern "C" void threedogTagRootSignature(ID3D12RootSignature* rs, const void* blob, size_t size) {
    if (!rs || !blob || size == 0) return;
    uint8_t digest[32] = {};
    if (BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0,
                   (PUCHAR)blob, (ULONG)size, digest, sizeof digest) == 0) {
        rs->SetPrivateData(kRootSigHashGuid, sizeof(digest), digest);
    }
}

// Striped mutex table preventing concurrent ID3D12PipelineLibrary::Load*Pipeline calls on the same key
// (D3D12 spec forbids unsynchronized concurrent loads of the same PSO name). Lock order: g_psoMutex -> g_keyLoadMu[stripe].
static std::mutex g_keyLoadMu[64];

extern "C" HRESULT threedogCreateGraphicsPSO(ID3D12Device* dev, D3D12_GRAPHICS_PIPELINE_STATE_DESC* desc, ID3D12PipelineState** outPso) {
    if (!dev || !desc || !outPso) return E_INVALIDARG;
    if (psoCacheDisabled()) {
        return dev->CreateGraphicsPipelineState(desc, IID_PPV_ARGS(outPso));
    }
    const std::wstring key = hashGraphicsDesc(*desc);
    if (!key.empty()) {
        std::shared_lock<std::shared_mutex> lk(g_psoMutex);
        if (g_lib) {
            std::lock_guard<std::mutex> keyLk(g_keyLoadMu[std::hash<std::wstring>{}(key) & 63]);
            HRESULT hr = g_lib->LoadGraphicsPipeline(key.c_str(), desc, IID_PPV_ARGS(outPso));
            if (SUCCEEDED(hr) && *outPso) {
                g_psoHits.fetch_add(1, std::memory_order_relaxed);
                return hr;
            }
            *outPso = nullptr;
        }
    }
    g_psoMisses.fetch_add(1, std::memory_order_relaxed);
    HRESULT hr = dev->CreateGraphicsPipelineState(desc, IID_PPV_ARGS(outPso));
    if (SUCCEEDED(hr)) storePipeline(key, *outPso);
    return hr;
}

extern "C" HRESULT threedogCreateComputePSO(ID3D12Device* dev, D3D12_COMPUTE_PIPELINE_STATE_DESC* desc, ID3D12PipelineState** outPso) {
    if (!dev || !desc || !outPso) return E_INVALIDARG;
    if (psoCacheDisabled()) {
        return dev->CreateComputePipelineState(desc, IID_PPV_ARGS(outPso));
    }
    const std::wstring key = hashComputeDesc(*desc);
    if (!key.empty()) {
        std::shared_lock<std::shared_mutex> lk(g_psoMutex);
        if (g_lib) {
            std::lock_guard<std::mutex> keyLk(g_keyLoadMu[std::hash<std::wstring>{}(key) & 63]);
            HRESULT hr = g_lib->LoadComputePipeline(key.c_str(), desc, IID_PPV_ARGS(outPso));
            if (SUCCEEDED(hr) && *outPso) {
                g_psoHits.fetch_add(1, std::memory_order_relaxed);
                return hr;
            }
            *outPso = nullptr;
        }
    }
    g_psoMisses.fetch_add(1, std::memory_order_relaxed);
    HRESULT hr = dev->CreateComputePipelineState(desc, IID_PPV_ARGS(outPso));
    if (SUCCEEDED(hr)) storePipeline(key, *outPso);
    return hr;
}
