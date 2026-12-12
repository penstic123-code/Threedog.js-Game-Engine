cmake_minimum_required(VERSION 3.20)
project(threedog_bc C CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreadedDLL")   # the .node is a DLL: the same CRT as node.exe

# Standalone on purpose: no D3D12 / NVRHI, so it loads in a worker thread, on a build machine without a GPU, and in CI (design: native-asset-import.md section 3)
execute_process(COMMAND node -p "require('node-addon-api').include" WORKING_DIRECTORY ${CMAKE_SOURCE_DIR}/.. OUTPUT_VARIABLE NODE_ADDON_API_DIR OUTPUT_STRIP_TRAILING_WHITESPACE)
string(REPLACE "\"" "" NODE_ADDON_API_DIR "${NODE_ADDON_API_DIR}")
file(TO_CMAKE_PATH "${NODE_ADDON_API_DIR}" NODE_ADDON_API_DIR)

set(BC7ENC_DIR ${CMAKE_CURRENT_SOURCE_DIR}/../thirdparty/bc7enc)
add_library(threedog_bc SHARED bc.cpp ${BC7ENC_DIR}/bc7enc.cpp ${BC7ENC_DIR}/rgbcx.cpp ${CMAKE_JS_SRC})
set_target_properties(threedog_bc PROPERTIES PREFIX "" SUFFIX ".node")
target_compile_definitions(threedog_bc PRIVATE NAPI_VERSION=8 NAPI_CPP_EXCEPTIONS NODE_ADDON_API_CPP_EXCEPTIONS_ALL NOMINMAX RGBCX_USE_SMALLER_TABLES=1)   # BC1 tables only; BC4/BC5/BC7 do not use them
target_include_directories(threedog_bc PRIVATE ${CMAKE_JS_INC} ${NODE_ADDON_API_DIR} ${BC7ENC_DIR})
target_link_libraries(threedog_bc PRIVATE delayimp ${CMAKE_JS_LIB})
