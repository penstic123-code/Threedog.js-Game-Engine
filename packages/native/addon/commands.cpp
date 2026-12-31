// Render pass stack, Uint32Array command stream decoding (format: src/CommandStream.js), cached MSAA depth resolve, occlusion queries.
// 解码出的 draw / dispatch / 清除都录进渲染图（graph.cpp），绑定和 uniform 在这里就解析成堆索引，回放时只剩 NVRHI 调用。
#include "common.h"
#include "scene_frame.h"
#include "scene_resident.h"
#include <algorithm>
#include <bit>
#include <optional>
#include <cstring>
#include <tuple>
#include <utility>
using namespace nvrhi;

std::vector<Pass> g_passes;
std::map<FbKey, FramebufferHandle> g_fbCache;
static FullscreenPass g_depthRes;
struct DepthResolveCacheEntry { FramebufferHandle fb; BindingSetHandle bs; };
static std::map<std::pair<ITexture*, ITexture*>, DepthResolveCacheEntry> g_depthResCache;

static constexpr uint32_t kCmdViewport     = 1;
static constexpr uint32_t kCmdScissor      = 2;
static constexpr uint32_t kCmdBeginOcc     = 3;
static constexpr uint32_t kCmdEndOcc       = 4;
static constexpr uint32_t kCmdDrawIndirect = 6;
static constexpr uint32_t kCmdUniform      = 7;
static constexpr uint32_t kCmdDispatch     = 8;
static constexpr uint32_t kCmdPatch        = 9;   // scene_patch.cpp
static constexpr uint32_t kCmdDrawList     = 10;
static constexpr uint32_t kCmdDrawSpan     = 11;
static constexpr uint32_t kCmdProjected    = 12;

static inline float u2f(uint32_t u) { float f; memcpy(&f, &u, sizeof(f)); return f; }

// Replay continues after an operation fails. Allocate the query heap and readback
// before recording begin so a failed allocation cannot leave an unmatched end or resolve.
static bool g_occRecorded = false;
static int64_t g_occOpen = -1;   // 正在进行的查询下标（-1 = 没有）

static void recordOcclusion(bool begin, uint32_t idx) {
    if (idx >= kMaxOccQueries) fail("occlusion query index " + std::to_string(idx) + " exceeds " + std::to_string(kMaxOccQueries));
    if (begin) {
        if (g_occOpen >= 0) fail("occlusion query " + std::to_string(idx) + " begins while query " + std::to_string(g_occOpen) + " is open");
        if (!g_occRecorded) d3d12EnsureOcclusionHeap();
        g_occOpen = idx;
        g_occRecorded = true;
    } else {
        if (g_occOpen != (int64_t)idx) fail("occlusion query " + std::to_string(idx) + " ends without a matching begin");
        g_occOpen = -1;
    }
    rgOcclusion(begin, idx);
}

void evictDepthResolveCache(ITexture* tex) {
    auto& slot = g_frames[g_frameIdx];
    for (auto it = g_depthResCache.begin(); it != g_depthResCache.end();) {
        if (it->first.first == tex || it->first.second == tex) {
            slot.pendingRelease.push_back(std::move(it->second.fb));
            slot.pendingRelease.push_back(std::move(it->second.bs));
            it = g_depthResCache.erase(it);
        } else ++it;
    }
}

// 用到贴图 id 的帧缓冲都作废（贴图释放，或者渲染图把 id 背后的贴图换成别名堆里的那张）
void evictFramebuffers(uint32_t id) {
    auto& slot = g_frames[g_frameIdx];
    for (auto it = g_fbCache.begin(); it != g_fbCache.end();) {
        bool uses = it->first.depth == id;
        for (uint32_t k : it->first.ids) uses |= k == id;
        if (uses) { slot.pendingRelease.push_back(std::move(it->second)); it = g_fbCache.erase(it); } else ++it;
    }
}

void cleanupCommands() {
    g_depthResCache.clear();
    g_depthRes = FullscreenPass{};
    d3d12ShutdownOcclusionQueries();
    g_occRecorded = false;
    g_occOpen = -1;
}

static void resolveMsaaDepth(ITexture* srcMsaa, ITexture* dstSingle) {
    auto dd = dstSingle->getDesc();
    auto pipeline = fullscreenPipeline(g_depthRes, "depthResolve",
        BindingLayoutDesc().setVisibility(ShaderType::Pixel).setRegisterSpace(0).addItem(BindingLayoutItem::Texture_SRV(0)),
        R"(
Texture2DMS<float> src : register(t0);
float main(float4 pos : SV_Position) : SV_Depth {
    return src.Load(int2(pos.xy), 0);
})", dd.format, true);
    const auto key = std::make_pair(srcMsaa, dstSingle);
    auto cached = g_depthResCache.find(key);
    if (cached == g_depthResCache.end()) {
        DepthResolveCacheEntry entry;
        FramebufferDesc fd;
        fd.setDepthAttachment(FramebufferAttachment().setTexture(dstSingle));
        entry.fb = g_nv->createFramebuffer(fd);
        if (!entry.fb) fail("createFramebuffer(depthResolve) failed");
        entry.bs = g_nv->createBindingSet(BindingSetDesc()
            .addItem(BindingSetItem::Texture_SRV(0, srcMsaa, Format::UNKNOWN, TextureSubresourceSet(0, 1, 0, 1), TextureDimension::Texture2DMS)), g_depthRes.layout);
        if (!entry.bs) fail("createBindingSet(depthResolve) failed");
        cached = g_depthResCache.emplace(key, std::move(entry)).first;
    }
    FramebufferHandle fb = cached->second.fb;
    BindingSetHandle bs = cached->second.bs;
    float w = (float)dd.width, h = (float)dd.height;
    rgUseTex(0, srcMsaa, TextureSubresourceSet(0, 1, 0, 1), ResourceStates::ShaderResource);
    rgUseFramebuffer(fb);
    rgFn([pipeline, fb, bs, w, h] {
        GraphicsState gs;
        gs.pipeline = pipeline.Get(); gs.framebuffer = fb; gs.bindings = { bs };
        Viewport vp(0.f, w, 0.f, h, 0.f, 1.f);
        gs.viewport.addViewportAndScissorRect(vp);
        g_cl->setGraphicsState(gs);
        DrawArguments da; da.vertexCount = 3; da.instanceCount = 1;
        g_cl->draw(da);
    });
}

