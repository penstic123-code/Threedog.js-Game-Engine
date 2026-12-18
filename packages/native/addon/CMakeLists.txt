cmake_minimum_required(VERSION 3.20)
project(threedog_native C CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreadedDLL")   # the .node is a DLL: the same CRT as node.exe

# NVRHI: D3D12 backend only
set(FETCHCONTENT_QUIET OFF)
# 本机已有的依赖源码（tools/build.mjs 从本目录或别的工作树找到后用环境变量传来）：FetchContent 直接用，不联网克隆；没设就照常下载
foreach(_dep SDL3 DIRECTX_HEADERS RTXMU)
  if(DEFINED ENV{THREEDOG_DEP_${_dep}})
    set(FETCHCONTENT_SOURCE_DIR_${_dep} "$ENV{THREEDOG_DEP_${_dep}}" CACHE PATH "" FORCE)
  endif()
endforeach()
set(NVRHI_WITH_VULKAN OFF CACHE BOOL "" FORCE)
set(NVRHI_WITH_DX12 ON CACHE BOOL "" FORCE)
set(NVRHI_WITH_VALIDATION OFF CACHE BOOL "" FORCE)
set(NVRHI_INSTALL OFF CACHE BOOL "" FORCE)
# RTXMU gives NVRHI BLAS suballocation + compaction on D3D12 (NVRHI alone ignores AllowCompaction). Its CMake reads the Vulkan headers target even with Vulkan off, so hand it an empty one.
set(NVRHI_WITH_RTXMU ON CACHE BOOL "" FORCE)
add_library(rtxmu_no_vulkan_headers INTERFACE)
target_include_directories(rtxmu_no_vulkan_headers INTERFACE ${CMAKE_CURRENT_SOURCE_DIR})  # any existing dir: RTXMU only needs the property to be non-empty
set(nvrhi_vulkan_headers_target rtxmu_no_vulkan_headers)
add_subdirectory(${CMAKE_CURRENT_SOURCE_DIR}/../thirdparty/nvrhi nvrhi EXCLUDE_FROM_ALL)

# NVRHI d3d12-graphics.cpp omits PrimitiveType::LineStrip; d3d12-texture.cpp sets Texture3D UAV WSize = desc.depth instead of max(1, depth >> mip). Patch into build dir so the submodule stays clean.
set(_nvrhi_gfx_src "${CMAKE_CURRENT_SOURCE_DIR}/../thirdparty/nvrhi/src/d3d12/d3d12-graphics.cpp")
set(_nvrhi_gfx_patched "${CMAKE_BINARY_DIR}/nvrhi-patched/d3d12-graphics.cpp")
file(READ "${_nvrhi_gfx_src}" _nvrhi_gfx_content)
string(FIND "${_nvrhi_gfx_content}" "case PrimitiveType::LineStrip:" _has_linestrip)
if(_has_linestrip EQUAL -1)
  string(FIND "${_nvrhi_gfx_content}" "case PrimitiveType::LineList:" _has_linelist)
  if(_has_linelist EQUAL -1)
    message(FATAL_ERROR "NVRHI 补丁失败：d3d12-graphics.cpp 里找不到 case PrimitiveType::LineList:，补丁需要重写")
  endif()
  string(REPLACE "case PrimitiveType::LineList:" "case PrimitiveType::LineList:\n        case PrimitiveType::LineStrip:" _nvrhi_gfx_content "${_nvrhi_gfx_content}")
endif()
file(CONFIGURE OUTPUT "${_nvrhi_gfx_patched}" CONTENT "${_nvrhi_gfx_content}" @ONLY)
set(_nvrhi_tex_src "${CMAKE_CURRENT_SOURCE_DIR}/../thirdparty/nvrhi/src/d3d12/d3d12-texture.cpp")
set(_nvrhi_tex_patched "${CMAKE_BINARY_DIR}/nvrhi-patched/d3d12-texture.cpp")
file(READ "${_nvrhi_tex_src}" _nvrhi_tex_content)
string(FIND "${_nvrhi_tex_content}" "viewDesc.Texture3D.WSize = desc.depth;" _has_wsize)
if(_has_wsize EQUAL -1)
  string(FIND "${_nvrhi_tex_content}" "desc.depth >> subresources.baseMipLevel" _wsize_patched)
  if(_wsize_patched EQUAL -1)
    message(FATAL_ERROR "NVRHI 补丁失败：d3d12-texture.cpp 里找不到 Texture3D.WSize 那一行（NVRHI 升级后改了？），补丁需要重写")
  endif()
else()
  string(REPLACE "viewDesc.Texture3D.WSize = desc.depth;" "viewDesc.Texture3D.WSize = (std::max)(1u, desc.depth >> subresources.baseMipLevel);" _nvrhi_tex_content "${_nvrhi_tex_content}")
endif()
file(CONFIGURE OUTPUT "${_nvrhi_tex_patched}" CONTENT "${_nvrhi_tex_content}" @ONLY)
# NVRHI + RTXMU UAF fix: ~AccelStruct frees rtxmuId without purging m_Resources.asBuildsCompleted, and compactBottomLevelAccelStructs omits liveness refs.
set(_nvrhi_rt_src "${CMAKE_CURRENT_SOURCE_DIR}/../thirdparty/nvrhi/src/d3d12/d3d12-raytracing.cpp")
set(_nvrhi_rt_patched "${CMAKE_BINARY_DIR}/nvrhi-patched/d3d12-raytracing.cpp")
file(READ "${_nvrhi_rt_src}" _nvrhi_rt_content)
string(FIND "${_nvrhi_rt_content}" "g_rtxmuLiveMutex" _has_rtxmu_live)
if(_has_rtxmu_live EQUAL -1)
  foreach(_anchor
    "    AccelStruct::~AccelStruct()"
    "            m_Context.rtxMemUtil->RemoveAccelerationStructures(delAccel);"
    "            m_Instance->rtxmuBuildIds.push_back(as->rtxmuId);"
    "                m_Context.rtxMemUtil->PopulateCompactionCommandList(m_ActiveCommandList->commandList4.Get(), m_Resources.asBuildsCompleted);"
    "                m_Instance->rtxmuCompactionIds.insert(m_Instance->rtxmuCompactionIds.end(), m_Resources.asBuildsCompleted.begin(), m_Resources.asBuildsCompleted.end());"
  )
    string(FIND "${_nvrhi_rt_content}" "${_anchor}" _pos)
    if(_pos EQUAL -1)
      message(FATAL_ERROR "NVRHI patch failed: anchor not found in d3d12-raytracing.cpp: ${_anchor}")
    endif()
  endforeach()
  string(REPLACE
    "    AccelStruct::~AccelStruct()"
    "#ifdef NVRHI_WITH_RTXMU\n    static std::mutex g_rtxmuLiveMutex;\n    static std::unordered_map<rtxmu::DxAccelStructManager*, std::unordered_map<uint64_t, AccelStruct*>> g_rtxmuLive;\n#endif\n    AccelStruct::~AccelStruct()"
    _nvrhi_rt_content "${_nvrhi_rt_content}")
  string(REPLACE
    "            m_Context.rtxMemUtil->RemoveAccelerationStructures(delAccel);"
    "            { std::lock_guard<std::mutex> lk(g_rtxmuLiveMutex); auto mit = g_rtxmuLive.find(m_Context.rtxMemUtil.get()); if (mit != g_rtxmuLive.end()) { mit->second.erase(rtxmuId); if (mit->second.empty()) g_rtxmuLive.erase(mit); } }\n            m_Context.rtxMemUtil->RemoveAccelerationStructures(delAccel);"
    _nvrhi_rt_content "${_nvrhi_rt_content}")
  string(REPLACE
    "            m_Instance->rtxmuBuildIds.push_back(as->rtxmuId);"
    "            { std::lock_guard lockGuard(m_Resources.asListMutex); auto& c = m_Resources.asBuildsCompleted; c.erase(std::remove(c.begin(), c.end(), as->rtxmuId), c.end()); }\n            { std::lock_guard<std::mutex> lk(g_rtxmuLiveMutex); g_rtxmuLive[m_Context.rtxMemUtil.get()][as->rtxmuId] = as; }\n            m_Instance->rtxmuBuildIds.push_back(as->rtxmuId);"
    _nvrhi_rt_content "${_nvrhi_rt_content}")
  string(REPLACE
    "                m_Context.rtxMemUtil->PopulateCompactionCommandList(m_ActiveCommandList->commandList4.Get(), m_Resources.asBuildsCompleted);"
    "                std::vector<uint64_t> liveCompact;\n                { std::lock_guard<std::mutex> lk(g_rtxmuLiveMutex); auto mit = g_rtxmuLive.find(m_Context.rtxMemUtil.get()); if (mit != g_rtxmuLive.end()) { for (uint64_t cid : m_Resources.asBuildsCompleted) { auto ait = mit->second.find(cid); if (ait != mit->second.end() && (ait->second->desc.buildFlags & rt::AccelStructBuildFlags::AllowCompaction) != 0 && std::find(liveCompact.begin(), liveCompact.end(), cid) == liveCompact.end()) { liveCompact.push_back(cid); if (ait->second->desc.trackLiveness) m_Instance->referencedResources.push_back(ait->second); } } } }\n                if (!liveCompact.empty()) m_Context.rtxMemUtil->PopulateCompactionCommandList(m_ActiveCommandList->commandList4.Get(), liveCompact);"
    _nvrhi_rt_content "${_nvrhi_rt_content}")
  string(REPLACE
    "                m_Instance->rtxmuCompactionIds.insert(m_Instance->rtxmuCompactionIds.end(), m_Resources.asBuildsCompleted.begin(), m_Resources.asBuildsCompleted.end());"
    "                if (!liveCompact.empty()) m_Instance->rtxmuCompactionIds.insert(m_Instance->rtxmuCompactionIds.end(), liveCompact.begin(), liveCompact.end());"
    _nvrhi_rt_content "${_nvrhi_rt_content}")
endif()
file(CONFIGURE OUTPUT "${_nvrhi_rt_patched}" CONTENT "${_nvrhi_rt_content}" @ONLY)
# NVRHI has no RGB9E5 (DXGI_FORMAT_R9G9B9E5_SHAREDEXP: 4 B/texel shared-exponent HDR; sampleable and filterable, not renderable). Add it as the last Format of the public enum, the format-info table and the DXGI mapping table, patched into the build dir so every translation unit of nvrhi / nvrhi_d3d12 / the addon sees the same enum.
set(_nvrhi_root "${CMAKE_CURRENT_SOURCE_DIR}/../thirdparty/nvrhi")
set(_nvrhi_patch_dir "${CMAKE_BINARY_DIR}/nvrhi-patched")
function(_nvrhi_add_rgb9e5 src dst line_regex addition)
  file(READ "${src}" _c)
  string(FIND "${_c}" "R9G9B9E5_SHAREDEXP" _done)
  if(_done EQUAL -1)
    if(NOT _c MATCHES "${line_regex}")
      message(FATAL_ERROR "NVRHI patch failed: line not found in ${src}: ${line_regex}")
    endif()
    string(REGEX REPLACE "(${line_regex})" "\\1${addition}" _c "${_c}")
  endif()
  file(CONFIGURE OUTPUT "${dst}" CONTENT "${_c}" @ONLY)
endfunction()
# BC7_UNORM_SRGB is the last entry of all three; the new one goes right after it (before COUNT in the enum)
_nvrhi_add_rgb9e5("${_nvrhi_root}/include/nvrhi/nvrhi.h" "${_nvrhi_patch_dir}/include/nvrhi/nvrhi.h"
  "BC7_UNORM_SRGB,[^\n]*\n" "        R9G9B9E5_SHAREDEXP,\n")
_nvrhi_add_rgb9e5("${_nvrhi_root}/src/common/format-info.cpp" "${_nvrhi_patch_dir}/format-info.cpp"
  "\\{ Format::BC7_UNORM_SRGB,[^\n]*\n" "        { Format::R9G9B9E5_SHAREDEXP, \"R9G9B9E5_SHAREDEXP\", 4, 1, FormatKind::Float, true, true, true, false, false, false, false, false },\n")
_nvrhi_add_rgb9e5("${_nvrhi_root}/src/common/dxgi-format.cpp" "${_nvrhi_patch_dir}/dxgi-format.cpp"
  "\\{ Format::BC7_UNORM_SRGB,[^\n]*\n" "        { Format::R9G9B9E5_SHAREDEXP, DXGI_FORMAT_R9G9B9E5_SHAREDEXP, DXGI_FORMAT_R9G9B9E5_SHAREDEXP, DXGI_FORMAT_R9G9B9E5_SHAREDEXP },\n")
get_target_property(_nvrhi_common_srcs nvrhi SOURCES)
list(TRANSFORM _nvrhi_common_srcs REPLACE "src/common/format-info\\.cpp$" "${_nvrhi_patch_dir}/format-info.cpp")
list(TRANSFORM _nvrhi_common_srcs REPLACE "src/common/dxgi-format\\.cpp$" "${_nvrhi_patch_dir}/dxgi-format.cpp")
set_target_properties(nvrhi PROPERTIES SOURCES "${_nvrhi_common_srcs}")
target_include_directories(nvrhi BEFORE PUBLIC "${_nvrhi_patch_dir}/include")
# the patched copies sit outside src/common but include its private headers (dxgi-format.h) by relative name
target_include_directories(nvrhi PRIVATE "${_nvrhi_root}/src/common")
target_include_directories(nvrhi_d3d12 PRIVATE "${_nvrhi_root}/src/common")
target_include_directories(nvrhi_d3d12 BEFORE PRIVATE "${_nvrhi_patch_dir}/include")
get_target_property(_nvrhi_srcs nvrhi_d3d12 SOURCES)
list(TRANSFORM _nvrhi_srcs REPLACE "src/common/dxgi-format\\.cpp$" "${_nvrhi_patch_dir}/dxgi-format.cpp")
list(TRANSFORM _nvrhi_srcs REPLACE "src/d3d12/d3d12-graphics\\.cpp$" "${_nvrhi_gfx_patched}")
list(TRANSFORM _nvrhi_srcs REPLACE "src/d3d12/d3d12-texture\\.cpp$" "${_nvrhi_tex_patched}")
list(TRANSFORM _nvrhi_srcs REPLACE "src/d3d12/d3d12-raytracing\\.cpp$" "${_nvrhi_rt_patched}")
set_target_properties(nvrhi_d3d12 PROPERTIES SOURCES "${_nvrhi_srcs}")
target_include_directories(nvrhi_d3d12 PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/../thirdparty/nvrhi/src/d3d12")

# SDL3: static link, pinned release (video + events + gamepad; sound is node-web-audio-api, not here)
include(FetchContent)
set(SDL_STATIC ON CACHE BOOL "" FORCE)
set(SDL_SHARED OFF CACHE BOOL "" FORCE)
set(SDL_TESTS OFF CACHE BOOL "" FORCE)
set(SDL_TEST_LIBRARY OFF CACHE BOOL "" FORCE)
set(SDL_DISABLE_INSTALL ON CACHE BOOL "" FORCE)
set(SDL_AUDIO OFF CACHE BOOL "" FORCE)
set(SDL_CAMERA OFF CACHE BOOL "" FORCE)
set(SDL_RENDER OFF CACHE BOOL "" FORCE)
set(SDL_VULKAN OFF CACHE BOOL "" FORCE)
set(SDL_OPENGL OFF CACHE BOOL "" FORCE)
set(SDL_OPENGLES OFF CACHE BOOL "" FORCE)
FetchContent_Declare(
  SDL3
  GIT_REPOSITORY https://github.com/libsdl-org/SDL.git
  GIT_TAG release-3.2.30
  GIT_SHALLOW TRUE
)
FetchContent_MakeAvailable(SDL3)

# DXC headers: the Microsoft.Direct3D.DXC NuGet package, fetched by tools/fetch-dxc.mjs
set(DXC_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../build/dxc" CACHE PATH "unpacked Microsoft.Direct3D.DXC package")
# WebView2 SDK: the Microsoft.Web.WebView2 NuGet package, fetched by tools/fetch-webview2.mjs
set(WEBVIEW2_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../build/webview2" CACHE PATH "unpacked Microsoft.Web.WebView2 package")

# AMD FidelityFX SDK (MIT): pinned v1.1.4, fetch only ffx-api headers + prebuilt amd_fidelityfx_dx12.dll (avoids 500MB sample assets in full repo zip)
set(FFX_SDK_TAG "v1.1.4")
set(FFX_SDK_DIR "${CMAKE_BINARY_DIR}/_deps/ffx_sdk-${FFX_SDK_TAG}")
if(DEFINED ENV{THREEDOG_DEP_FFX})
  set(FFX_SDK_DIR "$ENV{THREEDOG_DEP_FFX}")   # 别的工作树已下载好的头文件 + dll，下面的 EXISTS 检查会跳过下载
endif()
set(FFX_RAW_BASE "https://raw.githubusercontent.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/${FFX_SDK_TAG}")
foreach(_ffx_rel
  "ffx-api/include/ffx_api/ffx_api.h"
  "ffx-api/include/ffx_api/ffx_api_types.h"
  "ffx-api/include/ffx_api/ffx_upscale.h"
  "ffx-api/include/ffx_api/dx12/ffx_api_dx12.h"
  "PrebuiltSignedDLL/amd_fidelityfx_dx12.dll"
)
  set(_ffx_dst "${FFX_SDK_DIR}/${_ffx_rel}")
  if(NOT EXISTS "${_ffx_dst}")
    message(STATUS "Downloading FidelityFX-SDK ${FFX_SDK_TAG}: ${_ffx_rel}")
    # 网络偶发失败：最多试 3 次，间隔 2 s；每次失败先删掉半截文件
    foreach(_ffx_try RANGE 1 3)
      file(DOWNLOAD "${FFX_RAW_BASE}/${_ffx_rel}" "${_ffx_dst}" STATUS _ffx_st SHOW_PROGRESS)
      list(GET _ffx_st 0 _ffx_code)
      if(_ffx_code EQUAL 0)
        break()
      endif()
      file(REMOVE "${_ffx_dst}")
      message(STATUS "Download of ${_ffx_rel} failed (try ${_ffx_try}/3): ${_ffx_st}")
      if(_ffx_try LESS 3)
        execute_process(COMMAND ${CMAKE_COMMAND} -E sleep 2)
      endif()
    endforeach()
    if(NOT _ffx_code EQUAL 0)
      message(FATAL_ERROR "Failed to download ${_ffx_rel}: ${_ffx_st}")
    endif()
  endif()
endforeach()

# NVIDIA Streamline SDK (proprietary DLSS runtime separated under thirdparty/nvidia/)
set(STREAMLINE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../thirdparty/nvidia/streamline")

execute_process(COMMAND node -p "require('node-addon-api').include" WORKING_DIRECTORY ${CMAKE_SOURCE_DIR}/.. OUTPUT_VARIABLE NODE_ADDON_API_DIR OUTPUT_STRIP_TRAILING_WHITESPACE)
string(REPLACE "\"" "" NODE_ADDON_API_DIR "${NODE_ADDON_API_DIR}")
file(TO_CMAKE_PATH "${NODE_ADDON_API_DIR}" NODE_ADDON_API_DIR)

add_library(threedog_native SHARED addon.cpp d3d12_ext.cpp device.cpp resources.cpp shader.cpp pipeline.cpp commands.cpp framestats.cpp graph.cpp graph_alias.cpp graph_cull.cpp compute.cpp accel.cpp scene_cull.cpp scene_patch.cpp window.cpp swapchain.cpp input.cpp webview.cpp upscale_fsr3.cpp upscale_dlss.cpp framegen.cpp ${CMAKE_JS_SRC})
set_target_properties(threedog_native PROPERTIES PREFIX "" SUFFIX ".node")
target_compile_definitions(threedog_native PRIVATE NAPI_VERSION=8 NAPI_CPP_EXCEPTIONS NODE_ADDON_API_CPP_EXCEPTIONS_ALL NOMINMAX)
target_include_directories(threedog_native PRIVATE ${CMAKE_JS_INC} ${NODE_ADDON_API_DIR} ${DXC_DIR}/build/native/include ${WEBVIEW2_DIR}/build/native/include ${FFX_SDK_DIR}/ffx-api/include ${STREAMLINE_DIR}/include)
target_link_libraries(threedog_native PRIVATE nvrhi nvrhi_d3d12 SDL3::SDL3-static d3d12 dxgi dcomp windowscodecs shlwapi shell32 ole32 bcrypt dbghelp delayimp ${WEBVIEW2_DIR}/build/native/x64/WebView2Loader.dll.lib ${CMAKE_JS_LIB})

# Runtime DLLs loaded dynamically from next to the .node
add_custom_command(TARGET threedog_native POST_BUILD
  COMMAND ${CMAKE_COMMAND} -E copy_if_different
    ${DXC_DIR}/build/native/bin/x64/dxcompiler.dll
    ${DXC_DIR}/build/native/bin/x64/dxil.dll
    ${WEBVIEW2_DIR}/build/native/x64/WebView2Loader.dll
    ${FFX_SDK_DIR}/PrebuiltSignedDLL/amd_fidelityfx_dx12.dll
    ${STREAMLINE_DIR}/bin/x64/sl.interposer.dll
    ${STREAMLINE_DIR}/bin/x64/sl.common.dll
    ${STREAMLINE_DIR}/bin/x64/sl.dlss.dll
    ${STREAMLINE_DIR}/bin/x64/nvngx_dlss.dll
    ${STREAMLINE_DIR}/bin/x64/sl.dlss_d.dll
    ${STREAMLINE_DIR}/bin/x64/nvngx_dlssd.dll
    ${STREAMLINE_DIR}/bin/x64/sl.dlss_g.dll
    ${STREAMLINE_DIR}/bin/x64/nvngx_dlssg.dll
    ${STREAMLINE_DIR}/bin/x64/sl.reflex.dll
    ${STREAMLINE_DIR}/bin/x64/sl.pcl.dll
    $<TARGET_FILE_DIR:threedog_native>)
