@echo off
chcp 65001 >nul
rem 关掉 Vibe Learning 的本机服务。学习和回答都存在磁盘上，下次打开还在。
setlocal
set "APP=%~dp0.."
cd /d "%APP%"

set "NODE="
for %%i in (node.exe) do set "NODE=%%~$PATH:i"
if not defined NODE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  echo.
  echo   找不到 Node。
  echo.
  pause
  exit /b 1
)

"%NODE%" "%APP%\serve.mjs" stop
ping -n 3 127.0.0.1 >nul
exit /b 0
