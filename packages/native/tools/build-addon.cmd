@echo off
setlocal
call "%~dp0..\src\data\addon\msvc-env.cmd" || exit /b 1
cd /d "%~dp0.."
rem cmake-js is called directly, not through npx: npx would put node_modules\.bin first on PATH and its "rc" package would shadow the real rc.exe
call node node_modules\cmake-js\bin\cmake-js build --directory addon --out build --generator Ninja --CDCMAKE_BUILD_TYPE=Release
