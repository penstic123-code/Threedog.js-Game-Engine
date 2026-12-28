# 3Dog 引擎总览

**先看项目实际启动命令，再选一页。** Web 与 Native 是两个产品，共用一套 JS 运行时和 Three.js 对象模型。两端都能导入 Three.js、使用 TSL，也都可能显示网页。仅凭导入名、文件扩展名或屏幕上有 HTML 无法判断宿主。

| 先看什么 | 接下来读哪一页 | 第一处应核对的差异 |
|---|---|---|
| 在浏览器页面中启动，常见入口为 `main.js`、`threedog` 或 `threedog/core` | [Web 产品](WEB-OVERVIEW.md) | 浏览器服务、实际图形后端、页面和开发桥 |
| 项目脚本调用 `.threedog/run.mjs native` 或 `threedog-native`，通常由 `runGame` 启动 | [Native 产品](NATIVE-OVERVIEW.md) | 服务选择、托管画面、D3D12、进程与会话 |
| 修改共享引擎或移植项目 | 先读下方共用部分，再查两端同一项 | 分别验证构造选项、运行状态和退出路径 |

做游戏先读作品自己的 AGENTS.md 与入口文件。维护引擎再读[仓库规则](../AGENTS.md)。已有作品先找当前控制者，写下要改变和要保留的行为。别把脚手架默认值套到旧项目。

## 共用设计

**作者持有真实的 Three.js 对象。** 直接使用场景、相机、Mesh、材质、实例与节点。引擎协调跨对象、跨帧或跨服务的职责，包括输入、时间、资源、模块依赖和诊断。[设计原则](design.md#2-principles)解释取舍，[Three.js 契约](design.md#4-the-threejs-promise-exactly)与[实际补丁](../packages/engine/core/scene/threePatches.js)解释接管边界。

**从构造到退出只追一条链。** 两个产品各自选择宿主和服务，进入同一个 [Engine](../packages/engine/core/engine/Engine.js)。[服务装配](../packages/engine/core/engine/services.js)调用宿主提供的安装函数。[启动](../packages/engine/core/engine/startup.js)处理初始化和就绪。[主循环](../packages/engine/core/engine/loop.js)驱动固定步、逐帧更新与绘制。[Runtime](../packages/engine/core/engine/runtime.js)在可选计算完成后才提交固定步。替换或退出时核对[生命周期和所有权](architecture.md#4-lifecycle)，尤其是共享资源、异步返回和仍在订阅的回调。

| 要做的事 | 从这里开始 | 常见误判 |
|---|---|---|
| 交互、运动、暂停、重放 | [一帧和固定步](architecture.md#5-one-frame-and-one-fixed-step)、[时间与输入](architecture.md#7-time-input-and-control)。玩法先看 `onFixed`，画面先看 `onFrame` | 绘制成功不能证明输入到达、状态已提交或存档能恢复 |
| 找服务或模块 | [层次](architecture.md#2-layers)、[安装与就绪](architecture.md#83-capability-order-and-readiness)。按宿主选服务，再按需 `use` 模块。用 `engine.has` 查安装，按模块 ID 调 `engine.explain` 查状态和阻塞原因 | 包存在、工厂可导入、对象挂载、实际运行是四件事。先查依赖再读可选挂载点 |
| 修改单个对象、灯光或效果 | [谁拥有状态](architecture.md#3-who-owns-what)、[画面](architecture.md#12-the-picture)。先查材质是否共享，再区分基色、光照响应、后处理和全帧接管 | 采用标准受光不代表自动投影。Basic 适用于刻意无光的表面。动全局曝光会影响其他对象 |
| 大世界、物理、存档 | [空间](architecture.md#9-space)、[世界和流送](architecture.md#10-world-streaming-and-position)、[内容、存档与操作](architecture.md#11-content-saves-and-actions) | 镜头跟随不会提供碰撞。场景树、持久进度和后台计算结果有各自的寿命 |
| 性能与并行 | [分帧队列](../packages/engine/core/threads/Jobs.js)、[Worker 池](../packages/engine/core/threads/Threads.js)、[固定步提交](../packages/engine/core/threads/Commits.js) | 分帧只切开主线程工作。Worker 需要可传输任务。普通循环不会自动并行。先量 CPU、GPU 和等待，再选路径 |

## 接手时如何求证

1. **先找已有做法。** 用项目提供的 `how` 加英文任务或 `how --browse`。工具从[已有契约](../packages/tools/metadata.mjs)与产品资料检索。[应答入口](../packages/tools/how-answer.mjs)区分宿主并组装结果，[项目分析](../packages/tools/how-project.mjs)核对模块与安装条件，[参考资料](../packages/tools/how-reference.mjs)负责读取章节和 Native 查询的通用资料回退。找不到答案时到对应产品页核对，不凭相似名称承诺支持。
2. **再查实际运行。** 静态定义回答能做什么，当前实例回答启用了什么。按[观察和验证](architecture.md#14-seeing-and-checking)选择证据。检查目标、一个不应变化的对照和撤销。涉及 GPU 时保留实际设备、后端、机位与阶段，别从已注册的效果推断像素贡献。
3. **需要深入时再展开。** [源码地图](CODEMAP.md)查文件，[接口约定](api-conventions.md)查命名和失败语义，[设计总纲](design.md)查理由。提案、历史跑分和单项测试不能替代当前入口实测。

## 防止过时

改变产品入口、默认值、所有权、宿主差异或验证命令时，同一变更复核对应产品页。共享契约变化还要查另一端。数值、服务清单和算法细节留在源码、生成文档或现场查询。已归档的决策保留原始时间与条件。

维护者在仓库根运行 `npm run check`。[R18](../packages/tools/rules/R18-doc-refs.mjs)检查作者入口分流、三页总览的本地链接与标题、共用页和 Web 页的命令与成员。Native 总览与项目模板里用 `--schema` 标主题，用 `RPC` 标会话方法。R18 会调用[现有校验器](../packages/native/tools/control-schema.mjs)对照注册源、离线索引与类型，再核对这些引用。修改注册或主题后运行 `node packages/native/tools/control-schema.mjs --write` 重新生成。

项目里的 AGENTS.md 由作者维护，升级不覆盖。新旧项目都从项目目录查当前工具的 `how`，Native 启用条件以该项目的 schema 为准。Web 的 AI.md 表格、模板任务表和 llms.txt 由[同一生成器](../packages/tools/apidoc.mjs)维护。链接有效仍可能解释错误。改动行为时在原测试中保留反例，从实际项目核对 CLI 和 MCP 的首答。
