@echo off
setlocal
chcp 65001 >nul

set "SCRIPT_DIR=%~dp0"
set "PS_SCRIPT=%SCRIPT_DIR%start-sandbox.ps1"

if not exist "%PS_SCRIPT%" (
  echo [kco-sandbox] 未找到启动脚本: %PS_SCRIPT%
  pause
  exit /b 1
)

where pwsh >nul 2>nul
if %ERRORLEVEL% EQU 0 (
  set "PS_EXE=pwsh"
) else (
  set "PS_EXE=powershell"
)

echo [kco-sandbox] 正在启动独立沙盒...
"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%" -WaitReady %*
set "EXIT_CODE=%ERRORLEVEL%"

set "INTERACTIVE_CLICK=0"
echo %cmdcmdline% | find /i "/c" >nul 2>nul && set "INTERACTIVE_CLICK=1"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo [kco-sandbox] 启动失败，退出码: %EXIT_CODE%
  if "%INTERACTIVE_CLICK%"=="1" pause
  exit /b %EXIT_CODE%
)

if "%INTERACTIVE_CLICK%"=="1" (
  echo.
  echo [kco-sandbox] 沙盒已在后台运行，按任意键关闭此窗口...
  pause >nul
)

exit /b 0
