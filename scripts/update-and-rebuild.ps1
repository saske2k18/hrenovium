#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$ProjectRoot = $(if ($env:HRENOVIUM_PROJECT_ROOT) { $env:HRENOVIUM_PROJECT_ROOT } else { Split-Path -Parent $PSScriptRoot }),
    [string]$BuildRoot = $env:HRENOVIUM_BUILD_ROOT,
    [string]$TargetTag = "",
    [switch]$CheckOnly,
    [switch]$Force,
    [int]$Jobs = 16
)

$ErrorActionPreference = "Stop"

$lockFilePath = Join-Path $ProjectRoot "versions.lock.json"
if (-not (Test-Path $lockFilePath)) {
    throw "Не найден lock-файл: $lockFilePath"
}
$lock = Get-Content $lockFilePath -Raw -Encoding UTF8 | ConvertFrom-Json
$projectPath = (Resolve-Path -LiteralPath $ProjectRoot).Path
$ProjectRoot = $projectPath
if (-not $BuildRoot) {
    $workspacePath = Split-Path -Parent $ProjectRoot
    $BuildRoot = [IO.Path]::GetFullPath(
        $lock.build_workspace_ascii.Replace('<workspace>', $workspacePath),
        $ProjectRoot)
} else {
    $BuildRoot = [IO.Path]::GetFullPath($BuildRoot, $ProjectRoot)
}
$repoDir = Join-Path $BuildRoot "ungoogled-chromium-windows"
$updatesDir = [IO.Path]::GetFullPath($lock.updates_dir, $ProjectRoot)
$logsDir = Join-Path $updatesDir "logs"
$customPatchesDir = [IO.Path]::GetFullPath($lock.custom_patches_dir, $ProjectRoot)
$venvPy3 = [IO.Path]::GetFullPath(
    $lock.portable_tools.python_venv.venv_python3.Replace('<build-root>', $BuildRoot),
    $BuildRoot)
$portable7z = [IO.Path]::GetFullPath(
    $lock.portable_tools.seven_zip.binary_path.Replace('<build-root>', $BuildRoot),
    $BuildRoot)

New-Item -ItemType Directory -Path $updatesDir, $logsDir -Force | Out-Null

