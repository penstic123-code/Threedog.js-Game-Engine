# NVIDIA Streamline / DLSS SDK (`thirdparty/nvidia/`)

This directory contains proprietary NVIDIA binaries and headers (Streamline SDK + DLSS / DLSS-G runtimes `nvngx_dlss.dll`, `nvngx_dlssg.dll`), kept strictly separate from the MIT-licensed engine code.

- **Streamline framework**: MIT License (`streamline/license.txt`).
- **DLSS / DLSS-G runtimes (`nvngx_dlss.dll`, `nvngx_dlssg.dll`)**: NVIDIA RTX SDK License (`streamline/bin/x64/nvngx_dlss.license.txt`), which carries redistribution terms.
- **Public release**: Do NOT publish this directory under MIT; before any public repository release, separate `thirdparty/nvidia/` and distribute NVIDIA binaries strictly under the NVIDIA RTX SDK license terms.

## Getting the files (not committed)

`streamline/` is git-ignored (`nvngx_dlss.dll` alone is 59 MB). Run the pinned fetch script to download Streamline SDK **v2.14.16** from NVIDIA's official GitHub release and extract `include/`, `lib/x64/`, and `bin/x64/` (`sl.interposer.dll`, `sl.common.dll`, `sl.dlss.dll`, `nvngx_dlss.dll`, `sl.dlss_g.dll`, `nvngx_dlssg.dll`, `sl.reflex.dll`, `sl.pcl.dll`):

```sh
# Optional: set HTTPS_PROXY if behind a proxy
node packages/native/tools/fetch-nvidia.mjs
```

`npm run build` / `npm run setup` run this automatically and skips downloading when the local version and DLLs already match `v2.14.16`.
