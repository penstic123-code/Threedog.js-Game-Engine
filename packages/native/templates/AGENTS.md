# 3Dog Native · main.mjs

**开发游戏时，必须先发现能力，再自主选择实现。** 先看本项目约定和 `main.mjs` 里已启用的服务。使用项目启动器，避免加载两份 Three.js。

1. 规划新系统或准备自写可复用机制前，按创作意图查本项目的引擎。查询只用英文，把关键约束写进任务，如 `node .threedog/run.mjs tools how "move a building on a grid"`。不知道 API 名也要查。已有同版本、同配置的有效结论可复用。简单局部逻辑和单次美术细节免查。
2. 未命中或不匹配时，用 `node .threedog/run.mjs tools how --browse` 浏览相关主题，再核对具体能力。用 `npm.cmd run --silent schema -- services` 查启用条件，按需换成具体主题。区分尚未启用和缺少能力。需要现场确认时用 `RPC engine.capabilities` 或 `engine.describe('capabilities')`。
3. 比较普通 JS、Three.js、官方 addons、TSL、引擎底层机制和完整服务。满足目标且总成本更低时优先复用。允许自写，绕开已有方案时简述具体限制或成本。玩法与画风归项目。

接手旧项目不清楚当前状态时，可用 `npm.cmd run handoff -- --brief` 定位。日常查能力用本地工具，无需先联网。

## 日常验证与真人验收

只用 runGame 和正常的 Three.js 对象。变换、可见性和常用材质参数会自动同步，缓冲区写入后按 Three.js 惯例设 needsUpdate。替换属性对象等无法观测的写入才需要 engine.renderWorld.edit(mesh).touch()。从 profiler.optimizations 查看 owner、frame、quality、limitations。

- 日常开发禁止用脚本、CLI、逐帧操控或挂机跑完整流程、通关。仅在用户明确要求专项全程自动验证时例外。先写预期变化和应保持项，证据够用就停。
- CPU 可查逻辑和几何。联动从可信状态走几步，查 `RPC game.state` 或 `--observe`。无头仍绘制。纯逻辑用会话 `RPC engine.step` 的 `render:false`，核对 stepped 和 rendered。预览和调光直接取 Native 真机 GPU 画面。不可用时说明未验，勿用 CPU 模拟图代替。查 `npm.cmd run --silent schema -- verify`。
- AI 负责修复、回归和客观证据。初见引导、真实操作手感、难度节奏、美术听感、乐趣和自然通关交给用户。交付时分开写“已实测”和“待真人验收”，后者只列本次相关的起点、试法、关注点和已知风险。未试玩不代签，不用预设胜利当通关。

改动涉及未暴露的业务状态时，先直接测函数，确需现场读值再用 `engine.describe.add` 暴露最小只读投影。交接时标出未采样项。非显然的设计约束可在对应代码旁写 `// @preserve input:toggle Keep the same color.`，用实际键名替换示例。

- 按需查 `--schema geometry.shape`、`--schema geometry.generators`、`--schema geometry.reuse`。先打磨一处代表区域，在实际远近镜头看剪影、材质和接地。
- `--schema renderProfile.world` 查日光，`--schema material.surface` 查自绘受光。画风归项目。无影先查光源、投影和接收面。有影但太淡，固定机位比较主光与补光。偏色查太阳、雾和贴图乘色。

连续取景先用 `npm.cmd run live -- sessions` 查已有会话。核对项目、PID、加载内容与状态，复用匹配会话。没有匹配会话时，在独立终端启动并保持 `npm.cmd start -- --dev --headless`，用 `npm.cmd run live -- status --timeout 30000` 等待就绪。场景陈设写在已注册的 `stage.mjs`，玩家状态留在入口。修改后执行 `npm.cmd run live -- reload module stage.mjs`，再用 `npm.cmd run live -- shot view.png 3` 推进 3 帧并截图。首次重载核对 PID 不变、画面变化和游戏状态保留。只关闭自己启动的会话 `npm.cmd run live -- engine.quit`。多会话加 `--pid 数字`。
用 `node .threedog/run.mjs live status` 核对 sources.plan 和 sources.differences。改动前看 restartOnly 和 sources.hot，改动后按 plan.action 处理。普通入口和依赖改动需重启。热模块可将 plan.reload 各项交给 engine.reload，或用已有监听，见 `npm.cmd run --silent schema -- live`。unknown、安装失败、启动参数、资源与存档要单独查证。无绘制推进或相机改变后，用 `RPC capture.frame` 的 `render:true` 在当前时刻重绘再读像素。
只看一次或需要冷启动时用 `npm.cmd run shot -- view.png --frames 35 --headless`。画面异常查 `--schema handoff.pixel`。
性能先查 `npm.cmd run --silent schema -- optimizations`。用 `npm.cmd run live -- profiler.optimizations` 查匹配的会话。追加 `--report after.bench.json` 可离线读旧报告，再加 `--before before.bench.json` 可对照。核对路径、原物体和建议，再决定是否需要 `--schema handoff.bench`。查 `paths.replay.evidence` 区分 JS 列表、代表刷新和原生段。`services.scheduler.workBudget` 给出任务和加载压力，`services.simulation.systems` 给出实际执行目标。区分没有合适对象、项目显式关闭和回退。不要为提高命中数擅自改剔除、回调或画质。
