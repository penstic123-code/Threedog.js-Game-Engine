// 渲染图 G4：剪 pass。设计见 docs/plans/done/2026-12-04-native-render-graph.md「剪 pass」。
//
// 三层，JS 只管第一层（src/frame.js）：
//   1. 节点开关：JS 把关掉的节点的 updateBeforeType 设成 NONE，three 这一帧就不执行它（不遍历场景、不画、材质不重编）。
//   2. 替身：关掉的输出贴图没人写了（开了别名还可能是别人的内容），材质却还在采样它。这里给它登记一张 1×1 常量贴图，
//      录制时 resolveBinding 遇到它的 id 就换成替身的 id（读写、状态、堆索引都按替身算）。描述符堆不改，在途帧不受影响。
//      所以 AO 关掉时采到白色 = 没有遮蔽，不需要 mix(1, ao, on) 那种 uniform（NaN 也穿不过 mix）。
//   3. 传递剪枝：JS 交过来的每个节点（开着的也算，叫候选）带着它写的贴图 id。帧末看每个开着的候选：它写的每张贴图，
//      最近一次有人读它的那帧，读者是不是全是已关掉的节点（读者写的贴图里有关掉节点的输出）。是的话列为可剪，
//      JS 下一帧也关掉它，原因写成「只被关掉的 X 读」。一层一帧，换档最多白跑一帧。
//
// 读写来自 framestats（每个有名节点结束时的 reads / writes，跟 describe().frame.passes 是同一份推导），这里只记「谁读过谁」。
// 外部资源不剪：CPU 回读过、帧生成读到 present、有存储视图（aliasPinned），以及光追按堆索引间接读的（g_indirectIds），
// 它们的读者不在 pass 表里。从没被 pass 读过的输出不算数（深度测试用的深度缓冲），但至少要有一个输出被关掉的节点读过；
// 历史纹理下一帧会被开着的 pass 读到，所以不会被误剪。
#include "common.h"
#include <algorithm>
#include <cstring>
using namespace nvrhi;

namespace {

struct Gate { uint32_t key; bool on; std::string name, why; std::vector<uint32_t> outputs; };
struct Reader { std::string name; std::vector<uint32_t> writes; };

std::vector<Gate> g_gates;
std::unordered_map<uint32_t, uint32_t> g_sub;                // 被换掉的贴图 id -> 替身 id
uint32_t g_standIns[3] = { 0, 0, 0 };                         // white / black / zero，第一次要时才建
std::unordered_map<uint32_t, std::vector<Reader>> g_readers;  // 资源 -> 最近一次有人读它那帧的读者
std::unordered_map<uint32_t, std::string> g_writer;           // 资源 -> 最近一次写它的节点名（给 culled 起名）
std::unordered_map<uint32_t, std::vector<Reader>> g_frameReaders;   // 本帧
std::unordered_map<uint32_t, std::string> g_frameWriter;
std::vector<std::pair<uint32_t, std::string>> g_prunable;    // 上一帧末算出的可剪候选：key、原因

// shortcut: 替身是 1×1 RGBA8 浮点可采样贴图，只顶得住普通采样（Sample / SampleLevel）；整数格式、比较采样（阴影图）
// 和按像素坐标 Load 超出 1×1 的读法拿不到常量（Load 越界读到 0）。哪天要关掉的节点输出被这样读，再按格式类别各备一张、
// 尺寸跟原图一样的替身
uint32_t standIn(const std::string& kind) {
    int k = kind == "white" ? 0 : kind == "black" ? 1 : kind == "zero" ? 2 : -1;
    if (k < 0) fail("frame gate stand-in '" + kind + "' (expected white | black | zero)");
    if (g_standIns[k]) return g_standIns[k];
    TextureDesc d;
    d.width = d.height = 1;
    d.format = Format::RGBA8_UNORM;
    d.initialState = ResourceStates::ShaderResource;
    d.keepInitialState = true;
    d.debugName = "rg-standin-" + kind;
    TextureHandle t = g_nv->createTexture(d);
    if (!t) { dumpDebug(); fail("createTexture(rg-standin) failed"); }
    uint32_t id = registerHandle(t, HandleKind::TextureSrv, SlotTable::Res, textureSrvWriter(t));
    static const uint8_t px[3][4] = { { 255, 255, 255, 255 }, { 0, 0, 0, 255 }, { 0, 0, 0, 0 } };
    {
        RgScope scope;
        ITexture* tp = t.Get();
        rgUseTex(id, tp, TextureSubresourceSet(0, 1, 0, 1), ResourceStates::CopyDest);
        const uint8_t* p = px[k];
        rgFn([tp, p] { g_cl->writeTexture(tp, 0, 0, p, 4, 4); });
    }
    return g_standIns[k] = id;
}

bool external(uint32_t id) { return g_indirectIds.count(id) > 0 || aliasPinned(id); }

bool intersects(const std::vector<uint32_t>& a, const std::unordered_set<uint32_t>& s) {
    for (uint32_t v : a) if (s.count(v)) return true;
    return false;
}

}  // namespace

