// Buffers, textures, samplers, GPU mipmap generation, readback, and descriptor table allocation.
// 往 GPU 送活的部分（写、拷贝、mip、回读、状态转换）都录进渲染图（graph.cpp），回放时才落到命令列表
#include "common.h"
#include <algorithm>
#include <cstring>
#include <tuple>
using namespace nvrhi;

std::unordered_map<uint32_t, ResourceHandle> g_res;
std::unordered_map<uint32_t, HandleKind> g_handleKind;
std::unordered_map<uint32_t, uint32_t> g_uavMip;
std::unordered_set<uint32_t> g_uavReadOnly;
std::unordered_map<uint32_t, UniformEntry> g_uniforms;
std::unordered_map<uint32_t, uint32_t> g_heapIdx;
std::unordered_map<uint32_t, uint32_t> g_viewParent;
std::unordered_map<uint32_t, uint32_t> g_slotNum;
std::unordered_map<uint32_t, uint8_t> g_slotKind;
std::vector<uint32_t> g_resFree, g_sampFree;
IndirectHandles g_indirectIds;
std::unordered_map<uint32_t, uint32_t> g_indirectParents;
bool g_indirectDirty = false;
uint32_t g_next = 1;
uint64_t g_releaseEpoch = 1;
uint32_t g_recentReleases[ReleaseHistorySize]{};

static uint32_t parentOf(uint32_t id) {
    auto it = g_viewParent.find(id);
    return it != g_viewParent.end() ? it->second : id;
}

void markIndirectAdded(uint32_t id) {
    auto kind = g_handleKind.find(id);
    const bool raw = kind != g_handleKind.end() && kind->second == HandleKind::RawBuffer;
    auto& ids = raw ? g_indirectIds.geometry : g_indirectIds.views;
    if (ids.insert(id).second) {
        g_indirectParents[parentOf(id)]++;
        if (raw) rgRegisterGeometry(id);
    } else if (raw) return;
    g_indirectDirty = true;
}

void markIndirectRemoved(uint32_t id) {
    if (g_indirectIds.erase(id)) {
        uint32_t p = parentOf(id);
        auto it = g_indirectParents.find(p);
        if (it != g_indirectParents.end()) {
            if (it->second <= 1) g_indirectParents.erase(it);
            else it->second--;
        }
    }
}

void touchIndirectParent(uint32_t resId) {
    if (resId == 0) return;
    if (g_indirectParents.count(parentOf(resId)) > 0) g_indirectDirty = true;
}

// 资源槽从 1 开始：槽 0（堆索引 0）是 device.cpp 写好的常驻空描述符，代表「没有资源」
static uint32_t g_resNext = 1, g_sampNext = 0;
static StagingTextureHandle g_readbackTex;
static uint32_t g_readbackTexW = 0, g_readbackTexH = 0;
static Format g_readbackTexFmt = Format::UNKNOWN;

static FullscreenPass g_blit;
// 按（尺寸, 格式, 初始状态）缓存的临时 RT；lastUse = 最近一次被要的帧号，evictScratch2D 把久未用的放掉（窗口尺寸换过就不再留旧尺寸那张整幅 RT）
struct Scratch2D { TextureHandle tex; uint64_t lastUse = 0; };
static std::map<std::tuple<uint32_t, uint32_t, int, int>, Scratch2D> g_scratch2d;
static uint64_t g_scratchFrame = 0;

static BindingLayoutHandle g_mipLayout;
static ComputePipelineHandle g_mipPso2D;
static ComputePipelineHandle g_mipPsoArr;
static ComputePipelineHandle g_mipPso3D;
static SamplerHandle g_mipSampler;
static std::unordered_map<uint32_t, std::vector<BindingSetHandle>> g_mipBindings;
uint32_t mipBindingCount() { return (uint32_t)g_mipBindings.size(); }

void cleanupResources() {
    g_resFree.clear();
    g_sampFree.clear();
    g_resNext = 1;
    g_sampNext = 0;
    g_readbackTex = nullptr;
    g_readbackTexW = g_readbackTexH = 0;
    g_readbackTexFmt = Format::UNKNOWN;
}

void cleanupMipmaps() {
    g_mipBindings.clear();
    g_mipPso2D = nullptr; g_mipPsoArr = nullptr; g_mipPso3D = nullptr;
    g_mipLayout = nullptr; g_mipSampler = nullptr;
    g_blit = FullscreenPass{};
    g_scratch2d.clear();
}

static uint32_t allocSlot(std::vector<uint32_t>& freeList, uint32_t& next, uint32_t cap, const char* kind) {
    if (!freeList.empty()) { uint32_t s = freeList.back(); freeList.pop_back(); return s; }
    reclaimCompletedSlots();
    if (!freeList.empty()) { uint32_t s = freeList.back(); freeList.pop_back(); return s; }
    if (next >= cap) {
        reclaimOldestInFlightSlot();
        if (!freeList.empty()) { uint32_t s = freeList.back(); freeList.pop_back(); return s; }
        if (g_passes.empty()) {
            flushAndWait();
            if (!freeList.empty()) { uint32_t s = freeList.back(); freeList.pop_back(); return s; }
        }
        fail(std::string("bindless ") + kind + " table full");
    }
    return next++;
}
uint32_t allocResSlot() { return allocSlot(g_resFree, g_resNext, kPersistResCap, "resource"); }

// 浸泡测试读数（examples/soak-check.mjs）：存活句柄数与持久描述符槽占用。N 轮循环后这些必须回到平稳值，句柄 id 不复用所以只数存活的
Napi::Value ResourceStats(const Napi::CallbackInfo& i) {
    auto out = Napi::Object::New(i.Env());
    out.Set("handles", Napi::Number::New(i.Env(), (double)g_res.size()));
    out.Set("uniforms", Napi::Number::New(i.Env(), (double)g_uniforms.size()));
    out.Set("uniformUploadBytes", Napi::Number::New(i.Env(), (double)g_uniformStats.uploadBytes));
    out.Set("uniformReuseBytes", Napi::Number::New(i.Env(), (double)g_uniformStats.reuseBytes));
    out.Set("uniformDescriptorReuses", Napi::Number::New(i.Env(), (double)g_uniformStats.descriptorReuses));
    out.Set("uniformResidentHits", Napi::Number::New(i.Env(), (double)g_uniformStats.residentHits));
    out.Set("uniformResidentBytes", Napi::Number::New(i.Env(), (double)g_uniformStats.residentBytes));
    out.Set("uniformPromotedBytes", Napi::Number::New(i.Env(), (double)g_uniformStats.promotedBytes));
    out.Set("resSlotsUsed", Napi::Number::New(i.Env(), (double)(g_resNext - 1 - g_resFree.size())));
    out.Set("resSlotsCap", Napi::Number::New(i.Env(), (double)kPersistResCap));
    out.Set("sampSlotsUsed", Napi::Number::New(i.Env(), (double)(g_sampNext - g_sampFree.size())));
    out.Set("framebuffers", Napi::Number::New(i.Env(), (double)g_fbCache.size()));
    out.Set("readbacks", Napi::Number::New(i.Env(), (double)readbackCount()));
    return out;
}

static uint32_t heapIndexOf(SlotTable table, uint32_t slot) {
    return (table == SlotTable::Res ? g_resTable : g_sampTable)->getFirstDescriptorIndexInHeap() + slot;
}

// 分配一个槽并写好描述符；写失败时槽直接还回空闲表（GPU 从没见过它）
static uint32_t allocWrittenSlot(SlotTable table, const SlotWriter& write) {
    bool res = table == SlotTable::Res;
    uint32_t slot = res ? allocResSlot() : allocSlot(g_sampFree, g_sampNext, g_sampTable->getCapacity(), "sampler");
    try {
        write(slot, heapIndexOf(table, slot));
    } catch (...) {
        (res ? g_resFree : g_sampFree).push_back(slot);
        throw;
    }
    return slot;
}

uint32_t registerHandle(ResourceHandle r, HandleKind kind, SlotTable table, const SlotWriter& write) {
    uint32_t slot = allocWrittenSlot(table, write);
    uint32_t id = put(r, kind);
    g_slotKind[id] = (uint8_t)table;
    g_slotNum[id] = slot;
    g_heapIdx[id] = heapIndexOf(table, slot);
    return id;
}

void rewriteSlot(uint32_t id, const SlotWriter& write) { write(g_slotNum.at(id), g_heapIdx.at(id)); }

