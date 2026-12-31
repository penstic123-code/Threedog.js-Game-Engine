#pragma once
#include <cstddef>
#include <cstdint>
#include <functional>

// Device-thread entry points shared with the N-API wrappers. The caller supplies
// typed draws to the same graph recorder as the validated command stream.
void beginDeviceFrame();
struct FrameProgram;
// Subcategories of record. Only sampled frames read the clock per draw.
enum SceneRecordStage { SceneEncode=3, SceneDrawRecord, SceneBind, SceneStageEnd };
bool sampleSceneRecord();
void frameTransformChanged(FrameProgram& program, size_t slot);
struct SceneRect { int left, right, top, bottom; };
// Owned by one read-only scene pass. Never reused across a graph node.
struct ScenePassBindings {
    uint32_t slots[37]{};
    bool resolved=false;
};
struct SceneDraw {
    uint32_t pipeline,count,instances,first,vertex,index;
    const uint32_t* bindings;
    uint32_t bindCount;
    uint32_t base=0,material=0,models=0,materials=0,flags=0;
    const uint32_t* indices=nullptr;
    uint32_t indexCount=0;
    const void* history=nullptr;
    uint32_t historyWords=0;
    const uint32_t* windows=nullptr;
    uint32_t windowCount=0;
    ScenePassBindings* shared=nullptr;
    uint64_t overrides=0;
    const uint32_t* extra=nullptr;
    uint32_t extraCount=0;
};
using IssueDraw = std::function<void(const SceneDraw&)>;
void recordScenePass(uint32_t color, uint32_t depth, uint32_t view, const float* clear, const std::function<void(const IssueDraw&)>& encode, uint32_t indirect = 0, const char* label = nullptr, const SceneRect* clip = nullptr, const uint32_t* guides = nullptr);
uint32_t buildSceneAcceleration(uint32_t n, const float* transform, const uint32_t* blas, const uint32_t* flags, const uint32_t* ids);
uint64_t accelerationRevision();

void refitFrameBlas(uint32_t,uint32_t,uint32_t,uint32_t,uint32_t,bool);
