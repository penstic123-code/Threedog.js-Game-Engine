<p align="center">
  <img src="docs/brand/threedog-square.png" alt="Threedog.js 三只小狗标志" width="132">
</p>

<h1 align="center">Threedog.js</h1>

<p align="center">
  <strong>为 AI 编程助手设计的 Three.js 游戏引擎</strong><br>
  用 JavaScript 和 Three.js 开发浏览器游戏和 Windows 原生游戏。
</p>

<p align="center">
  <a href="README.md">English</a> · 中文 · <a href="#快速开始">快速开始</a> · <a href="#设计思路">设计思路</a> · <a href="#为-ai-提供的工具">AI 工具</a> · <a href="#渲染后端与性能">渲染后端与性能</a> · <a href="docs/brand/trials/README.zh-CN.md">作品画廊</a>
</p>

Threedog.js 让 AI 用普通的 JavaScript 和 Three.js 做游戏。引擎负责时间、输入、资源和存档，也提供运行、检查和调试游戏的工具。项目可以从一个空场景开始，再按需要加入物理、寻路和世界管理等模块。

| [![环形行星下的巨型菌伞与峡谷](docs/brand/trials/ringworld.png)](docs/brand/trials/ringworld.png) | [![溪水绕过红顶蘑菇屋，远处可见雪峰](docs/brand/trials/forest.png)](docs/brand/trials/forest.png) |
|:---:|:---:|
| **星环下的菌海** | **奇幻森林** |

## 开发背景

AI 已经很擅长用 Three.js 做出漂亮的场景了。我们试着让它把这些场景做成完整的游戏，发现每开一个新项目，它都要从头写一遍相机控制、碰撞检测、存档和界面。等游戏做大了，更费工夫的是让这些系统配合起来。

比如，玩家在一个下雨的傍晚走进旅店，存了档。再读档时，人还在旅店里，窗外的天色和屋檐下的雨声也应该和离开时一样。要是游戏里还能种地，刚被雨水浇湿的田地也不能一读档就干了。

我们做 Threedog，就是想把这些共用的部分先做好。AI 可以按任务找到需要的功能，接到自己的代码里，再运行游戏检查结果。至于雨怎么画、庄稼怎么长，仍然由做游戏的人决定。

## 用 Threedog 做出来的场景

开发引擎的过程中，我们会把一段场景描述交给 AI，让它在新项目里独立完成作品。它可以查引擎文档和使用开发工具，场景怎么搭、材质怎么写、镜头放在哪里，都由它自己决定。我们把这样的测试称为创作盲测。

上面的《星环下的菌海》和《奇幻森林》都出自这组测试。同样是做一辆行驶中的车，两道题对画面的要求也可以很不一样。《末班车进站》要求从地砖的倒影里也能看出电车在移动，《逆光缆车》则要用有厚度的纸片做出山谷、车厢和乘客。

| [![电车驶过金色光束，车影映在站台地面](docs/brand/trials/tram.png)](docs/brand/trials/tram.png) | [![剪纸风格的红色缆车和雪山](docs/brand/trials/cable-car.png)](docs/brand/trials/cable-car.png) |
|:---:|:---:|
| **末班车进站** | **逆光缆车** |
| [![暖光照亮修理铺里的工具和机械](docs/brand/trials/workshop.png)](docs/brand/trials/workshop.png) | [![雨夜码头的起重机与水面倒影](docs/brand/trials/harbor-night.png)](docs/brand/trials/harbor-night.png) |
| **雨后修理铺** | **潮汐班次 · 雨夜** |

[更多盲测作品与原始截图](docs/brand/trials/README.zh-CN.md) · [Native 光照与渲染示例](docs/brand/native/GALLERY.zh-CN.md)

## 快速开始

### 浏览器游戏