static IFramebuffer* getSliceFramebuffer(const Pass& cur, uint32_t slice) {
    if (slice == cur.key.slice) return cur.fb;
    // 3D 渲染目标在 BeginPass 里画进临时 2D 贴图、EndPass 拷回那一层（NVRHI 不能按层挂 3D 附件），按 draw 切层绕不过去
    if (!cur.copies3d.empty()) fail("per-draw array slice on a 3D render target is not supported");
    FbKey sk = cur.key; sk.slice = slice;
    auto& sfb = g_fbCache[sk];
    if (!sfb) {
        FramebufferDesc sfd;
        for (auto* t : cur.rts) {
            sfd.addColorAttachment(FramebufferAttachment().setTexture(t).setSubresources(layerSubresource(t->getDesc(), sk.mip, slice)));
        }
        if (cur.depth) {
            auto dd = cur.depth->getDesc();
            sfd.setDepthAttachment(FramebufferAttachment().setTexture(cur.depth).setSubresources(layerSubresource(dd, dd.mipLevels > 1 ? sk.mip : 0, slice)));
        }
        sfb = g_nv->createFramebuffer(sfd);
        if (!sfb) fail("createFramebuffer(arraySlice) failed");
    }
    return sfb;
}

// One recorder for direct, indirect, cached and resident submissions.
// Its binding cache never survives a call into JS or a pass change.
struct DrawRecorder {
    uint32_t stackResolved[64];
    std::vector<uint32_t> heapResolved;
    bool pageDeclared = false;
    bool sample=false;
    DrawReads reads;

    // One recorder per resident pass. The pass contains graphics reads
    // only. Do not carry geometry declarations across graph nodes.
    uint32_t lastVertex=0,lastIndex=0,vertexFirst=0;
    IBuffer* indexBuffer=nullptr;
    void scene(Pass& cur,const SceneDraw& d) {
        RgDraw rd;
        rd.fb=cur.fb.Get(); rd.vp=cur.vp; rd.sc=cur.sc;
        if(d.vertex) {
            if(lastVertex!=d.vertex) {
                auto* vb=get<IBuffer>(d.vertex);
                rgUseBuf(d.vertex,vb,ResourceStates::VertexBuffer);
                vertexFirst=rgVbs(&vb,1);
                lastVertex=d.vertex;
            }
            rd.vbFirst=vertexFirst; rd.vbCount=1;
        }
        if(d.index) {
            if(lastIndex!=d.index) {
                indexBuffer=get<IBuffer>(d.index);
                rgUseBuf(d.index,indexBuffer,ResourceStates::IndexBuffer);
                lastIndex=d.index;
            }
            rd.ib=indexBuffer;
        }
        record(rd,d);
    }

    void submit(Pass& cur, const uint32_t* data, size_t& at, size_t end, const uint32_t* range = nullptr,
                bool cached = true, bool isIndirect = false) {
        size_t hdrLen = isIndirect ? 8 : 10;
        if (at + hdrLen > end) fail("corrupt stream (draw header)");
        uint32_t flags = data[at++];
        uint32_t psoId = data[at++];
        uint32_t count = 0, inst = 0, first = 0, firstInst = 0, indBufId = 0, indOff = 0;
        if (isIndirect) {
            indBufId = data[at++];
            indOff = data[at++];
        } else {
            count = data[at++];
            inst = data[at++];
            first = data[at++];
            firstInst = data[at++];
        }
        uint32_t slice = data[at++];
        uint32_t ibId = data[at++];
        uint32_t vbCount = data[at++];
        uint32_t bindCount = data[at++];
        bool hasIdx = (flags & 1u) != 0;
        bool idx16 = (flags & 2u) != 0;
        bool hasVp = (flags & 4u) != 0;
        bool hasSlice = (flags & 8u) != 0;
        if (!(flags & 16u)) firstInst = 0;
        const uint32_t parts = range ? range[2] >> 16 : 0;
        if (range) {
            firstInst = range[0];
            inst = range[1];
        }
        // drawListItem has already bounded the entire payload.
        // Validate all sections before recording the first one.
        for (uint32_t j = 0; j < parts; ++j) {
            const auto* pair = j ? range + 1 + 4*j : range;
            const auto* window = range + 3 + 4*j;
            if (!pair[1] || !window[1] || !inRange(window[0], window[1], count) ||
                first > UINT32_MAX - window[0] || pair[0] > UINT32_MAX - (pair[1]-1))
                fail("corrupt stream (draw list window)");
        }

        size_t tailLen = (hasVp ? 4 : 0) + (size_t)vbCount + (size_t)bindCount;
        if (at + tailLen > end) fail("corrupt stream (draw payload)");
        if (vbCount > c_MaxVertexAttributes) fail("draw has too many vertex buffers");

        Viewport vp;
        Rect sc;
        if (hasVp) {
            float vx = u2f(data[at]), vy = u2f(data[at + 1]), vw = u2f(data[at + 2]), vh = u2f(data[at + 3]);
            at += 4;
            vp = Viewport(vx, vx + vw, vy, vy + vh, 0.f, 1.f);
            Rect vpRect(vp);
            sc = Rect(std::max(vpRect.minX, cur.sc.minX), std::min(vpRect.maxX, cur.sc.maxX),
                      std::max(vpRect.minY, cur.sc.minY), std::min(vpRect.maxY, cur.sc.maxY));
            if (sc.minX > sc.maxX) sc.maxX = sc.minX;
            if (sc.minY > sc.maxY) sc.maxY = sc.minY;
        } else {
            vp = cur.vp;
            sc = cur.sc;
        }

        const uint32_t* vbIds = data + at; at += vbCount;
        const uint32_t* bindIds = data + at; at += bindCount;
        if (!isIndirect && (count == 0 || inst == 0)) return;

        RgDraw rd;
        rd.fb = hasSlice ? getSliceFramebuffer(cur, slice) : cur.fb.Get();
        rd.vp = vp;
        rd.sc = sc;

        // 顶点 / 索引 / 间接参数和绑定表一样登记成读写 + 状态；同一缓冲在一批里的几种只读用途由图合成一个状态
        IBuffer* vbs[c_MaxVertexAttributes];
        for (uint32_t k = 0; k < vbCount; k++) {
            vbs[k] = get<IBuffer>(vbIds[k]);
            rgUseBuf(vbIds[k], vbs[k], ResourceStates::VertexBuffer);
        }
        rd.vbFirst = rgVbs(vbs, vbCount);
        rd.vbCount = vbCount;
        if (hasIdx) {
            rd.ib = get<IBuffer>(ibId);
            rd.ibFmt = idx16 ? Format::R16_UINT : Format::R32_UINT;
            rgUseBuf(ibId, rd.ib, ResourceStates::IndexBuffer);
        }
        if (isIndirect) {
            rd.indirect = get<IBuffer>(indBufId);
            rd.indOff = indOff;
            rgUseBuf(indBufId, rd.indirect, ResourceStates::IndirectArgument);
        }
        record(rd,{psoId,count,inst,first,0,0,bindIds,bindCount},cached,range,parts,firstInst);
    }
    void record(RgDraw& rd,const SceneDraw& d,bool cached=false,
                const uint32_t* range=nullptr,uint32_t parts=0,uint32_t firstInst=0) {
        rd.pso=get<IGraphicsPipeline>(d.pipeline);
        const auto bindCount=d.bindCount+d.extraCount;
        const auto* bindIds=d.bindings;
        const size_t words=size_t(bindCount)+d.indexCount+d.historyWords;
        if(words>UINT32_MAX) fail("draw argument overflow");
        uint32_t drawIdx = rgGfx(rd);

        struct ActiveDrawFbGuard {
            explicit ActiveDrawFbGuard(IFramebuffer* fb) { rgSetActiveDrawFb(fb); }
            ~ActiveDrawFbGuard() { rgSetActiveDrawFb(nullptr); }
        } drawFbGuard(rd.fb);

        uint32_t* resolved = stackResolved;
        if (words > 64) { heapResolved.resize(words); resolved = heapResolved.data(); }
        if (reads.fb != rd.fb) reads.reset(rd.fb);
        // Only stored graphics packets learn stable bindings. Fixed and
        // range-trimmed packets share the same declaration for this pass.
        // The direct/indirect compatibility stream keeps its ring path.
        bool* const page = cached ? &pageDeclared : nullptr;
        std::optional<RgCpu> bindingTimer;
        if(sample) bindingTimer.emplace(SceneBind);
        if(auto* pass=d.shared) {
            if(!pass->resolved) {
                for(auto& slot:pass->slots) if(slot) slot=resolveBinding(slot,page,&reads);
                pass->resolved=true;
            }
            std::copy_n(pass->slots,d.bindCount,resolved);
            for(auto mask=d.overrides;mask;mask&=mask-1) {
                const auto k=std::countr_zero(mask);
                resolved[k]=resolveBinding(bindIds[k],page,&reads);
            }
        } else {
            for(uint32_t k=0;k<d.bindCount;++k)
                resolved[k]=resolveBinding(bindIds[k],page,&reads);
        }
        for(uint32_t k=0;k<d.extraCount;++k)
            resolved[d.bindCount+k]=resolveBinding(d.extra[k],page,&reads);
        rgIndirectRefs();
        bindingTimer.reset();

        uint32_t argBufIdx = 0, argBase = 0;
        if(d.indexCount) std::memcpy(resolved+bindCount,d.indices,size_t(d.indexCount)*4);
        if(d.historyWords) std::memcpy(resolved+bindCount+d.indexCount,d.history,size_t(d.historyWords)*4);
        uploadArgs(resolved, uint32_t(words), argBufIdx, argBase);
        // No other command can interleave these windows. Bindings,
        // uploads, uniforms and the PSO are those of the one draw.
        // Supply the same base to D3D12 and the instance-ID shader.
        auto emit = [&](uint32_t vertices, uint32_t copies, uint32_t start, uint32_t base) {
            uint32_t pc[8] = {argBufIdx,argBase,base+d.base,d.material,
                d.models,d.materials,d.vertex ? d.flags|(bindCount<<16) : 0u, d.vertex ? bindCount+d.indexCount : 0u};
            rgPush(pc, sizeof(pc));
            rgDrawCall(drawIdx, vertices, copies, start, base);
            fsDraw();
        };
        if(d.windowCount) {
            for(uint32_t j=0;j<d.windowCount;++j)
                emit(d.count,d.windows[2*j+1],d.first,d.windows[2*j]);
        } else if (!parts) emit(d.count, d.instances, d.first, firstInst);
        for (uint32_t j = 0; j < parts; ++j) {
            const auto* pair = j ? range + 1 + 4*j : range;
            const auto* window = range + 3 + 4*j;
            emit(window[1], pair[1], d.first + window[0], pair[0]);
        }
    }
    void finish() const {
        if (reads.hits) rgReadBindingHits(reads.hits);
    }
};

