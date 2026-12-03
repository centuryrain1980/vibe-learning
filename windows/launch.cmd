@echo off
chcp 65001 >nul
rem 双击这个文件就能打开 Vibe Learning：它会起本机服务（在后台），再打开首页。
rem 这个黑窗口会自己关掉，关它不影响服务。
setlocal
set "APP=%~dp0.."
cd /d "%APP%"

set "NODE="
for %%i in (node.exe) do set "NODE=%%~$PATH:i"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  echo.
  echo   找不到 Node。先装 Node 18 或更新的版本：https://nodejs.org
  echo.
  pause
  exit /b 1
)

"%NODE%" "%APP%\serve.mjs"
if errorlevel 1 (
  echo.
  echo   没能启动。看看上面的提示。
  pause
)
exit /b 0
