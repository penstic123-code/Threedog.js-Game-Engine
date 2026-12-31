[Threedog.js](README.zh-CN.md) · [English](NATIVE.md)

# Windows Native

> 当前工作区的 Native 游戏由 C++ 自动绘制，无需配置 sceneContract。内置线性 HDR、PBR、级联阴影、GTAO、硬件 DDGI、同场景平面反射、曝光和 FXAA。任意 TSL、用户后处理节点、逐像素光追与升频仍未迁入。请先读[正式入口与限制](packages/native/docs/guides/07-performance.md)。

首次使用先[构建插件](packages/native/README.md)。在仓库根目录用 PowerShell 运行

```powershell
node packages/native/bin/threedog-native.mjs --init ../my-game
Set-Location ../my-game
npm.cmd run shot
npm.cmd start
```

打开 frame.png，先看游戏目录里的 `AGENTS.md` 和 [main.mjs](packages/native/templates/main.mjs)。接手已有项目用 `npm.cmd run handoff -- --brief`。有工具包时用 `node .threedog/run.mjs tools how "save game"` 按英文任务查当前版本。用 `npm.cmd run --silent schema -- services` 核对启用条件，可换成具体主题。通用配方只作参考。

日常开发先看 `npm.cmd run --silent schema -- verify`，复用匹配会话，只测改动涉及的规则、短操作或必要画面。AI 不自动跑完整游戏。手感、引导、美术听感、难度节奏、乐趣和自然通关留给用户，分开报告实测与待真人验收。

[接手指南](packages/native/HANDOFF.md) · [作品与历史实测](docs/brand/native/GALLERY.zh-CN.md)
