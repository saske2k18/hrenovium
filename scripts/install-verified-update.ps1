#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Tag,
    [switch]$ConfirmInstallation,
    [string]$ProjectRoot = $(if ($env:HRENOVIUM_PROJECT_ROOT) { $env:HRENOVIUM_PROJECT_ROOT } else { Split-Path -Parent $PSScriptRoot })
)

$ErrorActionPreference = "Stop"

$stageDir = Join-Path $ProjectRoot "updates\$Tag"
$manifestPath = Join-Path $stageDir "release-manifest.json"
$sumsPath = Join-Path $stageDir "SHA256SUMS.txt"

if (-not (Test-Path $manifestPath) -or -not (Test-Path $sumsPath)) {
    throw "Проверенный пакет обновления для тега $Tag не найден в $stageDir."
}

$manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable
if ($manifest.verified -ne $true -or $manifest.launch_test_passed -ne $true) {
    throw "Пакет $Tag не прошел обязательную верификацию сборки и запуска."
}

$exeName = $manifest.artifacts.installer_exe.file
$exePath = Join-Path $stageDir $exeName
$expectedHash = $manifest.artifacts.installer_exe.sha256.ToLower()
$actualHash = (Get-FileHash $exePath -Algorithm SHA256).Hash.ToLower()

if ($actualHash -ne $expectedHash) {
    throw "Несовпадение SHA256 для $exePath! Ожидалось: $expectedHash, фактически: $actualHash"
}

Write-Host "Пакет проверен: $exePath (SHA256: $actualHash)"

if (-not $ConfirmInstallation) {
    Write-Host "Установка не запущена: требуется явное подтверждение ключом -ConfirmInstallation."
    return
}

Write-Host "Запускаю установщик $exePath с подтверждением пользователя..."
$installerProcess = Start-Process -FilePath $exePath -Wait -PassThru
if ($installerProcess.ExitCode -ne 0) {
    throw "HrenOvium не был установлен. Код установщика: $($installerProcess.ExitCode)."
}
$manifest.installed = $true
$manifest.installed_at_utc = (Get-Date).ToUniversalTime().ToString("o")
$manifest | ConvertTo-Json -Depth 6 | Set-Content -Path $manifestPath -Encoding UTF8
