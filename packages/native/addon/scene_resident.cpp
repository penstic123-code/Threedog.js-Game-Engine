// Native scene data outlives a frame, never the renderer or its scene.
// All exposed handles are type-tagged. Finalization covers an unreachable
// scene, explicit release also works when a game keeps its scene alive.
#include "scene_resident.h"
#include "scene_frame.h"
#include <cstring>
#include <memory>
#include <type_traits>

namespace {
constexpr napi_type_tag sceneTag{0x24594e4543534454ull, 0x9afe004966c14a5bull};
constexpr size_t Mat = 16;
constexpr uint32_t Auto = 1, World = 2, Dirty = 4, Pivot = 8;

template<class T> auto array(const Napi::Value& arg, size_t count) {
    auto a = typed<T>(arg, "scene array");
    if (a.ElementLength() < count || (count && !a.Data())) fail("scene array is too short");
    return a;
}

// A strictly ascending list also guarantees uniqueness and a full prefix on
// registration. On growth the new suffix cannot contain uninitialized slots.
const uint32_t* deltas(const Napi::Value& arg, size_t count, size_t size, size_t old) {
    const auto* data = array<uint32_t>(arg, count).Data();
    const size_t added = size > old ? size - old : 0;
    if (count > size || count < added) fail("scene incomplete delta");
    for (size_t j = 0; j < count; ++j)
        if (data[j] >= size || (j && data[j] <= data[j-1]) ||
            (count-j <= added && data[j] != size-count+j)) fail("scene invalid delta slot");
    return data;
}

void distinct(std::initializer_list<Napi::ArrayBuffer> buffers) {
    for (auto it = buffers.begin(); it != buffers.end(); ++it)
        for (auto other = buffers.begin(); other != it; ++other)
            if (it->StrictEquals(*other)) fail("scene overlapping arrays");
}
// Immutable draw templates are shared by projections from the same stream,
// not by windows or renderers. They hold validated IDs, never GPU references.
using DrawStore = std::vector<uint32_t>;
constexpr napi_type_tag storeTag{0x24574e5244534454ull, 0x18d290b551584783ull};

template<class T> T& checked(const Napi::Value& v, const napi_type_tag& tag) {
    bool correct = false;
    void* data = nullptr;
    if (!v.IsObject() || napi_check_object_type_tag(v.Env(), v, &tag, &correct) != napi_ok ||
        !correct || napi_unwrap(v.Env(), v, &data) != napi_ok || !data) fail("scene invalid or released handle");
    return *static_cast<T*>(data);
}

template<class T> Napi::Value create(napi_env env, const napi_type_tag& tag) {
    auto state = std::make_unique<T>();
    auto handle = Napi::Object::New(env);
    const auto finalize = [](napi_env, void* data, void*) { delete static_cast<T*>(data); };
    if (napi_type_tag_object(env, handle, &tag) != napi_ok ||
        napi_wrap(env, handle, state.get(), finalize, nullptr, nullptr) != napi_ok) fail("scene allocation failed");
    state.release();
    return handle;
}

template<class T> Napi::Value release(const Napi::CallbackInfo& i, T& state) {
    void* data = nullptr;
    if (napi_remove_wrap(i.Env(), i[0], &data) != napi_ok || data != &state) fail("scene release failed");
    delete &state;
    return i.Env().Undefined();
}
} // namespace

ResidentScene& residentScene(const Napi::Value& v) { return checked<ResidentScene>(v, sceneTag); }
Napi::Value SceneCreate(const Napi::CallbackInfo& i) { return create<ResidentScene>(i.Env(), sceneTag); }
Napi::Value SceneRelease(const Napi::CallbackInfo& i) { return release(i, residentScene(i[0])); }
DrawStore& drawStore(const Napi::Value& v) { return checked<DrawStore>(v, storeTag); }
Napi::Value DrawStoreCreate(const Napi::CallbackInfo& i) { return create<DrawStore>(i.Env(), storeTag); }
Napi::Value DrawStoreRelease(const Napi::CallbackInfo& i) { return release(i, drawStore(i[0])); }

