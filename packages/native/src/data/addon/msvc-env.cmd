@echo off
rem Sets up MSVC x64 + Ninja environment. If Windows SDK is not installed, set THREEDOG_WINSDK to the unpacked NuGet SDK directory.
set "PATH=%PATH%;C:\Program Files (x86)\Microsoft Visual Studio\Installer"
for /f "usebackq delims=" %%i in (`vswhere -latest -property installationPath`) do set "VS=%%i"
if not defined VS (
  echo msvc-env: Visual Studio not found via vswhere.exe 1>&2
  exit /b 1
)
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul || exit /b 1
if defined THREEDOG_WINSDK set "THREEDOG_SDK_INCLUDE=%THREEDOG_WINSDK%\cpp\c\Include\10.0.26100.0"
if defined THREEDOG_WINSDK (
  set "INCLUDE=%INCLUDE%;%THREEDOG_SDK_INCLUDE%\ucrt;%THREEDOG_SDK_INCLUDE%\um;%THREEDOG_SDK_INCLUDE%\shared;%THREEDOG_SDK_INCLUDE%\winrt"
  set "LIB=%LIB%;%THREEDOG_WINSDK%\x64\c\ucrt\x64;%THREEDOG_WINSDK%\x64\c\um\x64"
  set "PATH=%THREEDOG_WINSDK%\cpp\c\bin\10.0.26100.0\x64;%PATH%"
)
set "PATH=%PATH%;%VS%\Common7\IDE\CommonExtensions\Microsoft\CMake\Ninja"