$runLock = $null
$lockHandle = $null
if (-not $CheckOnly) {
    New-Item -ItemType Directory -Path $BuildRoot -Force | Out-Null
    $runLock = Join-Path $BuildRoot "rebuild.lock"
    try {
        $lockHandle = [IO.File]::Open($runLock, 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [IO.IOException] {
        throw "Уже запущен другой процесс пересборки ($runLock)."
    }
}

$timestamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
$reportPath = Join-Path $logsDir "run-$timestamp.json"

function Get-UpstreamStableTag {
    param([string]$RepoUrl)
    $apiUrl = "https://api.github.com/repos/ungoogled-software/ungoogled-chromium-windows/releases?per_page=15"
    $releases = Invoke-RestMethod -Uri $apiUrl -Headers @{ "User-Agent" = "chromium-local-updater" }
    $stable = $releases | Where-Object {
        (-not $_.draft) -and (-not $_.prerelease) -and ($_.tag_name -match '^\d+\.\d+\.\d+\.\d+-\d+\.\d+$')
    } | Select-Object -First 1
    if (-not $stable) {
        throw "Не удалось найти стабильный релиз в GitHub Releases API."
    }
    $remoteLine = git ls-remote --tags $RepoUrl "refs/tags/$($stable.tag_name)"
    if (-not $remoteLine) {
        throw "Тег $($stable.tag_name) не подтвержден через git ls-remote."
    }
    $commit = ($remoteLine -split '\s+')[0]
    return [pscustomobject]@{
        Tag          = $stable.tag_name
        PublishedAt  = $stable.published_at
        RemoteCommit = $commit
    }
}

function Get-SeriesPatchList {
    param([string]$PatchesDir)
    $seriesFile = Join-Path $PatchesDir "series"
    if (-not (Test-Path $seriesFile)) { return @() }
    $items = @()
    foreach ($line in (Get-Content $seriesFile -Encoding UTF8)) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
        $rel = ($trimmed -split '\s+#')[0].Trim()
        if ($rel) {
            $items += (Join-Path $PatchesDir $rel)
        }
    }
    return $items
}

function Test-PatchCompatibility {
    param([string]$CandidateTag, [string]$CurrentTag)
    $source = Join-Path $repoDir 'build\src'
    if ($CandidateTag -ne $CurrentTag -or
        -not (Test-Path -LiteralPath (Join-Path $source '.uc_prepared')) -or
        -not (Test-Path -LiteralPath $venvPy3)) {
        return [pscustomobject]@{
            Checked = $false
            Compatible = $false
            Reason = "Для $CandidateTag нужно отдельное подготовленное дерево."
        }
    }
    $output = & $venvPy3 (Join-Path $PSScriptRoot 'apply-personal-patches.py') --check-only $source (Join-Path $customPatchesDir 'series') 2>&1
    return [pscustomobject]@{
        Checked = $true
        Compatible = $LASTEXITCODE -eq 0
        Output = ($output | Out-String).Trim()
    }
}

try {
    $result = [ordered]@{
        timestamp_utc  = (Get-Date).ToUniversalTime().ToString("o")
        check_only     = [bool]$CheckOnly
        locked_tag     = $lock.upstream.tag
        candidate_tag  = $null
        status         = "INIT"
        patch_check    = $null
        blockers       = @()
        staged_dir     = $null
    }

    if ($TargetTag) {
        $remoteLine = git ls-remote --tags $lock.upstream.repository "refs/tags/$TargetTag"
        if (-not $remoteLine) {
            throw "Указанный тег $TargetTag не найден в удаленном репозитории."
        }
        $candidate = [pscustomobject]@{
            Tag          = $TargetTag
            PublishedAt  = $null
            RemoteCommit = ($remoteLine -split '\s+')[0]
        }
    } else {
        $candidate = Get-UpstreamStableTag -RepoUrl $lock.upstream.repository
    }

    $result.candidate_tag = $candidate.Tag

    $manifestPath = Join-Path $updatesDir "$($candidate.Tag)\release-manifest.json"
    $alreadyVerified = $false
    if (Test-Path $manifestPath) {
        $m = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($m.verified -eq $true) { $alreadyVerified = $true }
    }

    if ((-not $CheckOnly) -and (-not $Force) -and
        ($candidate.Tag -eq $lock.upstream.tag) -and $alreadyVerified) {
        $result.status = "UP_TO_DATE"
        $result | ConvertTo-Json -Depth 6 | Set-Content -Path $reportPath -Encoding UTF8
        Write-Host "Текущий тег $($candidate.Tag) уже собран и проверен ($manifestPath)."
        return
    }

    $currentTag = if (Test-Path -LiteralPath (Join-Path $repoDir '.git')) {
        git -C $repoDir describe --tags --exact-match 2>$null
    }
    if ($currentTag -and $currentTag -ne $candidate.Tag -and -not $CheckOnly) {
        throw "Дерево $BuildRoot закреплено за $currentTag. Укажите другой -BuildRoot для $($candidate.Tag)."
    }
    $customPatches = Get-SeriesPatchList -PatchesDir $customPatchesDir
    $patchCheck = Test-PatchCompatibility -CandidateTag $candidate.Tag -CurrentTag $currentTag
    $result.patch_check = $patchCheck

    if ($patchCheck.Checked -and (-not $patchCheck.Compatible)) {
        $result.status = "PATCH_CONFLICT"
        $result | ConvertTo-Json -Depth 6 | Set-Content -Path $reportPath -Encoding UTF8
        throw "Обнаружена несовместимость патчей. Подробности: $reportPath"
    }

    # Проверка системных блокеров компиляции
    $blockers = @()
    $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    $vsReady = $false
    if (Test-Path $vswhere) {
        $vsPath = & $vswhere -products * -prerelease -latest -property installationPath
        if ($vsPath -and (Test-Path (Join-Path $vsPath "VC\Auxiliary\Build\vcvars64.bat"))) {
            $vsReady = $true
        }
    }
    if (-not $vsReady) { $blockers += "Visual Studio 2022 Build Tools (MSVC C++ + ATL/MFC)" }

    $ciAction = Join-Path $repoDir ".github\actions\prepare\action.yml"
    $requiredSdk = $lock.offline_toolchains.windows_sdk.version
    if (Test-Path $ciAction) {
        $sdkMatch = Select-String -Path $ciAction -Pattern 'Windows Kits\\10\\Include\\([0-9\.]+)' | Select-Object -First 1
        if ($sdkMatch) { $requiredSdk = $sdkMatch.Matches[0].Groups[1].Value }
    }
    if (-not (Test-Path "C:\Program Files (x86)\Windows Kits\10\Include\$requiredSdk")) {
        $blockers += "Windows SDK $requiredSdk"
    }

    $has7z = (Test-Path $portable7z) -or [bool](Get-Command 7z -ErrorAction SilentlyContinue)
    if (-not $has7z) { $blockers += "7-Zip (7z.exe)" }
    if (-not (Test-Path $venvPy3)) { $blockers += "Workspace Python 3.11+ (.venv)" }

    $result.blockers = $blockers

    if ($CheckOnly) {
        $result.status = if ($blockers.Count -gt 0) {
            "CHECK_BUILD_BLOCKED"
        } elseif (-not $patchCheck.Checked) {
            "CHECK_SOURCE_NOT_PREPARED"
        } else {
            "CHECK_OK_READY_TO_BUILD"
        }
        $result | ConvertTo-Json -Depth 6 | Set-Content -Path $reportPath -Encoding UTF8
        Write-Host "CheckOnly завершён: $($result.status). $($patchCheck.Output)$($patchCheck.Reason)"
        return
    }

    if ($blockers.Count -gt 0) {
        $result.status = "BLOCKED_MISSING_TOOLCHAIN"
        $result | ConvertTo-Json -Depth 6 | Set-Content -Path $reportPath -Encoding UTF8
        throw "Сборка остановлена из-за отсутствующих системных компонентов: $($blockers -join '; '). Отчет: $reportPath"
    }

    & (Join-Path $ProjectRoot "scripts\prepare-sources.ps1") -BuildRoot $buildRoot -Tag $candidate.Tag
    & (Join-Path $ProjectRoot "scripts\build-and-verify.ps1") -BuildRoot $buildRoot -ProjectRoot $ProjectRoot -Jobs $Jobs -PersonalNewTab:($customPatches.Count -gt 0)

    # Сохраняем проверенный пакет и контрольные суммы в отдельный локальный каталог обновлений
    $stageOutDir = Join-Path $updatesDir $candidate.Tag
    New-Item -ItemType Directory -Path $stageOutDir -Force | Out-Null

    $zipSrc = Get-Item (Join-Path $repoDir "build\ungoogled-chromium_$($candidate.Tag)_windows_x64.zip") -ErrorAction SilentlyContinue
    $exeSrc = Get-Item (Join-Path $repoDir "build\ungoogled-chromium_$($candidate.Tag)_installer_x64.exe") -ErrorAction SilentlyContinue
    if (-not $zipSrc -or -not $exeSrc) {
        throw "Не найдены собранные артефакты релиза в $(Join-Path $repoDir 'build')."
    }

    $zipDst = Join-Path $stageOutDir $zipSrc.Name
    $exeDst = Join-Path $stageOutDir $exeSrc.Name
    Copy-Item $zipSrc.FullName $zipDst -Force
    Copy-Item $exeSrc.FullName $exeDst -Force

    $zipHash = (Get-FileHash $zipDst -Algorithm SHA256).Hash.ToLower()
    $exeHash = (Get-FileHash $exeDst -Algorithm SHA256).Hash.ToLower()

    @(
        "$zipHash  $($zipSrc.Name)"
        "$exeHash  $($exeSrc.Name)"
    ) | Set-Content -Path (Join-Path $stageOutDir "SHA256SUMS.txt") -Encoding UTF8

    $newChromiumVer = (Get-Content (Join-Path $repoDir "ungoogled-chromium\chromium_version.txt") -Raw).Trim()
    $newRepoCommit = (git -C $repoDir rev-parse HEAD).Trim()
    $newSubCommit = (git -C (Join-Path $repoDir "ungoogled-chromium") rev-parse HEAD).Trim()
    $buildSource = Join-Path $repoDir "build\src"
    $chromiumCommit = (git -C $buildSource rev-parse HEAD).Trim()
    $gnArgs = Join-Path $buildSource "out\Default\args.gn"
    $seriesFiles = @((Join-Path $customPatchesDir "series")) + $customPatches
    $seriesDigests = @(foreach ($path in $seriesFiles) {
        [ordered]@{
            file = Split-Path -Leaf $path
            sha256 = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    })
    $updaterSource = Join-Path $buildSource "chrome\browser\ui\webui\new_tab_page_third_party\personal_local_updater.cc"
    $buildRevision = if ($customPatches.Count -gt 0) {
        $revisionMatch = Select-String -LiteralPath $updaterSource -Pattern 'kCurrentHrenoviumBuildRevision = (\d+);'
        if (-not $revisionMatch) { throw "Не найдена ревизия HrenOvium." }
        [int]$revisionMatch.Matches[0].Groups[1].Value
    } else { 0 }

    $manifest = [ordered]@{
        tag                        = $candidate.Tag
        build_revision             = $buildRevision
        product                    = if ($customPatches.Count -gt 0) { "hrenovium" } else { "ungoogled-chromium" }
        chromium_version           = $newChromiumVer
        chromium_commit            = $chromiumCommit
        repo_commit                = $newRepoCommit
        submodule_commit           = $newSubCommit
        gn_args_sha256             = (Get-FileHash -LiteralPath $gnArgs -Algorithm SHA256).Hash.ToLowerInvariant()
        personal_patch_series      = $seriesDigests
        built_at_utc               = (Get-Date).ToUniversalTime().ToString("o")
        verified                   = $true
        launch_test_passed         = $true
        installed                  = $false
        requires_user_confirmation = $true
        artifacts                  = @{
            portable_zip  = @{ file = $zipSrc.Name; sha256 = $zipHash; bytes = $zipSrc.Length }
            installer_exe = @{ file = $exeSrc.Name; sha256 = $exeHash; bytes = $exeSrc.Length }
        }
    }
    $manifest | ConvertTo-Json -Depth 6 | Set-Content -Path $manifestPath -Encoding UTF8

    # Обновляем lock-файл только после полностью проверенной сборки
    $lock.upstream.tag = $candidate.Tag
    $lock.upstream.commit = $newRepoCommit
    $lock.upstream.submodule.commit = $newSubCommit
    $lock.chromium.version = $newChromiumVer
    $lock.last_verified_build = @{
        tag         = $candidate.Tag
        built_at_utc = $manifest.built_at_utc
        staged_dir  = $stageOutDir
        zip_sha256  = $zipHash
        exe_sha256  = $exeHash
    }
    $lock | ConvertTo-Json -Depth 8 | Set-Content -Path $lockFilePath -Encoding UTF8

    @(
        "# Доступна проверенная сборка обновления: $($candidate.Tag)"
        ""
        "- Версия Chromium: $newChromiumVer"
        "- Каталог пакета: $stageOutDir"
        "- SHA256 ZIP: $zipHash"
        "- SHA256 Installer: $exeHash"
        ""
        "Перед ручной установкой подпишите манифест ключом выпуска, затем подтвердите установку."
        "``````powershell"
        "python .\scripts\sign-release-manifest.py `"$manifestPath`""
        "pwsh -NoProfile -File `".\scripts\install-verified-update.ps1`" -Tag `"$($candidate.Tag)`" -ConfirmInstallation"
        "``````"
    ) | Set-Content -Path (Join-Path $updatesDir "PENDING_USER_CONFIRMATION.md") -Encoding UTF8

    $result.status = "VERIFIED_AND_STAGED"
    $result.staged_dir = $stageOutDir
    $result | ConvertTo-Json -Depth 6 | Set-Content -Path $reportPath -Encoding UTF8
    Write-Host "Сборка $($candidate.Tag) проверена и сохранена в $stageOutDir. Готова к подписи перед установкой."
}
finally {
    if ($lockHandle) {
        $lockHandle.Dispose()
    }
}