uint32_t stageResSlot(const SlotWriter& write) {
    return allocWrittenSlot(SlotTable::Res, write);
}

void cancelStagedResSlot(uint32_t slot) {
    g_resFree.push_back(slot);
}

void commitStagedResSlot(uint32_t id, uint32_t newSlot) {
    auto& fs = g_frames[g_frameIdx];
    fs.pendingResFree.push_back(g_slotNum.at(id));
    g_slotNum[id] = newSlot;
    g_heapIdx[id] = heapIndexOf(SlotTable::Res, newSlot);
}

SlotWriter textureSrvWriter(ITexture* tex) {
    return [tex](uint32_t slot, uint32_t) {
        if (!g_nv->writeDescriptorTable(g_resTable, BindingSetItem::Texture_SRV(slot, tex))) {
            fail("writeDescriptorTable(Texture_SRV) failed");
        }
    };
}

// 一次 draw / dispatch 的一个绑定：uniform 录制时上传到每帧环形缓冲，其余由 rgBinding 同时登记读写和要的状态
uint32_t resolveBinding(uint32_t id, bool* drawPage, DrawReads* reads) {
    // A stream cannot release handles, swap stand-ins or split a graphics
    // pass. Reuse only a read already declared in this exact graph scope.
    auto* slot = reads ? &reads->slots[id % std::size(reads->slots)] : nullptr;
    if (slot && id && slot->id == id) { ++reads->hits; return slot->heap; }
    auto uit = g_uniforms.find(id);
    if (uit != g_uniforms.end()) return drawPage ? resolveDrawUniform(id, uit->second, *drawPage) : uploadUniform(uit->second);
    const uint32_t source = id;
    id = rgStandIn(id);   // 关掉的节点的输出贴图读的是替身（graph_cull.cpp）
    const auto kind = rgBinding(id);
    auto hit = g_heapIdx.find(id);
    if (hit == g_heapIdx.end()) fail("binding handle " + std::to_string(id) + " has no bindless descriptor");
    if (reads) {
        if (kind == HandleKind::TextureUav || kind == HandleKind::StorageUav) {
            reads->reset(reads->fb);
        } else if (source == id && (kind == HandleKind::Sampler ||
                   (kind == HandleKind::TextureSrv && !g_indirectParents.count(id)))) {
            *slot = { id, hit->second };
        }
    }
    return hit->second;
}

Format textureFormat(const std::string& f) {
    static const std::map<std::string, Format> m = {
        {"bgra8unorm", Format::BGRA8_UNORM}, {"rgba8unorm", Format::RGBA8_UNORM}, {"rgba8unorm-srgb", Format::SRGBA8_UNORM}, {"bgra8unorm-srgb", Format::SBGRA8_UNORM},
        {"rgba16float", Format::RGBA16_FLOAT}, {"rgba32float", Format::RGBA32_FLOAT}, {"r8unorm", Format::R8_UNORM}, {"rg8unorm", Format::RG8_UNORM},
        {"r16float", Format::R16_FLOAT}, {"rg16float", Format::RG16_FLOAT}, {"rg32float", Format::RG32_FLOAT}, {"r32float", Format::R32_FLOAT},
        {"r8uint", Format::R8_UINT}, {"rg8uint", Format::RG8_UINT}, {"rgba8uint", Format::RGBA8_UINT},
        {"r16uint", Format::R16_UINT}, {"rg16uint", Format::RG16_UINT}, {"rgba16uint", Format::RGBA16_UINT},
        {"r32uint", Format::R32_UINT}, {"rg32uint", Format::RG32_UINT}, {"rgba32uint", Format::RGBA32_UINT},
        {"r32sint", Format::R32_SINT}, {"rg32sint", Format::RG32_SINT}, {"rgba32sint", Format::RGBA32_SINT},
        {"rg11b10ufloat", Format::R11G11B10_FLOAT},
        {"rgb9e5ufloat", Format::R9G9B9E5_SHAREDEXP},   // 4 B/texel 共享指数 HDR：可采样可过滤、不可渲染；NVRHI 本身没有，addon/CMakeLists.txt 补进构建目录的副本
        {"depth16unorm", Format::D16}, {"depth24plus", Format::D32}, {"depth32float", Format::D32}, {"depth24plus-stencil8", Format::D24S8},
        {"depth32float-stencil8", Format::D32S8},   // three 在反向深度下把带模板的深度换成这个（浮点深度才有反向的精度）
        {"bc1-rgba-unorm", Format::BC1_UNORM}, {"bc1-rgba-unorm-srgb", Format::BC1_UNORM_SRGB},
        {"bc2-rgba-unorm", Format::BC2_UNORM}, {"bc2-rgba-unorm-srgb", Format::BC2_UNORM_SRGB},
        {"bc3-rgba-unorm", Format::BC3_UNORM}, {"bc3-rgba-unorm-srgb", Format::BC3_UNORM_SRGB},
        {"bc4-r-unorm", Format::BC4_UNORM}, {"bc4-r-snorm", Format::BC4_SNORM},
        {"bc5-rg-unorm", Format::BC5_UNORM}, {"bc5-rg-snorm", Format::BC5_SNORM},
        {"bc6h-rgb-ufloat", Format::BC6H_UFLOAT}, {"bc6h-rgb-float", Format::BC6H_SFLOAT},
        {"bc7-rgba-unorm", Format::BC7_UNORM}, {"bc7-rgba-unorm-srgb", Format::BC7_UNORM_SRGB}};
    auto it = m.find(f);
    if (it == m.end()) fail("texture format '" + f + "'");
    return it->second;
}

static Format nonSrgbUavAlias(Format fmt) {
    if (fmt == Format::SRGBA8_UNORM) return Format::RGBA8_UNORM;
    if (fmt == Format::SBGRA8_UNORM) return Format::BGRA8_UNORM;
    return Format::UNKNOWN;
}

// 贴图的存储视图：一个 mip、全部层（3D 贴图的 UAV 按 mip 取整个深度）
SlotWriter textureUavWriter(ITexture* tex, uint32_t mip) {
    return [tex, mip](uint32_t slot, uint32_t) {
        const auto& td = tex->getDesc();
        uint32_t numSlices = td.dimension == TextureDimension::Texture3D ? 1 : td.arraySize;
        if (!g_nv->writeDescriptorTable(g_resTable, BindingSetItem::Texture_UAV(
            slot, tex, nonSrgbUavAlias(td.format), TextureSubresourceSet(mip, 1, 0, numSlices)))) {
            fail("writeDescriptorTable(Texture_UAV) failed");
        }
    };
}

Napi::Value CreateBuffer(const Napi::CallbackInfo& i) {
    uint64_t byteSize = u64(i[0], "createBuffer byteSize");
    std::string kind = str(i[1]);
    if (kind == "uniform") {
        uint32_t id = g_next++;
        size_t aligned = std::max<size_t>(256, ((size_t)byteSize + 255) & ~255ull);
        UniformEntry u;
        u.data.assign(aligned, 0);
        g_uniforms[id] = std::move(u);
        g_handleKind[id] = HandleKind::UniformBuffer;
        return Napi::Number::New(i.Env(), id);
    }

    BufferDesc d; d.byteSize = byteSize ? byteSize : 4;
    d.keepInitialState = true; d.debugName = kind;
    HandleKind hk = HandleKind::RawBuffer;
    if (kind == "vertex") {
        d.byteSize = (d.byteSize + 3) & ~3ull;
        d.isVertexBuffer = true; d.isAccelStructBuildInput = true; d.canHaveRawViews = true;
        d.initialState = ResourceStates::VertexBuffer | ResourceStates::ShaderResource;
    } else if (kind == "index") {
        d.byteSize = (d.byteSize + 3) & ~3ull;
        d.isIndexBuffer = true; d.isAccelStructBuildInput = true; d.canHaveRawViews = true;
        d.initialState = ResourceStates::IndexBuffer | ResourceStates::ShaderResource;
    } else if (kind == "structured") {
        d.structStride = u32(i[2], "createBuffer stride");
        if (d.structStride == 0) fail("createBuffer structured stride must be positive");
        d.initialState = ResourceStates::ShaderResource;
        hk = HandleKind::StructuredBuffer;
    } else fail("buffer kind '" + kind + "'");

    auto buf = g_nv->createBuffer(d);
    if (!buf) { dumpDebug(); fail("createBuffer failed"); }
    bool structured = hk == HandleKind::StructuredBuffer;
    IBuffer* b = buf.Get();
    uint32_t id = registerHandle(buf, hk, SlotTable::Res, [b, structured](uint32_t slot, uint32_t) {
        if (!g_nv->writeDescriptorTable(g_resTable, structured ? BindingSetItem::StructuredBuffer_SRV(slot, b) : BindingSetItem::RawBuffer_SRV(slot, b))) {
            fail("writeDescriptorTable(Buffer_SRV) failed");
        }
    });
    return Napi::Number::New(i.Env(), id);
}

