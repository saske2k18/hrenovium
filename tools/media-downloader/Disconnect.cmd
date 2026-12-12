@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Register.ps1" -Unregister
if errorlevel 1 (
  echo Disconnect failed.
  pause
  exit /b 1
)
echo HrenOvium Media - Disconnect OK
pause
