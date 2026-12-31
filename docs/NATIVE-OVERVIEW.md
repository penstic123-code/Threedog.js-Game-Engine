# 3Dog Native · Windows 产品维护

当前工作区的 Native 游戏自动使用 C++ 常驻帧。颜色、级联、探针、反射和屏幕输出统一经过 [SceneFrames](../packages/native/addon/scene_frame.cpp)。先看[功能边界与操作](../packages/native/docs/guides/07-performance.md)和[验证及旧检查缺口](plans/native/2026-12-30-native-render-architecture.md#native-policy)。下列历史画质链资料仅供迁移和独立工具参考。

[共用设计](ENGINE-OVERVIEW.md) · [Web 产品](WEB-OVERVIEW.md) · [新项目](../NATIVE.zh-CN.md) · [接手作品](../packages/native/HANDOFF.md) · [构建和打包](../packages/native/README.md)

**接手先看项目脚本与实际运行进程。** 标准项目在游戏目录执行 `npm run handoff -- --brief` 定位入口，再按需用 `npm start` 或 `npm run shot`。沿[项目指引](../packages/native/templates/AGENTS.md)使用生成的启动器，避免解析出两份 Three.js。主逻辑在 Node，UI 页面通过宿主通信。WebView 的存在不意味着游戏主线程有 DOM。

## 写第一段代码前

1. **谁启动。** 从 `threedog-native/core` 导入 [runGame 和 THREE](../packages/native/src/index.js)。[runGame](../packages/native/src/launch.js)创建实例，等待 setup，按条件处理日光，再启动。setup 内注册状态、挂载模块和回调。自己调用底层 [createEngine](../packages/native/src/engine.js)时，启动和清理由调用方安排。 启动器加载项目入口时会临时接入共享 Engine 的构造工厂，并在导入结束后恢复。因此判断产品要先看启动方式。
2. **先选服务。** `npm run --silent schema -- services` 查当前说明。固定步和输入可以直接使用。存读档查 `--schema services.state`，相机查 `--schema services.cameras`。构造和打包共用[选择器](../packages/native/src/services.js)，未知配置可能被打包保留。现场从 `engine.describe('capabilities').capabilities.attribution.services` 核对请求、生效和来源。模块阻塞再看 `engine.explain`。
3. **谁控制画面。** 新建托管场景先保留原有日光。传入自有场景、关闭 picture 或接管 draw 会改变托管条件。查[画面策略](../packages/native/src/picturePolicy.js)与 `--schema renderProfile.world`。程序基色先试标准节点材质的 colorNode，已算好的最终颜色避免重复受光。只改一个对象先核对材质共享与 `--schema material.scope`。普通 Mesh 和 [gfx.mesh](../packages/native/src/mesh.js) 使用同一个 Mesh 类，后者有自己的阴影默认值。传入 Basic 仍保留 Basic。
4. **查清执行位置。** 用 `node .threedog/run.mjs tools how "inspect lighting"` 找主题，用 `npm run --silent schema -- lighting.inspect` 读详情。离线查询不会验证游戏已启动。开发会话中的 `RPC engine.capabilities` 和 `RPC engine.step` 通过控制桥调用。游戏内查 describe，本地单步需已装开发工具并使用 `--schema dev.step` 所示的本地方法。先核对项目、进程、已加载代码和帧号。

## 哪些工作会自动发生

性能从项目内 `npm.cmd run --silent schema -- optimizations` 进入。有测量记录就读 `.bench.json` 的 `optimizations`。有匹配的开发会话就查 `npm.cmd run live -- profiler.optimizations`，不推进游戏。五条路径共用[启动选项](../packages/native/src/scene/optimizationPolicy.js)与[运行证据](../packages/native/src/scene/optimizationReport.js)。按需单次启动 `--optimizations no-runs,no-views` 隔离变量。默认自动选择，显式项目设置和兼容性检查优先。

| 工作 | 何时发生 | 去哪里查 |
|---|---|---|
| 绘制与着色器 | [NativeRenderer](../packages/native/src/NativeRenderer.js)沿用 Three.js 渲染器接口，经 [NativeBackend](../packages/native/src/NativeBackend.js) 和 [HLSL 生成](../packages/native/src/HLSLNodeBuilder.js)进入 C++、NVRHI 和 D3D12。导入 three/webgpu 不表示经过浏览器 WebGPU | [绘制记录](../packages/native/src/scene/records.js)只复用满足条件的记录，失效走常规路径。异步[管线创建](../packages/native/addon/pipeline.cpp)按排队和在途请求扩容，`engine.describe('workerPools')` 汇总实例与共享线程池。看[帧图](../packages/native/src/frame.js)和实际耗时 |
| 画质 | 以 [正式游戏入口](../packages/native/src/engine.js) 与 [画质输入](../packages/native/src/scene/framePicture.js) 为准。曝光、环境遮蔽和抗锯齿由现有效果设置控制，绘制在 C++。独立 Quality 工具保留独立能力。 | 在 profiler.optimizations 同时看 owner、quality、frame、limitations。探针更新不能证明某像素获得贡献。 |
| 常驻场景 | 自动接入，无需 sceneContract。普通变换、可见性和常用材质参数自动同步，缓冲区写入后设置 needsUpdate。 | 不透明写入用 engine.renderWorld.edit(object).touch()。以实际提交和静态读取量判断，不看旧包命中率。 |
| 遍历和提交 | [C++ 常驻场景](../packages/native/addon/scene_resident.cpp)分别保存原始与光栅层级、矩阵、包围体和绘制槽。[逐相机剔除及排序](../packages/native/addon/scene_cull.cpp)与[列表提交](../packages/native/addon/commands.cpp)共用投影槽位。稳定顺序可整段重放，兼容组换序可直接按新的 C++ 投影查模板。[GPU 常量页](../packages/native/addon/uniform_page.cpp)仅接收稳定的小常量组。JS 仍[检查可写对象并同步变更](../packages/native/src/scene/gather.js)，组装 Three 渲染项，处理材质刷新和自定义回调 | 查看 `engine.describe('frame').frame.scene.optimizations`。`paths.replay.evidence` 单列 `jsListItems`、`nativeSpanDraws`、其中的 `projectedSpanDraws` 与 `uniformResidentHits`。`--bench` 按视角统计几何和 GPU 耗时，按名称汇总 `gpuPasses`，另列 `renderThread`、`graphCpu` 和 `cameraMotion`。各类时间不能相加 |
| 大量物体 | [场景合批](../packages/engine/core/stream/Batching.js)对普通静态树需明确选择。Native 自动[合并相邻的兼容绘制](../packages/native/src/scene/meshRuns.js)，支持标准运动向量下的静止物体。大量视野外对象可启用[空间分区](../packages/native/addon/scene_spatial.cpp)。符合条件的主视图用[当帧三角形覆盖](../packages/native/src/scene/visibleOpaque.js)剔除后方物体，手动查询和明确关闭优先。[实例裁剪](../packages/native/src/scene/instanceRange.js)和[高面数静态模型的局部裁剪](../packages/native/addon/surface_ranges.cpp)保留原始顺序，多个绘制范围共用管线和资源绑定。DDGI 探针仍按原始场景采集 | 查 `--schema services.batching` 和[性能指南](../packages/native/docs/guides/07-performance.md)。对照 `coverageHidden`、`velocityMerged`、`trimmedInstances`、`trimmedTriangles` 和额外提交数 `extraSpans` |
| 阴影和倒影 | [副视角调度](../packages/native/src/scene/secondaryViews.js)在固定画质下可保留仍覆盖当前视角的级联投影、[重画受影响的深度分区](../packages/native/src/scene/shadowRegions.js)或复用已校验的无光照倒影。自适应画质承压时可错开更新，并在副视角选择已加载的烘焙低模。显式阴影预算优先。固定档的主视图仍按作者的距离设置选择兼容的已加载模型层级 | `engine.describe('frame').frame.scene.secondaryViews` 显示当前模式和级别。整级命中看 `reusedCascades`，部分更新看 `shadowRegionViews`，实际延后次数看 `deferredCascades`、`deferredReflections`，选用低模看 `detailDraws` |
| JS 任务 | 默认精简入口不装通用任务池。显式设置 `threads: 'auto'` 后按需创建 Worker。`threads: 0` 保留本地分帧。streaming 依赖任务服务，显式关 Worker 时仍可有 jobs | [宿主 Worker](../packages/native/src/nativeHost.js)使用 Node 工作线程。提交前后比较 threads 的 budget、used、lanes 和回退位置。[实时预算](../packages/native/src/workBudget.js)协调任务、预热、资源读取和编译准入。`services.scheduler.workBudget` 记录压力与限额，线程池仍各自执行 |
| 大规模同构数值更新 | `data: true` 才装[数据世界](../packages/engine/core/data/engineData.js)。Native 未指定目标且实体数达到 2,048 时，可为符合数值精度条件的系统[比较 JS 与原生 CPU](../packages/engine/core/data/world.js)。默认不把列转交 GPU。显式 `target: 'auto'` 才可同时考虑 GPU | [原生编译](../packages/native/src/data/nativeTarget.js)和 [C++ 分块](../packages/native/src/data/addon/addon.cpp)与 Worker 分离。查 `services.simulation.systems` 与 `engine.data.describe().systems`。CPU 读取 GPU 列前等待 `engine.data.sync()`。普通 JS 回调和场景树不会自动转换 |

## 诊断与交接

先用[本地能力与归因](../packages/native/src/capabilities.js)确认条件，再观察一次状态变化。画面异常查 lighting.inspect 和[实际取样](../packages/native/src/control/pixel.js)。性能用[帧报告](../packages/native/src/frameMeter.js)，区分冷启动、稳定帧与窗口呈现。无头画面不能验证交互窗口的自适应、输入和呈现。只改一个条件，再撤销核对。重载范围看[热更新实现](../packages/native/src/hot.js)，未跟踪的依赖要重启。打包后单独验证实际包含的服务和编译工件。