Napi::Value WriteBuffer(const Napi::CallbackInfo& i) {
    if (!i[2].IsTypedArray()) fail("writeBuffer expects TypedArray");
    void* data = nullptr; size_t len = 0; napi_typedarray_type ty;
    napi_get_typedarray_info(i.Env(), i[2], &ty, &len, &data, nullptr, nullptr);
    size_t byteLen = i[2].As<Napi::TypedArray>().ByteLength();
    if (byteLen == 0) return i.Env().Undefined();
    if (!data) fail("writeBuffer null data pointer");
    uint32_t id = u32(i[0], "writeBuffer handle");
    uint64_t offset = u64(i[1], "writeBuffer offset");

    auto uit = g_uniforms.find(id);
    if (uit != g_uniforms.end()) {
        auto& u = uit->second;
        if (!inRange(offset, byteLen, u.data.size())) fail("writeBuffer uniform range out of bounds");
        u.write(offset, data, byteLen);
        return i.Env().Undefined();
    }

    auto* buf = get<IBuffer>(id);
    if (!inRange(offset, byteLen, buf->getDesc().byteSize)) fail("writeBuffer range out of bounds");
    {
        // JS 的数据随时会被改写，录制时拷一份，回放时交给 NVRHI 的上传缓冲
        RgScope scope;
        rgUseBuf(id, buf, ResourceStates::CopyDest);
        std::vector<uint8_t> copy(static_cast<uint8_t*>(data), static_cast<uint8_t*>(data) + byteLen);
        rgFn([buf, copy = std::move(copy), offset] { g_cl->writeBuffer(buf, copy.data(), copy.size(), offset); }, byteLen);
    }
    touchIndirectParent(id);
    return i.Env().Undefined();
}

Napi::Value CreateTexture(const Napi::CallbackInfo& i) {
    TextureDesc d; d.width = (uint32_t)num(i[0]); d.height = (uint32_t)num(i[1]); d.format = textureFormat(str(i[2]));
    if (d.width == 0 || d.height == 0) fail("createTexture with zero dimensions");
    d.isRenderTarget = i[3].As<Napi::Boolean>().Value(); d.mipLevels = i.Length() > 4 ? std::max<uint32_t>(1, (uint32_t)num(i[4])) : 1;
    bool isStorage = false, external = false;
    uint32_t sampleCount = 1;
    float clearDepth = 1.f;   // 深度贴图的优化清除值：JS 按渲染器的深度方向传远处深度（反向深度 0，正向 1），清除值对上才走快速清除
    if (i.Length() > 5 && i[5].IsObject()) {
        auto opts = i[5].As<Napi::Object>();
        std::string dim = at(opts, "dimension").IsString() ? str(at(opts, "dimension")) : "2d";
        if (dim == "cube") {
            d.dimension = TextureDimension::TextureCube;
            d.arraySize = 6;
        } else if (dim == "3d") {
            d.dimension = TextureDimension::Texture3D;
            d.depth = at(opts, "depth").IsNumber() ? (uint32_t)num(at(opts, "depth")) : 1;
        } else if (dim == "2d-array") {
            d.dimension = TextureDimension::Texture2DArray;
            d.arraySize = at(opts, "depth").IsNumber() ? (uint32_t)num(at(opts, "depth")) : 1;
        } else if (dim != "2d") {
            fail("texture dimension '" + dim + "'");
        }
        if (at(opts, "storage").IsBoolean() && at(opts, "storage").As<Napi::Boolean>().Value()) isStorage = true;
        external = at(opts, "external").IsBoolean() && at(opts, "external").As<Napi::Boolean>().Value();
        if (at(opts, "sampleCount").IsNumber()) sampleCount = std::max<uint32_t>(1, (uint32_t)num(at(opts, "sampleCount")));
        if (at(opts, "clearDepth").IsNumber()) clearDepth = (float)num(at(opts, "clearDepth"));
    }
    if (sampleCount > 1) {
        d.sampleCount = sampleCount;
        d.dimension = (d.dimension == TextureDimension::Texture2DArray) ? TextureDimension::Texture2DMSArray : TextureDimension::Texture2DMS;
        d.mipLevels = 1;
    }
    d.initialState = ResourceStates::ShaderResource; d.keepInitialState = true; d.debugName = "texture";
    const auto& fi = getFormatInfo(d.format);
    bool depth = fi.hasDepth;
    bool isCompressed = fi.blockSize > 1;
    bool isSrgbColor = d.format == Format::SRGBA8_UNORM || d.format == Format::SBGRA8_UNORM;
    // RGB9E5：D3D12 不支持它做 UAV 和渲染目标，只能采样；带 mip 的贴图靠逐级上传，不能 GPU 生成 mip
    bool sampleOnly = d.format == Format::R9G9B9E5_SHAREDEXP;
    if (sampleOnly && (d.isRenderTarget || isStorage)) fail("texture format 'rgb9e5ufloat' is sample-only: it cannot be a render target or storage texture");
    if (depth) d.isTypeless = true;   // typeless resource format allows binding depth as both DSV and SRV
    if (d.isRenderTarget) {
        d.useClearValue = true; d.clearValue = depth ? Color(clearDepth) : Color(0.f);
        if (sampleCount == 1 && !depth && !isCompressed) d.isUAV = true;
    }
    if (sampleCount == 1 && (isStorage || (d.mipLevels > 1 && !depth && !isCompressed && !sampleOnly))) {
        d.isUAV = true;
    }
    // Typeless sRGB resource keeps sRGB SRV/RTV while allowing a non-sRGB UNORM UAV alias for GPU mipmaps.
    if (d.isUAV && isSrgbColor) d.isTypeless = true;
    auto tex = g_nv->createTexture(d);
    if (!tex) { dumpDebug(); fail("createTexture failed"); }
    uint32_t id = registerHandle(tex, HandleKind::TextureSrv, SlotTable::Res, textureSrvWriter(tex));
    aliasTextureCreated(id, tex);
    if (external) aliasPin(id);
    return Napi::Number::New(i.Env(), id);
}

Napi::Value CreateTextureUav(const Napi::CallbackInfo& i) {
    uint32_t texId = u32(i[0], "createTextureUav handle");
    auto kit = g_handleKind.find(texId);
    if (kit == g_handleKind.end() || kit->second != HandleKind::TextureSrv) fail("createTextureUav expects a texture handle");
    auto* tex = get<ITexture>(texId);
    uint32_t mip = i.Length() > 1 && i[1].IsNumber() ? u32(i[1], "createTextureUav mip") : 0;
    // 只读视图：着色器只读这张存储贴图（WGSL 的 read 访问）。描述符跟读写视图一样是 UAV，只是图据此在连续只读之间不放 UAV 屏障（graph.cpp uavBarrierMode）
    bool readOnly = i.Length() > 2 && i[2].IsBoolean() && i[2].As<Napi::Boolean>().Value();
    if (mip >= tex->getDesc().mipLevels) fail("createTextureUav mip out of range");
    if (!tex->getDesc().isUAV) fail("createTextureUav on a texture created without storage usage");
    uint32_t id = registerHandle(g_res[texId], HandleKind::TextureUav, SlotTable::Res, textureUavWriter(tex, mip));
    g_viewParent[id] = texId;   // 图里按贴图本体算读写
    g_uavMip[id] = mip;
    if (readOnly) g_uavReadOnly.insert(id);
    // shortcut: 有存储视图的贴图不参与别名（钉住；已在堆里的帧末搬出，swapTexture 会把各存储视图一起换到新贴图）。
    // 等 compute 写的大张临时贴图（比如 GTAO / 光追的全分辨率中间结果）多到值得省时，再让它们也进别名堆
    aliasPin(texId);
    return Napi::Number::New(i.Env(), id);
}

