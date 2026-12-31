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

# Match NVRHI's default-buffer creation in RTXMU v1.4. D3D12 ignores an
# initial UAV state on these buffers and promotes COMMON on the first use.
# Stage the one translation unit. Never edit the shared FetchContent tree,
# the acceleration-structure state or the upload/readback heap contracts.
if(TARGET rtxmu)
  get_target_property(_rtxmu_root rtxmu SOURCE_DIR)
  get_target_property(_rtxmu_sources rtxmu SOURCES)
  set(_rtxmu_unit "src/D3D12Suballocator.cpp")
  set(_rtxmu_staged "${CMAKE_BINARY_DIR}/rtxmu-patched/D3D12Suballocator.cpp")
  set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${_rtxmu_root}/${_rtxmu_unit}")
  file(READ "${_rtxmu_root}/${_rtxmu_unit}" _rtxmu_original)
  string(REPLACE "device->CreateCommittedResource(&heapProperties,"
    "if (heapType == D3D12_HEAP_TYPE_DEFAULT && state == D3D12_RESOURCE_STATE_UNORDERED_ACCESS) state = D3D12_RESOURCE_STATE_COMMON;\n        device->CreateCommittedResource(&heapProperties,"
    _rtxmu_patched "${_rtxmu_original}")
  if(_rtxmu_patched STREQUAL _rtxmu_original OR NOT _rtxmu_unit IN_LIST _rtxmu_sources)
    message(FATAL_ERROR "RTXMU D3D12 buffer allocation changed. Review its initial state before updating the dependency.")
  endif()
  file(CONFIGURE OUTPUT "${_rtxmu_staged}" CONTENT "${_rtxmu_patched}" @ONLY)
  list(REMOVE_ITEM _rtxmu_sources "${_rtxmu_unit}")
  set_property(TARGET rtxmu PROPERTY SOURCES ${_rtxmu_sources} "${_rtxmu_staged}")
endif()

# Patch NVRHI into the build directory so thirdparty/nvrhi stays clean.
# Because d3d12-backend.h layout changes (strong rootsigCache + rootsigCacheMutex for thread-safe async PSO),
# stage ALL 16 src/d3d12/* files into ${CMAKE_BINARY_DIR}/nvrhi-patched/d3d12/ so every nvrhi_d3d12 TU shares one ODR layout.
set(_nvrhi_root "${CMAKE_CURRENT_SOURCE_DIR}/../thirdparty/nvrhi")
set(_nvrhi_patch_dir "${CMAKE_BINARY_DIR}/nvrhi-patched")
set(_nvrhi_d3d12_patch_dir "${_nvrhi_patch_dir}/d3d12")
file(MAKE_DIRECTORY "${_nvrhi_d3d12_patch_dir}")

function(_nvrhi_log_sha256 filepath)
  file(SHA256 "${filepath}" _h)
  get_filename_component(_bn "${filepath}" NAME)
  message(STATUS "NVRHI patch input ${_bn} SHA256=${_h}")
endfunction()

# Copy unmodified src/d3d12 translation units into the staged d3d12 patch dir so #include "d3d12-backend.h" resolves uniformly.
foreach(_d3d12_copy
  d3d12-buffer.cpp
  d3d12-commandlist.cpp
  d3d12-constants.cpp
  d3d12-descriptor-heap.cpp
  d3d12-device.cpp
  d3d12-meshlets.cpp
  d3d12-queries.cpp
  d3d12-shader.cpp
  d3d12-state-tracking.cpp
  d3d12-upload.cpp
)
  configure_file("${_nvrhi_root}/src/d3d12/${_d3d12_copy}" "${_nvrhi_d3d12_patch_dir}/${_d3d12_copy}" COPYONLY)
endforeach()

# 1. d3d12-backend.h: strong DeviceResources::rootsigCache + rootsigCacheMutex (ADR-004 P0-1)
set(_nvrhi_hdr_src "${_nvrhi_root}/src/d3d12/d3d12-backend.h")
set(_nvrhi_hdr_patched "${_nvrhi_d3d12_patch_dir}/d3d12-backend.h")
_nvrhi_log_sha256("${_nvrhi_hdr_src}")
file(READ "${_nvrhi_hdr_src}" _nvrhi_hdr_content)
string(FIND "${_nvrhi_hdr_content}" "rootsigCacheMutex" _has_rs_mutex)
if(_has_rs_mutex EQUAL -1)
  set(_rs_hdr_anchor "std::unordered_map<size_t, RootSignature*> rootsigCache;")
  string(FIND "${_nvrhi_hdr_content}" "${_rs_hdr_anchor}" _pos_rs_hdr)
  if(_pos_rs_hdr EQUAL -1)
    message(FATAL_ERROR "NVRHI patch failed: rootsigCache anchor not found in d3d12-backend.h")
  endif()
  string(REPLACE "${_rs_hdr_anchor}" "std::mutex rootsigCacheMutex;\n        std::unordered_map<size_t, RefCountPtr<RootSignature>> rootsigCache;" _nvrhi_hdr_content "${_nvrhi_hdr_content}")
