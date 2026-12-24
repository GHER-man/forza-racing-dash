@echo off
chcp 65001 >nul
title 取消开机自启 - 赛车仪表盘网关
cd /d "%~dp0"

echo.
where node >nul 2>nul
if errorlevel 1 (
  echo   [错误] 未找到 Node.js
  pause
  exit /b 1
)

node setup-autostart.js --remove
echo.
pause