uint32_t rgStandIn(uint32_t id) {
    if (g_sub.empty()) return id;
    auto it = g_sub.find(id);
    return it == g_sub.end() ? id : it->second;
}

void cullNotePass(const std::string& name, const std::vector<uint32_t>& reads, const std::vector<uint32_t>& writes) {
    if (g_gates.empty()) return;   // 没人交节点过来就不记（剪枝只看候选）
    for (uint32_t r : reads) if (r) g_frameReaders[r].push_back(Reader{name, writes});
    for (uint32_t w : writes) g_frameWriter[w] = name;
}

void cullFrameEnd() {
    if (g_gates.empty()) { g_frameReaders.clear(); g_frameWriter.clear(); return; }
    for (auto& [id, list] : g_frameReaders) g_readers[id] = std::move(list);
    for (auto& [id, name] : g_frameWriter) g_writer[id] = name;
    std::unordered_set<uint32_t> culledOut;
    for (const Gate& g : g_gates) if (!g.on) culledOut.insert(g.outputs.begin(), g.outputs.end());
    g_prunable.clear();
    if (!culledOut.empty()) {
        for (const Gate& g : g_gates) {
            if (!g.on || g.outputs.empty()) continue;
            bool ran = false;
            for (uint32_t o : g.outputs) ran = ran || g_frameWriter.count(o) > 0;
            if (!ran) continue;
            std::unordered_set<uint32_t> mine(g.outputs.begin(), g.outputs.end());
            std::vector<std::string> by;
            bool ok = true;
            for (uint32_t o : g.outputs) {
                if (external(o)) { ok = false; break; }
                auto it = g_readers.find(o);
                if (it == g_readers.end()) continue;   // 没人读过的输出（只用来做深度测试的深度缓冲之类）不挡；至少要有一个输出有读者
                for (const Reader& r : it->second) {
                    if (intersects(r.writes, mine)) continue;                 // 自己读自己（读改写），不算外人
                    if (!intersects(r.writes, culledOut)) { ok = false; break; }
                    if (std::find(by.begin(), by.end(), r.name) == by.end()) by.push_back(r.name);
                }
                if (!ok) break;
            }
            if (!ok || by.empty()) continue;
            std::string why = "only read by culled ";
            for (size_t k = 0; k < by.size(); k++) why += (k ? ", " : "") + by[k];
            g_prunable.emplace_back(g.key, std::move(why));
        }
    }
    g_frameReaders.clear();
    g_frameWriter.clear();
}

void cullForget(uint32_t id) {
    g_sub.erase(id);
    g_readers.erase(id);
    g_writer.erase(id);
    g_frameReaders.erase(id);
    g_frameWriter.erase(id);
}