endif()
file(CONFIGURE OUTPUT "${_nvrhi_hdr_patched}" CONTENT "${_nvrhi_hdr_content}" @ONLY)

# 2. d3d12-resource-bindings.cpp: lock rootsigCacheMutex in getRootSignature, null-check buildRootSignature, remove erase from ~RootSignature
set(_nvrhi_rb_src "${_nvrhi_root}/src/d3d12/d3d12-resource-bindings.cpp")
set(_nvrhi_rb_patched "${_nvrhi_d3d12_patch_dir}/d3d12-resource-bindings.cpp")
_nvrhi_log_sha256("${_nvrhi_rb_src}")
file(READ "${_nvrhi_rb_src}" _nvrhi_rb_content)
string(FIND "${_nvrhi_rb_content}" "rootsigCacheMutex" _has_rb_mutex)
if(_has_rb_mutex EQUAL -1)
  set(_rb_get_anchor "        // Get a cached RS and AddRef it (if it exists)\n        RefCountPtr<RootSignature> rootsig = m_Resources.rootsigCache[hash];\n\n        if (!rootsig)\n        {\n            // Does not exist - build a new one, take ownership\n            rootsig = checked_cast<RootSignature*>(buildRootSignature(pipelineLayouts, allowInputLayout, false).Get());\n            rootsig->hash = hash;\n\n            m_Resources.rootsigCache[hash] = rootsig;\n        }")
  set(_rb_dtor_anchor "    RootSignature::~RootSignature()\n    {\n        // Remove the root signature from the cache\n        const auto it = m_Resources.rootsigCache.find(hash);\n        if (it != m_Resources.rootsigCache.end())\n            m_Resources.rootsigCache.erase(it);\n    }")
  string(REPLACE "\r\n" "\n" _nvrhi_rb_norm "${_nvrhi_rb_content}")
  string(FIND "${_nvrhi_rb_norm}" "${_rb_get_anchor}" _pos_rb_get)
  string(FIND "${_nvrhi_rb_norm}" "${_rb_dtor_anchor}" _pos_rb_dtor)
  if(_pos_rb_get EQUAL -1 OR _pos_rb_dtor EQUAL -1)
    message(FATAL_ERROR "NVRHI patch failed: RootSignature anchors not found in d3d12-resource-bindings.cpp")
  endif()
  string(REPLACE "${_rb_get_anchor}"
    "        std::lock_guard<std::mutex> lock(m_Resources.rootsigCacheMutex);\n        auto it = m_Resources.rootsigCache.find(hash);\n        RefCountPtr<RootSignature> rootsig = (it != m_Resources.rootsigCache.end()) ? it->second : nullptr;\n\n        if (!rootsig)\n        {\n            // Does not exist - build a new one, keep a strong reference in DeviceResources\n            rootsig = checked_cast<RootSignature*>(buildRootSignature(pipelineLayouts, allowInputLayout, false).Get());\n            if (!rootsig)\n                return nullptr;\n            rootsig->hash = hash;\n\n            m_Resources.rootsigCache[hash] = rootsig;\n        }"
    _nvrhi_rb_norm "${_nvrhi_rb_norm}")
  string(REPLACE "${_rb_dtor_anchor}"
    "    RootSignature::~RootSignature()\n    {\n        // Cached root signatures are strongly owned by DeviceResources::rootsigCache until device teardown.\n    }"
    _nvrhi_rb_norm "${_nvrhi_rb_norm}")
  set(_rb_inc_anchor "#include \"d3d12-backend.h\"")
  string(REPLACE "${_rb_inc_anchor}"
    "#include \"d3d12-backend.h\"\nextern \"C\" void threedogTagRootSignature(ID3D12RootSignature* rs, const void* blob, size_t size);"
    _nvrhi_rb_norm "${_nvrhi_rb_norm}")
  set(_rb_tag_anchor "        return RootSignatureHandle::Create(rootsig);\n    }\n\n    RefCountPtr<RootSignature> Device::getRootSignature")
  string(FIND "${_nvrhi_rb_norm}" "${_rb_tag_anchor}" _pos_rb_tag)
  if(_pos_rb_tag EQUAL -1)
    message(FATAL_ERROR "NVRHI patch failed: CreateRootSignature return anchor not found in d3d12-resource-bindings.cpp")
  endif()
  string(REPLACE "${_rb_tag_anchor}"
    "        threedogTagRootSignature(rootsig->handle.Get(), rsBlob->GetBufferPointer(), rsBlob->GetBufferSize());\n        return RootSignatureHandle::Create(rootsig);\n    }\n\n    RefCountPtr<RootSignature> Device::getRootSignature"
    _nvrhi_rb_norm "${_nvrhi_rb_norm}")
  set(_nvrhi_rb_content "${_nvrhi_rb_norm}")