// 解码一段命令流并录进当前图节点（编码见 src/CommandStream.js，操作码两边一致）。
// UNIFORM / DISPATCH 在 pass 里外都行，其余命令要求有打开的 render pass。
static void executeStream(const uint32_t* words, size_t len, const Napi::CallbackInfo& args) {
    if (len == 0) return;
    const uint32_t* templates = nullptr;
    size_t used = 0;
    const ResidentScene* scene = nullptr;
    if (args.Length() > 4) {
        // Only the previously unseen suffix crosses from the stream. A
        // zero base starts a new epoch after the last flush or a failed pass.
        auto& bank = drawStore(args[4]);
        used = u32(args[3], "draw list words");
        const size_t base = u32(args[5], "draw list prefix");
        if (base > used || (base && base != bank.size())) fail("draw list stale template prefix");
        if (used > base) {
            const auto t = typed<uint32_t>(args[2], "draw list templates");
            if (used-base > t.ElementLength()) fail("draw list exceeds template buffer");
            if (!base && bank.capacity() > std::max(size_t(1<<20), size_t(4)*used)) std::vector<uint32_t>().swap(bank);
            bank.resize(used);
            std::memcpy(bank.data()+base, t.Data(), (used-base)*sizeof(uint32_t));
        }
        templates = bank.data();
        if (!args[6].IsNull() && !args[6].IsUndefined()) {
            scene = &residentScene(args[6]);
            if (!scene->projected) fail("draw list missing scene projection");
        }
    } else if (args.Length() > 2) {
        const auto t = typed<uint32_t>(args[2], "draw list templates");
        used = u32(args[3], "draw list words");
        if (used > t.ElementLength()) fail("draw list exceeds template buffer");
        templates = t.Data();
    }
    RgCpu t(0);
    auto needPass = [](const char* what) -> Pass& {
        if (g_passes.empty()) fail(std::string("stream command outside render pass: ") + what);
        return g_passes.back();
    };
    DrawRecorder recorder;
    size_t pos = 0;

    while (pos < len) {
        uint32_t op = words[pos++];
        if (op == kCmdViewport) {
            if (pos + 4 > len) fail("corrupt stream (viewport)");
            float x = u2f(words[pos]), y = u2f(words[pos + 1]), w = u2f(words[pos + 2]), h = u2f(words[pos + 3]);
            needPass("viewport").vp = Viewport(x, x + w, y, y + h, 0.f, 1.f);
            pos += 4;
        } else if (op == kCmdScissor) {
            if (pos + 4 > len) fail("corrupt stream (scissor)");
            int32_t x = (int32_t)words[pos], y = (int32_t)words[pos + 1], w = (int32_t)words[pos + 2], h = (int32_t)words[pos + 3];
            needPass("scissor").sc = Rect(x, x + w, y, y + h);
            pos += 4;
        } else if (op == kCmdBeginOcc) {
            if (pos + 1 > len) fail("corrupt stream (beginOcc)");
            recordOcclusion(true, words[pos++]);
        } else if (op == kCmdEndOcc) {
            if (pos + 1 > len) fail("corrupt stream (endOcc)");
            recordOcclusion(false, words[pos++]);
        } else if (op == kCmdUniform) {
            if (pos + 2 > len) fail("corrupt stream (uniform header)");
            uint32_t id = words[pos++];
            uint32_t bytes = words[pos++];
            size_t nWords = ((size_t)bytes + 3) / 4;
            if (pos + nWords > len) fail("corrupt stream (uniform payload)");
            auto uit = g_uniforms.find(id);
            if (uit == g_uniforms.end()) fail("stream uniform write to non-uniform buffer " + std::to_string(id));
            auto& u = uit->second;
            if (bytes > u.data.size()) fail("stream uniform write out of bounds");
            u.write(0, words + pos, bytes);
            pos += nWords;
        } else if (op == kCmdPatch) {
            pos = applyRecordPatch(words, pos, len);
        } else if (op == kCmdDispatch) {
            recorder.reads.reset(nullptr);
            if (pos + 6 > len) fail("corrupt stream (dispatch header)");
            uint32_t psoId = words[pos], gx = words[pos + 1], gy = words[pos + 2], gz = words[pos + 3];
            uint32_t indBuf = words[pos + 4], bindCount = words[pos + 5];
            pos += 6;
            if (pos + bindCount > len) fail("corrupt stream (dispatch bindings)");
            if (g_passes.empty() && rgDepth() == 0) { RgScope loose; dispatchCompute(psoId, gx, gy, gz, indBuf, words + pos, bindCount); }
            else dispatchCompute(psoId, gx, gy, gz, indBuf, words + pos, bindCount);
            pos += bindCount;
        } else if (op == kCmdDraw || op == kCmdDrawIndirect || op == kCmdDrawList || op == kCmdDrawSpan || op == kCmdProjected) {
            Pass& cur = needPass("draw");
            if (op == kCmdProjected) {
                // A slot-to-template table shares the same bank as stable
                // spans. Only the representative and view range are live.
                if (!scene || pos + 6 > len) fail("corrupt stream (projection header)");
                const size_t count = words[pos++], version = words[pos++], first = words[pos++], table = words[pos++];
                const uint32_t flags = words[pos++], sources = words[pos++];
                const uint32_t groups = sources & 0xffffu, columns = (sources >> 16) + 1;
                const size_t stride = columns == 1 ? 1 : 2;
                const auto& order = scene->drawOrder;
                if (!count || !version || version != scene->orderVersion || first > order.size() || count > order.size() - first ||
                    !groups || groups > 8 || columns > 256 || pos + groups * columns > len ||
                    (flags != 0x101u && flags != 0x302u) ||
                    table + 2 > used) fail("corrupt stream (projection range)");
                const size_t base = templates[table], size = templates[table + 1];
                if (size > (used - table - 2) / stride) fail("corrupt stream (projection table)");
                uint32_t entry[13] = {0, 0, 1, flags};
                const uint32_t* handles = words + pos;
                pos += groups * columns;
                uint32_t current = UINT32_MAX;
                for (size_t k = 0; k < count; ++k) {
                    const size_t slot = order[first + k];
                    if (slot < base || slot - base >= size) fail("corrupt stream (projection slot)");
                    const size_t atSlot = table + 2 + (slot - base) * stride;
                    const size_t t = templates[atSlot];
                    if (!t || t > table || templates[t - 1] != groups) fail("corrupt stream (projection template)");
                    const uint32_t column = columns == 1 ? 0 : templates[atSlot + 1];
                    if (column >= columns) fail("corrupt stream (projection source)");
                    if (current != column) {
                        std::memcpy(entry + 4, handles + column * groups, groups * sizeof(uint32_t));
                        current = column;
                    }
                    entry[0] = uint32_t(t - 1);
                    entry[4 + groups] = uint32_t(slot);
                    size_t p = 0;
                    size_t at = drawListItem(entry, p, 5 + groups, templates, table, scene);
                    recorder.submit(cur, templates, at, table, entry + 1);
                }
            } else if (op != kCmdDrawList && op != kCmdDrawSpan) {
                recorder.submit(cur, words, pos, len, nullptr, false, op == kCmdDrawIndirect);
            } else {
                if (pos >= len) fail("corrupt stream (draw list header)");
                const bool stored = op == kCmdDrawSpan;
                const uint32_t header = words[pos++];
                const bool windows = stored && (header & 0x80000000u);
                const uint32_t count = windows ? header & 0x7fffffffu : header;
                const uint32_t* entries = words;
                size_t p = pos, limit = len, prefix = used;
                if (stored) {
                    // A stored list is a bounded slice of the same immutable
                    // bank. Its DRAW templates must precede the slice. It
                    // cannot call another list or inject arbitrary commands.
                    if (!scene || pos + 2 > len) fail("corrupt stream (draw span header)");
                    p = prefix = words[pos++];
                    const size_t size = words[pos++];
                    if (p > used || size > used - p) fail("corrupt stream (draw span bounds)");
                    entries = templates;
                    limit = p + size;
                }
                if (!count || count > (limit - p) / 4) fail("corrupt stream (draw list count)");
                for (uint32_t k = 0; k < count; ++k) {
                    if (p + 4 > limit) fail("corrupt stream (draw list item)");
                    const uint32_t* range = entries + p + 1;
                    // Each member requires one resident model. Only a
                    // range-bearing span can reuse DRAW_LIST windows.
                    // drawListItem bounds the sections, submit validates
                    // each vertex window before recording the first draw.
                    if (stored) {
                        const uint32_t kind = windows ? range[2] & 0xffffu : range[2];
                        if ((kind != 0x101u && kind != 0x302u) || (!windows && (range[0] || range[1] != 1)) ||
                            (windows && range[1] && range[0] > UINT32_MAX - (range[1] - 1)))
                            fail("corrupt stream (draw span layout)");
                    }
                    size_t at = drawListItem(entries, p, limit, templates, prefix, scene);
                    recorder.submit(cur, templates, at, prefix, range);
                }
                if (!stored) pos = p;
                else if (p != limit) fail("corrupt stream (draw span size)");
            }
        } else {
            fail("unknown stream opcode " + std::to_string(op));
        }
    }
    recorder.finish();
}

