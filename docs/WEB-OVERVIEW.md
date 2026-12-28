# 3Dog Web · 浏览器产品维护

[共用设计](ENGINE-OVERVIEW.md) · [Native 产品](NATIVE-OVERVIEW.md) · [Web 任务索引](../packages/engine/docs/AI.md) · [浏览器命令](../packages/engine/docs/COMMANDS.md)

**接手从页面入口开始。** 看项目 package.json、实际加载的 HTML 和它导入的模块。用项目自己的脚本。标准项目由 `npm run dev` 启动，页面中的 `createEngine` 构造实例，配置场景和回调后由项目调用 `await engine.start()`。先找已有实例和循环。新建与最小代码见[入门配方](../packages/engine/docs/recipes/01-start.md)和[游戏指引模板](../packages/tools/templates/game/AGENTS.md)。

## 哪些行为属于 Web

| 决策 | 当前路径 | 如何确认或修改 |
|---|---|---|
| 创建与扩展 | [threedog/core](../packages/engine/core-entry.js)重导出[主入口](../packages/engine/index.js)。它设置默认 browserHost，并提供通用基础能力。领域套件单独导入 | 检查实际依赖和已安装模块。[模块配方](../packages/engine/docs/recipes/29-modules.md)给出组合方式。换用 core 不会自动删除浏览器服务 |
| 服务和存档 | [browserServices](../packages/engine/core/engine/browserServices.js)给共享构造器提供安装函数，包括相机、游戏操作、状态、任务和流送。浏览器的存储与输入边界在 [browserHost](../packages/engine/core/engine/browserHost.js) | 先核对应用的保存键、来源和注册数据，再测同一页面重载。别照搬 Native 的服务开关来判断 Web 是否有存档 |
| 自定义材质 | 普通 Three.js 材质和 TSL 节点接入 WebGPURenderer。浏览器可从 WebGPU 回退到 Three.js 的 WebGL2 后端 | 看 `engine.describe().renderer` 确认实际后端。自定义着色看[节点配方](../packages/engine/docs/recipes/22-shaders.md)。经典 WebGLRenderer 已移除。不同后端分别验证所需效果 |
| 天光与后期 | 检查项目创建参数、灯光、[画面预设解析](../packages/engine/render/renderProfile.js)及 [PostFX](../packages/engine/render/PostFX.js)。空白脚手架可能显式选择无光预设 | 指定主体，先查材质受光与投接阴影，再查曝光。读 `engine.gfx.post.status()` 的暂停原因，避免同一效果叠加 |
| 任务与性能 | 浏览器任务服务会装配 jobs 和 threads。Worker 按任务启动。共享内存还取决于页面隔离条件 | 工作分帧、Worker 回退与实际占用见[性能配方](../packages/engine/docs/recipes/27-perf.md)和 `engine.describe().threads`。跨线程传递数据，DOM 和场景更新留在页面线程 |

## 最短核查路线

- **不知道已有能力叫什么。** 在游戏目录运行 `threedog how "save game"` 或 `threedog how --browse`，沿[作者索引](../packages/engine/docs/AI.md)找到配方、[生成 API](../packages/engine/docs/API.md)和前提。若命中其他宿主，先检查所在目录与项目识别。
- **运行后行为不对。** 确认开发桥接到正确页面。先读 `threedog describe` 和错误，再做受控输入或单步，分别验证业务状态与画面。指针锁定、音频解锁和浏览器权限留给真实页面。启动失败先查[宿主初始化](../packages/engine/core/engine/startup.js)。
- **改了共享层。** 浏览器分别看实际 WebGPU 与 WebGL2 回退。保留输入映射、存读档和资源释放的反例。涉及 Native 共用代码时，另按其启动器验证。浏览器项目的页面逻辑不能直接搬到 Native 的 Node 主进程。
