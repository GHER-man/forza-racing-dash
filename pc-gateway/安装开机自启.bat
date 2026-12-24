@echo off
chcp 65001 >nul
title 安装开机自启 - 赛车仪表盘网关
cd /d "%~dp0"

echo.
echo   极限竞速8 遥测网关 · 开机自启设置
echo   ================================================
echo   设置后, 开机自动在后台运行网关, 手机插线即连,
echo   不用再手动打开任何窗口。
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo   [错误] 未找到 Node.js, 请先安装: https://nodejs.org/
  echo.
  pause
  exit /b 1
)

node setup-autostart.js
if errorlevel 1 (
  echo.
  echo   提示: 如果上面显示权限不足, 请右键本文件
  echo         选择 "以管理员身份运行"。
)

echo.
echo   ------------------------------------------------
echo   现在立刻启动网关 (后台运行, 无窗口)...
start "" wscript.exe //B "%~dp0gateway-hidden.vbs"
timeout /t 2 >nul

echo   完成。手机插上数据线即可自动连接。
echo.
echo   以后不需要开机自启了? 双击 "取消开机自启.bat"
echo.
pause