Napi::Value WriteTexture(const Napi::CallbackInfo& i) {
    if (!i[3].IsTypedArray()) fail("writeTexture expects TypedArray");
    uint32_t id = u32(i[0], "writeTexture handle");
    auto* t = get<ITexture>(id);
    const auto& td = t->getDesc();
    auto v = i[3].As<Napi::TypedArray>();
    uint32_t w = u32(i[1], "writeTexture width"), h = u32(i[2], "writeTexture height");
    uint32_t mip = i.Length() > 4 ? u32(i[4], "writeTexture mip") : 0;
    uint32_t slice = i.Length() > 5 ? u32(i[5], "writeTexture slice") : 0;
    if (w == 0 || h == 0) fail("writeTexture zero dimensions");
    if (mip >= td.mipLevels) fail("writeTexture mip level out of range");
    uint32_t maxSlices = td.dimension == TextureDimension::Texture3D ? 1u : td.arraySize;
    if (slice >= maxSlices) fail("writeTexture array slice out of range");

    const auto& fi = getFormatInfo(td.format);
    size_t blocksX = ((size_t)w + fi.blockSize - 1) / fi.blockSize;
    size_t blocksY = ((size_t)h + fi.blockSize - 1) / fi.blockSize;
    // NVRHI 的 writeTexture 总是写整级 mip（按该级的块行数从数据里拷），所以数据必须正好是一整级：
    // w、h 按块数取整后要等于该级尺寸，否则少给的行会从 JS 数据末尾之外读
    uint32_t mw = std::max(1u, td.width >> mip), mh = std::max(1u, td.height >> mip);
    if (blocksX != ((size_t)mw + fi.blockSize - 1) / fi.blockSize || blocksY != ((size_t)mh + fi.blockSize - 1) / fi.blockSize) {
        fail("writeTexture " + std::to_string(w) + "x" + std::to_string(h) + " does not match mip " + std::to_string(mip) +
             " size " + std::to_string(mw) + "x" + std::to_string(mh) + " (only whole mip levels can be written)");
    }
    size_t row = blocksX * fi.bytesPerBlock;
    size_t depthPitch = row * blocksY;
    size_t depthSlices = td.dimension == TextureDimension::Texture3D ? std::max(1u, td.depth >> mip) : 1u;
    size_t requiredBytes = depthPitch * depthSlices;
    if (v.ByteLength() < requiredBytes) {
        fail("writeTexture data too small (" + std::to_string(v.ByteLength()) + " < " + std::to_string(requiredBytes) + ")");
    }
    void* basePtr = v.ArrayBuffer().Data();
    if (!basePtr) fail("writeTexture null data pointer");

    {
        RgScope scope;
        rgUseTex(id, t, TextureSubresourceSet(mip, 1, td.dimension == TextureDimension::Texture3D ? 0 : slice, 1), ResourceStates::CopyDest);
        const uint8_t* src = static_cast<uint8_t*>(basePtr) + v.ByteOffset();
        std::vector<uint8_t> copy(src, src + requiredBytes);
        rgFn([t, slice, mip, copy = std::move(copy), row, depthPitch] { g_cl->writeTexture(t, slice, mip, copy.data(), row, depthPitch); }, requiredBytes);
    }
    touchIndirectParent(id);
    // Accepted graph payload, excluding unused source capacity and padding.
    return Napi::Number::New(i.Env(), double(requiredBytes));
}

ITexture* scratchTexture2D(uint32_t w, uint32_t h, Format fmt, ResourceStates initial, const char* name) {
    auto& entry = g_scratch2d[std::make_tuple(w, h, (int)fmt, (int)initial)];
    entry.lastUse = g_scratchFrame;
    auto& htex = entry.tex;
    if (!htex) {
        TextureDesc d; d.width = w; d.height = h; d.format = fmt;
        d.isRenderTarget = true; d.mipLevels = 1;
        d.initialState = initial; d.keepInitialState = true;
        d.useClearValue = true; d.clearValue = Color(0.f);
        d.debugName = name;
        htex = g_nv->createTexture(d);
        if (!htex) { dumpDebug(); fail(std::string("createTexture(") + name + ") failed"); }
    }
    return htex.Get();
}

// 每帧开头调（rgNextFrame：图是空的，没有已录未放的节点拿着这些指针）：放掉超过 kScratchIdleFrames 帧没被要过的临时 RT。已提交的命令列表自己持有引用，GPU 用完才真释放
uint32_t scratch2DCount() { return (uint32_t)g_scratch2d.size(); }

void evictScratch2D() {
    constexpr uint64_t kScratchIdleFrames = 120;
    ++g_scratchFrame;
    for (auto it = g_scratch2d.begin(); it != g_scratch2d.end();) {
        if (g_scratchFrame - it->second.lastUse > kScratchIdleFrames) it = g_scratch2d.erase(it);
        else ++it;
    }
}

static void blitTexture2D(ITexture* src, uint32_t smip, uint32_t sz, uint32_t sx, uint32_t sy,
                          ITexture* dst, uint32_t dmip, uint32_t dz, uint32_t dx, uint32_t dy,
                          uint32_t w, uint32_t h) {
    const auto& dd = dst->getDesc();
    auto pipeline = fullscreenPipeline(g_blit, "blit",
        BindingLayoutDesc().setVisibility(ShaderType::Pixel).setRegisterSpace(0)
            .addItem(BindingLayoutItem::PushConstants(0, 16)).addItem(BindingLayoutItem::Texture_SRV(0)),
        R"(
cbuffer BlitCB : register(b0) { int4 rect; };
Texture2D<float4> src : register(t0);
float4 main(float4 pos : SV_Position) : SV_Target0 {
    int2 p = int2(pos.xy) - rect.xy + rect.zw;
    // The SRV exposes only the source mip, at view-relative level zero.
    return src.Load(int3(p, 0));
})", dd.format, false);
    auto dsub = layerSubresource(dd, dmip, dz);
    FramebufferDesc fd;
    fd.addColorAttachment(FramebufferAttachment().setTexture(dst).setSubresources(dsub));
    auto fb = g_nv->createFramebuffer(fd);
    if (!fb) fail("createFramebuffer(blit) failed");
    auto ssub = TextureSubresourceSet(smip, 1, sz, 1);
    auto bs = g_nv->createBindingSet(BindingSetDesc()
        .addItem(BindingSetItem::PushConstants(0, 32))
        .addItem(BindingSetItem::Texture_SRV(0, src, Format::UNKNOWN, ssub, TextureDimension::Texture2D)), g_blit.layout);
    if (!bs) fail("createBindingSet(blit) failed");
    rgUseTex(0, src, ssub, ResourceStates::ShaderResource);
    rgUseFramebuffer(fb);
    rgFn([pipeline, fb, bs, dx, dy, sx, sy, w, h] {   // Keep this copy's framebuffer and bindings alive until replay.
        GraphicsState gs;
        gs.pipeline = pipeline.Get(); gs.framebuffer = fb; gs.bindings = { bs };
        Viewport vp((float)dx, (float)(dx + w), (float)dy, (float)(dy + h), 0.f, 1.f);
        gs.viewport.addViewportAndScissorRect(vp);
        g_cl->setGraphicsState(gs);
        int32_t pc[4] = { (int32_t)dx, (int32_t)dy, (int32_t)sx, (int32_t)sy };
        g_cl->setPushConstants(pc, sizeof(pc));
        DrawArguments da; da.vertexCount = 3; da.instanceCount = 1;
        g_cl->draw(da);
    });
}

// 贴图拷贝要的状态：跟 NVRHI copyTexture 的自动屏障一样，按切片的 mip 和层（3D 贴图层号为 0）
static void useCopy(ITexture* src, const TextureSlice& ss, ITexture* dst, const TextureSlice& ds) {
    rgUseTex(0, src, TextureSubresourceSet(ss.mipLevel, 1, ss.arraySlice, 1), ResourceStates::CopySource);
    rgUseTex(0, dst, TextureSubresourceSet(ds.mipLevel, 1, ds.arraySlice, 1), ResourceStates::CopyDest);
}