static void extractStream(const Napi::Value& arrVal, const Napi::Value& lenVal, const uint32_t*& outPtr, size_t& outLen) {
    auto ta = typed<uint32_t>(arrVal, "pass stream");
    size_t n = (size_t)num(lenVal);
    if (n > ta.ElementLength()) fail("pass stream wordCount exceeds buffer length");
    outPtr = ta.Data();
    outLen = n;
}

static FramebufferHandle& cachedFramebuffer(const FbKey& key, const FramebufferDesc& fd) {
    auto& fb = g_fbCache[key];
    // 缓存键是 JS 的贴图 id，附件却不一定是 id 背后那张：画 3D 目标的一层用的是临时 2D RT（上面 scratchTexture2D），它闲置 120 帧会被放掉、
    // 下次要时新建一张。帧缓冲还指着旧的那张（句柄让它活着）的话，pass 画进旧的、EndPass 拷进 3D 层的却是新的（全 0），不报错。
    // 所以每次都核对附件，对不上就作废重建（旧的进本帧延迟释放，在途命令还可能用它）
    if (fb) {
        const auto& have = fb->getDesc();
        bool same = have.colorAttachments.size() == fd.colorAttachments.size() && have.depthAttachment.texture == fd.depthAttachment.texture;
        for (size_t k = 0; same && k < fd.colorAttachments.size(); k++) same = have.colorAttachments[k].texture == fd.colorAttachments[k].texture;
        if (!same) { g_frames[g_frameIdx].pendingRelease.push_back(std::move(fb)); fb = nullptr; }
    }
    if (!fb) fb = g_nv->createFramebuffer(fd);
    if (!fb) { g_fbCache.erase(key); dumpDebug(); fail("createFramebuffer failed"); }
    return fb;
}

