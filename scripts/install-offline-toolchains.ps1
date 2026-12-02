#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$BuildRoot = $(if ($env:HRENOVIUM_BUILD_ROOT) { $env:HRENOVIUM_BUILD_ROOT } else { Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) "chromium-base" })
)

$ErrorActionPreference = "Stop"

$tcRoot = Join-Path $BuildRoot "toolchains"
$vsLayout = Join-Path $tcRoot "vs2022-layout"
$sdkLayout = Join-Path $tcRoot "winsdk-28000-layout"
$vsExe = Join-Path $vsLayout "vs_BuildTools.exe"
$sdkExe = Join-Path $sdkLayout "winsdksetup.exe"
$logFile = Join-Path $tcRoot "install-toolchains.log"

Start-Transcript -Path $logFile -Append | Out-Null
try {
    $isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) {
        throw "Требуются права администратора (UAC). Запустите этот скрипт с повышением прав."
    }

    if (-not (Test-Path $vsExe) -or -not (Test-Path (Join-Path $vsLayout "Catalog.json"))) {
        throw "Неполный офлайн-макет VS 2022 в $vsLayout."
    }
    $requiredVsDirs = @(
        "Microsoft.VC.14.44.17.14.Tools.HostX64.TargetX64.base*",
        "Microsoft.VC.14.44.17.14.CRT.Headers.base*",
        "Microsoft.VC.14.44.17.14.CRT.x64.Desktop.base*",
        "Microsoft.VC.14.44.17.14.ATL.X64.base*",
        "Microsoft.VC.14.44.17.14.MFC.X64.base*"
    )
    foreach ($pattern in $requiredVsDirs) {
        if (-not (Get-ChildItem $vsLayout -Directory -Filter $pattern -ErrorAction SilentlyContinue)) {
            throw "В макете VS 2022 отсутствует обязательный пакет: $pattern"
        }
    }

    if (-not (Test-Path $sdkExe) -or -not (Test-Path (Join-Path $sdkLayout "Installers\Windows SDK Desktop Headers x64-x86_en-us.msi"))) {
        throw "Неполный офлайн-макет Windows SDK 10.0.28000.0 в $sdkLayout."
    }

    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    $vsInstalled = $false
    if (Test-Path $vswhere) {
        $vsPath = & $vswhere -products * -prerelease -latest -property installationPath
        if ($vsPath -and (Test-Path (Join-Path $vsPath "VC\Auxiliary\Build\vcvars64.bat"))) {
            $vsInstalled = $true
        }
    }

    if (-not $vsInstalled) {
        Write-Host "Устанавливаю Visual Studio 2022 Build Tools (VCTools x64/x86 + ATLMFC) из $vsLayout ..."
        $vsArgs = @(
            "--noWeb",
            "--add", "Microsoft.VisualStudio.Workload.VCTools",
            "--add", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
            "--add", "Microsoft.VisualStudio.Component.VC.ATLMFC",
            "--includeRecommended",
            "--passive",
            "--norestart",
            "--wait"
        )
        $pVs = Start-Process -FilePath $vsExe -ArgumentList $vsArgs -PassThru -Wait
        Write-Host "VS 2022 Build Tools exit code: $($pVs.ExitCode)"
        if ($pVs.ExitCode -notin @(0, 3010)) {
            throw "Установка VS 2022 Build Tools завершилась с ошибкой $($pVs.ExitCode)."
        }
    } else {
        Write-Host "VS 2022 Build Tools уже установлена."
    }

    if (-not (Test-Path "C:\Program Files (x86)\Windows Kits\10\Include\10.0.28000.0")) {
        Write-Host "Устанавливаю Windows SDK 10.0.28000.0 из $sdkLayout ..."
        $sdkArgs = "/features OptionId.DesktopCPPx64 OptionId.DesktopCPPx86 OptionId.DesktopCPPArm64 OptionId.WindowsDesktopDebuggers OptionId.UWPCPP OptionId.SigningTools /q /norestart /ceip off"
        $pSdk = Start-Process -FilePath $sdkExe -ArgumentList $sdkArgs -PassThru -Wait
        Write-Host "Windows SDK 10.0.28000.0 exit code: $($pSdk.ExitCode)"
        if ($pSdk.ExitCode -notin @(0, 3010)) {
            throw "Установка Windows SDK 10.0.28000.0 завершилась с ошибкой $($pSdk.ExitCode)."
        }
    } else {
        Write-Host "Windows SDK 10.0.28000.0 уже установлен."
    }

    Write-Host "Установка офлайн-компонентов завершена успешно."
}
finally {
    Stop-Transcript | Out-Null
}