endif()
file(CONFIGURE OUTPUT "${_nvrhi_rb_patched}" CONTENT "${_nvrhi_rb_content}" @ONLY)

# 3. d3d12-graphics.cpp: add PrimitiveType::LineStrip and hook disk PSO cache
set(_nvrhi_gfx_src "${_nvrhi_root}/src/d3d12/d3d12-graphics.cpp")
set(_nvrhi_gfx_patched "${_nvrhi_d3d12_patch_dir}/d3d12-graphics.cpp")
_nvrhi_log_sha256("${_nvrhi_gfx_src}")
file(READ "${_nvrhi_gfx_src}" _nvrhi_gfx_content)
string(FIND "${_nvrhi_gfx_content}" "case PrimitiveType::LineStrip:" _has_linestrip)
if(_has_linestrip EQUAL -1)
  string(FIND "${_nvrhi_gfx_content}" "case PrimitiveType::LineList:" _has_linelist)
  if(_has_linelist EQUAL -1)
    message(FATAL_ERROR "NVRHI patch failed: case PrimitiveType::LineList: not found in d3d12-graphics.cpp")
  endif()
  string(REPLACE "case PrimitiveType::LineList:" "case PrimitiveType::LineList:\n        case PrimitiveType::LineStrip:" _nvrhi_gfx_content "${_nvrhi_gfx_content}")
endif()
string(FIND "${_nvrhi_gfx_content}" "threedogCreateGraphicsPSO" _has_pso_gfx)
if(_has_pso_gfx EQUAL -1)
  set(_gfx_pso_anchor "const HRESULT hr = m_Context.device->CreateGraphicsPipelineState(&desc, IID_PPV_ARGS(&pipelineState));")
  string(FIND "${_nvrhi_gfx_content}" "${_gfx_pso_anchor}" _pos_pso_gfx)
  if(_pos_pso_gfx EQUAL -1)
    message(FATAL_ERROR "NVRHI patch failed: CreateGraphicsPipelineState anchor not found in d3d12-graphics.cpp")
  endif()
  string(REPLACE "#include <sstream>" "#include <sstream>\n\nextern \"C\" HRESULT threedogCreateGraphicsPSO(ID3D12Device*, D3D12_GRAPHICS_PIPELINE_STATE_DESC*, ID3D12PipelineState**);" _nvrhi_gfx_content "${_nvrhi_gfx_content}")
  string(REPLACE "${_gfx_pso_anchor}" "const HRESULT hr = threedogCreateGraphicsPSO(m_Context.device, &desc, &pipelineState);" _nvrhi_gfx_content "${_nvrhi_gfx_content}")
endif()
file(CONFIGURE OUTPUT "${_nvrhi_gfx_patched}" CONTENT "${_nvrhi_gfx_content}" @ONLY)

# 4. d3d12-compute.cpp: hook disk PSO cache
set(_nvrhi_cs_src "${_nvrhi_root}/src/d3d12/d3d12-compute.cpp")
set(_nvrhi_cs_patched "${_nvrhi_d3d12_patch_dir}/d3d12-compute.cpp")
_nvrhi_log_sha256("${_nvrhi_cs_src}")
file(READ "${_nvrhi_cs_src}" _nvrhi_cs_content)
string(FIND "${_nvrhi_cs_content}" "threedogCreateComputePSO" _has_pso_cs)
if(_has_pso_cs EQUAL -1)
  set(_cs_pso_anchor "const HRESULT hr = m_Context.device->CreateComputePipelineState(&desc, IID_PPV_ARGS(&pipelineState));")
  string(FIND "${_nvrhi_cs_content}" "${_cs_pso_anchor}" _pos_pso_cs)
  if(_pos_pso_cs EQUAL -1)
    message(FATAL_ERROR "NVRHI patch failed: CreateComputePipelineState anchor not found in d3d12-compute.cpp")
  endif()
  string(REPLACE "#include <sstream>" "#include <sstream>\n\nextern \"C\" HRESULT threedogCreateComputePSO(ID3D12Device*, D3D12_COMPUTE_PIPELINE_STATE_DESC*, ID3D12PipelineState**);" _nvrhi_cs_content "${_nvrhi_cs_content}")
  string(REPLACE "${_cs_pso_anchor}" "const HRESULT hr = threedogCreateComputePSO(m_Context.device, &desc, &pipelineState);" _nvrhi_cs_content "${_nvrhi_cs_content}")