[npm 上的 Threedog 4.0.0](https://www.npmjs.com/package/threedog/v/4.0.0) 配合 Three.js r188 使用。安装 Node.js 20.19 及以上的 20.x 版本，或 Node.js 22.12 及以上版本，然后新建项目。

```sh
mkdir my-game
cd my-game
npm init -y
npm install threedog@4.0.0 three@~0.188.0
npm install -D @threedog/tools@4.0.0
npx threedog init --web
npm install
npm run dev
```

打开终端显示的网址，点击开始。初始场景为空，想看到物体可以试试下方的旋转方块，或[添加可行走的角色](packages/engine/docs/recipes/01-start.md#7-about-twenty-lines)。模板已接好相机、灯光、开始画面、自动存档和设置菜单。玩法从 `main.js` 写起，灯光在 `picture/index.js` 中调整。在浏览器控制台运行 `engine.describe().renderer`，查看实际后端和是否回退到 WebGL2。第一次用命令行截图或运行浏览器测试前，执行 `npx playwright install chromium`。

### Windows 原生游戏 · Native 1.0.0

Native 让同样的 JavaScript 和 Three.js 代码通过 Direct3D 12 绘制到 Windows 窗口。第一次使用时，需要从源码构建原生插件。准备好 Node.js 22.x（22.17 起）、Visual Studio C++ 工具和 CMake，在仓库根目录打开 PowerShell，按[构建说明](packages/native/README.md)运行以下命令。

```powershell
git submodule update --init packages/native/thirdparty/nvrhi
npm.cmd --prefix packages/native run build
node packages/native/bin/threedog-native.mjs --init ../my-game
Set-Location ../my-game
npm.cmd run shot
npm.cmd start
```

`npm.cmd run shot` 会生成 `frame.png`，`npm.cmd start` 打开游戏窗口。新项目把输入和玩家状态放在 [main.mjs](packages/native/templates/main.mjs)，把经常修改的场景陈设放在 [stage.mjs](packages/native/templates/stage.mjs)。调整家具、灯光或材质时，可以在同一个预览窗口里重新加载场景，玩家还留在原来的位置。具体操作见 [Native 开发指南](NATIVE.zh-CN.md)。

## 设计思路

**Three.js 优先。** 早期的 Threedog 给雾、灯光和材质都设计了自己的接口。后来我们发现，AI 原本就会用 Three.js 做这些事。多包一层，它得重新学一套写法，碰到接口没有提供的效果，反而更难做。现在项目可以直接创建和修改 Three.js 对象，也可以用 TSL 写自己的着色器。

例如，在一个有灯光的场景里加一个旋转的方块，只要把下面的代码放进 Native 的 `runGame` 回调，或放到 Web 项目创建引擎之后。Web 项目可以从 `threedog` 一起导入 `THREE`。

```js
const marker = new THREE.Mesh(
  new THREE.BoxGeometry(1, 1, 1),
  new THREE.MeshStandardMaterial({ color: 0x4285db, roughness: 0.65 }),
)
marker.position.set(0, 0.5, 0)
engine.scene.add(marker)
engine.onFrame(dt => {
  marker.rotation.y += dt
})
```

**让游戏的行为可预见。** 上面的方块每画一帧就转动一点。角色移动、碰撞和技能冷却则可以放在 `engine.onFixed` 里，按固定的时间步长推进。这样，玩家调低阴影质量或换了一台帧率更高的电脑，游戏仍按同样的节奏运行。

**让不同系统共用一份游戏状态。** 回到旅店的例子，天气系统记录下雨的时间和强度。画面代码用它控制云层、雨滴和地面的湿润程度，声音系统用它调整雨声，农田系统用它计算土壤水分。把写实的雨幕改成像素雨，只需要改画面。

[Three.js 集成](packages/engine/docs/THREE.md) · [设计哲学](docs/philosophy.zh-CN.md) · [设计演进](docs/evolution.zh-CN.md)

## 为 AI 提供的工具

引擎里已经有的功能，AI 如果不知道叫什么，往往就会自己再写一次。所以 Threedog 允许按想做的事来查。命令行和 MCP 使用同一套查询，结果会给出相关接口、用法和启用条件。

拿经营游戏里常见的建筑搬迁来说，玩家想把一口井挪到另一块地上。用 Three.js 改模型坐标很容易，不过建造系统还得知道原来的格子空出来了，新位置也可能已经有了别的建筑。

在 Native 项目里，AI 可以用英文描述这个需求，再查看推荐操作的参数和依赖。

```powershell
node .threedog/run.mjs tools how "move a building on a grid"
node .threedog/run.mjs native --schema grid.move
npm.cmd run --silent schema -- services
```

这里查到的是 `grid.move`。游戏把已放置物件的 ID 和目标格子交给网格系统，移动成功后再更新模型。测试时可以先把井移到空地，再试着移进已有建筑的格子。第二次移动被拒绝后，井和它的占地都应该留在刚才的空地上。

Web 项目用 `npx threedog how "<task>"` 查询，`npx threedog how --browse` 浏览主题。4.0 的新项目会在 `AGENTS.md` 里提醒 AI，规划新系统前先查已有功能，再根据游戏需要选择实现方式。比如允许玩家以任意角度自由摆放家具的游戏，就可以自己写放置规则。

[Web 功能索引](packages/engine/docs/AI.md) · [按任务查示例](packages/engine/docs/recipes/) · [命令行](packages/engine/docs/COMMANDS.md) · [API](packages/engine/docs/API.md)

## 渲染后端与性能

Threedog 最早运行在浏览器里，使用 Three.js 的 WebGPURenderer，在支持的设备上用 WebGPU，也可以回退到 WebGL2。后来我们为 Windows 写了一个[原生后端](packages/native/src/NativeBackend.js)。游戏仍然用 Three.js 组织场景，底层通过 NVRHI 和 Direct3D 12 绘制，部分可见性判断和绘制提交工作交给 C++ 批量处理。

在一片森林里，同一种树可以用实例化减少绘制次数。玩家走远后，成片的树可以合并成更简单的远景。再远一些的地块则可以等玩家走近时才加载。引擎提供实例化、合批、LOD、HLOD 和分块加载，项目可以根据场景选择合适的组合。

另一类开销来自游戏本身的计算。例如，大量物体每一步都要根据速度更新位置。我们在一台 Ryzen 7 H 260、RTX 5060 Laptop GPU 的电脑上，用 Native 连续更新了 100 万个物体，共运行 300 步。

| 执行方式 | 平均每步耗时 |
|---|---:|
| JavaScript 循环 | 23.267 毫秒 |
| C++ 工作线程池 | 2.446 毫秒 |
| GPU 计算，最后一次性读回全部位置 | 1.015 毫秒 |

GPU 在相邻两步之间可以直接使用上一步的结果。如果玩法代码每一步都要读回所有位置，数据传输也会占用时间。选择执行方式时，数据接下来交给谁用，和计算量一样重要。

[测试源码](packages/native/examples/gpu-bench.mjs) · [绘制提交与数据更新实测](docs/brand/native/GALLERY.zh-CN.md#两组性能实测)

## Threedog 4.0.1 与 Native 1.0.0 源码

[4.0.1 源码更新](packages/engine/CHANGELOG.md)包括 WebGPU 资源清理、线程故障恢复和帧诊断。上面的 npm 快速开始仍使用 4.0.0。

随着玩法模块越来越多，我们把背包、任务、开放世界、拍照和预设等功能拆到了 `@threedog/kits`。4.0 开发版使用 Three.js r188，`threedog` 和 `threedog/core` 提供相同的核心与通用模块。已有项目升级时，可以按模块查找新的导入路径，详见[迁移指南](packages/engine/MIGRATING-4.0.md)。

Native 默认使用 DDGI 计算间接光，逐像素光追和路径追踪可以按需开启。点开下方的教室示例，可以对比同一机位开启和关闭光追时的室内光照。

## 更多实机画面与示例

| [![午后教室里的阳光和课桌](docs/brand/native/classroom.jpg)](docs/brand/native/GALLERY.zh-CN.md) | [![暮色中骑手经过城门](docs/brand/native/miniature.jpg)](docs/brand/native/GALLERY.zh-CN.md) |
|:---:|:---:|
| [午后教室 · 光照路径对比](docs/brand/native/GALLERY.zh-CN.md#午后教室) | [雾湾王冠 · 微缩景观](docs/brand/native/GALLERY.zh-CN.md) |

<details>
<summary>展开更多历史游戏测试与编辑器画面</summary>

| | |
|---|---|
| ![围墙院子里的第一人称视角，霰弹枪正朝一个行走的怪物开火，天空是粉色的](docs/brand/screens/shooter-yard.jpg) | ![黄昏时分，红蓝两辆车并排行驶在穿过黑色松林的公路上](docs/brand/screens/racing-dusk.jpg) |
| 第一人称射击 | 赛车 |
| ![一只狐狸在日落时平坦的纸片风景里跑过金币](docs/brand/screens/platformer-fox.jpg) | ![暗色网格上，发光的塔立在石路旁，敌人沿路行走](docs/brand/screens/tower-defense-lanterns.jpg) |
| 2D 横版 | 塔防 |
| ![夜晚的木构小镇街道，窗户和路灯亮着](docs/brand/screens/open-world-town-night.jpg) | ![环形行星下，巨大的蓝紫色水晶从明亮的海面升起](docs/brand/screens/crystal-sea.jpg) |
| 开放世界 | 风格化着色器 |
| ![棋盘格地板的烛光舞厅里飘着一个幽灵](docs/brand/screens/haunted-ballroom.jpg) | ![灰色地形旁的编辑器面板，选中了一个标记并显示它的字段](docs/brand/screens/editor-placing-props.jpg) |
| 恐怖 | 浏览器编辑器 |

</details>

源码示例 · [2D 横版](packages/engine/examples/side2d/) · [程序化小镇](packages/engine/examples/procedural-town/) · [TSL 着色器](packages/engine/examples/webgpu-tsl/) · [自定义画面](packages/engine/examples/plain-picture/) · [动作玩法](packages/engine/examples/action/) · [性能场景](packages/engine/examples/perf-island/)

## 参与开发

[维护者指引](AGENTS.md) · [引擎架构](docs/architecture.md) · [更新记录](packages/engine/CHANGELOG.md) · [常见问题](docs/faq.zh-CN.md)

欢迎提交可复现的问题、文档修正和代码改进。报告问题时请写明引擎和 Three.js 版本、渲染后端、最小复现步骤和预期结果。画面问题可以附上截图、机位与画质设置。

## 许可证

[MIT](LICENSE)。Native 依赖和下载的 SDK 按[各自的许可证](packages/native/THIRD_PARTY_NOTICES.md)使用。标志由 AI 生成。截图来源与使用范围见[素材说明](ASSETS.md)。