struct ColorClear { ITexture* tex; TextureSubresourceSet sub; bool extraUse; Color c; };
static void openRenderPass(std::string& name, uint32_t view, Pass&& pass,
                           const std::vector<ColorClear>& colorClears, TextureSubresourceSet subD,
                           bool hasClearD, float clearD, bool hasClearS, uint8_t clearS,
                           std::vector<uint32_t> rectangles) {
    const auto& key = pass.key;
    auto* depth = pass.depth;
    auto& fb = pass.fb;
    const auto& fd = fb->getDesc();
    const auto& resolveIds = pass.resolveColorIds;
    const auto resolveDepthId = pass.resolveDepthId;
    rgBegin(&name, "render", nullptr, view);
    try {
        rgPassFramebuffer(fb);
        for (uint32_t id : key.ids) { rgAttachment(id); touchIndirectParent(id); }
        if (depth) { rgAttachment(key.depth); touchIndirectParent(key.depth); }
        for (uint32_t id : resolveIds) { rgAttachment(id); touchIndirectParent(id); }
        if (resolveDepthId) { rgAttachment(resolveDepthId); touchIndirectParent(resolveDepthId); }
        for (const auto& cc : colorClears) {
            if (cc.extraUse) rgUseTex(0, cc.tex, cc.sub, ResourceStates::RenderTarget);
            rgClearColor(cc.tex, cc.sub, cc.c);
        }
        if (hasClearD || hasClearS) {
            if (!(subD == fd.depthAttachment.subresources)) rgUseTex(0, depth, subD, ResourceStates::DepthWrite);
            if (rectangles.empty()) rgClearDepth(depth, subD, hasClearD, clearD, hasClearS, clearS);
            else {
                rgRead(key.depth);
                rgFn([depth, clearD, rects = std::move(rectangles)] {
                    d3d12ClearDepthRegions(g_cl, depth, clearD, rects);
                });
            }
        }
        pass.node = rgDepth();
        g_passes.push_back(std::move(pass));
    } catch (...) {
        rgAbandon();
        throw;
    }
}

