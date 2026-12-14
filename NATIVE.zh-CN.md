[Threedog.js](README.zh-CN.md)　/　中文 · [English](NATIVE.md)　/　[构建与运行](#渲染第一张图) · [技术文档](packages/native/README.md)

# Threedog Native

用 JavaScript 和 three.js 编写场景，在 Windows 上通过 Node.js 和 Direct3D 12 运行。可以打开游戏窗口，也可以从命令行渲染固定机位，逐张检查光照与材质。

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
