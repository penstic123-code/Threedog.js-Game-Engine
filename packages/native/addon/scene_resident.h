#pragma once
#include "common.h"
#include "scene_coverage.h"
#include <array>
#include <memory>
#include <unordered_set>
#include <vector>

// Renderer-local, CPU-only state. No references into JS buffers and no GPU
// ownership. Ray traversal uses the original hierarchy. Raster may substitute
// drawRoots, so its order and inherited group indices are independent.
struct SceneHierarchy {
    std::vector<int32_t> links, order;
    std::vector<uint32_t> draws;
    uint64_t topology = 0, version = 0;
};
struct SceneTransform {
    double local[16], world[16];
    uint64_t revision;
    uint32_t mode, parent = 0, raster = UINT32_MAX;
    bool forced, valid, queued = false;
};
struct ProjectedBounds {
    double center[3], negativeRadius, depth[4];
};
struct SceneItem {
    int32_t info[4];
    int32_t source;
    uint32_t dense = UINT32_MAX;
    double renderOrder;
    double sphere[8];
    uint64_t revision, topology;
    uint64_t modelVersion = 0;
    ProjectedBounds bounds;
};
constexpr int FLAG_SPRITE = 1, FLAG_CULLED = 2, FLAG_NONCASTER = 4;
// Cells own stable tree slots. Visibility changes only remap their compact
// indices, not the spatial partition itself.
struct SpatialCell {
    double lo[3], hi[3], radius;
    uint32_t begin, end, active, nonCasters;
    int32_t mask, common;
    bool dirty, valid;
};
struct SpatialIndex {
    struct Member { uint32_t slot, dense; };
    std::vector<Member> slots;
    std::vector<uint32_t> owner;
    std::vector<SpatialCell> cells;
    std::vector<uint64_t> mask;
    uint64_t topology = 0;
    uint32_t useful = 0, required = 2;
    void dirty(uint32_t slot) {
        if (slot < owner.size() && owner[slot] < cells.size()) cells[owner[slot]].dirty = true;
    }
};
using ModelMatrix = std::array<double, 16>;
// Static draw packets contain IDs only. Selection borrows immutable packets
// from this view until consumed, replaced or dropped. Re-projecting a nested
// camera into drawOrder cannot overwrite an outer view's selection.
struct SceneEdges {
    double support[8]; // local sphere, conservative model error
    std::vector<float> matrices;
    uint32_t range[3]{}; // DrawRecorder's first, count, extra sections
    void select(const double* projection, const double* model);
};
struct SceneMotion {
    // Object buffer handles followed by (group, kind, byte offset) triples.
    std::vector<uint32_t> layout;
    uint64_t historyVersion = 0;
    double movedAt = -1;
    uint32_t groups = 0;
    bool clockwise = false, velocity = false, settle = false;
    bool init(const uint32_t* data, uint32_t nGroups, uint32_t nPatches, const std::vector<uint32_t>& draw);
    void apply(const ModelMatrix& model, const double* previous);
};
struct ScenePatch {
    uint32_t slot;
    uint64_t version;
    ModelMatrix model;
};
struct ScenePacket {
    std::vector<uint32_t> words;
    std::unique_ptr<SceneEdges> edges;
    std::unique_ptr<std::vector<uint32_t>> members;
    std::unique_ptr<SceneMotion> motion;
    uint64_t modelVersion = 0;
    uint64_t checked = 0;
    bool valid();
};
struct SceneView {
    std::vector<ScenePacket> packets;
    std::unordered_set<uint32_t> runHeads;
    std::unordered_map<uint32_t, uint32_t> memberHead;
    void reindexRuns();
    void remove(uint32_t slot);
    std::unordered_map<uint32_t, SceneCover> covers;
    std::vector<uint32_t> visible;
    std::vector<uint32_t> transparent;
    std::vector<uint32_t> runChanges;
    uint64_t runRevision = 0;
    std::vector<uint32_t> selected;
    // An ordered selection can pause only at the recorded packet offsets.
    // No JS-provided offset or pointer can extend the borrowed range.
    std::vector<uint32_t> cuts;
    uint32_t cursor = 0, ticket = 0;
    std::vector<ScenePatch> updates;
    std::vector<uint32_t> history;
    uint64_t historyVersion = 0;
    uint32_t background = 0, sources = 0, tests = 0, hidden = 0, merged = 0;
    uint64_t selectedAt = 0;
    double triangles = 0;
    double trimmedInstances = 0;
    uint32_t draws = 0;
    bool ready = false, dynamic = false;
};
struct FrameProgram;
struct ResidentScene {
    std::shared_ptr<FrameProgram> frameProgram;
    // Post targets belong to the display, independent of transform slots.
    // Handles are compared only, never dereferenced across registrations.
    struct DisplayHistory {
        uint64_t revision=0;
        uint32_t previousExposure=0, previousColor=0;
    } displayHistory;
    std::unordered_map<uint32_t, SceneView> views;
    std::vector<double> drawnAt;
    bool hasOrder = false;
    SceneHierarchy raw, raster;
    std::vector<SceneTransform> nodes;
    // Sorted pose inputs and their descendants share a scratch allocation.
    // Pending projections survive multiple world updates before sceneSync.
    std::vector<uint32_t> branches, pendingModels;
    bool indexed = false;
    std::vector<SceneItem> items;
    std::vector<double> groups;
    // Projection is a snapshot. A nested camera or a user callback can
    // update the original scene while a previous pass is still queued.
    std::vector<ModelMatrix> models;
    // Populated on demand for runs that change order with the view.
    std::vector<uint32_t> drawOrder;
    uint32_t orderVersion = 0;
    SpatialIndex spatial;
    uint64_t revision = 0, projectedVersion = 0;
    bool projected = false;
};
bool spatialMask(ResidentScene& scene, const double* planes, int32_t layers, bool casters, uint32_t& skipped, double* counters);
void syncSpatial(ResidentScene& scene, uint32_t changed);
ResidentScene& residentScene(const Napi::Value& value);
Napi::Value SceneFrames(const Napi::CallbackInfo& i);
Napi::Value SceneCreate(const Napi::CallbackInfo& i);
Napi::Value SceneRelease(const Napi::CallbackInfo& i);
inline constexpr uint32_t kCmdDraw = 5;
Napi::Value SceneViewInstall(const Napi::CallbackInfo& i);
Napi::Value SceneViewRemove(const Napi::CallbackInfo& i);
Napi::Value SceneViewSelect(const Napi::CallbackInfo& i);
Napi::Value ScenePatchViewGroups(const Napi::CallbackInfo& i);
Napi::Value SceneViewDraw(const Napi::CallbackInfo& i);
uint32_t sceneViewIndex(const Napi::Value& value, bool allowZero = false);
Napi::Value SceneViewStamp(const Napi::CallbackInfo& i);
Napi::Value SceneViewDrop(const Napi::CallbackInfo& i);
Napi::Value SceneSync(const Napi::CallbackInfo& i);
Napi::Value DrawStoreCreate(const Napi::CallbackInfo& i);
Napi::Value DrawStoreRelease(const Napi::CallbackInfo& i);
std::vector<uint32_t>& drawStore(const Napi::Value& value);
size_t drawListItem(const uint32_t* words, size_t& pos, size_t len, const uint32_t* templates, size_t used, const ResidentScene* scene);
uint32_t walkHierarchy(const int32_t* tree, int32_t* order);
const int32_t* checkTree(const Napi::Int32Array& links, uint32_t n);
void composeLocal(double* m, bool pivot);
void worldProduct(double* out, const double* parent, const double* local);
ProjectedBounds projectBounds(const double* m, const double* sphere, int32_t flags);
Napi::Value ResidentWorld(const Napi::CallbackInfo& i);
Napi::Value ResidentWalk(const Napi::CallbackInfo& i);