Napi::Value BeginPass(const Napi::CallbackInfo& i) {
    splitFrameBetweenPasses();
    RgCpu t(0);
    auto o = i[0].As<Napi::Object>(); FramebufferDesc fd; FbKey key; std::vector<ITexture*> rts;
    std::vector<Slice3DCopy> copies3d;
    std::vector<ResolveCopy> resolves;
    uint32_t mip = at(o, "mipLevel").IsNumber() ? (uint32_t)num(at(o, "mipLevel")) : 0;
    uint32_t slice = at(o, "arraySlice").IsNumber() ? (uint32_t)num(at(o, "arraySlice")) : 0;
    key.mip = mip; key.slice = slice;
    auto cs = at(o, "colors").As<Napi::Array>();
    bool hasResolves = at(o, "resolveColors").IsArray();
    Napi::Array resArr;
    if (hasResolves) resArr = at(o, "resolveColors").As<Napi::Array>();
    if (cs.Length() > c_MaxRenderTargets) fail("beginPass has too many color attachments");
    for (uint32_t k = 0; k < cs.Length(); k++) {
        auto id = (uint32_t)num(cs.Get(k)); auto* t = get<ITexture>(id);
        auto td = t->getDesc();
        if (td.dimension == TextureDimension::Texture3D) {
            // NVRHI's TextureSubresourceSet::resolve resets baseArraySlice=0 for Texture3D; render to a 2D scratch RT and copy into the Z slice on EndPass.
            uint32_t mw = std::max(1u, td.width >> mip), mh = std::max(1u, td.height >> mip);
            ITexture* sc = scratchTexture2D(mw, mh, td.format, ResourceStates::RenderTarget, "scratch-3d-slice");
            fd.addColorAttachment(sc);
            rts.push_back(t); key.ids.push_back(id);
            copies3d.push_back({t, sc, mip, slice});
        } else {
            fd.addColorAttachment(FramebufferAttachment().setTexture(t).setSubresources(layerSubresource(td, mip, slice)));
            rts.push_back(t); key.ids.push_back(id);
            if (hasResolves && k < resArr.Length() && resArr.Get(k).IsNumber()) {
                auto* dst = get<ITexture>((uint32_t)num(resArr.Get(k)));
                resolves.push_back({t, dst, mip, slice});
            }
        }
    }
    ITexture* depth = nullptr;
    if (at(o, "depth").IsNumber()) {
        auto id = (uint32_t)num(at(o, "depth")); depth = get<ITexture>(id);
        auto dd = depth->getDesc();
        fd.setDepthAttachment(FramebufferAttachment().setTexture(depth).setSubresources(layerSubresource(dd, dd.mipLevels > 1 ? mip : 0, slice)));
        key.depth = id;
    }
    // 先把会失败的都做完（解析参数、建帧缓冲），最后才开节点、录操作、压 pass 栈：参数有错时图和 pass 栈都不变
    auto& fb = cachedFramebuffer(key, fd);
    uint32_t clearSlices = at(o, "clearSlices").IsNumber() ? std::max<uint32_t>(1, (uint32_t)num(at(o, "clearSlices"))) : 1;
    std::string name = at(o, "name").IsString() ? str(at(o, "name")) : std::string("pass");
    std::vector<uint32_t> resolveIds;
    if (hasResolves) for (uint32_t k = 0; k < resArr.Length(); k++) if (resArr.Get(k).IsNumber()) resolveIds.push_back((uint32_t)num(resArr.Get(k)));
    std::vector<ColorClear> colorClears;
    if (at(o, "clearColors").IsArray()) {
        auto csArr = at(o, "clearColors").As<Napi::Array>();
        for (size_t k = 0; k < fd.colorAttachments.size() && k < csArr.Length(); k++) {
            auto cv = csArr.Get((uint32_t)k);
            if (cv.IsArray()) {
                auto c = cv.As<Napi::Array>();
                auto& a = fd.colorAttachments[k];
                auto subC = clearSlices > 1 && a.texture->getDesc().arraySize >= clearSlices
                    ? TextureSubresourceSet(mip, 1, 0, clearSlices) : a.subresources;
                colorClears.push_back({a.texture, subC, !(subC == a.subresources),
                    Color((float)num(c.Get(0u)), (float)num(c.Get(1u)), (float)num(c.Get(2u)), (float)num(c.Get(3u)))});
            }
        }
    }
    bool hasClearD = depth && at(o, "clearDepth").IsNumber();
    bool hasClearS = depth && at(o, "clearStencil").IsNumber();
    float clearD = hasClearD ? (float)num(at(o, "clearDepth")) : 1.f;
    uint8_t clearS = hasClearS ? (uint8_t)num(at(o, "clearStencil")) : 0;
    TextureSubresourceSet subD;
    if (hasClearD || hasClearS) {
        subD = clearSlices > 1 && depth->getDesc().arraySize >= clearSlices
            ? TextureSubresourceSet(mip, 1, 0, clearSlices) : fd.depthAttachment.subresources;
    }
    auto v = at(o, "viewport").As<Napi::Array>();
    Viewport vp((float)num(v.Get(0u)), (float)num(v.Get(0u)) + (float)num(v.Get(2u)), (float)num(v.Get(1u)), (float)num(v.Get(1u)) + (float)num(v.Get(3u)), 0.f, 1.f);
    Rect sc(vp);
    if (at(o, "scissor").IsArray()) {
        auto s = at(o, "scissor").As<Napi::Array>();
        int sx = (int)num(s.Get(0u)), sy = (int)num(s.Get(1u)), sw = (int)num(s.Get(2u)), sh = (int)num(s.Get(3u));
        sc = Rect(sx, sx + sw, sy, sy + sh);
    }
    uint32_t resolveDepthId = at(o, "resolveDepth").IsNumber() ? (uint32_t)num(at(o, "resolveDepth")) : 0;
    ITexture* resolveDepth = resolveDepthId ? get<ITexture>(resolveDepthId) : nullptr;

    const auto nativeView = at(o, "nativeView");
    const uint32_t view = nativeView.IsNumber() ? u32(nativeView, "nativeView") : 0;
    // Retained, single-plane depth is an external graph input. Do not
    // advertise a complete clear or alias these contents between frames.
    const bool retained = depth && view == 3 &&
        !mip && !slice && !resolveDepth && key.ids.empty() && clearSlices == 1 &&
        (depth->getDesc().format == Format::D32 || depth->getDesc().format == Format::D16) &&
        depth->getDesc().sampleCount == 1 && depth->getDesc().arraySize == 1 &&
        depth->getDesc().mipLevels == 1 && aliasRetain(key.depth, at(o, "retainDepth").ToBoolean().Value());
    const bool mirror = view == 4 &&
        !mip && !slice && key.ids.size() == 1 && resolves.empty() && copies3d.empty() &&
        rts[0]->getDesc().sampleCount == 1 && rts[0]->getDesc().arraySize == 1 &&
        aliasRetain(key.ids[0], at(o, "retainColor").ToBoolean().Value());
    std::vector<uint32_t> rectangles;
    if (retained && at(o, "depthRegions").IsTypedArray()) {
        const auto a = typed<uint32_t>(at(o, "depthRegions"), "depth clear rectangles");
        const size_t n = a.ElementLength();
        if (!hasClearD || hasClearS || n == 0 || n > 1024 || (n % 4))
            fail("invalid partial depth clear");
        rectangles.assign(a.Data(), a.Data() + n);
        for (size_t j = 0; j < n; j += 4) {
            const auto* p = &rectangles[j];
            if (p[0] >= p[2] || p[1] >= p[3] || p[2] > depth->getDesc().width || p[3] > depth->getDesc().height)
                fail("depth clear rectangle outside target");
        }
    }
    openRenderPass(name, view, {fb, std::move(key), std::move(rts), depth, resolveDepth, resolveDepthId,
        std::move(resolveIds), vp, sc, std::move(copies3d), std::move(resolves), 0},
        colorClears, subD, hasClearD, clearD, hasClearS, clearS, std::move(rectangles));
    if (retained || mirror) return Napi::Boolean::New(i.Env(), true);
    return i.Env().Undefined();
}

// 命令流或 EndPass 出错时整个 pass 作废：弹出 pass、丢掉它未交出的那段（已经交出的段是完整的活，照常回放），
// 遮挡查询的开始 / 结束配对跟着复位。之后 JS 再调 endPass 会报「不在 pass 里」，而不是把后端卡在半开的 pass 上。
// pass 的节点上面还压着 JS 开的 compute 节点时不动（那个节点由 JS 的 finishCompute 结束）
static void abandonPass() {
    if (g_passes.empty() || g_passes.back().node != rgDepth()) return;
    g_passes.pop_back();
    rgAbandon();
    g_occOpen = -1;
}

// A nested compute failure must not pop an enclosing render or custom node.
Napi::Value AbortNode(const Napi::CallbackInfo& i) {
    const uint32_t depth = u32(i[0], "abortNode depth");
    if (depth && rgDepth() == depth && (g_passes.empty() || g_passes.back().node != depth))
        rgAbandon();
    return i.Env().Undefined();
}

