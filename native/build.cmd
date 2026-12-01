@echo off
rem Builds the C runtime and TypeScript UI. --dist copies only the exe to dist.
rem --test-only and --dist leave the installed executable alone.
rem (MSVC target), the Windows SDK and Node (only to bundle the UI). See docs\REWRITE.md.
setlocal
cd /d "%~dp0"
set "QQBOT_DEBUG_FLAGS=-g -gcodeview -Wl,/DEBUG"
if /i "%~1"=="--dist" set "QQBOT_DEBUG_FLAGS="
if not exist out mkdir out
node ..\ui\build.mjs out\ui.html || exit /b 1
if not exist app.ico powershell -NoProfile -ExecutionPolicy Bypass -File make-icon.ps1 || exit /b 1
llvm-rc /C 65001 /FO out\app.res app.rc || exit /b 1
clang -std=c11 -O2 %QQBOT_DEBUG_FLAGS% -Wall -Wextra -Wno-unused-parameter -Wno-missing-field-initializers -Wno-c23-extensions ^
  -D_CRT_SECURE_NO_WARNINGS -DUNICODE -D_UNICODE -D_WIN32_WINNT=0x0A00 -Ithird_party\webview2\include ^
  src\*.c third_party\monocypher\monocypher.c third_party\monocypher\monocypher-ed25519.c out\app.res third_party\webview2\x64\WebView2LoaderStatic.lib -o out\QQBot.exe ^
  -lws2_32 -lwinhttp -lbcrypt -lcrypt32 -luser32 -lgdi32 -lshell32 -ladvapi32 -lole32 -loleaut32 -lshlwapi -lversion -ldwmapi -lcomctl32 -luuid -lwinsqlite3 ^
  -Wl,/SUBSYSTEM:WINDOWS -Wl,/ENTRY:wWinMainCRTStartup || exit /b 1
echo built %~dp0out\QQBot.exe
if /i "%~1"=="--test-only" exit /b 0
if /i "%~1"=="--dist" (
  if not exist ..\dist mkdir ..\dist
  copy /y out\QQBot.exe ..\dist\QQBot.exe >nul || exit /b 1
  echo distribution: %~dp0..\dist\QQBot.exe
  exit /b 0
)
copy /y out\QQBot.exe ..\QQBot.exe >nul || exit /b 1
echo installed %~dp0..\QQBot.exe
