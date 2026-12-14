[Threedog.js](README.zh-CN.md)　/　中文 · [English](NATIVE.md)　/　[构建与运行](#渲染第一张图) · [技术文档](packages/native/README.md)

# Threedog Native

Threedog Native 为 three.js 提供 Windows 原生渲染后端。你仍用 JavaScript 写游戏逻辑、用 three.js 搭场景、用 HTML 和 CSS 做界面。C++ 批量处理可见性、绘制提交和部分实体计算，GPU 通过 Direct3D 12 执行渲染与计算任务。

[JS、C++ 与 GPU 分工](#一个-threejs-场景怎样变成原生画面) · [three.js 兼容性](#threejs-兼容到哪一步) · [性能实测](#两组性能实测)

![泳池别墅的落地窗、木平台和水面倒影](docs/brand/native/villa.jpg)

**泳池别墅**　观察玻璃幕墙上的倒影和池底的波纹。机位为 `pool_exterior`，使用 [Lucent 场景查看器](packages/native/examples/lucent-view/main.js) 和外部别墅模型。

## 午后教室

![窗光照进教室，木桌上散放着书本，黑板上画着几何图形](docs/brand/native/classroom.jpg)

从最后一排看向黑板，左边的窗框把阳光分成几块。桌面反射的暖色在天花板上最明显。[教室源码](packages/native/scene/classroom.js) 用 three.js 几何体搭建了整个场景，无需额外模型。

| 关闭光追 · DLSS | 开启光追 · DLSS 光线重建 |
| --- | --- |
| ![关闭光追的教室](docs/brand/native/classroom-raster.jpg) | ![开启光追的教室](docs/brand/native/classroom.jpg) |

两张图使用同一机位、同一盏太阳光和高画质预设，均在 RTX 5060 Laptop GPU 上渲染 48 帧后输出 1600 × 900 图像。引擎分别自动测光，重建方式也随渲染路径切换。对比时可以看窗边课桌的投影和天花板的色调。

## 日光卧室

![窗格的影子落在床面上，书桌靠窗，旁边立着穿衣镜](docs/brand/native/bedroom.jpg)

[卧室示例](packages/native/scene/bedroom.js) 通过 GLTFLoader 载入室内模型。窗边的桌面、床单和背光墙面呈现出不同的明暗层次。复现需要用 `THREEDOG_BEDROOM` 指向外部文件 `nc_bedroom_day.glb`。卧室与别墅的模型均未随仓库分发。

## 微缩景观 · 雾湾王冠

![黄昏时分的微缩城镇，骑手经过城门，两侧有麦田、卫兵和篝火](docs/brand/native/miniature.jpg)

这张图来自《雾湾王冠》的开发版本。俯视镜头下，长阴影交代树木和城楼的高度，篝火标出路口。游戏项目独立于引擎仓库。

## 一个 three.js 场景怎样变成原生画面

[教室](packages/native/scene/classroom.js)里的课桌用普通的 `BoxGeometry`、`MeshStandardMaterial` 和 `Mesh` 搭建。移动桌子仍然写 `mesh.position.set(x, y, z)`。游戏逻辑和场景对象留在 Node.js，Native 接手渲染后端，并把适合批量执行的工作交给 C++ 或 GPU。

| 一帧中的工作 | 在哪里执行 | 具体做什么 |
| --- | --- | --- |
| 游戏与场景 | JavaScript | 游戏规则、相机、场景树和材质仍由 JS 控制。最外层渲染时，[gather.js](packages/native/src/scene/gather.js) 把矩阵、包围球和图层写进可复用的数组，嵌套的阴影等渲染过程共享这份数据。 |
| 可见性与顺序 | C++ → JS | 每个适用的渲染过程批量调用一次 [sceneCull](packages/native/addon/scene_cull.cpp)，做视锥剔除、计算深度并按 three.js 的规则预排序。JS 把结果交回 three.js 完成渲染列表。自定义排序、数组相机等情况仍走 three.js 的遍历逻辑。 |
| 重复绘制 | JS + C++ | [绘制记录](packages/native/src/scene/records.js) 缓存已生成的绘制命令。对象状态与材质布局符合条件时，[C++](packages/native/addon/scene_patch.cpp) 更新世界矩阵、法线矩阵等逐对象数据，再重放绘制。缓存失效时由 three.js 重新准备。这样省去重复的 CPU 工作，物体仍逐个绘制。 |
| 提交与显存 | JS → C++ | [命令流](packages/native/src/CommandStream.js) 把绘制、计算派发和 uniform 写入编码到同一块 `Uint32Array`。每次刷新只跨一次 JS/C++ 边界，[原生插件](packages/native/addon/commands.cpp) 通过 NVRHI 向 Direct3D 12 提交。[渲染图](packages/native/addon/graph_alias.cpp) 让生命周期不重叠且兼容的临时纹理复用显存。 |
| 光照与计算 | GPU | 顶点、像素和计算着色器在 GPU 上执行。画质预设、显卡和驱动决定能否使用 DXR 光追、DLSS 光线重建和帧生成。 |
| 窗口与界面 | C++ + WebView2 | SDL3 接收窗口与输入事件。HTML、CSS 和界面脚本在 WebView2 中运行，通过消息与游戏通信。默认由 DirectComposition 叠加界面，固定面板可用 `data-threedog-hit` 上报点击矩形，减少读取像素的次数。 |

### 哪些 JS 计算能转成 C++

例如，给一百万个实体按位置更新速度，再用速度更新位置。把这段逐实体函数注册到数据世界后，[编译器](packages/engine/core/data/compile.js) 解析函数语法，检查支持的运算，把组件字段读写和算术运算转换成一份中间表示。它可以生成 JS 循环，也可以生成 [C++ 内核](packages/native/src/data/nativeTarget.js)，由 MSVC 以 AVX2 选项编译成 DLL，按内容缓存，并交给[线程池](packages/native/src/data/addon/addon.cpp) 分批执行。有 GPU 上下文时，符合条件的系统还可以生成 TSL 计算任务。

[自动选择模式](packages/engine/core/data/world.js) 对小批量直接用 JS，对大批量测量可用路径，后台编译 C++。普通游戏回调、DOM 操作和任意 JS 对象方法不会自动变成 C++。若结果要交回 CPU，还要计入 GPU 读回成本。

## three.js 兼容到哪一步

[NativeRenderer](packages/native/src/NativeRenderer.js) 继承 three.js 的通用 `Renderer`，[NativeBackend](packages/native/src/NativeBackend.js) 实现其 `Backend` 接口。[Node 加载钩子](packages/native/src/three-src-hooks.mjs) 让 `three`、`three/webgpu` 和 `three/tsl` 使用同一套源码，避免节点和对象来自不同实例。[HLSLNodeBuilder](packages/native/src/HLSLNodeBuilder.js) 从 TSL 节点图直接生成 Shader Model 6.6 的 HLSL，再由 DXC 编译为 DXIL。原生路径不需要浏览器 WebGPU 设备。

| 已有项目中的代码 | 迁移时怎么处理 |
| --- | --- |
| 场景、相机、变换、几何体、标准材质、灯光 | 通常保留。先注册 Native 加载钩子，再导入 three.js。窗口、渲染器和帧循环接到 Native 宿主。 |
| TSL 节点材质、计算与后处理 | 已实现对应节点和纹理格式的部分可复用。使用 three.js 内部渲染接口，升级 three.js 后需要重新验证。 |
| 手写 GLSL、`wgslFn`、直接调用 WebGL/WebGPU 设备 | 需要逐项检查。原生后端不会把任意着色器源码自动翻译成 HLSL。优先把相关逻辑写成受支持的 TSL 节点。 |
| `document`、Canvas、浏览器输入和页面脚本 | 游戏主进程是 Node.js。把页面交给 WebView2，游戏输入接 Native 宿主，跨两边的状态用消息同步。 |

**兼容性快照 · three.js 0.187.0 · 2026-12-10**　[测试工具](packages/native/tools/scoreboard.mjs) 在 Chrome 和带 DOM 适配的 Native 宿主中运行官方 WebGPU 示例，按 640 × 360、5 帧设置比较截图。243 个示例中跳过 20 个（包括视频和 XR），其余 223 个里 **207 个通过（92.83%）**，11 个画面差异超限，5 个缺少实现，0 个崩溃。缺项涉及 4 个 `wgslFn` 示例和 1 个 ASTC 纹理示例。通过要求每个 RGB 通道的平均绝对误差不超过 1%，且任一通道误差超过 8/255 的像素占比不超过 1%。这个历史结果衡量示例画面，不能推算任意项目的 API 覆盖率或交互兼容性。

## 两组性能实测

2026-12-14 在 Ryzen 7 H 260、RTX 5060 Laptop GPU 上各运行一次。两项测量都在 Native 宿主内进行，不能据此推算浏览器和桌面游戏的帧率差距。

**[百万实体更新](packages/native/examples/gpu-bench.mjs)**　相同的位置和速度计算，运行 300 步。表中是平均每步耗时，计时从系统注册后开始，包含第一步。

| 执行路径 | 毫秒 / 步 | 相对 JS |
| --- | ---: | ---: |
| JS 循环 | 23.267 | 1.00× |
| C++ 线程池 | 2.446 | 9.51× |
| GPU 计算，末尾读取 4 字节确认完成 | 0.955 | 24.38× |
| GPU 计算，另含末尾一次完整位置同步 | 1.015 | 22.92× |

GPU 版本把数据留在显存里连续计算。每步都要读回位置的游戏需要单独测试。

**[约一万个物体的绘制](packages/native/examples/cppscene-bench.mjs)**　960 × 540，关闭光追，预热 60 帧后测 300 帧。只切换绘制记录。CPU 更新和渲染提交的中位耗时从 **100.77 降到 86.41 毫秒**（降低 14.3%），P95 从 132.81 降到 120.43 毫秒。计时排除了帧开始时的 GPU 等待。最后一帧复用了 1,309 条记录，另有 4,504 次走 three.js 原路径。收益取决于材质和节点能复用多少工作。

按下方步骤构建后，在 `packages/native` 运行。最后两行用于准备并重新测试官方示例。

```powershell
node examples/gpu-bench.mjs
node examples/cppscene-bench.mjs --no-rt --no-records
node examples/cppscene-bench.mjs --no-rt
npm run setup
npm run scoreboard -- --jobs 6
```

## 渲染第一张图

准备 Windows、Visual Studio 的 C++ 桌面开发工具、Windows SDK、CMake 和 Node.js 22。在 PowerShell 中运行以下命令。首次构建会下载依赖，详见[第三方许可](packages/native/THIRD_PARTY_NOTICES.md)。

```powershell
git clone https://github.com/penstic123-code/Threedog.js-Game-Engine.git
cd Threedog.js-Game-Engine
git submodule update --init packages/native/thirdparty/nvrhi
cd packages/native
npm run build
node bin/shot.mjs classroom out/classroom.png --quality high --frames 48
node bin/shot.mjs classroom out/raster.png --quality high --frames 48 --no-rt-quality
```

两张图保存在 `packages/native/out`。实际画质取决于显卡和驱动。交互窗口默认用 DirectComposition 叠加 WebView2 界面。更多内容见[构建、DLSS 帧生成与界面合成](packages/native/README.md)。
