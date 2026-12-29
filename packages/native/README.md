# threedog-native

独立 TypeScript 5.9 项目严格检查 Three r188 声明时，将 `@webgpu/types` 加入开发依赖和 tsconfig 的 `compilerOptions.types` 列表，提供 `GPUCanvasContext`。普通 JS 项目无需额外操作。

第一次出图跟随[中文创作指南](../../NATIVE.zh-CN.md)或 [English quick start](../../NATIVE.md)。接手已有游戏先看[从输入定位到代码](HANDOFF.md#find-the-smallest-relevant-source)。下文的命令默认在 `packages/native` 执行。

## 自带室内光照对照

在 `packages/native` 下运行，不需要下载模型。房间以米为单位，窗户、地板、床、凳子和材质都由 [room.js](scene/room.js) 创建。两次运行只有凳子高度不同。查看 `.path.json` 确认实际渲染路径。

```powershell
node examples/room-view/main.js --headless --cams room,feet --model room --out out/contact --size 800x450 --quality medium --frames 140 --no-upscale --no-timing --ev100 12
node examples/room-view/main.js --headless --cams room,feet --model raised --out out/contact --size 800x450 --quality medium --frames 140 --no-upscale --no-timing --ev100 12
```

`room` 的四只凳脚落在地面，`raised` 将整张凳子抬高 0.20 m。加 `--no-ao` 并使用另一个输出目录检查环境遮蔽。默认使用 Native 画质路径。只有比较时才指定 `--reference 128 --tiles 8` 生成路径追踪参考。显式 `--no-rt` 用于烘焙探针对照，会同时关闭 DDGI。

## 构建与项目入口

在仓库根目录运行 `npm run native "--" --init ../my-game` 创建项目。构建完成后进入项目目录，运行 `npm run shot` 导出 frame.png，`npm start` 打开窗口。已有外部脚本可从仓库根目录用 `npm run native "--" ../my-game/main.mjs` 启动。新项目通过相对路径使用当前源码和原生插件。

- 从 `threedog-native/core` 导入 `THREE` 和 `runGame`。包根入口重导出同一组符号。按需引入 `@threedog/post-effects`、`@threedog/flora` 等包。
- 普通 JS 和 Three.js 可直接用。查看 `npm.cmd run --silent schema -- services` 区分已自动生效的优化和需要声明的选项。接手从 `npm.cmd run handoff` 开始。
- 在项目内用 `npm.cmd run --silent schema -- renderProfile` 查光照与曝光，或将末尾换成 `quality`、`post.example`。局部后处理用 `engine.gfx.post.add`，检查 `engine.gfx.post.status()` 的 `held`。传入 `draw` 会接管整个渲染流程。

在 Windows 上用 Node 和 Direct3D 12（NVRHI）渲染 three.js 场景，支持交互窗口和无头出图。TSL 经自研 `HLSLNodeBuilder` 直接生成 SM 6.6 bindless HLSL，由插件内置 DXC 编译为 DXIL。版本 1.0.0（不发 npm，从源码构建）。架构和进度记录在维护者的私有文档里（`docs/plans/`，不在公开仓库）。

第三方组件与构建时下载的 SDK（NVRHI、SDL3、FidelityFX、DXC、WebView2、Streamline / DLSS 等）各按自己的许可证，清单见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)；NVIDIA 的 DLSS 运行库来自 NVIDIA 的 Streamline SDK，按 NVIDIA RTX SDK 许可证，不在本仓库里。

构建（Windows，需要 VS C++、CMake、Node 22），都在 packages/native 里。从公开仓库克隆的，先在仓库根目录取 NVRHI 子模块：`git submodule update --init packages/native/thirdparty/nvrhi`。

    npm run build    # 一条命令：补依赖（仓库根与本包 npm install、DXC、WebView2、Streamline）+ 依次编三个原生模块（threedog_native、BC 压缩插件、data world），增量由 cmake/ninja 负责
    npm run setup    # 只准备新工作树缺的 gitignore 依赖，另外取 three.js 官方 examples（scoreboard 用）

- Windows SDK：没装时脚本自动找 <仓库上级>/native-toolchain/winsdk（工作树和主工作树两处往上找），或用 THREEDOG_WINSDK 指定；找不到会报错并给修法，不会自己下载。
- 下载失败（NuGet / GitHub）会点名是哪一步，重试或设 HTTPS_PROXY。
- `npm test` 开头先查三个 .node 是否存在且比源码新（`tools/check-built.mjs`，<1 秒），不满足就停下并提示 npm run build。

运行：

    node bin/shot.mjs basic out/native-basic.png [--warp]   # 原生出图，--warp 用 WARP 软件适配器
    node bin/reference.mjs basic out/ref-basic.png          # 同一场景，Chrome 真 WebGPU + three 的 WebGPURenderer
    node bin/compare.mjs out/ref-basic.png out/native-basic.png
    node bin/shot.mjs rt out/native-rt.png --rt             # 硬件 DXR 1.1 光追阴影与反射
    node bin/shot.mjs many out/native-many.png [--warp]     # 20 万实例 + 纯 TSL gpuCull（engine/render/gpuCull.js） 视锥剔除 + 间接绘制
    node examples/gpu-bench.mjs [--quick] [--warp]          # 100 万实体（--quick 为 10 万）js / native / gpu 三目标基准
    npm test                                                # WARP 跑 textured 对比 + 硬件 rt + WARP cube-game + gpu-bench --quick + WARP many 出图

## 剔除与渲染列表

`NativeRenderer` 构造时把 three 的 `drawingPipeline` 换成 `src/scene/NativeDrawingPipeline.js`：每次最外层 `render` 走一遍场景树（`src/scene/gather.js`），把矩阵（`Float64Array`，z 要与 three 逐位相同）、包围球、layers、Group 记录写进常驻数组；同一次最外层 render 里嵌套的 render（场景 pass、AO 预 pass、阴影 pass）复用这一份，每个 pass 只一次 `native.sceneCull`（`addon/scene_cull.cpp`）做视锥剔除、算 z、按 three 的排序键排好，JS 按顺序 `renderList.push`，three 照常再排一次（输入已有序，近 O(n)）。此处仍保留逐物体的渲染列表。走 three 原路径的：场景根不是 `Scene`、`ArrayCamera`、`sortObjects = false`、自定义排序；子树级：LOD、ClippingGroup、BundleGroup、LineLoop、覆写 `intersectsFrustum` 的物体、覆写 `layers.test` 的物体（C++ 只比 mask；引擎的遮挡剔除这样只对主相机藏起网格）。`drawingPipeline.verify = true` 时每个 pass 再用 three 原路径投影一次并逐项比较，不同就抛 `native-scene-cull-mismatch`。检查：`examples/scene-cull-check.mjs`（进 `npm test`）；测量：`examples/cppscene-bench.mjs [--quality low|high]`。