endif()
file(CONFIGURE OUTPUT "${_nvrhi_cs_patched}" CONTENT "${_nvrhi_cs_content}" @ONLY)

# 5. d3d12-texture.cpp: Texture3D UAV WSize mip shift + D3D12-legal nullptr pSrcBox for full depth/stencil readback (ADR-004 P0-4)
set(_nvrhi_tex_src "${_nvrhi_root}/src/d3d12/d3d12-texture.cpp")
set(_nvrhi_tex_patched "${_nvrhi_d3d12_patch_dir}/d3d12-texture.cpp")
_nvrhi_log_sha256("${_nvrhi_tex_src}")
file(READ "${_nvrhi_tex_src}" _nvrhi_tex_content)
string(REPLACE "\r\n" "\n" _nvrhi_tex_content "${_nvrhi_tex_content}")
string(FIND "${_nvrhi_tex_content}" "viewDesc.Texture3D.WSize = desc.depth;" _has_wsize)
if(_has_wsize EQUAL -1)
  string(FIND "${_nvrhi_tex_content}" "desc.depth >> subresources.baseMipLevel" _wsize_patched)
  if(_wsize_patched EQUAL -1)
    message(FATAL_ERROR "NVRHI patch failed: Texture3D.WSize anchor not found in d3d12-texture.cpp")
  endif()
else()
  string(REPLACE "viewDesc.Texture3D.WSize = desc.depth;" "viewDesc.Texture3D.WSize = (std::max)(1u, desc.depth >> subresources.baseMipLevel);" _nvrhi_tex_content "${_nvrhi_tex_content}")
endif()
string(FIND "${_nvrhi_tex_content}" "fullDepthCopy" _has_depth_box)
if(_has_depth_box EQUAL -1)
  set(_tex_copy_anchor "        D3D12_TEXTURE_COPY_LOCATION srcLocation;\n        srcLocation.pResource = src->resource;\n        srcLocation.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;\n        srcLocation.SubresourceIndex = srcSubresource;\n\n        D3D12_BOX srcBox;\n        srcBox.left = resolvedSrcSlice.x;\n        srcBox.top = resolvedSrcSlice.y;\n        srcBox.front = resolvedSrcSlice.z;\n        srcBox.right = resolvedSrcSlice.x + resolvedSrcSlice.width;\n        srcBox.bottom = resolvedSrcSlice.y + resolvedSrcSlice.height;\n        srcBox.back = resolvedSrcSlice.z + resolvedSrcSlice.depth;\n\n        m_ActiveCommandList->commandList->CopyTextureRegion(&dstLocation, resolvedDstSlice.x, resolvedDstSlice.y, resolvedDstSlice.z,\n            &srcLocation, &srcBox);")
  string(FIND "${_nvrhi_tex_content}" "${_tex_copy_anchor}" _pos_tex_copy)
  if(_pos_tex_copy EQUAL -1)
    message(FATAL_ERROR "NVRHI patch failed: staging CopyTextureRegion anchor not found in d3d12-texture.cpp")
  endif()
  string(REPLACE "${_tex_copy_anchor}"
    "        D3D12_TEXTURE_COPY_LOCATION srcLocation;\n        srcLocation.pResource = src->resource;\n        srcLocation.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;\n        srcLocation.SubresourceIndex = srcSubresource;\n\n        D3D12_BOX srcBox;\n        srcBox.left = resolvedSrcSlice.x;\n        srcBox.top = resolvedSrcSlice.y;\n        srcBox.front = resolvedSrcSlice.z;\n        srcBox.right = resolvedSrcSlice.x + resolvedSrcSlice.width;\n        srcBox.bottom = resolvedSrcSlice.y + resolvedSrcSlice.height;\n        srcBox.back = resolvedSrcSlice.z + resolvedSrcSlice.depth;\n\n        const FormatInfo& srcFormatInfo = getFormatInfo(src->desc.format);\n        const uint32_t mipW = (std::max)(1u, src->desc.width >> resolvedSrcSlice.mipLevel);\n        const uint32_t mipH = (std::max)(1u, src->desc.height >> resolvedSrcSlice.mipLevel);\n        const bool fullDepthCopy = (srcFormatInfo.hasDepth || srcFormatInfo.hasStencil) &&\n            resolvedDstSlice.x == 0 && resolvedDstSlice.y == 0 && resolvedDstSlice.z == 0 &&\n            resolvedSrcSlice.x == 0 && resolvedSrcSlice.y == 0 && resolvedSrcSlice.z == 0 &&\n            resolvedSrcSlice.width == mipW && resolvedSrcSlice.height == mipH;\n        m_ActiveCommandList->commandList->CopyTextureRegion(&dstLocation, resolvedDstSlice.x, resolvedDstSlice.y, resolvedDstSlice.z,\n            &srcLocation, fullDepthCopy ? nullptr : &srcBox);"
    _nvrhi_tex_content "${_nvrhi_tex_content}")
