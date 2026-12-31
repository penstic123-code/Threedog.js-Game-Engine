[Threedog.js](README.md) · [中文](NATIVE.zh-CN.md)

# Native for Windows

> In this working tree, Native games use C++ raster frames automatically. The frame includes HDR, PBR, cascades, GTAO, RayQuery DDGI, same-scene planar reflection, exposure and FXAA. Custom TSL, programmable post, per-pixel rays and upscaling remain unavailable. See [current game features](packages/native/docs/guides/07-performance.md) before using older quality options.

[Build the plugin](packages/native/README.md) once. From the repository root in PowerShell, run

```powershell
node packages/native/bin/threedog-native.mjs --init ../my-game
Set-Location ../my-game
npm.cmd run shot
npm.cmd start
```

Open frame.png and edit the generated [main.mjs](packages/native/templates/main.mjs). Follow the project's AGENTS.md. Prefer JS, Three.js and official addons. Check `npm.cmd run --silent schema -- services` for automatic behavior and optional services. Substitute one topic as needed. For an existing project run `npm.cmd run handoff -- --brief`.

For routine development use `npm.cmd run --silent schema -- verify`. Reuse a matching session for short checks. Leave controls, first impressions, art, sound, pacing, difficulty, fun and natural completion to the user. Keep human feedback separate from automated results.

[Handoff](packages/native/HANDOFF.md) · [Gallery and historical measurements](docs/brand/native/GALLERY.md)