// sceneWorld(handle, count, topologyOrNull, changed, nChanged, modes,
//            poses, localOut, worldInOut[, returnSlots[, visitsOut]])
// Only the changed entries cross the boundary. A manual matrix can be
// different from a newly edited local: Three honors it until a forced update.
Napi::Value ResidentWorld(const Napi::CallbackInfo& i) {
    auto& scene = residentScene(i[0]);
    auto& nodes = scene.nodes;
    const uint32_t n = u32(i[1], "sceneWorld count"), count = u32(i[4], "sceneWorld changes");
    const bool reset = !i[2].IsNull();
    if (!n || n > INT32_MAX || (!reset && n != nodes.size())) fail("sceneWorld unregistered tree");
    const auto* changes = deltas(i[3], count, n, reset ? 0 : nodes.size());
    // With returnSlots, the input list is scratch after consuming the
    // last pose. One changed parent can update the entire hierarchy.
    const bool emit = i.Length() > 9 && i[9].IsBoolean() && i[9].As<Napi::Boolean>().Value();
    auto* applied = emit ? array<uint32_t>(i[3], n).Data() : nullptr;
    auto modes = array<uint32_t>(i[5], n);
    auto poses = array<double>(i[6], size_t(n)*Mat);
    auto local = array<double>(i[7], size_t(n)*Mat);
    auto world = array<double>(i[8], size_t(n)*Mat);
    auto* visits = i[10].IsUndefined() ? nullptr : array<uint32_t>(i[10], 1).Data();
    distinct({i[3].As<Napi::TypedArray>().ArrayBuffer(), modes.ArrayBuffer(), poses.ArrayBuffer(),
              local.ArrayBuffer(), world.ArrayBuffer()});
    if (!count) {
        if (visits) *visits = 0;
        return Napi::Number::New(i.Env(), 0);
    }
    if (reset) {
        const auto links = typed<int32_t>(i[2], "sceneWorld links");
        if (emit && links.ArrayBuffer().StrictEquals(i[3].As<Napi::TypedArray>().ArrayBuffer()))
            fail("scene overlapping arrays");
        const auto* tree = checkTree(links, n);
        if (scene.frameProgram) {
            scene.frameProgram.reset(); // Registration changes slot identity. Pose edits never do.
            scene.drawnAt.clear();
        }
        scene.raw.links.assign(tree, tree + size_t(n)*3);
        scene.raw.order.clear();
        nodes.resize(n);
        scene.indexed = false;
        scene.pendingModels.clear();
        for (uint32_t p = 0; p < n; ++p) {
            const uint32_t first = tree[3ull*p], end = first + tree[3ull*p+1];
            for (uint32_t c = first; c < end; ++c) nodes[c].parent = p;
        }
    }
    const bool autoRoot = !reset && (nodes[0].mode & Auto) &&
                          (changes[0] != 0 || (modes[0] & Auto));
    bool sparse = !reset && count < n && (autoRoot || changes[0] != 0);
    const uint64_t revision = ++scene.revision;
    for (size_t j = 0; j < count; ++j) {
        const size_t index = changes[j], k = index * Mat;
        auto& node = nodes[index];
        node.mode = modes[index] & 63u;
        // Under a manual root, stay inside subtrees already forced on the
        // last walk. A new force can reach a deferred local even through
        // an unchanged manual matrixWorld. A clean manual edit must wait.
        if (sparse && !autoRoot && (!node.forced || !(node.mode & (Auto | Dirty)))) sparse = false;
        std::memcpy(node.local, poses.Data()+k, Mat*sizeof(double));
        if (node.mode & Auto) {
            composeLocal(node.local, (node.mode & Pivot) != 0);
            std::memcpy(local.Data()+k, node.local, Mat*sizeof(double));
        }
        if ((node.mode & (Auto|World)) != (Auto|World)) {
            std::memcpy(node.world, world.Data()+k, Mat*sizeof(double));
            node.revision = revision;
        }
        node.valid = false;
    }
    uint32_t computed = 0, visited = 0;
    const auto update = [&](size_t k, const SceneTransform* parent) {
        ++visited;
        auto& node = nodes[k];
        const auto mode = node.mode;
        node.forced = sparse || (mode & (Auto | Dirty)) || (parent && parent->forced);
        node.mode = mode & ~Dirty;
        if (parent && parent->revision == revision) node.valid = false;
        if (node.forced && (mode & World) && !node.valid) {
            worldProduct(node.world, parent ? parent->world : nullptr, node.local);
            node.revision = revision;
            node.valid = true;
            std::memcpy(world.Data()+k*Mat, node.world, Mat*sizeof(double));
            if (applied) applied[computed] = uint32_t(k);
            ++computed;
        }
        // A manual matrixWorld can change without a computed product.
        if (node.revision != revision) return;
        if (scene.frameProgram) frameTransformChanged(*scene.frameProgram,k);
        if (scene.indexed && node.raster != UINT32_MAX && !node.queued) {
            scene.pendingModels.push_back(node.raster);
            node.queued = true;
        }
        if (sparse) {
            const auto* links = scene.raw.links.data() + k*3;
            const uint32_t end = links[0] + links[1];
            for (uint32_t c = links[0]; c < end; ++c) scene.branches.push_back(c);
        }
    };
    if (sparse) {
        // The output can overwrite unconsumed inputs. Merge a retained
        // input prefix with the ascending child ranges proved by checkTree.
        auto& q = scene.branches;
        q.assign(changes, changes + count);
        size_t a = 0, b = count;
        while (a < count || b < q.size()) {
            const auto x = a < count ? q[a] : n, y = b < q.size() ? q[b] : n;
            const auto k = (std::min)(x, y);
            if (k == x) ++a;
            if (k == y) ++b;
            update(k, k ? &nodes[nodes[k].parent] : nullptr);
        }
    } else {
        update(0, nullptr);
        for (uint32_t k = 1; k < n; ++k) update(k, &nodes[nodes[k].parent]);
    }
    if (visits) *visits = visited;
    return Napi::Number::New(i.Env(), computed);
}

