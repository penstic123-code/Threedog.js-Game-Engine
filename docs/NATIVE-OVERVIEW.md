# 3Dog Native · Windows 产品维护

[共用设计](ENGINE-OVERVIEW.md) · [Web 产品](WEB-OVERVIEW.md) · [新项目](../NATIVE.zh-CN.md) · [接手作品](../packages/native/HANDOFF.md) · [构建和打包](../packages/native/README.md)

**接手先看项目脚本与实际运行进程。** 标准项目在游戏目录执行 `npm run handoff -- --brief` 定位入口，再按需用 `npm start` 或 `npm run shot`。沿[项目指引](../packages/native/templates/AGENTS.md)使用生成的启动器，避免解析出两份 Three.js。主逻辑在 Node，UI 页面通过宿主通信。WebView 的存在不意味着游戏主线程有 DOM。

## 写第一段代码前

1. **谁启动。** 从 `threedog-native/core` 导入 [runGame 和 THREE](../packages/native/src/index.js)。[runGame](../packages/native/src/launch.js)创建实例，等待 setup，按条件处理日光，再启动。setup 内注册状态、挂载模块和回调。自己调用底层 [createEngine](../packages/native/src/engine.js)时，启动和清理由调用方安排。 启动器加载项目入口时会临时接入共享 Engine 的构造工厂，并在导入结束后恢复。因此判断产品要先看启动方式。
2. **先选服务。** `npm run --silent schema -- services` 查当前说明。固定步和输入可以直接使用。存读档查 `--schema services.state`，相机查 `--schema services.cameras`。构造和打包共用[选择器](../packages/native/src/services.js)，未知配置可能被打包保留。现场从 `engine.describe('capabilities').capabilities.attribution.services` 核对请求、生效和来源。模块阻塞再看 `engine.explain`。
3. **谁控制画面。** 新建托管场景先保留原有日光。传入自有场景、关闭 picture 或接管 draw 会改变托管条件。查[画面策略](../packages/native/src/picturePolicy.js)与 `--schema renderProfile.world`。程序基色先试标准节点材质的 colorNode，已算好的最终颜色避免重复受光。只改一个对象先核对材质共享与 `--schema material.scope`。普通 Mesh 和 [gfx.mesh](../packages/native/src/mesh.js) 使用同一个 Mesh 类，后者有自己的阴影默认值。传入 Basic 仍保留 Basic。
4. **查清执行位置。** 用 `node .threedog/run.mjs tools how "inspect lighting"` 找主题，用 `npm run --silent schema -- lighting.inspect` 读详情。离线查询不会验证游戏已启动。开发会话中的 `RPC engine.capabilities` 和 `RPC engine.step` 通过控制桥调用。游戏内查 describe，本地单步需已装开发工具并使用 `--schema dev.step` 所示的本地方法。先核对项目、进程、已加载代码和帧号。

## 哪些工作会自动发生

| 工作 | 何时发生 | 去哪里查 |
|---|---|---|
| 绘制与着色器 | [NativeRenderer](../packages/native/src/NativeRenderer.js)沿用 Three.js 渲染器接口，经 [NativeBackend](../packages/native/src/NativeBackend.js) 和 [HLSL 生成](../packages/native/src/HLSLNodeBuilder.js)进入 C++、NVRHI 和 D3D12。导入 three/webgpu 不表示经过浏览器 WebGPU | [绘制记录](../packages/native/src/scene/records.js)只复用满足条件的记录，失效走常规路径。异步[管线创建](../packages/native/addon/pipeline.cpp)按排队和在途请求扩容，`engine.describe('workerPools')` 汇总实例与共享线程池。看[帧图](../packages/native/src/frame.js)和实际耗时 |
| 画质 | [Quality](../packages/native/src/quality.js)管理画面路径与重建。自动选档与运行中[自适应](../packages/engine/core/scene/adaptive.js)分别判断。固定档、无头、项目自绘会影响这些判断。见[默认画质与间接光](../packages/native/README.md#默认画质与间接光)，受光场景在支持的硬件默认使用 DDGI，逐像素光追和路径追踪默认关闭 | 对照 capabilities 的 active、实际适配器、预设和 `engine.view.adaptive.on`。区分 GI、逐像素光追、放大与帧生成。启用某路径不证明某像素获得贡献 |
| 大量物体 | [场景合批](../packages/engine/core/stream/Batching.js)对普通静态树需明确选择。Native 还会自动[合并相邻的兼容绘制](../packages/native/src/scene/meshRuns.js)和[裁剪实例首尾](../packages/native/src/scene/instanceRange.js)。检查 `--bench` 的 `workload` | 查 `--schema services.batching` 和 [性能指南](../packages/native/docs/guides/07-performance.md)。固定同一机位与分辨率，分别看 CPU、GPU、帧时和批次 |
| JS 任务 | 默认精简入口不装通用任务池。显式设置 `threads: 'auto'` 后按需创建 Worker。`threads: 0` 保留本地分帧。streaming 依赖任务服务，显式关 Worker 时仍可有 jobs | [宿主 Worker](../packages/native/src/nativeHost.js)使用 Node 工作线程。提交前后比较 threads 的 budget、used、lanes 和回退位置。它不限制 C++ 的线程池或[资源烘焙](../packages/native/src/assets/assets.js) |
| 大规模同构数值更新 | `data: true` 才装[数据世界](../packages/engine/core/data/engineData.js)。Native 入口默认 JS。显式 `target: 'auto'` 才为符合条件的系统[选择目标](../packages/engine/core/data/world.js)。小规模可直接选择 JS | [原生编译](../packages/native/src/data/nativeTarget.js)和 [C++ 分块](../packages/native/src/data/addon/addon.cpp)与 Worker 分离。看 `engine.data.describe().systems`。CPU 读取 GPU 列前等待 `engine.data.sync()`。普通 JS 回调和场景树不会自动转换 |

## 诊断与交接

先用[本地能力与归因](../packages/native/src/capabilities.js)确认条件，再观察一次状态变化。画面异常查 lighting.inspect 和[实际取样](../packages/native/src/control/pixel.js)。性能用[帧报告](../packages/native/src/frameMeter.js)，区分冷启动、稳定帧与窗口呈现。无头画面不能验证交互窗口的自适应、输入和呈现。只改一个条件，再撤销核对。重载范围看[热更新实现](../packages/native/src/hot.js)，未跟踪的依赖要重启。打包后单独验证实际包含的服务和编译工件。
