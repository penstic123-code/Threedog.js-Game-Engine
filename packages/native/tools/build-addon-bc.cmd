@echo off
setlocal
call "%~dp0..\src\data\addon\msvc-env.cmd" || exit /b 1
cd /d "%~dp0.."
rem same as build-addon.cmd: cmake-js directly, not through npx (npx would shadow rc.exe)
call node node_modules\cmake-js\bin\cmake-js build --directory addon-bc --out build-bc --generator Ninja --CDCMAKE_BUILD_TYPE=Release
