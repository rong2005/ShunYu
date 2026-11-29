@echo off
chcp 65001 >nul
title LanDrop 局传 - Windows 服务端
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18+ 后重试。
  pause
  exit /b 1
)

if not exist "node_modules\ws" (
  echo [LanDrop] 首次运行，正在安装轻量依赖...
  call npm.cmd install --omit=dev
)

echo [LanDrop] 正在启动局域网极速传输服务与桌面窗口...
start "" /B powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "$p = Start-Process -FilePath node -ArgumentList 'src/server.js' -WorkingDirectory '%~dp0' -PassThru -WindowStyle Hidden; & '%~dp0tray\tray.ps1' -Url 'http://127.0.0.1:45889' -ServerPid $p.Id"
echo [LanDrop] 已在后台启动！右下角任务栏托盘可随时打开或退出。
timeout /t 2 >nul