Napi::Value CopyTexture(const Napi::CallbackInfo& i) {
    auto o = i[0].As<Napi::Object>();
    uint32_t srcId = u32(at(o, "src"), "copyTexture src"), dstId = u32(at(o, "dst"), "copyTexture dst");
    auto* src = get<ITexture>(srcId);
    auto* dst = get<ITexture>(dstId);
    uint32_t sx = u32(at(o, "srcX"), "copyTexture srcX"), sy = u32(at(o, "srcY"), "copyTexture srcY"), sz = u32(at(o, "srcZ"), "copyTexture srcZ");
    uint32_t dx = u32(at(o, "dstX"), "copyTexture dstX"), dy = u32(at(o, "dstY"), "copyTexture dstY"), dz = u32(at(o, "dstZ"), "copyTexture dstZ");
    uint32_t w = u32(at(o, "width"), "copyTexture width"), h = u32(at(o, "height"), "copyTexture height"), d = u32(at(o, "depth"), "copyTexture depth");
    uint32_t smip = u32(at(o, "srcLevel"), "copyTexture srcLevel"), dmip = u32(at(o, "dstLevel"), "copyTexture dstLevel");
    if (w == 0 || h == 0 || d == 0) return i.Env().Undefined();

    const auto& sd0 = src->getDesc();
    const auto& dd = dst->getDesc();
    if (smip >= sd0.mipLevels || dmip >= dd.mipLevels) fail("copyTexture mip level out of bounds");
    // framebuffer：JS 的 copyFramebufferToTexture 在 render pass 打开时拷贝。WebGPU 在这里结束 pass、拷贝、再重开，
    // 所以拷贝要排在 pass 已画的部分之后，不能像别的嵌套活一样提前到整个 pass 前面
    if (o.Has("framebuffer") && o.Get("framebuffer").ToBoolean()) rgSplitCurrent();
    RgScope scope;
    rgRead(srcId);
    rgWrite(dstId);
    // copy / resolve helpers below use raw textures (id 0). The source also leaves SRV state.
    touchIndirectParent(srcId);
    if (sd0.sampleCount > 1) {
        if (sd0.format == dd.format && dd.sampleCount == 1 && sx == 0 && sy == 0 && dx == 0 && dy == 0 &&
            w == sd0.width && h == sd0.height && w == dd.width && h == dd.height) {
            rgUseTex(0, src, TextureSubresourceSet(smip, 1, sz, 1), ResourceStates::ResolveSource);
            rgUseTex(0, dst, TextureSubresourceSet(dmip, 1, dz, 1), ResourceStates::ResolveDest);
            rgFn([dst, dmip, dz, src, smip, sz] { g_cl->resolveTexture(dst, TextureSubresourceSet(dmip, 1, dz, 1), src, TextureSubresourceSet(smip, 1, sz, 1)); });
            touchIndirectParent(dstId);
            return i.Env().Undefined();
        }
        ITexture* sc = scratchTexture2D(sd0.width, sd0.height, sd0.format, ResourceStates::ShaderResource, "copy-resolve-scratch");
        rgUseTex(0, src, TextureSubresourceSet(smip, 1, sz, 1), ResourceStates::ResolveSource);
        rgUseTex(0, sc, TextureSubresourceSet(0, 1, 0, 1), ResourceStates::ResolveDest);
        rgFn([sc, src, smip, sz] { g_cl->resolveTexture(sc, TextureSubresourceSet(0, 1, 0, 1), src, TextureSubresourceSet(smip, 1, sz, 1)); });
        src = sc; smip = 0; sz = 0;
    }
    const auto& sd = src->getDesc();
    uint32_t sw = std::max(1u, sd.width >> smip), sh = std::max(1u, sd.height >> smip);
    uint32_t dw = std::max(1u, dd.width >> dmip), dh = std::max(1u, dd.height >> dmip);
    uint32_t sDepth = sd.dimension == TextureDimension::Texture3D ? std::max(1u, sd.depth >> smip) : sd.arraySize;
    uint32_t dDepth = dd.dimension == TextureDimension::Texture3D ? std::max(1u, dd.depth >> dmip) : dd.arraySize;
    if (!inRange(sx, w, sw) || !inRange(sy, h, sh) || !inRange(dx, w, dw) || !inRange(dy, h, dh) ||
        !inRange(sz, d, sDepth) || !inRange(dz, d, dDepth)) {
        fail("copyTexture out of bounds");
    }
    if (sd.format != dd.format) {
        if (!dd.isRenderTarget || (dd.dimension != TextureDimension::Texture2D && dd.dimension != TextureDimension::Texture2DArray)) {
            fail("copyTexture format mismatch on non-render-target texture");
        }
        for (uint32_t s = 0; s < d; s++) {
            blitTexture2D(src, smip, sz + s, sx, sy, dst, dmip, dz + s, dx, dy, w, h);
        }
        touchIndirectParent(dstId);
        return i.Env().Undefined();
    }
    if (sd.dimension == TextureDimension::Texture3D) {
        TextureSlice ss; ss.x = sx; ss.y = sy; ss.z = sz; ss.width = w; ss.height = h; ss.depth = d; ss.mipLevel = smip; ss.arraySlice = 0;
        TextureSlice ds; ds.x = dx; ds.y = dy; ds.z = dz; ds.width = w; ds.height = h; ds.depth = d; ds.mipLevel = dmip; ds.arraySlice = 0;
        useCopy(src, ss, dst, ds);
        rgFn([dst, ds, src, ss] { g_cl->copyTexture(dst, ds, src, ss); });
    } else {
        for (uint32_t s = 0; s < d; s++) {
            TextureSlice ss; ss.x = sx; ss.y = sy; ss.z = 0; ss.width = w; ss.height = h; ss.depth = 1; ss.mipLevel = smip; ss.arraySlice = sz + s;
            TextureSlice ds; ds.x = dx; ds.y = dy; ds.z = 0; ds.width = w; ds.height = h; ds.depth = 1; ds.mipLevel = dmip; ds.arraySlice = dz + s;
            useCopy(src, ss, dst, ds);
            rgFn([dst, ds, src, ss] { g_cl->copyTexture(dst, ds, src, ss); });
        }
    }
    touchIndirectParent(dstId);
    return i.Env().Undefined();
}

static void ensureMipPipelines() {
    if (g_mipLayout) return;
    g_mipLayout = g_nv->createBindingLayout(BindingLayoutDesc()
        .setVisibility(ShaderType::Compute).setRegisterSpace(0)
        .addItem(BindingLayoutItem::PushConstants(0, 16))
        .addItem(BindingLayoutItem::Texture_SRV(0))
        .addItem(BindingLayoutItem::Texture_UAV(0))
        .addItem(BindingLayoutItem::Sampler(0)));
    if (!g_mipLayout) fail("createBindingLayout(mipmap) failed");
    SamplerDesc sd; sd.addressU = sd.addressV = sd.addressW = SamplerAddressMode::Clamp;
    sd.minFilter = sd.magFilter = sd.mipFilter = true;
    g_mipSampler = g_nv->createSampler(sd);
    if (!g_mipSampler) fail("createSampler(mipmap) failed");

    const char* common = R"(
cbuffer P : register(b0) { uint4 dstSizeSrgb; };
SamplerState smp : register(s0);
float3 linToSrgb(float3 c) {
    c = saturate(c);
    return select(c <= 0.0031308, c * 12.92, 1.055 * pow(c, 1.0 / 2.4) - 0.055);
}
)";
    std::string hlsl2d = std::string(common) + R"(
Texture2D<float4> src : register(t0);
RWTexture2D<float4> dst : register(u0);
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID) {
    if (id.x >= dstSizeSrgb.x || id.y >= dstSizeSrgb.y) return;
    float2 uv = (float2(id.xy) + 0.5) / float2(dstSizeSrgb.xy);
    float4 v = src.SampleLevel(smp, uv, 0);
    if (dstSizeSrgb.w != 0u) v.rgb = linToSrgb(v.rgb);
    dst[id.xy] = v;
}
)";
    std::string hlslArr = std::string(common) + R"(
Texture2DArray<float4> src : register(t0);
RWTexture2DArray<float4> dst : register(u0);
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID) {
    if (id.x >= dstSizeSrgb.x || id.y >= dstSizeSrgb.y) return;
    float2 uv = (float2(id.xy) + 0.5) / float2(dstSizeSrgb.xy);
    float4 v = src.SampleLevel(smp, float3(uv, float(id.z)), 0);
    if (dstSizeSrgb.w != 0u) v.rgb = linToSrgb(v.rgb);
    dst[id] = v;
}
)";
    std::string hlsl3d = std::string(common) + R"(