Napi::Value SceneViewDraw(const Napi::CallbackInfo& i) {
    RgCpu t(0);
    try {
        auto& scene = residentScene(i[0]);
        auto found = scene.views.find(sceneViewIndex(i[1]));
        if (found == scene.views.end() || !found->second.ready) fail("missing scene view selection");
        auto& view = found->second;
        view.ready = false;
        if (g_passes.empty() || g_passes.back().node != rgDepth()) fail("scene view outside render pass");
        const bool split = !view.cuts.empty();
        if (split || !i[6].IsUndefined()) {
            if (!split || !i[5].IsUndefined() || sceneViewIndex(i[6]) != view.ticket ||
                sceneViewIndex(i[7], true) != view.cursor || view.cursor > view.cuts.size())
                fail("invalid scene view continuation");
        }
        const size_t first = view.cursor ? view.cuts[view.cursor - 1] : 0;
        const bool last = view.cursor == view.cuts.size();
        double frame = -1;
        if (!i[2].IsUndefined()) {
            if (!i[2].IsNumber()) fail("invalid scene view frame");
            frame = double(unum(i[2], "scene view frame", (1ull << 53) - 1));
            if (frame != num(i[2])) fail("invalid scene view frame");
            scene.drawnAt.resize(scene.items.size(), -1.0);
        }
        // A nested pass may release a resource after selection. Validate
        // before emitting anything, never silently skip a stale draw.
        if (view.selectedAt != g_releaseEpoch) {
            for (size_t k = first; k < view.selected.size(); ++k)
                if (!view.packets[view.selected[k]].valid()) fail("released scene view resource");
            view.selectedAt = g_releaseEpoch;
        }
        const double* previous = nullptr;
        double historyFrame = frame;
        if (!view.cursor && (!view.history.empty() || (view.dynamic && !i[3].IsUndefined()))) {
            const auto input = typed<double>(i[3], "scene view history");
            if (input.ElementLength() != view.history.size() * 16) fail("invalid scene view history size");
            previous = input.Data();
            if (!i[4].IsUndefined()) {
                if (!i[4].IsNumber()) fail("invalid scene history frame");
                historyFrame = double(unum(i[4], "scene history frame", (1ull << 53) - 1));
                if (historyFrame != num(i[4])) fail("invalid scene history frame");
            }
        }
        // beginPass, after projection, is the first point where retained
        // depth is known to be usable. Apply its caster mask only now.
        // Compact the selected list so frame stamps describe actual work.
        uint32_t skipped = 0;
        if (!i[5].IsUndefined()) {
            const auto mask = typed<uint32_t>(i[5], "shadow slot mask");
            const auto* bits = mask.Data();
            const size_t size = mask.ElementLength();
            auto omit = [&](uint32_t slot) {
                if ((slot >> 5) >= size || !(bits[slot >> 5] & (1u << (slot & 31)))) return false;
                const auto& packet = view.packets[slot];
                if (packet.members) return false; // A merged head cannot stand for its members here.
                const auto& w = packet.words;
                const uint32_t count = packet.edges ? packet.edges->range[1] : w[4];
                if (count) --view.draws;
                view.triangles -= (w[3] / 3.0) * count;
                view.trimmedInstances -= w[4] - count;
                ++skipped;
                return true;
            };
            view.selected.erase(std::remove_if(view.selected.begin(), view.selected.end(), omit), view.selected.end());
        }
        if (!view.cursor) for (const auto& patch : view.updates) {
            auto& packet = view.packets[patch.slot];
            auto& motion = *packet.motion;
            motion.apply(patch.model, previous);
            if (motion.velocity) {
                // A -> B -> A in one frame can read A as previous while
                // VelocityNode has already latched B as next frame's prior.
                if (packet.modelVersion != patch.version) motion.movedAt = historyFrame;
                if (motion.movedAt == historyFrame) motion.settle = true;
                motion.historyVersion = view.historyVersion;
                previous += 16;
            }
            packet.modelVersion = patch.version;
        }
        const size_t end = last ? view.selected.size() : view.cuts[view.cursor];
        DrawRecorder recorder;
        for (size_t k = first; k < end; ++k) {
            const auto slot = view.selected[k];
            const auto& packet = view.packets[slot];
            const auto& words = packet.words;
            const auto* range = packet.edges ? packet.edges->range : nullptr;
            if (range && !range[1]) continue;
            size_t at = 1;
            recorder.submit(g_passes.back(), words.data(), at, words.size(), range);
        }
        recorder.finish();
        if (frame >= 0) for (size_t k = first; k < end; ++k) {
            const auto slot = view.selected[k];
            const auto& members = view.packets[slot].members;
            if (members) for (auto member : *members) scene.drawnAt[member] = frame;
            else scene.drawnAt[slot] = frame;
        }
        if (!last) {
            ++view.cursor;
            view.ready = true;
            return i.Env().Undefined();
        }
        // Only acknowledge moved runs once their entire selection has executed.
        for (size_t j = 0; j < view.runChanges.size(); j += 2)
            view.packets[view.runChanges[j]].modelVersion = view.runRevision;
        // No user-defined indexed setters can run while the view is borrowed.
        auto result = Napi::Float64Array::New(i.Env(), view.dynamic ? 9 : 7);
        result[0] = double(view.draws);
        result[1] = view.triangles;
        result[2] = view.trimmedInstances;
        result[3] = view.merged;
        result[4] = view.sources;
        result[5] = view.tests;
        result[6] = view.hidden;
        if (view.dynamic) result[7] = double(view.updates.size());
        if (view.dynamic) result[8] = double(skipped);
        return result;
    } catch (...) {
        abandonPass();
        throw;
    }
}

Napi::Value ExecuteStream(const Napi::CallbackInfo& i) {
    RgCpu t(0);
    const uint32_t* ptr = nullptr; size_t len = 0;
    try {
        extractStream(i[0], i[1], ptr, len);
        executeStream(ptr, len, i);
    } catch (...) {
        abandonPass();
        throw;
    }
    return i.Env().Undefined();
}

