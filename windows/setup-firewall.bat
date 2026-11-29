@echo off
chcp 65001 >nul
echo ======================================================
echo   LanDrop 局传 - Windows 防火墙一键放行脚本
echo   将允许局域网设备访问 TCP 45889 与 UDP 45888 端口
echo ======================================================
echo.

net session >nul 2>&1
if errorlevel 1 (
  echo 正在请求管理员权限...
  powershell -Command "Start-Process '%~f0' -Verb RunAs"
  exit /b
)

netsh advfirewall firewall delete rule name="LanDrop HTTP Transfer (TCP 45889)" >nul 2>&1
netsh advfirewall firewall delete rule name="LanDrop UDP Discovery (UDP 45888)" >nul 2>&1

netsh advfirewall firewall add rule name="LanDrop HTTP Transfer (TCP 45889)" dir=in action=allow protocol=TCP localport=45889 profile=any
netsh advfirewall firewall add rule name="LanDrop UDP Discovery (UDP 45888)" dir=in action=allow protocol=UDP localport=45888 profile=any

echo.
echo [完成] 已成功放行 LanDrop 局域网传输端口 (TCP 45889 / UDP 45888)！
pause
