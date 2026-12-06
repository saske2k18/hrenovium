#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$BuildRoot = $(if ($env:HRENOVIUM_BUILD_ROOT) { $env:HRENOVIUM_BUILD_ROOT } else { Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) "chromium-base" }),
    [string]$Tag = "158.0.8127.88-1.1"
)

$ErrorActionPreference = "Stop"

$repoDir = Join-Path $BuildRoot "ungoogled-chromium-windows"
$venvDir = Join-Path $BuildRoot ".venv"
$venvPy = Join-Path $venvDir "Scripts\python.exe"
$venvPy3 = Join-Path $venvDir "Scripts\python3.exe"

New-Item -ItemType Directory -Path $BuildRoot -Force | Out-Null

if (-not (Test-Path $venvPy)) {
    $py313 = "$env:LOCALAPPDATA\Programs\Python\Python313\python.exe"
    $pyCmd = if (Test-Path $py313) { $py313 } else { (Get-Command python).Source }
    Write-Host "Создаю локальное окружение Python в $venvDir с использованием $pyCmd ..."
    & $pyCmd -m venv $venvDir
    if ($LASTEXITCODE -ne 0) { throw "Не удалось создать venv." }
}

if (-not (Test-Path $venvPy3)) {
    Copy-Item $venvPy $venvPy3 -Force
}

& $venvPy -m pip install --quiet httplib2==0.22.0 clang==21.1.7
if ($LASTEXITCODE -ne 0) { throw "Не удалось установить Python-пакеты httplib2/clang в .venv." }

$env:PATH = "$(Join-Path $venvDir 'Scripts');$env:PATH"
$env:GIT_CONFIG_COUNT = "2"
$env:GIT_CONFIG_KEY_0 = "http.sslBackend"
$env:GIT_CONFIG_VALUE_0 = "openssl"
$env:GIT_CONFIG_KEY_1 = "http.version"
$env:GIT_CONFIG_VALUE_1 = "HTTP/1.1"

if (-not (Test-Path (Join-Path $repoDir ".git"))) {
    Write-Host "Клонирую ungoogled-chromium-windows ($Tag) в $repoDir ..."
    git clone --recurse-submodules --branch $Tag --depth 1 https://github.com/ungoogled-software/ungoogled-chromium-windows.git $repoDir
    if ($LASTEXITCODE -ne 0) { throw "Ошибка git clone ungoogled-chromium-windows." }
} else {
    $currentHead = & git -C $repoDir rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw "Не удалось определить коммит $repoDir." }
    $expectedHead = & git -C $repoDir rev-parse --verify "refs/tags/${Tag}^{commit}"
    if ($LASTEXITCODE -ne 0 -or $currentHead -ne $expectedHead) {
        throw "Дерево $repoDir не соответствует $Tag. Укажите отдельный -BuildRoot."
    }
    $submoduleState = & git -C $repoDir submodule status --recursive
    if ($LASTEXITCODE -ne 0 -or ($submoduleState | Where-Object { $_ -match '^[-+U]' })) {
        throw "Подмодули в $repoDir не соответствуют $Tag."
    }
}

Push-Location $repoDir
try {
    $cacheDir = Join-Path $repoDir "build\download_cache"
    $srcDir = Join-Path $repoDir "build\src"
    New-Item -ItemType Directory -Path $cacheDir -Force | Out-Null
    New-Item -ItemType Directory -Path $srcDir -Force | Out-Null

    Write-Host "Скачиваю и проверяю хеши зависимостей из downloads.ini ..."
    & $venvPy3 "ungoogled-chromium\utils\downloads.py" retrieve -i "downloads.ini" -c $cacheDir
    if ($LASTEXITCODE -ne 0) { throw "Ошибка downloads.py retrieve." }

    Write-Host "Клонирую исходники Chromium и DEPS (win64) в $srcDir ..."
    & $venvPy3 "ungoogled-chromium\utils\clone.py" -o $srcDir -p win64
    if ($LASTEXITCODE -ne 0) { throw "Ошибка clone.py." }

    Write-Host "Генерирую MINIBRANCH..."
    & $venvPy3 (Join-Path $srcDir "build\util\lastchange.py") --minibranch-out (Join-Path $srcDir "build\util\MINIBRANCH")
    if ($LASTEXITCODE -ne 0) { throw "Ошибка генерации MINIBRANCH." }

    Write-Host "Подготовка исходников и кеша зависимостей успешно завершена."
}
finally {
    Pop-Location
}
