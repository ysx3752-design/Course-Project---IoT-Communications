@echo off
chcp 65001 >nul
cd /d "%~dp0"
title TinyGate Web 控制台

where python >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [!] 没找到 python 命令。
  echo      可以改用在线版：http://39.107.159.76:8000/
  echo      或安装 Python 后重试：https://www.python.org/downloads/
  echo.
  pause
  exit /b 1
)

echo  正在启动本地服务 http://127.0.0.1:8080 ...
start "TinyGate 静态服务" /min cmd /c "python -m http.server 8080 --bind 127.0.0.1"
timeout /t 2 >nul
start "" "http://127.0.0.1:8080/"

echo.
echo  已打开浏览器。关掉这个窗口不会停止服务，
echo  要停止请在任务管理器结束 python.exe，或直接关闭最小化的那个窗口。
echo.
pause