endif()
file(CONFIGURE OUTPUT "${_nvrhi_tex_patched}" CONTENT "${_nvrhi_tex_content}" @ONLY)

# 6. d3d12-raytracing.cpp: RTXMU UAF fix
set(_nvrhi_rt_src "${_nvrhi_root}/src/d3d12/d3d12-raytracing.cpp")
set(_nvrhi_rt_patched "${_nvrhi_d3d12_patch_dir}/d3d12-raytracing.cpp")
_nvrhi_log_sha256("${_nvrhi_rt_src}")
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

# 7. RGB9E5 format support across nvrhi / nvrhi_d3d12 / addon
function(_nvrhi_add_rgb9e5 src dst line_regex addition)
  _nvrhi_log_sha256("${src}")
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
target_include_directories(nvrhi PRIVATE "${_nvrhi_root}/src/common")
target_include_directories(nvrhi_d3d12 PRIVATE "${_nvrhi_root}/src/common")
target_include_directories(nvrhi_d3d12 BEFORE PRIVATE "${_nvrhi_patch_dir}/include" "${_nvrhi_d3d12_patch_dir}")
get_target_property(_nvrhi_srcs nvrhi_d3d12 SOURCES)
list(TRANSFORM _nvrhi_srcs REPLACE "src/common/dxgi-format\\.cpp$" "${_nvrhi_patch_dir}/dxgi-format.cpp")
list(TRANSFORM _nvrhi_srcs REPLACE "src/d3d12/(.+)$" "${_nvrhi_d3d12_patch_dir}/\\1")
set_target_properties(nvrhi_d3d12 PROPERTIES SOURCES "${_nvrhi_srcs}")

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

# Keep SDL release assertions useful without embedding the builder's home directory.
# Test __FILE__ itself, as MSVC can warn and ignore unsupported /pathmap flags.
if(CMAKE_C_COMPILER_ID STREQUAL "MSVC")
  set(_sdl_probe_dir "${CMAKE_CURRENT_BINARY_DIR}/CMakeFiles/sdl-pathmap")
  file(CONFIGURE OUTPUT "${_sdl_probe_dir}/probe.c" CONTENT [=[
typedef char mapped[(sizeof(__FILE__) == sizeof("SDL3/probe.c")) ? 1 : -1];
int main(void) { return 0; }
]=])
  try_compile(_sdl_pathmap_ok "${_sdl_probe_dir}" "${_sdl_probe_dir}/probe.c"
    COMPILE_DEFINITIONS /experimental:deterministic /FC "\"/pathmap:${_sdl_probe_dir}=SDL3\"")
  if(_sdl_pathmap_ok)
    target_compile_options(SDL3-static PRIVATE /experimental:deterministic /FC "/pathmap:${sdl3_SOURCE_DIR}=SDL3")
  else()
    message(WARNING "MSVC could not remap SDL3 __FILE__. The native addon may contain local paths. Check it before distribution.")
  endif()
endif()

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

add_library(threedog_native SHARED addon.cpp d3d12_ext.cpp device.cpp uniform_page.cpp resources.cpp shader.cpp pso_cache.cpp pipeline.cpp commands.cpp framestats.cpp graph.cpp graph_alias.cpp graph_cull.cpp compute.cpp accel.cpp scene_cull.cpp scene_resident.cpp scene_frame.cpp scene_view.cpp scene_coverage.cpp scene_spatial.cpp surface_ranges.cpp scene_patch.cpp window.cpp swapchain.cpp input.cpp webview.cpp upscale_fsr3.cpp upscale_dlss.cpp framegen.cpp ${CMAKE_JS_SRC})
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