## 自动减少绘制工作

Native 在剔除和排序后检查相邻项。共享几何体、材质和绘制状态的普通不透明 Mesh 连续达到 16 个时，`src/scene/meshRuns.js` 可用一个临时 InstancedMesh 提交。若内置基础或标准材质仅颜色不同，其他属性符合默认值，共用相同的粗糙度和金属度，Native 也可将颜色作为实例数据传入。原物体仍留在场景里，拾取、可见性、变换和逐物体回调继续有效。自定义绘制、反射缩放、切变、速度缓冲、光追和依赖逐物体数据的材质等走原路径。可在物体或祖先上设置 `userData.batch = false` 排除这条路径。与场景放置阶段的 `engine.gfx.batching` 分开计数。

已有的静态实例缓冲由 `src/scene/instanceRange.js` 按当前视图检查首尾的包围球，每端最多检查 1,024 个。仅省略能证明完全离开视锥的连续区间，保留中间空隙、原始顺序和实例编号。变形、位移、自定义顶点或 GPU 间接绘制等不走这条路径。`--bench` 的 `workload` 按帧统计各 pass 合计少发的绘制次数和省去的实例次数。用 `node examples/mesh-runs-check.mjs` 和 `node examples/instance-range-check.mjs` 对照原路径。

## 绘制记录（逐物体绘制的捷径）

three 每个可见物体走一遍 `_renderObjectDirect`（查 RenderObject、刷新判定、节点更新、绑定更新、`backend.draw`）。`NativeRenderer` 覆写它，先问 `src/scene/records.js` 的 `tryFast`：稳态下只往命令流写一条 `PATCH`（`addon/scene_patch.cpp`：把同一次 render 里同一（NodeBuilderState, 材质）第一个走 three 原路径的「代表」的非共享 uniform 组整块拷进本物体的组，再按布局写本物体的世界矩阵、法线矩阵、世界位置、velocity 的上一帧矩阵，算法与舍入照 three），然后重放这条 RenderObject 的 DRAW 字。若实例范围依赖视图，先按当前相机重算起点和数量。命令就在 three 本来发 draw 的位置，嵌套渲染（阴影图）、视口贴图拷贝、共享组（相机）写入的顺序与 three 相同。分类按 NodeBuilderState 做一次（只读材质与场景的 OBJECT 级 uniform——环境图强度 / 旋转、折射率——、只读贴图本身的贴图矩阵 / flipY uniform，和材质自带 envMap 时 OBJECT 级的 EnvironmentNode 照拷代表，所以用 `scene.environment` 的场景也走捷径；认不出的 OBJECT 级节点、非共享的 storage / uniform buffer、非 TSL 材质里进了物体组的 RENDER / FRAME 值、BatchedMesh、`occlusionTest`、覆写 `onBeforeRender` 等一律走 three 原路径）；每次走捷径前逐项确认 three 原路径不会多做事（材质 / override 材质 version、clippingContext 与它的 version（null 是 three 背景网格的「不裁剪」，null 对 null 即等价）、RenderObject.needsUpdate、几何与 attribute version、drawRange / 实例数 / group、贴图绑定与 version（在 updateBefore 之后比：EnvironmentNode 按本物体的材质换 PMREM 贴图）、管线），不满足就走原路径并重新登记。同一个 uniform 节点可能在组里声明两次（顶点、片元各一份），每一处都补；ModelNode 的 `object3d` 在 update 里被设成当前物体，不能拿它区分「当前物体」与「固定对象」。`describe().frame.scene` 报本帧捷径数、走原路径数与原因前几名。检查：`examples/cppscene-verify.mjs`（进 `npm test`）——固定场景在两个子进程里各画 120 帧（捷径开 / 关），每 20 帧整图逐字节比较，`rt` / `low` / `high` 三档；子进程把 `Math.random` 定种子（three `DenoiseNode` 的噪声贴图按它生成），`--same` 两边都关捷径验证这个前提，`--child --tier <t> --records --probe` 逐物体比较 three 写出的 uniform 组与捷径会写的字节，打印第一处不同；`examples/records-env-check.mjs`（进 `npm test`）——有环境图时走捷径，改环境图强度 / 旋转、材质 envMap 及其强度 / 旋转、贴图 offset / repeat、两个材质互换 envMap 后画面跟着变且与 three 原路径逐像素相同。记录表归 renderer（`renderer.records`），不挂在 drawingPipeline 上：示例与游戏可以换掉 `renderer.drawingPipeline`（如 MeshletDrawingPipeline），`_renderObjectDirect` 照样被调。默认开；`renderer.records.enabled = false` 关掉（测量开关：`cppscene-bench --no-records`）。

## 窗口和示例

窗口使用 SDL3 处理输入、DXGI 交换链呈现。声音由 `node-web-audio-api` 提供 WebAudio 接口。主循环在 `core/engine/loop.js`，`src/nativeHost.js` 提供时钟、事件和呈现。