// Device-owned cached textures survive a gate reopening. Count their exact handles,
// including inactive ones, until cleanupCull() resets the device cache.
size_t cullStandInCount() {
    size_t count = 0;
    for (uint32_t id : g_standIns) if (id != 0 && g_res.count(id)) count++;
    return count;
}

void cleanupCull() {
    g_gates.clear(); g_sub.clear(); g_readers.clear(); g_writer.clear(); g_frameReaders.clear(); g_frameWriter.clear(); g_prunable.clear();
    std::memset(g_standIns, 0, sizeof(g_standIns));
}

// describe().frame.culled：当前关着的节点和原因（现在的状态，不是 2 帧前的计时记录）
void cullStats(Napi::Env env, Napi::Object& out) {
    auto arr = Napi::Array::New(env);
    uint32_t n = 0;
    for (const Gate& g : g_gates) {
        if (g.on) continue;
        std::string name = g.name;
        for (size_t k = 0; name.empty() && k < g.outputs.size(); k++) {
            auto w = g_writer.find(g.outputs[k]);
            if (w != g_writer.end()) name = w->second;
        }
        auto o = Napi::Object::New(env);
        o["name"] = Napi::String::New(env, name.empty() ? "node" : name);
        o["why"] = Napi::String::New(env, g.why);
        arr[n++] = o;
    }
    out["culled"] = arr;
    out["standIns"] = Napi::Number::New(env, (double)g_sub.size());
}

// native.rgGates(gates, standIns)：gates = [{ key, on, name, why, outputs: [id…] }]（全部候选，开着的也给）；
// standIns = [id, 'white' | 'black' | 'zero', …]（现在要换成替身的贴图）。JS 只在变了的时候调
Napi::Value RgGates(const Napi::CallbackInfo& i) {
    auto arr = i[0].As<Napi::Array>();
    decltype(g_gates) gates;
    gates.reserve(arr.Length());
    for (uint32_t k = 0; k < arr.Length(); k++) {
        auto o = arr.Get(k).As<Napi::Object>();
        Gate g;
        g.key = (uint32_t)num(o.Get("key"));
        g.on = o.Get("on").ToBoolean().Value();
        g.name = o.Has("name") && o.Get("name").IsString() ? str(o.Get("name")) : "";
        g.why = o.Has("why") && o.Get("why").IsString() ? str(o.Get("why")) : "";
        auto outs = o.Get("outputs").As<Napi::Array>();
        for (uint32_t j = 0; j < outs.Length(); j++) g.outputs.push_back((uint32_t)num(outs.Get(j)));
        gates.push_back(std::move(g));
    }
    decltype(g_sub) subs;
    auto s = i[1].As<Napi::Array>();
    for (uint32_t k = 0; k + 1 < s.Length(); k += 2) {
        uint32_t id = (uint32_t)num(s.Get(k));
        auto h = g_handleKind.find(id);
        if (h == g_handleKind.end() || h->second != HandleKind::TextureSrv) fail("frame gate stand-in for handle " + std::to_string(id) + ", which is not a texture");
        subs[id] = standIn(str(s.Get(k + 1)));
    }
    // A failed conversion or validation must leave the last complete submission active.
    g_gates.swap(gates);
    g_sub.swap(subs);
    g_prunable.clear();
    if (g_gates.empty()) { g_readers.clear(); g_writer.clear(); }
    return i.Env().Undefined();
}

// native.rgPrunable()：上一帧末算出的可剪候选 [[key, why], …]，没有就 undefined
Napi::Value RgPrunable(const Napi::CallbackInfo& i) {
    if (g_prunable.empty()) return i.Env().Undefined();
    auto arr = Napi::Array::New(i.Env(), g_prunable.size());
    for (size_t k = 0; k < g_prunable.size(); k++) {
        auto e = Napi::Array::New(i.Env(), 2);
        e[(uint32_t)0] = Napi::Number::New(i.Env(), g_prunable[k].first);
        e[(uint32_t)1] = Napi::String::New(i.Env(), g_prunable[k].second);
        arr[(uint32_t)k] = e;
    }
    return arr;
}
