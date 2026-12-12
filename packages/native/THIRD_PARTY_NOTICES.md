# Third-party notices: `packages/native` (threedog-native 0.1.0)

The engine's own code here is MIT, like the rest of the repository ([LICENSE](../../LICENSE)). This page lists every third-party component `packages/native` contains, links to, or downloads when it is built, with its licence. Nothing here is legal advice.

There are three places a component can be:

1. **In this repository** (source you get with `git clone`).
2. **Downloaded by the build** (`npm run build` / `npm run setup` in `packages/native`): not in git, fetched from the publisher at a pinned version.
3. **In a packed game** (`node tools/pack.mjs <main.js> --out <dir>`): the pack writes `licenses/<component>/<file>` and `THIRD-PARTY-LICENSES.txt` next to the game, from the files it actually copies, and stops when a licence text is missing. `node tools/pack.mjs <main.js> --out <dir> --check-licenses` only does that check (19 components for `examples/cube-game` on 2026-12-12).

## 1. In this repository

| Component | Where | Licence |
|---|---|---|
| bc7enc / rgbcx (Richard Geldreich) | `thirdparty/bc7enc/` | MIT or public domain, your choice ([`thirdparty/bc7enc/LICENSE`](thirdparty/bc7enc/LICENSE)); attribution requested, not required |
| NVRHI (NVIDIA) | `thirdparty/nvrhi`, a git submodule pinned to commit `648f745142a9` of https://github.com/NVIDIA-RTX/NVRHI: only the pointer is in this repository. Get it with `git submodule update --init packages/native/thirdparty/nvrhi` | MIT, plus its own `ThirdPartyLicenses.txt` |
| Upstream licence texts | `thirdparty/licenses/<name>-<version>/LICENSE`: verbatim copies of the licences of components that are downloaded or linked (below), at exactly the version the build uses, so the pack can ship them | each its own |
| EULA template | `thirdparty/licenses/EULA-NVIDIA-terms-template.txt`: our template for the terms a game's EULA must carry when it ships the DLSS runtimes | MIT (ours) |
| `thirdparty/nvidia/` | only its `README.md`. The NVIDIA SDK files themselves are git-ignored and never committed | |

## 2. Downloaded by the build

| Component | Version | From | Licence | Ends up in a packed game |
|---|---|---|---|---|
| NVRHI | submodule commit `648f745142a9` | github.com/NVIDIA-RTX/NVRHI | MIT | statically linked in `threedog_native.node` |
| Microsoft DirectX-Headers | v1.717.0-preview | github.com/microsoft/DirectX-Headers (NVRHI's CMake fetches it) | MIT | statically linked |
| NVIDIA RTXMU | v1.4 | github.com/NVIDIA-RTX/RTXMU (NVRHI's CMake, `NVRHI_WITH_RTXMU`) | MIT | statically linked |
| SDL3 | release-3.2.30 | github.com/libsdl-org/SDL (CMake FetchContent) | zlib | statically linked |
| AMD FidelityFX SDK (FSR 3): four `ffx-api` headers and the signed prebuilt `amd_fidelityfx_dx12.dll` | v1.1.4 | raw.githubusercontent.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK | MIT | `amd_fidelityfx_dx12.dll` |
| Microsoft DirectX Shader Compiler (NuGet `Microsoft.Direct3D.DXC`) | 1.9.2609.5 | nuget.org | Microsoft licence terms for the binaries; LLVM: Apache-2.0 with LLVM exceptions | `dxcompiler.dll`, `dxil.dll` |
| Microsoft WebView2 SDK (NuGet `Microsoft.Web.WebView2`) | 1.0.2903.40 | nuget.org | Microsoft WebView2 SDK licence (the loader is redistributable) | `WebView2Loader.dll` (the player needs the Evergreen WebView2 Runtime, part of Windows 11) |
| NVIDIA Streamline SDK | v2.14.16 | github.com/NVIDIAGameWorks/Streamline releases | framework: MIT; Reflex: NVIDIA Reflex licence | `sl.interposer.dll`, `sl.common.dll`, `sl.dlss.dll`, `sl.dlss_g.dll`, `sl.pcl.dll`, `sl.reflex.dll` (not `sl.nvperf`) |
| NVIDIA DLSS and DLSS Frame Generation runtimes (`nvngx_dlss.dll`, `nvngx_dlssg.dll`) | as shipped in the Streamline SDK above | the same Streamline release | **NVIDIA RTX SDKs LICENSE (v. March 14, 2024) with its RTX supplement: proprietary, closed source** | yes, see "Shipping a game with DLSS" |
| three.js examples | the `three` version of the repository | github.com/mrdoob/three.js | code MIT; models and textures under their own licences | no: only `npm run setup` with `--examples`, for the developer scoreboard, never committed or packed |

These binaries come from their publishers under the publishers' licences. This repository does not redistribute them, and the MIT licence of this repository does not cover them.

## 3. npm dependencies of `packages/native`

| Package | Licence | Notes |
|---|---|---|
| three | MIT | packed with a game |
| meshoptimizer, ktx-parse, mikktspace | MIT | asset baking |
| node-web-audio-api 2.3.0 | BSD-3-Clause (the binding) | its prebuilt `.node` links a Rust dependency tree: MIT, Apache-2.0, MPL-2.0 (symphonia, source https://github.com/pdeljanov/Symphonia), BSD-3-Clause, ISC, CC0-1.0, Unicode-3.0; the list is [`thirdparty/licenses/node-web-audio-api-2.3.0/LICENSE`](thirdparty/licenses/node-web-audio-api-2.3.0/LICENSE), generated as `tools/audio-licenses/README.md` says. It also embeds the Ircam LISTEN HRTF data, which comes with no licence text (used only when a game sets `panningModel = 'HRTF'`) |
| sharp | Apache-2.0 (bundles libvips, LGPL-3.0, as a dynamic library) | texture processing on the developer's machine; not packed |
| cmake-js, node-addon-api, postject, ktx2-encoder (its Basis Universal wasm: Apache-2.0) | MIT | build and tooling only |
| Node.js (`node.exe`, copied as the packed game's launcher) | MIT plus the licences of what Node bundles (V8, OpenSSL, ICU, ...) | [`thirdparty/licenses/node-v22.17.1/LICENSE`](thirdparty/licenses/node-v22.17.1/LICENSE); the pack needs the file for the exact Node version it runs on |

## Shipping a game with DLSS

A packed game that contains `nvngx_dlss.dll` / `nvngx_dlssg.dll` redistributes NVIDIA's runtimes under the NVIDIA RTX SDKs licence, not under MIT. Before releasing such a game:

- Give the players an EULA that carries NVIDIA's terms (template: [`thirdparty/licenses/EULA-NVIDIA-terms-template.txt`](thirdparty/licenses/EULA-NVIDIA-terms-template.txt); have it checked by someone qualified).
- Notify NVIDIA before a commercial release (https://developer.nvidia.com/sw-notification) and credit NVIDIA as the licence asks.
- `addon/upscale_dlss.cpp` passes Streamline's sample application ID (`231313132`). A released game should use the application ID NVIDIA assigns to it.