namespace {
// A raster registration can prove object identity across a tree edit.
// Unlisted slots stay in place. Extract all sources before filling targets
// so swaps, deletions and immediate slot reuse share the same operation.
using Moves = std::unordered_map<uint32_t, int32_t>;
template<class T> void relocate(std::vector<T>& slots, const Moves& moves, size_t size) {
    const auto empty = []() -> T {
        if constexpr (std::is_same_v<T, double>) return -1.0; // drawnAt
        else return T{};
    };
    std::vector<std::pair<uint32_t, T>> staged;
    staged.reserve(moves.size());
    for (const auto& [src, dst] : moves) {
        if (dst >= 0) staged.emplace_back(uint32_t(dst), std::move(slots[src]));
        slots[src] = empty();
    }
    if constexpr (std::is_same_v<T, double>) slots.resize(size, empty());
    else slots.resize(size);
    for (auto& [dst, item] : staged) slots[dst] = std::move(item);
}

void remapRaster(ResidentScene& scene, size_t size, const Napi::Value& input) {
    const auto pairs = typed<int32_t>(input, "scene remap");
    const auto old = scene.raster.links.size()/3;
    if (!old || scene.items.size() != old || pairs.ElementLength() % 2) fail("invalid scene remap");
    Moves moves;
    std::unordered_set<uint32_t> targets;
    const auto* a = pairs.Data();
    for (size_t k = 0; k < pairs.ElementLength(); k += 2) {
        const auto src = a[k], dst = a[k+1];
        if (src < 0 || size_t(src) >= old || (k && src <= a[k-2]) || dst < -1 ||
            (dst >= 0 && (size_t(dst) >= size || !targets.insert(uint32_t(dst)).second)))
            fail("invalid scene remap slot");
        moves.emplace(uint32_t(src), dst);
    }
    for (auto dst : targets)
        if (dst < old && !moves.count(dst)) fail("scene remap overwrites stationary slot");
    for (size_t j = size; j < old; ++j)
        if (!moves.count(uint32_t(j))) fail("scene remap missing removed slot");

    scene.hasOrder = scene.projected = false;
    // Preserve the last matrix/version for motion comparisons. A new
    // topology still requires fresh source, group and bounds descriptors.
    relocate(scene.items, moves, size);
    relocate(scene.models, moves, size);
    if (!scene.drawnAt.empty()) relocate(scene.drawnAt, moves, size);
    for (auto it = scene.views.begin(); it != scene.views.end();) {
        auto& view = it->second;
        if (!view.dynamic) { it = scene.views.erase(it); continue; }
        ++it;
        view.ready = false;
        if (moves.empty()) { view.packets.resize(size); continue; }
        // Membership is stored only at a run head. A deleted member
        // retires the whole old run before its slot can be reassigned.
        std::unordered_set<uint32_t> heads;
        for (auto h = view.runHeads.begin(); h != view.runHeads.end();) {
            const auto head = *h++;
            auto& members = *view.packets[head].members;
            bool removed = false;
            for (auto member : members) {
                auto dst = moves.find(member);
                if (dst != moves.end() && dst->second < 0) { removed = true; break; }
            }
            if (removed) { view.remove(head); continue; }
            for (auto& member : members) {
                auto dst = moves.find(member);
                if (dst != moves.end()) member = uint32_t(dst->second);
            }
            heads.insert(members.front());
        }
        view.runHeads.swap(heads);
        if (!view.covers.empty()) {
            std::vector<std::pair<uint32_t, SceneCover>> staged;
            for (const auto& [src, dst] : moves) {
                auto cover = view.covers.extract(src);
                if (cover && dst >= 0) staged.emplace_back(uint32_t(dst), std::move(cover.mapped()));
            }
            for (auto& [dst, cover] : staged) view.covers.emplace(dst, std::move(cover));
        }
        relocate(view.packets, moves, size);
        // runHeads already names the destinations. Packets must occupy
        // those slots before rebuilding the inverse membership table.
        view.reindexRuns();
    }
}
} // namespace

