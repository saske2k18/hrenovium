@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Register.ps1"
if errorlevel 1 (
  echo Connect failed.
  pause
  exit /b 1
)
echo HrenOvium Media - Connect OK
pause