Texture3D<float4> src : register(t0);
RWTexture3D<float4> dst : register(u0);
[numthreads(4, 4, 4)]
void main(uint3 id : SV_DispatchThreadID) {
    if (id.x >= dstSizeSrgb.x || id.y >= dstSizeSrgb.y || id.z >= dstSizeSrgb.z) return;
    float3 uvw = (float3(id) + 0.5) / float3(dstSizeSrgb.xyz);
    float4 v = src.SampleLevel(smp, uvw, 0);
    if (dstSizeSrgb.w != 0u) v.rgb = linToSrgb(v.rgb);
    dst[id] = v;
}
)";
    auto mk = [&](const std::string& src, const char* name) {
        auto bin = compileHlsl(src, "main", "cs_6_6");
        auto cs = g_nv->createShader(ShaderDesc(ShaderType::Compute), bin.data(), bin.size());
        if (!cs) fail(std::string("createShader(") + name + ") failed");
        ComputePipelineDesc pd; pd.CS = cs; pd.bindingLayouts = { g_mipLayout };
        auto pso = g_nv->createComputePipeline(pd);
        if (!pso) fail(std::string("createComputePipeline(") + name + ") failed");
        return pso;
    };
    g_mipPso2D = mk(hlsl2d, "mipmap2d");
    g_mipPsoArr = mk(hlslArr, "mipmapArr");
    g_mipPso3D = mk(hlsl3d, "mipmap3d");
}

Napi::Value GenerateMipmaps(const Napi::CallbackInfo& i) {
    uint32_t id = (uint32_t)num(i[0]);
    auto* t = get<ITexture>(id);
    const auto& td = t->getDesc();
    if (td.mipLevels <= 1) return i.Env().Undefined();
    if (td.format == Format::R9G9B9E5_SHAREDEXP) fail("generateMipmaps is not supported for rgb9e5ufloat (no UAV/render target on D3D12): upload every mip level");
    if (!td.isUAV) fail("generateMipmaps requires UAV-capable texture");
    bool is3d = td.dimension == TextureDimension::Texture3D;
    bool isArr = !is3d && (td.dimension == TextureDimension::TextureCube || td.arraySize > 1);
    Format uavFmt = nonSrgbUavAlias(td.format);
    uint32_t srgbFlag = uavFmt != Format::UNKNOWN ? 1u : 0u;
    auto dim = is3d ? TextureDimension::Texture3D : isArr ? TextureDimension::Texture2DArray : TextureDimension::Texture2D;
    uint32_t slices = is3d ? 1u : td.arraySize;
    ensureMipPipelines();
    auto& sets = g_mipBindings[id];
    if (sets.size() != td.mipLevels - 1) {
        sets.clear();
        sets.reserve(td.mipLevels - 1);
        for (uint32_t m = 1; m < td.mipLevels; m++) {
            auto bs = g_nv->createBindingSet(BindingSetDesc()
                .addItem(BindingSetItem::PushConstants(0, 16))
                .addItem(BindingSetItem::Texture_SRV(0, t, Format::UNKNOWN, TextureSubresourceSet(m - 1, 1, 0, slices), dim))
                .addItem(BindingSetItem::Texture_UAV(0, t, uavFmt, TextureSubresourceSet(m, 1, 0, slices), dim))
                .addItem(BindingSetItem::Sampler(0, g_mipSampler)), g_mipLayout);
            if (!bs) fail("createBindingSet(mipmap) failed");
            sets.push_back(std::move(bs));
        }
    }
    {
        RgScope node("mipgen", "compute");
        IComputePipeline* pso = is3d ? g_mipPso3D.Get() : isArr ? g_mipPsoArr.Get() : g_mipPso2D.Get();
        for (uint32_t m = 1; m < td.mipLevels; m++) {
            uint32_t dw = std::max(1u, td.width >> m);
            uint32_t dh = std::max(1u, td.height >> m);
            uint32_t dd = is3d ? std::max(1u, td.depth >> m) : 1u;
            ComputeState cs;
            cs.pipeline = pso;
            cs.bindings = { sets[m - 1] };   // 绑定集归 g_mipBindings，Release 时进延迟释放，回放前一直活着
            // 每级一个 dispatch、一批屏障：上一级要可读，这一级要可写（绑定集里的子资源，NVRHI 自动屏障关着，由图声明）
            rgUseTex(id, t, TextureSubresourceSet(m - 1, 1, 0, slices), ResourceStates::ShaderResource);
            rgUseTex(id, t, TextureSubresourceSet(m, 1, 0, slices), ResourceStates::UnorderedAccess);
            rgCompute(cs);
            uint32_t pc[4] = { dw, dh, dd, srgbFlag };
            rgPush(pc, sizeof(pc));
            if (is3d) rgDispatch((dw + 3) / 4, (dh + 3) / 4, (dd + 3) / 4);
            else rgDispatch((dw + 7) / 8, (dh + 7) / 8, isArr ? td.arraySize : 1);
        }
    }
    touchIndirectParent(id);
    return i.Env().Undefined();
}

Napi::Value CreateSampler(const Napi::CallbackInfo& i) {
    auto o = i[0].As<Napi::Object>();
    SamplerDesc d;
    d.addressU = samplerAddressMode(str(at(o, "addressModeU")));
    d.addressV = samplerAddressMode(str(at(o, "addressModeV")));
    d.addressW = samplerAddressMode(str(at(o, "addressModeW")));
    d.minFilter = str(at(o, "minFilter")) == "linear"; d.magFilter = str(at(o, "magFilter")) == "linear"; d.mipFilter = str(at(o, "mipmapFilter")) == "linear";
    d.maxAnisotropy = (float)num(at(o, "maxAnisotropy"));
    if (at(o, "mipBias").IsNumber()) d.mipBias = (float)num(at(o, "mipBias"));   // upscalers want a negative LOD bias on material textures (NativeBackend.textureLodBias)
    bool isCmp = at(o, "compare").IsString();
    ComparisonFunc cmp = isCmp ? comparisonFunc(str(at(o, "compare"))) : ComparisonFunc::Never;
    if (isCmp) d.reductionType = SamplerReductionType::Comparison;
    auto samp = g_nv->createSampler(d);
    if (!samp) { dumpDebug(); fail("createSampler failed"); }
    ISampler* sp = samp.Get();
    uint32_t id = registerHandle(samp, HandleKind::Sampler, SlotTable::Samp, [&](uint32_t slot, uint32_t heapIdx) {
        if (isCmp) d3d12WriteComparisonSampler(d, cmp, heapIdx);
        else if (!g_nv->writeDescriptorTable(g_sampTable, BindingSetItem::Sampler(slot, sp))) {
            fail("writeDescriptorTable(Sampler) failed");
        }
    });
    return Napi::Number::New(i.Env(), id);
}

// A UI composite is in surface coordinates. Composite at full size and then
// copy the requested subrect, including subrects away from (0, 0).
static ITexture* readbackSource(ITexture* texture, uint32_t& id, bool ui, uint32_t mip, uint32_t slice) {
    if (!ui || mip != 0 || slice != 0 || !webViewHasVisiblePixels()) return texture;
    const auto& td = texture->getDesc();
    ITexture* comp = scratchTexture2D(td.width, td.height, td.format, ResourceStates::ShaderResource, "readback-ui-comp");
    webViewCompositeOver(texture, id, comp, 0);
    id = 0;
    return comp;
}

static bool isDepthStencilFormat(Format fmt) {
    const auto& fi = getFormatInfo(fmt);
    return fi.hasDepth || fi.hasStencil;
}

static size_t readbackPlane0Bpp(Format fmt) {
    // Staging row pitch for BC textures describes blocks, not rows of pixels.
    if (getFormatInfo(fmt).blockSize > 1) fail("pixel readback does not support block-compressed textures");
    switch (fmt) {
        case Format::D32S8:
        case Format::D24S8:
        case Format::D32:
            return 4;
        case Format::D16:
            return 2;
        default:
            return getFormatInfo(fmt).bytesPerBlock;
    }
}

struct StagingMapGuard {
    IStagingTexture* tex = nullptr;
    void release() {
        if (tex && g_nv) { g_nv->unmapStagingTexture(tex); tex = nullptr; }
    }
    ~StagingMapGuard() { release(); }
};

static uint32_t g_debugReadbackFailNext = 0;
Napi::Value DebugReadbackFailNext(const Napi::CallbackInfo& i) {
    g_debugReadbackFailNext = i.Length() > 0 && i[0].IsNumber() ? u32(i[0], "debugReadbackFailNext") : 0;
    return i.Env().Undefined();
}

