@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0media-downloader\Register.ps1"
if errorlevel 1 (pause & exit /b 1)
start "" "%~dp0chrome.exe" "--user-data-dir=%LOCALAPPDATA%\HrenOvium\Media Preview\User Data"
