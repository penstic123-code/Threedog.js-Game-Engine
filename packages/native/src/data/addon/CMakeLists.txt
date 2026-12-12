cmake_minimum_required(VERSION 3.20)
project(threedog_data_native CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreadedDLL")

execute_process(COMMAND node -p "require('node-addon-api').include" WORKING_DIRECTORY ${CMAKE_SOURCE_DIR}/../../.. OUTPUT_VARIABLE NODE_ADDON_API_DIR OUTPUT_STRIP_TRAILING_WHITESPACE)
string(REPLACE "\"" "" NODE_ADDON_API_DIR "${NODE_ADDON_API_DIR}")
file(TO_CMAKE_PATH "${NODE_ADDON_API_DIR}" NODE_ADDON_API_DIR)

add_library(data_core_native SHARED addon.cpp ${CMAKE_JS_SRC})
set_target_properties(data_core_native PROPERTIES PREFIX "" SUFFIX ".node")
target_compile_definitions(data_core_native PRIVATE NAPI_VERSION=8 NAPI_CPP_EXCEPTIONS NOMINMAX)
target_include_directories(data_core_native PRIVATE ${CMAKE_JS_INC} ${NODE_ADDON_API_DIR})
target_link_libraries(data_core_native PRIVATE delayimp ${CMAKE_JS_LIB})
