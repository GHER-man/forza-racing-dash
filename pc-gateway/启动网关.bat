@echo off
chcp 936 >nul
title ForzaDash - 遥测网关
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [错误] 未检测到 Node.js
  echo   请先安装: https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo.
echo   极限竞速8 遥测网关 - 正在启动...
echo   保持本窗口开启, 关闭窗口即断开连接。
echo.

node forza-gateway.js %*
set "RC=%errorlevel%"

echo.
if "%RC%"=="2" (
  echo   [提示] 网关已经在后台运行了, 无需重复启动。
  echo   手机插上数据线即可自动连接。
) else if "%RC%"=="0" (
  echo   [网关已正常退出]
) else (
  echo   [网关异常退出] 退出码 %RC%
  echo   常见原因: 端口被其他程序占用, 或 Node.js 未正确安装。
)
echo.
pause
