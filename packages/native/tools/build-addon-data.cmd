@echo off
setlocal
call "%~dp0..\src\data\addon\msvc-env.cmd" || exit /b 1
cd /d "%~dp0.."
rem same as build-addon.cmd: cmake-js called directly, not through npx (npx's "rc" package would shadow rc.exe)
call node node_modules\cmake-js\bin\cmake-js build --directory src\data\addon --out build-data --generator Ninja --CDCMAKE_BUILD_TYPE=Release