Napi::Value ReadTexture(const Napi::CallbackInfo& i) {
    uint32_t texId = u32(i[0], "readTexture handle");
    auto* t = get<ITexture>(texId); auto td = t->getDesc();
    if (td.sampleCount > 1) fail("readTexture does not support MSAA textures directly (resolve first)");
    uint32_t sx = 0, sy = 0, w = td.width, h = td.height, mip = 0, slice = 0;
    bool raw = false;
    bool compositeUI = false;
    if (i.Length() > 3 && i[3].IsObject()) {
        auto o = i[3].As<Napi::Object>();
        if (at(o, "x").IsNumber()) sx = u32(at(o, "x"), "readTexture x");
        if (at(o, "y").IsNumber()) sy = u32(at(o, "y"), "readTexture y");
        if (at(o, "width").IsNumber()) w = u32(at(o, "width"), "readTexture width");
        if (at(o, "height").IsNumber()) h = u32(at(o, "height"), "readTexture height");
        if (at(o, "mipLevel").IsNumber()) mip = u32(at(o, "mipLevel"), "readTexture mipLevel");
        if (at(o, "arraySlice").IsNumber()) slice = u32(at(o, "arraySlice"), "readTexture arraySlice");
        if (at(o, "raw").IsBoolean()) raw = at(o, "raw").As<Napi::Boolean>().Value();
        if (at(o, "compositeUI").IsBoolean()) compositeUI = at(o, "compositeUI").As<Napi::Boolean>().Value();
    }
    if (w == 0 || h == 0 || mip >= td.mipLevels) fail("readTexture out of bounds");
    uint32_t mw = std::max(1u, td.width >> mip), mh = std::max(1u, td.height >> mip);
    uint32_t maxSlices = td.dimension == TextureDimension::Texture3D ? std::max(1u, td.depth >> mip) : td.arraySize;
    if (!inRange(sx, w, mw) || !inRange(sy, h, mh) || slice >= maxSlices) fail("readTexture out of bounds");

    size_t bpp = readbackPlane0Bpp(td.format);
    bool bgra = td.format == Format::BGRA8_UNORM || td.format == Format::SBGRA8_UNORM;
    if (!raw && !bgra && td.format != Format::RGBA8_UNORM && td.format != Format::SRGBA8_UNORM) fail("readTexture of this format");

    // D3D12 forbids partial pSrcBox copies on depth/stencil formats: copy the full mip plane 0 to staging and crop on CPU.
    bool depthCopy = isDepthStencilFormat(td.format);
    uint32_t copyW = depthCopy ? mw : w;
    uint32_t copyH = depthCopy ? mh : h;
    uint32_t cropX = depthCopy ? sx : 0;
    uint32_t cropY = depthCopy ? sy : 0;

    TextureDesc sd;
    sd.width = copyW; sd.height = copyH; sd.depth = 1; sd.arraySize = 1; sd.mipLevels = 1;
    sd.format = td.format; sd.dimension = TextureDimension::Texture2D;
    sd.isRenderTarget = false; sd.initialState = ResourceStates::Unknown; sd.keepInitialState = false;
    if (!g_readbackTex || g_readbackTexW != copyW || g_readbackTexH != copyH || g_readbackTexFmt != td.format) {
        g_readbackTex = g_nv->createStagingTexture(sd, CpuAccessMode::Read);
        if (!g_readbackTex) { dumpDebug(); fail("createStagingTexture failed"); }
        g_readbackTexW = copyW; g_readbackTexH = copyH; g_readbackTexFmt = td.format;
    }

    TextureSlice srcSlice;
    srcSlice.x = depthCopy ? 0 : sx; srcSlice.y = depthCopy ? 0 : sy;
    srcSlice.z = td.dimension == TextureDimension::Texture3D ? slice : 0;
    srcSlice.width = copyW; srcSlice.height = copyH; srcSlice.depth = 1;
    srcSlice.mipLevel = mip; srcSlice.arraySlice = td.dimension == TextureDimension::Texture3D ? 0 : slice;
    TextureSlice dstSlice;
    dstSlice.x = 0; dstSlice.y = 0; dstSlice.z = 0; dstSlice.width = copyW; dstSlice.height = copyH; dstSlice.depth = 1;
    dstSlice.mipLevel = 0; dstSlice.arraySlice = 0;

    aliasPin(texId);
    uint32_t readTexId = texId;
    ITexture* readSrc = readbackSource(t, readTexId, compositeUI, mip, slice);
    {
        RgScope scope;
        rgUseTex(readTexId, readSrc, TextureSubresourceSet(srcSlice.mipLevel, 1, srcSlice.arraySlice, 1), ResourceStates::CopySource);
        IStagingTexture* staging = g_readbackTex.Get();
        rgFn([staging, dstSlice, readSrc, srcSlice] { g_cl->copyTexture(staging, dstSlice, readSrc, srcSlice); });
    }
    flushAndWait();

    size_t pitch = 0;
    auto* p = (const uint8_t*)g_nv->mapStagingTexture(g_readbackTex, dstSlice.resolve(sd), CpuAccessMode::Read, &pitch);
    if (!p) fail("readTexture mapStagingTexture returned null");
    StagingMapGuard guard{g_readbackTex.Get()};
    if (pitch < (size_t)(cropX + w) * bpp) fail("readTexture staging pitch smaller than row size");
    auto out = Napi::Buffer<uint8_t>::New(i.Env(), (size_t)w * h * bpp);
    for (uint32_t y = 0; y < h; y++) {
        const uint8_t* srcRow = p + (size_t)(cropY + y) * pitch + (size_t)cropX * bpp;
        uint8_t* dstRow = out.Data() + (size_t)y * w * bpp;
        if (!raw && bgra) {
            for (uint32_t x = 0; x < w; x++) {
                dstRow[x * 4 + 0] = srcRow[x * 4 + 2];
                dstRow[x * 4 + 1] = srcRow[x * 4 + 1];
                dstRow[x * 4 + 2] = srcRow[x * 4 + 0];
                dstRow[x * 4 + 3] = srcRow[x * 4 + 3];
            }
        } else {
            memcpy(dstRow, srcRow, (size_t)w * bpp);
        }
    }
    guard.release();
    return out;
}

// Asynchronous texture readback queue (bounded to avoid unbounded staging VRAM).
struct AsyncTexReadback {
    StagingTextureHandle staging;
    TextureDesc sd;
    TextureSlice dstSlice;
    uint32_t w = 0, h = 0;
    uint32_t cropX = 0, cropY = 0;
    size_t bpp = 4;
    bool bgra = false;
    bool raw = false;
    EventQueryHandle query;
};
static constexpr size_t kMaxTexReadbacks = 8;
static std::unordered_map<uint32_t, AsyncTexReadback> g_texReadbacks;
static uint32_t g_texReadbackNext = 1;

void texReadbackOnSubmit(IEventQuery* q) {
    for (auto& [id, r] : g_texReadbacks) if (!r.query) r.query = q;
}
void cleanupTexReadbacks() { g_texReadbacks.clear(); }
size_t texReadbackCount() { return g_texReadbacks.size(); }

static void retireTexReadback(std::unordered_map<uint32_t, AsyncTexReadback>::iterator it) {
    if (it->second.staging) g_frames[g_frameIdx].pendingRelease.push_back(std::move(it->second.staging));
    g_texReadbacks.erase(it);
}