static void finishPass() {
    {
        Pass done = std::move(g_passes.back());
        g_passes.pop_back();
        try {   // pass 已弹出：收尾的拷贝 / resolve 出错时丢掉这个节点，不留在节点栈上
            // copies3d / resolve / 深度 resolve 也属于这个 pass 节点
            for (const auto& c : done.copies3d) {
                uint32_t x = (uint32_t)done.vp.minX, y = (uint32_t)done.vp.minY;
                uint32_t w = (uint32_t)(done.vp.maxX - done.vp.minX), h = (uint32_t)(done.vp.maxY - done.vp.minY);
                TextureSlice ss; ss.x = x; ss.y = y; ss.z = 0; ss.width = w; ss.height = h; ss.depth = 1; ss.mipLevel = 0; ss.arraySlice = 0;
                TextureSlice ds; ds.x = x; ds.y = y; ds.z = c.slice; ds.width = w; ds.height = h; ds.depth = 1; ds.mipLevel = c.mip; ds.arraySlice = 0;
                ITexture* dst3d = c.dst3d; ITexture* src2d = c.src2d;
                rgUseTex(0, src2d, TextureSubresourceSet(0, 1, 0, 1), ResourceStates::CopySource);
                rgUseTex(0, dst3d, TextureSubresourceSet(c.mip, 1, 0, 1), ResourceStates::CopyDest);   // 3D 贴图的子资源只按 mip 分
                rgFn([dst3d, ds, src2d, ss] { g_cl->copyTexture(dst3d, ds, src2d, ss); });
            }
            for (const auto& r : done.resolves) {
                auto dd = r.dst->getDesc();
                auto rsub = layerSubresource(dd, r.mip, r.slice);
                ITexture* dst = r.dst; ITexture* src = r.src;
                rgUseTex(0, src, rsub, ResourceStates::ResolveSource);
                rgUseTex(0, dst, rsub, ResourceStates::ResolveDest);
                rgFn([dst, rsub, src] { g_cl->resolveTexture(dst, rsub, src, rsub); });
            }
            if (done.depth && done.resolveDepth) {
                resolveMsaaDepth(done.depth, done.resolveDepth);
            }
            for (uint32_t id : done.key.ids) touchIndirectParent(id);
            if (done.depth) touchIndirectParent(done.key.depth);
            for (uint32_t id : done.resolveColorIds) touchIndirectParent(id);
            if (done.resolveDepthId) touchIndirectParent(done.resolveDepthId);
            rgEnd();
        } catch (...) {
            rgAbandon();
            throw;
        }
    }
    // On WARP software rasterizer, flush periodically between top-level passes so heavy baking (LightProbeGrid/PMREM) does not hit Windows TDR.
    if (g_isSoftware && g_passes.empty() && ++g_passCountInCl >= 32) {
        flushAndWait();
    }
}

// Single-sample 2D outputs. Share the framebuffer cache, render graph and
// command lifetime rules with the JS descriptor entry, including failed draws.
void recordScenePass(uint32_t color, uint32_t depth, uint32_t view, const float* clear, const std::function<void(const IssueDraw&)>& encode, uint32_t indirect, const char* label, const SceneRect* clip,const uint32_t* guides) {
    splitFrameBetweenPasses();
    RgCpu t(0);
    Pass p{};
    const auto& d = get<ITexture>(depth ? depth : color)->getDesc();
    p.vp = Viewport(0.f, float(d.width), 0.f, float(d.height), 0.f, 1.f);
    p.sc = clip ? Rect(clip->left,clip->right,clip->top,clip->bottom) : Rect(p.vp);
    FramebufferDesc fd;
    if (depth) {
        p.depth = get<ITexture>(depth);
        p.key.depth = depth;
        fd.setDepthAttachment(FramebufferAttachment().setTexture(p.depth).setSubresources(layerSubresource(d, 0, 0)));
    }
    std::vector<ColorClear> clears;
    uint32_t attachments[8]={color,indirect};
    if(guides) std::copy_n(guides,6,attachments+2);
    for (uint32_t id : attachments) if (id) {
        auto* rt = get<ITexture>(id);
        p.rts.push_back(rt);
        p.key.ids.push_back(id);
        auto subresource = layerSubresource(rt->getDesc(), 0, 0);
        fd.addColorAttachment(FramebufferAttachment().setTexture(rt).setSubresources(subresource));
        Color value = id == color ? Color(clear[0], clear[1], clear[2], 1.f) : Color(0.f);
        clears.push_back({rt, subresource, false, value});
    }
    p.fb = cachedFramebuffer(p.key, fd);
    std::string name = label ? label : color ? "resident main" : "resident shadow";
    openRenderPass(name, view, std::move(p), clears, fd.depthAttachment.subresources, depth != 0, 1.f, false, 0, {});
    try {
        DrawRecorder recorder;
        recorder.sample=sampleSceneRecord();
        std::optional<RgCpu> timer;
        if(recorder.sample) timer.emplace(SceneEncode);
        encode([&](const SceneDraw& draw) {
            std::optional<RgCpu> drawTimer;
            if(recorder.sample) drawTimer.emplace(SceneDrawRecord);
            recorder.scene(g_passes.back(),draw);
        });
        recorder.finish();
    } catch (...) {
        abandonPass();
        throw;
    }
    finishPass();
}

Napi::Value EndPass(const Napi::CallbackInfo& i) {
    if (g_passes.empty()) fail("endPass outside render pass");
    {
        RgCpu t(0);
        if (i.Length() >= 2 && i[0].IsTypedArray()) {
            try {
                const uint32_t* ptr = nullptr; size_t len = 0;
                extractStream(i[0], i[1], ptr, len);
                executeStream(ptr, len, i);
            } catch (...) {
                abandonPass();
                throw;
            }
        }
        finishPass();
    }
    return i.Env().Undefined();
}

Napi::Value ResolveOcclusionQueries(const Napi::CallbackInfo& i) {
    uint32_t count = u32(i[0], "resolveOcclusionQueries count");
    if (count > kMaxOccQueries) fail("resolveOcclusionQueries count " + std::to_string(count) + " exceeds " + std::to_string(kMaxOccQueries));
    if (count > 0 && !g_occRecorded) fail("resolveOcclusionQueries before any occlusion query was recorded");
    if (g_occOpen >= 0) fail("resolveOcclusionQueries while occlusion query " + std::to_string(g_occOpen) + " is still open");
    auto out = Napi::Uint8Array::New(i.Env(), count);
    if (count == 0) return out;
    {
        RgScope scope;
        rgFn([count] { d3d12ResolveOcclusionQueries(g_cl.Get(), count); });
    }
    flushAndWait();   // 同步回读：图在这里分段
    d3d12ReadOcclusionQueries(count, out.Data());
    return out;
}

// 调试标记：THREEDOG_NATIVE_DEBUG 下后端在每个 dispatch / pass 前打一个，设备丢失时 DRED 报出卡在哪个标记之后
Napi::Value DebugMarker(const Napi::CallbackInfo& i) {
    std::string text = str(i[0]);
    auto mark = [text] { d3d12SetMarker(g_cl.Get(), text); };
    // A dispatch marker belongs immediately before its dispatch. A nested
    // node would be hoisted ahead of the whole group and dirty its reads.
    if (i.Length() > 1 && i[1].IsBoolean() && i[1].As<Napi::Boolean>().Value() && rgDepth() > 0) {
        rgFn(std::move(mark));
    } else {
        RgScope scope;
        rgFn(std::move(mark));
    }
    return i.Env().Undefined();
}