// Recompute the native DFS only on a different topology or projection role.
// The JS output is a compatibility mirror, never an input to the next walk.
Napi::Value ResidentWalk(const Napi::CallbackInfo& i) {
    auto& scene = residentScene(i[0]);
    if (!i[1].IsBoolean()) fail("sceneWalk expected hierarchy kind");
    const bool raw = i[1].As<Napi::Boolean>().Value();
    auto& tree = raw ? scene.raw : scene.raster;
    const uint32_t n = u32(i[2], "sceneWalk count"), count = u32(i[5], "sceneWalk changes");
    const bool reset = i[7].IsBoolean() && i[7].As<Napi::Boolean>().Value();
    const auto links = array<int32_t>(i[3], size_t(n)*3);
    auto order = array<int32_t>(i[6], size_t(n)*2);
    if (!n || n > INT32_MAX || ((raw || !reset) && size_t(n)*3 != tree.links.size()))
        fail("sceneWalk unregistered tree");
    const auto* input = links.Data();
    const bool remap = !i[8].IsUndefined();
    if (remap && (raw || !reset)) fail("scene remap requires raster registration");
    if (reset) {
        checkTree(links, n);
        if (remap) remapRaster(scene, n, i[8]);
        else if (!raw) { scene.views.clear(); scene.drawnAt.clear(); }
        ++tree.topology;
        if (!raw) tree.links.assign(input, input + size_t(n)*3);
        else for (size_t j = 2; j < size_t(n)*3; j += 3) tree.links[j] = input[j];
    } else {
        const auto* changes = deltas(i[4], count, n, n);
        for (size_t j = 0; j < count; ++j)
            if (uint32_t(input[3*size_t(changes[j])+2]) > 6) fail("sceneWalk invalid role");
        for (size_t j = 0; j < count; ++j) {
            const size_t role = 3*size_t(changes[j])+2;
            tree.links[role] = input[role];
        }
    }
    if (reset || count || tree.order.empty()) {
        tree.order.resize(size_t(n)*2);
        tree.order.resize(size_t(walkHierarchy(tree.links.data(), tree.order.data()))*2);
        ++tree.version;
        if (!raw) {
            scene.indexed = false;
            tree.draws.clear();
            for (size_t j = 0; j < tree.order.size(); j += 2) {
                const uint32_t k = uint32_t(tree.order[j]);
                const auto role = tree.links[size_t(k)*3+2];
                if (role == 4 || role == 5) tree.draws.push_back(k);
            }
        }
    }
    if (!tree.order.empty()) std::memcpy(order.Data(), tree.order.data(), tree.order.size()*sizeof(int32_t));
    return Napi::Number::New(i.Env(), double(tree.order.size()/2));
}