Napi::Value ReadTextureAsync(const Napi::CallbackInfo& i) {
    if (g_texReadbacks.size() >= kMaxTexReadbacks) fail("readTextureAsync queue full (max 8)");
    uint32_t texId = u32(i[0], "readTextureAsync handle");
    auto* t = get<ITexture>(texId); auto td = t->getDesc();
    if (td.sampleCount > 1) fail("readTextureAsync does not support MSAA textures directly (resolve first)");
    uint32_t sx = 0, sy = 0, w = td.width, h = td.height, mip = 0, slice = 0;
    bool raw = false, compositeUI = false;
    if (i.Length() > 3 && i[3].IsObject()) {
        auto o = i[3].As<Napi::Object>();
        if (at(o, "x").IsNumber()) sx = u32(at(o, "x"), "readTextureAsync x");
        if (at(o, "y").IsNumber()) sy = u32(at(o, "y"), "readTextureAsync y");
        if (at(o, "width").IsNumber()) w = u32(at(o, "width"), "readTextureAsync width");
        if (at(o, "height").IsNumber()) h = u32(at(o, "height"), "readTextureAsync height");
        if (at(o, "mipLevel").IsNumber()) mip = u32(at(o, "mipLevel"), "readTextureAsync mipLevel");
        if (at(o, "arraySlice").IsNumber()) slice = u32(at(o, "arraySlice"), "readTextureAsync arraySlice");
        if (at(o, "raw").IsBoolean()) raw = at(o, "raw").As<Napi::Boolean>().Value();
        if (at(o, "compositeUI").IsBoolean()) compositeUI = at(o, "compositeUI").As<Napi::Boolean>().Value();
    }
    if (w == 0 || h == 0 || mip >= td.mipLevels) fail("readTextureAsync out of bounds");
    uint32_t mw = std::max(1u, td.width >> mip), mh = std::max(1u, td.height >> mip);
    uint32_t maxSlices = td.dimension == TextureDimension::Texture3D ? std::max(1u, td.depth >> mip) : td.arraySize;
    if (!inRange(sx, w, mw) || !inRange(sy, h, mh) || slice >= maxSlices) fail("readTextureAsync out of bounds");

    const size_t bpp = readbackPlane0Bpp(td.format);
    bool bgra = td.format == Format::BGRA8_UNORM || td.format == Format::SBGRA8_UNORM;
    if (!raw && !bgra && td.format != Format::RGBA8_UNORM && td.format != Format::SRGBA8_UNORM) fail("readTextureAsync of this format");

    bool depthCopy = isDepthStencilFormat(td.format);
    uint32_t copyW = depthCopy ? mw : w;
    uint32_t copyH = depthCopy ? mh : h;

    AsyncTexReadback r;
    r.sd.width = copyW; r.sd.height = copyH; r.sd.depth = 1; r.sd.arraySize = 1; r.sd.mipLevels = 1;
    r.sd.format = td.format; r.sd.dimension = TextureDimension::Texture2D;
    r.sd.isRenderTarget = false; r.sd.initialState = ResourceStates::Unknown; r.sd.keepInitialState = false;
    r.staging = g_nv->createStagingTexture(r.sd, CpuAccessMode::Read);
    if (!r.staging) { dumpDebug(); fail("createStagingTexture failed"); }
    r.w = w; r.h = h;
    r.cropX = depthCopy ? sx : 0; r.cropY = depthCopy ? sy : 0;
    r.bpp = bpp; r.bgra = bgra; r.raw = raw;

    TextureSlice srcSlice;
    srcSlice.x = depthCopy ? 0 : sx; srcSlice.y = depthCopy ? 0 : sy;
    srcSlice.z = td.dimension == TextureDimension::Texture3D ? slice : 0;
    srcSlice.width = copyW; srcSlice.height = copyH; srcSlice.depth = 1;
    srcSlice.mipLevel = mip; srcSlice.arraySlice = td.dimension == TextureDimension::Texture3D ? 0 : slice;
    r.dstSlice = {}; r.dstSlice.width = copyW; r.dstSlice.height = copyH; r.dstSlice.depth = 1;

    aliasPin(texId);
    uint32_t readTexId = texId;
    ITexture* readSrc = readbackSource(t, readTexId, compositeUI, mip, slice);
    {
        RgScope scope("tex-readback", "copy");
        rgUseTex(readTexId, readSrc, TextureSubresourceSet(srcSlice.mipLevel, 1, srcSlice.arraySlice, 1), ResourceStates::CopySource);
        IStagingTexture* staging = r.staging.Get();
        TextureSlice ds = r.dstSlice;
        rgFn([staging, ds, readSrc, srcSlice] { g_cl->copyTexture(staging, ds, readSrc, srcSlice); });
    }
    uint32_t ticket = g_texReadbackNext++;
    g_texReadbacks[ticket] = std::move(r);
    return Napi::Number::New(i.Env(), ticket);
}

Napi::Value ReadTexturePoll(const Napi::CallbackInfo& i) {
    uint32_t ticket = u32(i[0], "readTexturePoll ticket");
    auto it = g_texReadbacks.find(ticket);
    if (it == g_texReadbacks.end()) fail("readTexturePoll unknown ticket " + std::to_string(ticket));
    auto& r = it->second;
    // A halted/headless host can have no present or subsequent frame.
    // Submit once on explicit request, without a synchronous read or an extra draw.
    bool done = false;
    try {
        if (!r.query && i.Length() > 1 && i[1].IsBoolean() && i[1].As<Napi::Boolean>().Value()) {
            if (!g_passes.empty()) fail("readTexturePoll cannot submit inside an active render pass");
            submit();
            advanceFrame();
        }
        done = r.query && queryDone(r.query);
    } catch (...) {
        retireTexReadback(it);
        throw;
    }
    if (!done) return i.Env().Null();

    if (g_debugReadbackFailNext > 0) {
        g_debugReadbackFailNext--;
        retireTexReadback(it);
        fail("readTexturePoll injected terminal map failure");
    }

    size_t pitch = 0;
    auto* p = (const uint8_t*)g_nv->mapStagingTexture(r.staging, r.dstSlice.resolve(r.sd), CpuAccessMode::Read, &pitch);
    if (!p) {
        retireTexReadback(it);
        fail("readTexturePoll mapStagingTexture returned null");
    }
    try {
        StagingMapGuard guard{r.staging.Get()};
        if (pitch < (size_t)(r.cropX + r.w) * r.bpp) fail("readTexturePoll staging pitch smaller than row size");
        auto out = Napi::Buffer<uint8_t>::New(i.Env(), (size_t)r.w * r.h * r.bpp);
        for (uint32_t y = 0; y < r.h; y++) {
            const uint8_t* srcRow = p + (size_t)(r.cropY + y) * pitch + (size_t)r.cropX * r.bpp;
            uint8_t* dstRow = out.Data() + (size_t)y * r.w * r.bpp;
            if (!r.raw && r.bgra) {
                for (uint32_t x = 0; x < r.w; x++) {
                    dstRow[x * 4 + 0] = srcRow[x * 4 + 2]; dstRow[x * 4 + 1] = srcRow[x * 4 + 1];
                    dstRow[x * 4 + 2] = srcRow[x * 4 + 0]; dstRow[x * 4 + 3] = srcRow[x * 4 + 3];
                }
            } else memcpy(dstRow, srcRow, (size_t)r.w * r.bpp);
        }
        guard.release();
        g_texReadbacks.erase(it);
        return out;
    } catch (...) {
        retireTexReadback(it);
        throw;
    }
}

Napi::Value CancelTextureReadback(const Napi::CallbackInfo& i) {
    uint32_t ticket = u32(i[0], "cancelTextureReadback ticket");
    auto it = g_texReadbacks.find(ticket);
    if (it == g_texReadbacks.end()) fail("cancelTextureReadback unknown ticket " + std::to_string(ticket));
    retireTexReadback(it);
    return i.Env().Undefined();
}

Napi::Value Release(const Napi::CallbackInfo& i) {
    uint32_t id = u32(i[0], "release handle");
    if (id != 0 && id == tlasHandle()) fail("release of the engine-owned TLAS handle " + std::to_string(id));
    auto& slot = g_frames[g_frameIdx];
    evictFramebuffers(id);
    aliasForget(id);
    auto mit = g_mipBindings.find(id);
    if (mit != g_mipBindings.end()) {
        for (auto& bs : mit->second) slot.pendingRelease.push_back(std::move(bs));
        g_mipBindings.erase(mit);
    }
    auto kit = g_handleKind.find(id);
    bool isTex = kit != g_handleKind.end() && kit->second == HandleKind::TextureSrv;
    if (g_handleKind.erase(id)) advanceReleaseEpoch(id);
    fsForget(id);
    cullForget(id);
    g_uavMip.erase(id);
    g_uavReadOnly.erase(id);
    // Decrement parent indirect count BEFORE erasing g_viewParent[id].
    markIndirectRemoved(id);
    g_viewParent.erase(id);
    if (g_uniforms.erase(id) > 0) return i.Env().Undefined();

    auto sk = g_slotKind.find(id);
    if (sk != g_slotKind.end()) {
        // Defer descriptor-slot reuse until this frame slot's GPU fence completes.
        (sk->second == 1 ? slot.pendingResFree : slot.pendingSampFree).push_back(g_slotNum[id]);
        g_slotKind.erase(sk); g_slotNum.erase(id); g_heapIdx.erase(id);
    }
    auto rit = g_res.find(id);
    if (rit != g_res.end()) {
        if (isTex) evictDepthResolveCache(static_cast<ITexture*>(rit->second.Get()));
        slot.pendingRelease.push_back(std::move(rit->second));
        g_res.erase(rit);
    }
    return i.Env().Undefined();
}