手动管理窗口时从 `threedog-native/core` 导入 `createEngine`，同步创建后 `await engine.start()`。用 `untilDisposed(engine)` 等待关闭，或用 `runFrames(engine, frames, { update, press, shot })` 脚本步进。收尾见[生命周期示例](HANDOFF.md#ownership)。`runGame` 已负责这些步骤。

按需在创建时启用服务。存档与会话用 `state: true`，文件存档默认在 `%APPDATA%/threedog-native/<游戏名>/`，可用 `saveDir` 指定目录。数据世界用 `data: true`，开发工具用 `tools: true`。服务对应关系见 [services.js](src/services.js)。

运行示例游戏 `examples/cube-game/main.js`（WASD 移动、空格跳跃、E 播放程序生成的 wav、F5 存档、F9 读档）：

    node examples/cube-game/main.js                                                                   # 开窗口交互运行
    node examples/cube-game/main.js --frames 180                                                      # 开窗口运行 180 帧自动退出
    node examples/cube-game/main.js --headless --frames 120 --press "KeyD:0-60" --shot out/cube-game.png  # 无人运行 + 按键注入 + 截图

### 多窗口

一个进程一个设备，可以开多个窗口：每个窗口一个 `NativeRenderer`（`new NativeRenderer({ width, height, windowed: true })`，`await init()`，`backend.openWindow(title, w, h)` 返回 `{ width, height, id }`），各自一条交换链，贴图、网格、管线在同一个设备上。第一个窗口是 0 号（引擎的窗口），活到最后一个渲染器 dispose；别的窗口随自己的渲染器 `dispose()` 关掉。`native.present / resizeSwapChain / setFullscreen / isFullscreen / setRelativeMouse / isRelativeMouse` 的最后一个参数是窗口号，不给就是 0 号。`pollEvents` 的窗口与鼠标事件带 `window`；引擎把 0 号以外窗口的事件交给那个窗口的 `renderer.onWindowEvent(ev)`（`resize` 时 `setSize`、`close` 时 `dispose` 由它自己定），键盘、手柄不分窗口。DLSS 帧生成、Reflex、PCL 延迟标记与 WebView 界面层只在 0 号窗口上，这是有意的边界。依据是我们自己的代码和实测，不是 Streamline 文档的原文（本机的 SDK 包只有头文件，编程指南没有）：别的窗口的交换链用系统 DXGI 工厂建，Streamline 看不见它们的 Present（`addon/swapchain.cpp` 的 `v->streamline()`、`addon/d3d12_ext.cpp` 的 `createDxgiFactory`）；帧生成靠 Streamline 截住 0 号那条链的 Present，把深度、运动矢量、无界面的颜色这些帧标签配到那一帧上；Reflex 与 PCL 的标记按帧号排成整个进程的一条延迟流，两个窗口各自的 Present 节奏在这条流里说不清是谁的帧。想在副窗口做高帧率，把那个画面放到 0 号窗口。超分（DLSS / FSR）按渲染器各用各的视口与上下文，每个窗口都能用；渲染器 `dispose()` 时放掉经它跑过、还没 dispose 的超分节点的原生状态（`backend.upscaleOwners`），因为 three 的 `RenderPipeline.dispose()` 不 dispose 自己的节点，只关窗口时这些 DLSS 视口和特性（每个约 25 MB 显存）否则会留到设备关掉。实测组合：0 号窗口开帧生成（2 帧）和 Reflex、另开的窗口画 DLSS 超分，两个窗口同帧各拿一个 SL 令牌（两个渲染器的帧号同步前进，所以是同一个帧号），每轮 600 帧、各改尺寸、各进出全屏，没有掉设备，帧生成状态一直 ok 且 `presentedFrames` 在涨，两个窗口画面不是空白，addon 句柄回到基线，关窗口后 DLSS 视口数回到 0，四轮显存在容许之内。检查：`node examples/multi-window-check.mjs`（两个窗口各画 600 帧、各改尺寸、各进出全屏，关掉另开的窗口后 addon 句柄、OS 句柄、显存回到同一水平）与 `node examples/multi-window-check.mjs --framegen`（上述组合）。

### 写自己的游戏：收尾、第一人称走动、空白画面、阴影盒

- **自管循环收尾必须 `await engine.dispose()`**：`runFrames` 跑完帧只是停止步进，窗口、音频、GPU 工作还在，不 dispose 进程不会退出（`cube-game`、`walk-game` 的最后一行）。
- **第一人称走动的最小写法**：`examples/walk-game/main.js`（`node examples/walk-game/main.js --headless --frames 90 --press "KeyW:0-60" --shot out/walk.png`）。要点：
  - `engine.input.look.dx / dy` 是这一帧的鼠标像素（拖动或锁定鼠标后才有值）。引擎的循环在帧末清零，但固定步一帧里可能跑多次（或一次也不跑），所以在 `onFixed` 里用完就自己清零，别让第二步再转一次视角；每像素转多少弧度读 `engine.mod.get('look.sensitivity').value()`。
  - `engine.input.axis` 是 getter，每次读都返回新的 `{ x, y }`（x 向右、y 向前、长度不超过 1，手柄摇杆也走它），读一次存起来用，不要写 `axis()`。
  - `engine.input` 的真实方法：`bind({ 动作: [键码] })`、`down(动作)`、`pressed(动作)`、`released(动作)`（鼠标键也能绑：`Mouse0`）；WASD 与方向键已默认绑到 `moveForward / moveBack / moveLeft / moveRight`。
  - `onFixed(dt => ...)` 的 `dt` 是数；`engine.time.dt('world')` 是方法，要传通道名，返回同一个步长乘通道速度（子弹时间会变）。
  - 点击窗口后 `engine.renderer.domElement.requestPointerLock()` 锁定鼠标（只在有窗口时有这个方法，无头没有）。
- **阴影盒跟 `engine.view.focus`，不跟相机**：没有天空模块时，主光的阴影盒围着 `view.focus` 摆（取整到阴影纹素，不闪）。自己写相机、不用引擎的相机装置时，每帧把 `engine.view.focus.copy(player.position)`，否则走远了阴影会消失或糊成一片（`walk-game` 的 `onFrame`）。
- **跑浏览器示例**：`node bin/shot.mjs <示例目录或 main.js> out.png --query "view=street" --size 1600x900 --quality high [--no-rt-quality] [--frames 40]`（内部走 `bin/run.mjs --headless --shot`）；`bin/run.mjs <main.js> --query "a=1&b=2"` 开窗口。`--query` 就是浏览器页面地址里的查询串，示例通过 `pageParams()` / `engine.host.params()` 读到（见 `packages/engine/docs/recipes/01-start.md` §5）。
- **空白画面会被拦下**：`bin/shot.mjs`、`engine.writePng`（`runFrames` 的 `shot`、`bin/run.mjs --shot`）发现整张图是单一颜色（纯黑、纯色，亮度标准差低于 0.005，判断在 `packages/tools/picture/look.mjs` 的 `assertNotBlank`）就抛 `picture-blank`（`shot.mjs` 退出码 1）。故意画纯色帧时传 `--allow-blank`（`runFrames(..., { allowBlank: true })`、`engine.writePng(path, { allowBlank: true })`）。3.x 的 `threedog shot` 同样拦，同一个开关。检查：`node examples/blank-frame-check.mjs`。

### DLSS 帧生成 + Reflex 手动实测（需交互桌面窗口）

帧生成依赖窗口交换链与前台焦点，不加入无头 `npm test`，需在解锁的 Windows 桌面手动运行：

    node examples/cube-game/main.js --fg off --seconds 5    # 关闭帧生成（基线）
    node examples/cube-game/main.js --fg 2 --seconds 5      # DLSS 帧生成 2x（自动开 Reflex）
    node examples/cube-game/main.js --fg max --seconds 5    # 显卡支持的最高多帧倍数（RTX 50 系支持到 4x/6x）

    node examples/cube-game/main.js --fg 2 --quality high --frames 720 --warmup 120 --frame-stats   # 画质管线 + 帧生成，跳过编译着色器的头 120 帧，打印本帧 pass 表

超分的曝光：DLSS 和 FSR 3 拿引擎的曝光（`upscale(pass, { exposure })`，画质管线交给它自动曝光的 1×1 贴图，固定曝光时是那个数），自带的自动曝光关掉；两边 SDK 对这个输入的定义（线性乘数、与色调映射用的同一个值）和出处写在 `addon/upscale_dlss.cpp`、`addon/upscale_fsr3.cpp`。DLSS-RR 没有曝光输入（SDK 不支持），降噪的是原始辐亮度，曝光在它之后乘。

帧生成没有自己的管线：画面由画质管线画（开帧生成 AO、GI、超分照常），帧生成节点（`framegen-tags`）读那条管线场景 pass 的深度和速度；`--quality off` 是游戏自己画（`createEngine({ draw })`，之后 `engine.draw` 只读）、把场景 pass 交给 `frameGen.enable({ scenePass })` 的对照。程序热身 5 帧（`--warmup N` 可改）后计时，打印渲染帧率（`render`）与 Streamline `slDLSSGGetState().numFramesActuallyPresented` 累加的呈现帧率（`present`）。无头 / WARP / 非支持显卡上调用 `engine.frameGen.enable()` 会抛 `framegen-unsupported: <显卡> (<原因>)`（`err.code` 是 `native-framegen-unsupported`）。

## 常用命令

    node bin/shot.mjs <scene> out.png [--quality low|medium|high|ultra] [--frames N] [--size WxH] [--exposure X] [--reference <spp>]
    node bin/quality.mjs <scene> --walk      # 固定最高档，逐档降再升回，每档出图并打印 GPU ms / culled / 着色器编译数
    node bin/uplag.mjs                       # 超分是否晚一帧（相机平移判别）
    node examples/exposure-step-check.mjs [--quality medium|high] [--upscale fsr3]   # 曝光突变经过超分：逐帧曝光 / 超分输出 / 屏幕亮度曲线 + 截图，查闪烁和拖尾
    node bin/bake.mjs <游戏目录>             # 预烘焙素材
    npm run scoreboard -- --jobs 6           # three 官方 WebGPU 示例逐个对 Chrome 比（覆盖率）
    node tools/scoreboard-native.mjs --search <名字> [--bench N] [--profile cpu|gpu|js]

调试环境变量：`THREEDOG_NATIVE_DEBUG=1`（D3D12 调试层 + DRED，设备丢失时打印卡在哪；值里含 `clobber` 时别名贴图每次激活先填垃圾，查漏清除。这个变量有 4 处在读：`addon/device.cpp` 调试层和 DRED、`addon/upscale_dlss.cpp` Streamline 日志、`src/NativeBackend.js` 命令流单步和 DRED 标记，所以 `THREEDOG_NATIVE_DEBUG=clobber` 会把这些一起打开）、`THREEDOG_NATIVE_DRED=1`（只开 DRED 和 DRED 标记，不开调试层、不单步：偶发挂起按正常时序复现，设备丢失时照样打印卡在哪个 pass）、`THREEDOG_NATIVE_GBV=1`（GPU 验证）、`THREEDOG_NATIVE_RG_TRACE=<路径>`（渲染图的切分——pass 里的 framebuffer 拷贝切开 pass、submit 时还有节点开着——逐条记到 `<路径>.<pid>`，只记录不改行为）、`THREEDOG_BEDROOM`（卧室 glb 路径，素材不进库）。出图时 `describe().frame` 是整帧的 pass 表。场景在 `scene/`，是两边（native 与 Chrome）共用的 three 内容。

## 热更新

`src/hot.js`（`engine.hot.watch(dir)`）按扩展名分派：模块的 `install(engine)` 同步返回可移除句柄，异步准备放在模块顶层。热换只替换本模块的系统，已有数据列、无关系统继续使用。允许增加列，只有无活值、无其他系统依赖且未绑定 GPU 的列可撤回。改类型或删除有数据的列需显式迁移。安装抛错后旧画面失效，即使重试成功也要重启才能排除自定义副作用。材质工厂 `createMaterial(engine)` 可异步，验证通过才替换并释放旧管线。`.png` 纹理重载；`.glb/.gltf/.fbx/.obj` 模型先换原始版、后台烘焙完再换烘焙版；`--dev` 的游戏自动 `engine.hot.watchGen(游戏目录)`：`picture/gen` 的生成器或它们 import 的项目文件变了（代码哈希变了）就用 `engine.gen.hot` 换掉主线程和 gen worker 里的种类代码（检查：`node examples/gen-hot-check.mjs`）。每次保存 gen worker 都整个换新（旧的连同它加载的模块一起释放）；主线程仍用新的 `?v=` 重新 import 种类文件，Node 不会释放旧的模块实例，所以长时间的 `--dev` 会话里主线程内存随保存次数缓慢增长（每次一份种类代码及其项目文件），重启即清空。

**写法约定**：system 模块顶层的可变变量热更新时会丢失，状态放进组件（`engine.data`）或 `engine` 服务。示例：`node examples/cube-game/hot-test.mjs`。

## 打包成可分发的 Windows 程序

    node tools/pack.mjs examples/cube-game/main.js --out out/pack/cube-game [--name cube-game]   # 或 npm run pack

产出文件夹（可直接 zip）：`<name>.exe`（node.exe + 注入的 SEA 启动器，Node 官方 Single Executable Applications）、`app/`（`tools/pack.mjs` 静态追踪出的游戏 / 引擎 / three / acorn 源码，保持仓库相对路径，所以 `import.meta.dirname`、`../build/*.node` 原样可用；入口目录整个当素材一并拷贝）、`app/native/build/`（addon `.node` + dxcompiler/dxil、WebView2Loader、Streamline、DLSS 运行时、FSR3 dll）、`licenses/` 与 `THIRD-PARTY-LICENSES.txt`（见下）。目标机无需装 Node，需要 Windows 10/11 + DX12 显卡 + WebView2 Runtime（Win11 自带；缺则报 `native-webview-init-failed`，见下「安全边界」）。

运行 `<name>.exe [参数]`，例如 `cube-game.exe --headless --frames 60 --shot a.png`（无头要看输出，包要用 `--console` 打）。包内启动器和 `bin/run.mjs` 走同一段启动（`src/launch.js`：装解析钩子、登记 native 引擎工厂、再导入入口），所以普通 `import { createEngine } from 'threedog'` 的游戏打包后同样跑在 native 上，参数也和 `bin/run.mjs` 一样（`--headless`、`--frames`、`--save-dir`……）。追踪 import 用的是运行时同一个解析（`three-src-hooks.mjs` 的 `routeBare`：three、threedog 及其 exports 子路径），其余 npm 包按 package.json 的 exports 解析。import 从语法树读（acorn，引擎自带的解析器）：字符串和注释里长得像 import 的不算；`virtual:threedog-gen` 用运行时同一个钩子生成源码再追踪，生成器 kind 及其 import 随包。开发期入口（vite 预设 `tools/vite/gameConfig.js`、模型烘焙 `src/assets/bake.mjs`）列在 `tools/pack.mjs` 的 `DEV_ONLY`，追踪不进去，vite / typescript / playwright 等不随包。`--out` 可以在游戏目录里（如 `<game>/dist`）：素材和模型扫描都跳过输出目录，反复打包不会把上次的产物当素材。检查：`examples/pack-roundtrip-check.mjs`（普通游戏打包两次进同一个 dist、不带开发工具，拷到仓库外启动、存档、再启动读档，生成器 kind 在 gen worker 上跑）。崩溃堆栈写到 exe 旁的 `crash.log`。首次运行会往 `app/native/build/shader-cache/` 写着色器缓存，产物目录需可写（装进 Program Files 时要改成可写位置）。游戏自己写盘的路径（如 cube-game 的 `out/beep.wav`）相对 `app/native/`。

预编译（pack2）：打包最后会用包内 exe 无头跑一遍（默认 `--headless --frames 30`，游戏需要特定参数到达 system/着色器用 `--prewarm "<args>"`，`--no-prewarm` 跳过），`THREEDOG_NATIVE_COLLECT=1` 让 data world 在 `world.system` 定义时同步编译 native/auto 的 system，dll 按 cpp 内容 hash 收进 exe 旁 `syscache/`，同一趟也填好 addon 的 `shader-cache`。包内启动器设 `THREEDOG_PACKED=1`：data world 只认 `syscache/<hash>.dll`，缺或过期（代码改了 hash 就变）直接抛 `native-artifact-missing`，不调 MSVC（auto 目标则把原生版当不可用）。

子系统：默认出 GUI 子系统的发布包（双击没有黑窗），控制台输出和崩溃堆栈写进 exe 旁的 `launcher.log`（每次启动重写；exe 目录不可写时写 `%APPDATA%/threedog-native/<name>/`）。CLI / 无头 / 开发用的包加 `--console` 保留控制台子系统（`--headless --shot` 要看 stdout 就用它）；预编译那一趟总是带控制台跑，打包最后才改 PE 的 Subsystem 字段。

限制：exe 无图标、未签名（SEA 注入会破坏 node.exe 原签名）；`sharp`（非 PNG 图片解码）、`hot.js` 的动态 import 不随包；换游戏入口时只追踪字面量 import。

### 随包许可证与发布清单
- pack 自动生成 `licenses/<组件>/<原文件>` 和 `THIRD-PARTY-LICENSES.txt`（组件、版本、许可证类型、原文）。npm 包（three、rapier、recast、three-mesh-bvh、acorn……）从实际追踪到的文件取；二进制和静态链接的（node.exe、AMD FidelityFX、SDL3、NVRHI、RTXMU、DirectX-Headers、node-web-audio-api、DXC、WebView2、Streamline、DLSS）见 `tools/licenses.mjs`，版本取自 `process.version`、CMake tag、头文件、nuspec，原文在源码树或 `thirdparty/licenses/<名>-<版本>/LICENSE`（文件名必须叫 LICENSE，R23 只放过这个名字）（上游该版本的原文）。升级这些依赖时同时放进新版本的原文，否则检查失败。
- 检查：`node tools/pack.mjs <入口> --out x --check-licenses`（只追踪和收集，不出包）和 `examples/licenses-check.mjs`（故意缺一项必须报错），都在 `npm test` 里。加 npm 依赖却没有 LICENSE 文件、改版本却没放原文，都会让它们失败。
- `licenses/EULA-NVIDIA-terms-template.txt`：游戏自己的最终用户协议必须带上的 NVIDIA 条款模板（NVIDIA RTX SDKs LICENSE §2c 要求"不弱于该许可证"的下游条款）。模板不是法律意见，发布前请人检查。

商业发布前清单（DLSS / Streamline 部分，按 `NVIDIA-RTX-SDK-nvngx_dlss.txt`）：
1. 游戏的 EULA 带上 `EULA-NVIDIA-terms-template.txt` 的条款（§2c）。
2. **商业发布前通知 NVIDIA**（补充条款 §4）：https://developer.nvidia.com/sw-notification，填公司名、发行/开发方、SDK、游戏名、平台、发售日、产品链接。
3. **申请 Streamline applicationId（要主人本人办）**：`addon/upscale_dlss.cpp:106` 现在用的是 Streamline 示例 ID `231313132`，发布版要换成向 NVIDIA 申请的 ID（Streamline 文档要求）。
4. 启动画面 / 关于 / 制作人员名单里标明 DLSS 并放 NVIDIA 标志（补充条款 §7.1b）；不得写成 NVIDIA 赞助或认可（§4c）；只能本机或 NVIDIA vGPU 云里跑（补充 §3）。

## 默认画质与间接光

新项目的托管日光在各预设下都默认走光栅化，关闭逐像素光追和参考路径追踪。支持光线查询的硬件遇到受光网格时，默认使用 DDGI 探针。纯无光照材质和自管画面不强制安装探针。设置 `quality.ddgi: false` 或传 `--no-ddgi` 可关闭探针。单独设置 `quality.rt: false` 仍可使用探针。

各档每探针 64 条射线。低档预热后隔帧更新，清空重填时连续更新。开关已有局部灯时保留探针，直射光随灯改变，间接光需要逐步适应。换天光、切场景等仍可能使探针整体重填。查看 `engine.quality.describe().path.rayUse` 和 `gi.ddgi.raysPerProbe` 区分请求与实际运行。维护者可在此目录用 `node examples/m3-visual-contracts-check.mjs --starter low` 验证新项目和运行中切档。还可分别选 auto、medium、high、ultra、off、warp，其中 off 只关闭 DDGI，warp 验证软件回退。

## 参考路径追踪与画面差异
- `src/pathtrace.js`：渐进式无偏路径追踪（TSL compute + RayQuery，每像素每帧 1 个样本累加进 rgba32float 缓冲）。表面只走 `rtNodes.js` 的 `_rtTraceHit`/`_rtBrdfCos`/`_rtLightIn`；新增的 `_rtBsdfSample`/`_rtBsdfPdf`（余弦叶 + GGX 可见法线）也在 rtNodes.js。太阳按圆盘采样并与 BSDF 光线做 MIS；轮盘赌从第 3 次弹射起结束路径，`MAX_BOUNCES`=64 只是防镜面困住的保险（硬上限 8 会截掉亮室内多次反弹的尾巴，卧室墙暗 13–19%）。环境 = 背景纯色。
- `node bin/shot.mjs <scene> out.png --reference <spp>`：用路径追踪出图，另写同名 `.pfm`（线性浮点）；色调映射走 renderer.toneMapping，和实时管线末端一样。
- `node ../tools/lib/flip.mjs a.png b.png [--heatmap out.png]`（3.x 画面回归标尺 `threedog test picture-ruler` 共用同一份）：LDR-FLIP（NVlabs/flip 的 JS 移植，BSD-3，与官方 `flip_evaluator` 对同一对图均值一致到 4 位小数）。`compare.mjs --flip` 同时打印它。
- `node bin/lookcheck.mjs <scene> [--quality high] [--spp 1024]`：实时 vs 参考的平均 FLIP、实时图纯黑/纯白占比、参考耗时。只打印数字（空白画面由它调用的 `shot.mjs` 以 `picture-blank` 拦下）。
- `scene/furnace.js`：白炉测试（漫反射球 albedo 0.8，均匀白环境），`--reference 1024` 应读出 0.8。
- 数字之外的画面判断（细节密度、风格、明暗层次、焦点、颜色、光向、比例、远处变淡）和光照 / 材质的物理出处，与 3.x 共用：审美原则一页 `packages/engine/docs/LOOK.md`，物理出处在 `packages/engine/docs/recipes/26-judge-picture.md`「Physical anchors」。

## 首次编译与长时间运行

- 新内容的首次编译（着色器 DXC + 管线 PSO，都是主线程上的同步原生调用）：游戏里运行中才加的内容先 `await engine.gfx.prepare(obj)` 再 `scene.add`，和网页同一个入口。启动编译和 prepare 按画质管线场景 pass 的目标、MRT 与合并上下文编（Quality 用 `setFramePass` 登记 pass，入口 `packages/engine/render/passCompile.js`，与网页同一条路），所以预编的就是真正画的那批管线。上下文用 `pass._getContextNode(renderer)`（渲染对象缓存键带这个节点的 id）：用裸的 `pass.contextNode` 管线能命中缓存，但帧里每个材质的节点图（HLSL 生成）都要重走一遍，prepare 之后的第一帧 70–100 ms。游戏自己画（`createEngine({ draw })`）时没人跑 `engine.gfx.post` 的链，所以每个效果都按 held 报（原因 `native game draw owns the pipeline`）、不建链，也就不登记帧 pass：prepare 按游戏自己的目标与渲染器上下文编，和帧里画的同键（检查：`examples/draw-prepare-check.mjs`，进 `npm test`：prepare 之后的帧里程序、管线、节点图、新渲染对象都是 0）。
  量法 `node examples/compile-spike-bench.mjs [--quality low|medium|high] [--n 8] [--mode direct|prepare|both] [--cold]`；`npm test` 里只断言「prepare 之后的帧里着色器、管线编译与节点图构建次数都为 0」（不看毫秒）。
- 浸泡：`node examples/soak-check.mjs`（短版，约 1.5 分钟，npm test 里跑）；手动长版 `node examples/soak-check.mjs --minutes 60 --csv out/soak.csv [--quality high]`；每 5 轮改一次窗口尺寸（`--no-resize` 关掉）；每轮末尾存档再读档（`--no-saves` 关掉）。判存活句柄、描述符槽、帧缓冲缓存、DLSS/FSR 视口、显存、进程内存都不单调增长，并在进程退出后数 nvngx_update 孤儿。无头时 Streamline 的延迟释放靠 addon 的隐藏交换链 Present 驱动（`d3d12_ext.cpp` 的 `d3d12SlPresentPump`：SL 只在 Present 钩子里回收 `slFreeResources` 放掉的 DLSS feature 显存）。
- nvngx_update：`tools/nvngx.mjs`，`npm test` 开头 `begin`、末尾 `end`。只数「本次测试起点之后创建、父进程已不在」的，别的 agent 正在跑的 native 进程（父进程还活着）不算；不是 0 就退出 1，打印 PID 与父 PID。

## 许可

NVIDIA Streamline 与 DLSS 运行时（`nvngx_dlss.dll` 等）独立放在 `thirdparty/nvidia/streamline/`（git-ignore，`tools/fetch-nvidia.mjs` 取），与 MIT 代码分开目录；受 NVIDIA RTX SDK 许可约束，公开发布前须与 MIT 代码分开分发。FSR 3 来自 AMD FidelityFX SDK v1.1.4（MIT）。

## 错误码

native 的错误和 3.x 同一套：`err.code`（都以 `native-` 开头）、`err.fix`、消息末尾 `[code]`，登记在 `packages/engine/core/base/errorCodes.js`。JS 里抛 `codedError('native-…', 文字)`；C++ 里 `fail("名字: 文字")` 的名字由 `src/addon.js`（包住全部 addon 函数的唯一一处）转成 `native-名字`，没有名字的是 `native-addon-failed`。新增码要登记，`packages/engine/tests/errorCodeScan.mjs` 会扫 `src/` 和 `addon/*.cpp` 查漏。

## 帧内出错的唯一出口

游戏运行时的错误只有一个出口：`src/faults.js`（`engine.faults`，`describe().faults`）。没有别处的 try/catch 补救。每一级都会：弹提示（toast，玩家看得见）、写 `errors.log`（存档目录里，一行一个 JSON，发行版没有控制台）、记进 `describe().faults.last`；同一个错误只提示、写一次，后面只计数。

| 级别 | 来源 | 结果 |
|---|---|---|
| `material` | DXC 编不过或 PSO 建不出来的着色器。`NativeBackend` 不在帧中间抛（会留下开着的 pass），而是把管线记进 `shaderFaults`（带材质名和网格名），那个物体这一帧不画；下一帧开头 `host.poll` 里出口把整个场景里用这个材质的网格换成回退材质（dev 洋红，发行版灰） | 只关掉那个材质，别的照画 |
| `pass` | 计算 pass 的着色器被拒 | 跳过这个 pass，提示一次 |
| `resource` | 读不到、烘不出的文件（`asset-*` 码：`engine.assets.model` 失败、后台烘焙失败） | 提示 + 日志带文件名和码；调用方照样拿到带码错误 |
| `game` / `module` | core 报的玩法错误（`engine:error`）、被关掉的画面/UI 模块（`module:disabled`） | 提示 + 日志；core 自己的分级不变 |
| `render` / `frame` | 一次绘制抛错、或错误逃出引擎 tick（时钟的 catch：`poll`、`present`、引擎 bug） | 提示一次，游戏继续；连续 60 帧都这样就升到 `fatal` |
| `audio` | 带窗口启动时建不出声音设备（`native-audio-unavailable`，第一次建 AudioContext 时发现；headless 直接用 none 输出，不碰声卡也不报） | 改用 none 输出静音运行：时间照走、`onended` 和音乐规则照来；提示 + 日志一次 |
| `vram` | DXGI 读不出显存预算（`native-vram-unreadable`） | 贴图流式预算改用专用显存的一半（至少 256 MB），日志一次，不弹提示；`describe().vram.source` 是 `default` |
| `fatal` | 设备丢失（C++ `device-removed` → `native-device-removed`，在绘制里发现或在 tick 里发现都到这里）、连续 60 帧出错（`native-frame-failing`） | 提示、存档（`auto` 槽，有进行中的游戏才存）、循环停住、系统消息框（设备死了画不出提示层）、然后 `onFatal`（`createEngine({ onFatal })`，默认 `engine.dispose()`） |

设备丢失之后：C++ 里任何失败（建暂存贴图、建缓冲……）都改报 `native-device-removed`，消息带上原来失败的那件事（`device-removed: sticky, DXGI_ERROR_DEVICE_HUNG (then: createStagingTexture failed)`），不会冒出一条不相干的 `native-addon-failed`；`flushAndWait` 不再提交也不等，只回收，所以 `dispose` 能走完。脚本跑帧（`src/scripted.js` 的 `runFrames`，检查脚本和 `bin/run.mjs` 都用）在 `fatal` 那一帧就带着故障的 code 抛出，先等 fatal 出口的 dispose 走完（最多 5 秒）。

显存预算：贴图流式的预算读 DXGI `QueryVideoMemoryInfo`（`native.queryVideoMemory()`，本地段：系统此刻愿意给本进程的和已用的），等于流式已占的加上剩余的一半，至少 256 MB，每 120 帧重读一次（别的程序会占会放）；`describe().vram` 有 `source`（`dxgi` / `default`）、`budgetMB`、`usageMB`、`streamBudgetMB`。

自适应质量：native 的分辨率归放大器预设，`nativeHost.canAdaptResolution()` 返回 false：core 不碰像素比，但 `_adapt` 照跑别的步（阴影、后效、GI 等），分辨率那一步换成 host 的 `resolutionStep`（放大器预设往下一档，降了会进 `engine.dev.budget.notice()`）；`describe().render.scale` 写 `hostSizesPicture: true`、`adaptive: true`。检查：`node examples/fault-exit-check.mjs`（每一级各故意出一次错，读像素确认没变黑）、`examples/native-host-check.mjs`（自适应锁，含一条对照：同样的重负载交给 core 控制器会降分辨率）。

## 安全边界（WebView2 与 JS→C++ 入口）

- WebView2 只许导航到 `createWebView` 映射的虚拟主机（`https://<host>/`）和 `about:blank`；`file://`、外部网站、`window.open` 一律拒绝，页面不能读本机文件（没有 `--allow-file-access-from-files`）。`NativeUI.load(本地路径)` 会把文件所在目录映射成 `threedog-ui.local` 再导航。DevTools 默认关，设环境变量 `THREEDOG_WEBVIEW_DEVTOOLS=1` 才开。页面发来的消息队列上限 4096 条 / 8 MiB，超出丢弃，`native.webviewDroppedMessages()` 取累计丢弃数。
- WebView2 起不来（用户数据目录建不出、浏览器进程起不来、控制器创建失败）时，`webviewSyncCapture` / `webviewPollMessages` / `webviewIsReady`（以及 `createWebView` 里能同步看出的失败）抛 `native-webview-init-failed`，消息里有失败的步骤和 HRESULT 十六进制；`destroyWebView` 清掉。页面起来之后浏览器进程或页面的渲染进程没了，同样由这几个入口抛 `native-webview-process-failed`。用户数据目录每个宿主进程一个：`%LOCALAPPDATA%/threedog-native/webview2/<pid>-<创建时间>`（同一目录在 WebView2 里共用一个浏览器进程，而浏览器进程落在第一个宿主的 kill-on-close Job 里，第一个宿主一退别的宿主的页面就跟着没了；已退出进程的目录下次建 WebView 时删），环境变量 `THREEDOG_WEBVIEW_DATA_DIR` 可改（测试 `examples/webview-init-fail-check.mjs` 用它给一个建不出来的目录）。
- JS 传来的 TypedArray 用 `common.h` 的 `typed<T>(v, what)` 取，类型不符报错；BLAS 的顶点/索引范围对照缓冲大小检查；`present` 检查源贴图是 BGRA8 单采样；改尺寸失败后交换链尺寸清零，`present` 跳过。
- 检查：`node examples/native-security-check.mjs`（`--windowed` 跑 present 与改尺寸失败注入，注入变量 `THREEDOG_NATIVE_FAIL_RESIZE`）。

## 画质：读引擎的图形设置，运行时换路径与放大器

`Quality`（`src/quality.js`）不再有档位表和自己的 auto：它每帧读 `settings()`（engine.js 给的是引擎的 `gfx.shadows` / `gfx.lightShadows` / `gfx.gi` 点和 `render.pixelRatio` 的份额；有实时设置时优先采用，没有注册该点时读当前预设，预设未指定才取最高级。裸 Quality 用 `presetSettings('high')`，工具用 `presetSettings(name)`），值变了 `_apply()` 只改 uniform、门控、目标大小，不重编材质。`createEngine({ quality })` 是预设名（`'auto'` = 按显存的设备预设，或 `low|medium|high|ultra`）或 `{ preset, rt, upscaler, ... }`；设置文件由 settings 模块读（旧文件的 `quality` 标签 v1 不读，回到设备预设），引擎自己不再读。
- 自动调：core 的 adaptive 在 native 上照跑（`NativeGpuTimer` 读 `backend.gpuMs`）；分辨率那一步是 host 给的 `resolutionStep`（放大器预设 quality -> balanced -> performance），玩家的 renderScale 是上限。只在 `quality: 'auto'` 时默认开：明确给了预设（`quality: 'high'` 或 `{ preset: 'high' }`）就守住那一档、不自动降，和设置里的固定档一样；要它照样自动降，再传 `adaptiveResolution: true`（`src/engine.js` createEngine）。
- 阴影总开关：`shadows.enabled` 是引擎的点（设置行、过场、游戏写入同一个），Quality 只读 `renderer.shadowMap.enabled`（`shadowSwitch: false`）：关 = 光栅路径不画阴影图、光追路径不追阴影光；`setupRayShadow` 记 `baseColorNode`，关阴影后重编不带上次的阴影色。验证：`examples/quality-shadows-check.mjs`。
- 光追与超分的回退链：`quality.js resolveMethod` 把请求落到这张卡能跑的（光追要光线硬件 + DLSS-RR，否则光栅；超分 DLSS → FSR 3 → 无；光追路径恒 DLSS-RR），启动与每次切换都用；点里仍是玩家要的值，`describe().renderer.method` 写 `asked / running / fallbacks / refused`；设置行（核心 `defineMethodPoints`，浏览器也显示、不可用的值带原因）读 `engine._backend.methods`。验证：`examples/quality-methods-check.mjs`。
- 光线路径与放大器（方法，不是精度）：共享点 `render.rayTracing`、`render.upscaler`，改了由 `switchQuality` 重建：先 `dispose` 旧的、再建新的并 prepare（`drawReady` 拖住，窗口留上一张图），全部材质 `needsUpdate` 后在新管线上预编译（拖住的那几帧里编完，不在第一帧卡顿）。切换排队依次跑，每次开跑时现读两个点：快速 A→B→A 落在 A（没真变就不重建）；首次 prepare 还在途中就先等它结束再拆旧的。卡不支持的放大器/光追（或同一请求在这张卡上等于已在跑的）在拆旧之前就判定：沿回退链落到卡能跑的，等价 -> 不重建；只有「根本不是方法」（未知放大器名）才拒绝。失败 -> 新的 dispose、按旧方法再建，玩家的点值不动（不替他改回），`native-quality-switch` 报给玩家和 errors.log，`describe().renderer.method` 写 `running`（在跑什么）和 `refused`（要什么、为什么），同一请求点不变就不再重试；旧方法也失败 -> 光栅路径 + 无放大器；再失败按致命错误停（`engine.quality` 换回 pending 占位，不再每帧 prepare）。雾模块在渲染路径变了（`renderer.fogRayVisibility` 换了引用）时自己重建体积并取新路径的默认距离。验证：`examples/quality-switch-check.mjs`、`examples/quality-dispose-leak-check.mjs`。
- 分配上限按显存（`caps.ceiling`，`devicePreset` 也读它）：灯槽与 ReGIR 槽按它一次分配（再夹到点自己的最高级：`gfx.gi` 最高 high，不分 512 槽），等级只动用多少；超过它的等级按它跑。各点的等级表是引擎的（`render/graphics.js` `POINT_LEVELS`），Quality 读同一份。
- Breaking：`createEngine({ quality: { tier } })` 抛 `native-quality-option`（档位没了，预设写 `{ preset }`）；`quality` 的 `rt`、`upscaler` 是方法，不是精度。`lampRays` 没了：光追路径上雾里的近处灯一律光线可见性。

### HTML 界面刷新

自定义 HTML 和内置界面共享一个 DOM 观察器。增删节点、修改属性或文字会按动画帧合并刷新，静止时不会持续截图。Canvas 和纯 CSS 动画不会持续触发 DOM 变化，需要时用 native.webviewMarkDirty() 请求刷新。
离屏 WebView2 默认使用软件渲染，避免部分设备上 CapturePreview 长时间阻塞。需要对比 GPU 路径时，在启动前设置 THREEDOG_WEBVIEW_GPU=1。此设置不改变 D3D12 场景渲染。
native.webviewCaptureStats() 返回当前宿主采集成功的次数 captures、最近一次采集含解码耗时 lastCaptureMs 和是否请求软件渲染 softwareRequested。运行 node examples/webview-offscreen-check.mjs 可检查连续 100 次切换的像素、点击区域和延迟。

### DirectComposition 窗口叠加（默认开启）

默认把 WebView2 的视觉树直接接到主窗口。启动前设置 `THREEDOG_WEBVIEW_DIRECT=0` 可切回截图合成。无需修改 HTML 或消息接口。这里由 Windows 叠加图层，引擎无法将网页当作任意 3D 材质采样。WebView2 内部渲染设置仍由 THREEDOG_WEBVIEW_GPU 控制。

窗口显示不再逐帧上传网页截图。一次变化开始时和静止约 80 ms 后按需预取透明度遮罩。若按下或滚动时遮罩过期，主窗口的鼠标事件按顺序暂存，游戏继续运行。超过 100 ms 仍未拿到目标帧时取消这批过期点击，临时改用截图合成。采集赶上网页变化或收到明确的点击区域后，宿主尝试恢复直接显示。两种显示方式的输入都交给游戏窗口。初始化未能挂接窗口时仍使用截图合成。无窗口、引擎截图和读取像素仍通过采集路径。仅采集交换链的外部录屏工具可能不含网页层。

在窗口前台用鼠标点普通按钮或空白提示后，键盘回到游戏。输入框等有键盘交互的控件保留焦点。运行 `node examples/webview-window-check.mjs` 检查慢遮罩、过期点击和隐藏窗口。设置 `THREEDOG_WEBVIEW_DIRECT=0` 可单测截图模式。后台测试不会强制抢回前台，输出 back 时仍需真人确认前台的键盘操作。

`native.webviewCaptureStats().direct` 表示窗口叠加是否启用。在设为 0 和清除该变量后分别运行 `node examples/webview-offscreen-check.mjs --windowed`，对比动画期间的采集次数和点击耗时。pageHz 是网页回调频率，不代表显示器实际呈现帧率。

启动时 UI 早于窗口创建的情况可追加 `--early-ui` 验证。统计中的 overlayReason 标记当前挂接状态，maskWaits 是排队次数，lastMaskWaitMs 是上一次等待遮罩到可分发的毫秒数。底层 webviewHitTest 查询最近完成的像素，过期时异步请求刷新。脚本需要确定性命中时先调用 webviewSyncCapture，正常 SDL 输入由引擎延后处理。

### DirectComposition 矩形点击区域

在固定矩形 HUD 的每个面板上添加 `data-threedog-hit`。直接合成时只拦截这些元素的可见布局矩形（含圆角空隙），其余区域穿透。隐藏请使用 hidden 或 display:none。适用于静态布局和 DOM 更新，不跟踪连续 CSS 位移动画或裁剪。最多 256 个区域，未标记或超限时沿用像素透明度判定。截图仍可显式同步。

第一人称界面只给可操作的按钮加标记。关闭菜单时隐藏并保留按钮节点，这样准星和只读文字会透传鼠标。删除全部标记会恢复像素判定。CSS 的 pointer-events 只影响网页内部，无法单独控制宿主派发。静态选单在首次可操作、选择或提示变化时发送更新，避免重复写入相同属性。开发会话用 `ui.status` 检查 direct、directBoxes、maskWaits 和 captures。