// sceneSync(handle, nItems, slots, count, info, renderOrder, spheres,
//           transformSlots, unboundMatrices, nGroups, groupSlots, count, groups[, visitsOut])
// A fallback subtree or a raster-only proxy can have no raw transform.
// Bind only exact mirrors. A nested world update never mutates this snapshot.
Napi::Value SceneSync(const Napi::CallbackInfo& i) {
    auto& scene = residentScene(i[0]);
    const size_t n = u32(i[1], "sceneSync count"), changed = u32(i[3], "sceneSync changes");
    const size_t g = u32(i[9], "sceneSync groups"), groupChanges = u32(i[11], "sceneSync group changes");
    if (n > INT32_MAX || g > INT32_MAX) fail("sceneSync capacity");
    const auto& tree = scene.raster;
    const size_t size = tree.links.size()/3;
    if (!size || n != tree.draws.size()) fail("sceneSync unregistered projection");
    const auto* slots = deltas(i[2], changed, n, n);
    const auto* info = array<int32_t>(i[4], size*4).Data();
    const auto* order = array<double>(i[5], size).Data();
    const auto* spheres = array<double>(i[6], size*8).Data();
    const auto* source = array<int32_t>(i[7], size).Data();
    const auto* models = array<double>(i[8], size*Mat).Data();
    const auto* groupSlots = deltas(i[10], groupChanges, g, scene.groups.size()/3);
    const auto* groups = array<double>(i[12], g*3).Data();
    auto* visits = i[13].IsUndefined() ? nullptr : array<uint32_t>(i[13], 1).Data();
    // Deltas are ordered by the compact visible list. Storage is keyed by
    // stable tree slot, so hiding one leaf never invalidates the suffix.
    bool sparse = scene.indexed && scene.projected && scene.projectedVersion == tree.version;
    if (sparse) for (size_t j = 0; j < changed; ++j) {
        const auto k = tree.draws[slots[j]];
        if (source[k] != scene.items[k].source) { sparse = false; break; }
    }
    if (!sparse) for (size_t d = 0, j = 0; d < n; ++d) {
        const size_t k = tree.draws[d];
        const bool dirty = j < changed && slots[j] == d;
        if (dirty) ++j;
        else if (k >= scene.items.size() || scene.items[k].topology != tree.topology) fail("sceneSync missing initial drawable");
        const int32_t s = dirty ? source[k] : scene.items[k].source;
        if (s < -1 || (s >= 0 && size_t(s) >= scene.nodes.size())) fail("sceneSync invalid source slot");
    }
    scene.projected = false;
    scene.hasOrder = false;
    scene.drawOrder.clear();
    scene.items.resize(size);
    scene.models.resize(size);
    scene.groups.resize(g*3);
    for (size_t j = 0; j < groupChanges; ++j) {
        const size_t k = size_t(groupSlots[j])*3;
        std::memcpy(scene.groups.data()+k, groups+k, 3*sizeof(double));
    }
    uint32_t bounds = 0, visited = 0;
    const auto refresh = [&](size_t k, bool dirty) {
        auto& item = scene.items[k];
        ++visited;
        if (dirty) {
            item.topology = tree.topology;
            std::memcpy(item.info, info+k*4, sizeof(item.info));
            item.renderOrder = order[k];
            std::memcpy(item.sphere, spheres+k*8, sizeof(item.sphere));
            item.source = source[k];
        }
        const auto* node = item.source < 0 ? nullptr : &scene.nodes[item.source];
        if (!dirty && (!node || item.revision == node->revision)) return;
        auto* model = scene.models[k].data();
        const auto* next = node ? node->world : models+k*Mat;
        // An unbound proxy has no node revision. Conversely, forcing a
        // hierarchy update can advance a node revision without any motion.
        if (!item.modelVersion || std::memcmp(model, next, Mat*sizeof(double))) {
            std::memcpy(model, next, Mat*sizeof(double));
            item.modelVersion = ++scene.revision;
        }
        item.revision = node ? node->revision : 0;
        item.bounds = projectBounds(model, item.sphere, item.info[0]);
        scene.spatial.dirty(uint32_t(k));
        ++bounds;
    };
    if (sparse) {
        for (size_t j = 0; j < changed; ++j) refresh(tree.draws[slots[j]], true);
        for (const auto k : scene.pendingModels) {
            const auto& item = scene.items[k];
            auto& node = scene.nodes[item.source];
            node.queued = false;
            if (node.revision != item.revision) refresh(k, false);
        }
    } else {
        // Rebuild only when roles, topology or source identities changed.
        // Repeated leaves may map one source to several draws. In that case
        // retain the ordinary walk rather than losing a secondary binding.
        for (auto& node : scene.nodes) {
            node.queued = false;
            node.raster = UINT32_MAX;
        }
        scene.indexed = true;
        for (size_t d = 0, j = 0; d < n; ++d) {
            const auto k = tree.draws[d];
            auto& item = scene.items[k];
            item.dense = uint32_t(d);
            const bool dirty = j < changed && slots[j] == d;
            if (dirty) ++j;
            refresh(k, dirty);
            if (item.source < 0) continue;
            auto& node = scene.nodes[item.source];
            if (node.raster != UINT32_MAX) scene.indexed = false;
            node.raster = k;
        }
    }
    scene.pendingModels.clear();
    if (visits) *visits = visited;
    syncSpatial(scene, bounds);
    scene.projectedVersion = tree.version;
    scene.projected = true;
    return Napi::Number::New(i.Env(), bounds);
}
