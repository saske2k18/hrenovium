#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$BuildRoot = $(if ($env:HRENOVIUM_BUILD_ROOT) { $env:HRENOVIUM_BUILD_ROOT } else { Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) "chromium-base" })
)

$ErrorActionPreference = "Stop"
$repoDir = Join-Path $BuildRoot "ungoogled-chromium-windows"
$venvPy = Join-Path $BuildRoot ".venv\Scripts\python3.exe"
$portable7z = Join-Path $BuildRoot "tools\7zip\Files\7-Zip\7z.exe"
$vsLayout = Join-Path $BuildRoot "toolchains\vs2022-layout"
$sdkLayout = Join-Path $BuildRoot "toolchains\winsdk-28000-layout"
$requiredSdk = "10.0.28000.0"

Write-Host "=== Проверка окружения для ungoogled-chromium-windows (158.0.8127.88-1.1) ==="

$driveD = Get-PSDrive -Name D
Write-Host ("Свободно на D:: {0:N2} GB" -f ($driveD.Free / 1GB))

$longPaths = (Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem" -ErrorAction SilentlyContinue).LongPathsEnabled
Write-Host "LongPathsEnabled: $longPaths (требуется 1)"

$gitCmd = Get-Command git -ErrorAction SilentlyContinue
Write-Host "Git: $($gitCmd.Source)"

if (Test-Path $venvPy) {
    $pyVer = & $venvPy --version 2>&1
    Write-Host "Workspace Python3 (.venv): $venvPy ($pyVer)"
    & $venvPy -c "import httplib2, clang.cindex; print('Python modules: OK (httplib2=' + httplib2.__version__ + ')')"
} else {
    Write-Host "Workspace Python3 (.venv): ОТСУТСТВУЕТ ($venvPy)"
}

$sevenZip = $null
$appPath7z = Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\7zFM.exe" -ErrorAction SilentlyContinue
if ($appPath7z -and $appPath7z.Path) {
    $candidate = Join-Path $appPath7z.Path "7z.exe"
    if (Test-Path $candidate) { $sevenZip = $candidate }
}
if (-not $sevenZip -and (Test-Path $portable7z)) {
    $sevenZip = $portable7z
}
if (-not $sevenZip) {
    $cmd7z = Get-Command 7z -ErrorAction SilentlyContinue
    if ($cmd7z) { $sevenZip = $cmd7z.Source }
}
Write-Host ("7-Zip (7z.exe): {0}" -f ($sevenZip ?? "ОТСУТСТВУЕТ (блокер распаковки downloads.ini)"))

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vsReady = $false
if (Test-Path $vswhere) {
    $vsPath = & $vswhere -products * -prerelease -latest -property installationPath
    $vcvars = if ($vsPath) { Join-Path $vsPath "VC\Auxiliary\Build\vcvars64.bat" } else { $null }
    $vsReady = [bool]($vcvars -and (Test-Path $vcvars))
    Write-Host ("Visual Studio: {0} (vcvars64: {1})" -f ($vsPath ?? "НЕ НАЙДЕНА"), $vsReady)
} else {
    Write-Host "Visual Studio: НЕ УСТАНОВЛЕНА (vswhere.exe не найден, блокер компиляции)"
}

$sdkInclude = "C:\Program Files (x86)\Windows Kits\10\Include\$requiredSdk"
$sdkReady = Test-Path $sdkInclude
Write-Host ("Windows SDK {0} установлен: {1}" -f $requiredSdk, $sdkReady)

Write-Host ("Офлайн-макет VS 2022: {0}" -f (Test-Path (Join-Path $vsLayout "Catalog.json")))
Write-Host ("Офлайн-макет WinSDK {0}: {1}" -f $requiredSdk, (Test-Path $sdkLayout))
Write-Host ("Checkout существует: {0}" -f (Test-Path (Join-Path $repoDir "build.py")))
