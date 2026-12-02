#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$ProjectRoot = $(if ($env:HRENOVIUM_PROJECT_ROOT) { $env:HRENOVIUM_PROJECT_ROOT } else { Split-Path -Parent $PSScriptRoot }),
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
$buildRoot = $lock.build_workspace_ascii
$repoDir = Join-Path $buildRoot "ungoogled-chromium-windows"
$updatesDir = $lock.updates_dir
$logsDir = Join-Path $updatesDir "logs"
$customPatchesDir = $lock.custom_patches_dir
$venvScripts = Join-Path $buildRoot ".venv\Scripts"
$venvPy3 = Join-Path $venvScripts "python3.exe"
$portable7z = $lock.portable_tools.seven_zip.binary_path

New-Item -ItemType Directory -Path $updatesDir, $logsDir -Force | Out-Null

$runLock = Join-Path $buildRoot "rebuild.lock"
if (Test-Path $runLock) {
    $existingPid = (Get-Content $runLock -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($existingPid -and (Get-Process -Id ([int]$existingPid) -ErrorAction SilentlyContinue)) {
        throw "Уже запущен другой процесс пересборки (PID $existingPid, lock: $runLock)."
    }
    Remove-Item $runLock -Force -ErrorAction SilentlyContinue
}
Set-Content -Path $runLock -Value "$PID" -Encoding UTF8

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

function Find-PatchExe {
    param([string]$RepoDir, [string]$SevenZipPath, [string]$BuildRoot)
    $inTree = Join-Path $RepoDir "build\src\third_party\git\usr\bin\patch.exe"
    if (Test-Path $inTree) { return $inTree }
    $gitPatch = "C:\Program Files\Git\usr\bin\patch.exe"
    if (Test-Path $gitPatch) { return $gitPatch }
    $cmdPatch = Get-Command patch -ErrorAction SilentlyContinue
    if ($cmdPatch) { return $cmdPatch.Source }
    $extractedPatch = Join-Path $BuildRoot "tools\patch\usr\bin\patch.exe"
    if (Test-Path $extractedPatch) { return $extractedPatch }
    $pgCache = Get-ChildItem (Join-Path $RepoDir "build\download_cache") -Filter "PortableGit-*.7z.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pgCache -and (Test-Path $SevenZipPath)) {
        $patchOut = Join-Path $BuildRoot "tools\patch"
        New-Item -ItemType Directory -Path $patchOut -Force | Out-Null
        & $SevenZipPath x $pgCache.FullName "-o$patchOut" "usr\bin\patch.exe" "usr\bin\msys-2.0.dll" -y | Out-Null
        if (Test-Path $extractedPatch) { return $extractedPatch }
    }
    return $null
}

function Test-PatchCompatibility {
    param(
        [string]$RepoDir,
        [string]$CustomPatchesDir,
        [string]$PatchExe,
        [string]$BuildRoot
    )
    $srcDir = Join-Path $RepoDir "build\src"
    if (-not (Test-Path (Join-Path $srcDir "BUILD.gn"))) {
        return [pscustomobject]@{ Checked = $false; Compatible = $false; Reason = "Исходники Chromium в $srcDir еще не готовы." }
    }
    if (-not $PatchExe -or -not (Test-Path $PatchExe)) {
        return [pscustomobject]@{ Checked = $false; Compatible = $false; Reason = "Бинарник GNU patch.exe не найден." }
    }

    $seriesDirs = @(
        (Join-Path $RepoDir "ungoogled-chromium\patches"),
        (Join-Path $RepoDir "patches")
    )
    if (Test-Path (Join-Path $CustomPatchesDir "series")) {
        $seriesDirs += $CustomPatchesDir
    }

    $allPatches = @()
    foreach ($dir in $seriesDirs) {
        $allPatches += Get-SeriesPatchList -PatchesDir $dir
    }

    if ($allPatches.Count -eq 0) {
        return [pscustomobject]@{ Checked = $true; Compatible = $true; TotalPatches = 0; AppliedInDryStage = 0; SkippedMissingUnpack = @(); Failed = @() }
    }

    # Собираем уникальные относительные пути, затрагиваемые патчами, во временную изолированную копию
    $touchedFiles = New-Object System.Collections.Generic.HashSet[string]
    $newFiles = New-Object System.Collections.Generic.HashSet[string]
    foreach ($p in $allPatches) {
        $prevLine = ""
        foreach ($line in (Get-Content $p -Encoding UTF8)) {
            if ($line -match '^diff --git a/(\S+) b/\1$') {
                [void]$touchedFiles.Add($Matches[1])
            } elseif ($line.StartsWith("+++ b/")) {
                $relPath = ($line.Substring(6) -split "`t")[0].Trim()
                if ($prevLine.StartsWith("--- /dev/null")) {
                    [void]$newFiles.Add($relPath)
                } else {
                    [void]$touchedFiles.Add($relPath)
                }
            } elseif ($line.StartsWith("--- a/")) {
                $relPath = ($line.Substring(6) -split "`t")[0].Trim()
                [void]$touchedFiles.Add($relPath)
            }
            $prevLine = $line
        }
    }

    $stageDir = Join-Path $BuildRoot "patch-check-stage"
    if (Test-Path $stageDir) { Remove-Item $stageDir -Recurse -Force }
    New-Item -ItemType Directory -Path $stageDir -Force | Out-Null

    foreach ($newRel in $newFiles) {
        $newDst = Join-Path $stageDir ($newRel.Replace('/', '\'))
        New-Item -ItemType Directory -Path (Split-Path $newDst -Parent) -Force | Out-Null
    }

    $missingBeforeStage = @()
    foreach ($rel in $touchedFiles) {
        if ($newFiles.Contains($rel)) { continue }
        $winRel = $rel.Replace('/', '\')
        $srcFile = Join-Path $srcDir $winRel
        if (Test-Path $srcFile) {
            $dstFile = Join-Path $stageDir $winRel
            New-Item -ItemType Directory -Path (Split-Path $dstFile -Parent) -Force | Out-Null
            Copy-Item $srcFile $dstFile -Force
        } else {
            $missingBeforeStage += $rel
        }
    }

    $failed = @()
    $skippedUnpacked = @()
    $appliedCount = 0

    try {
        foreach ($p in $allPatches) {
            $patchTargets = @()
            $prev = ""
            foreach ($line in (Get-Content $p -Encoding UTF8)) {
                if ($line.StartsWith("+++ b/")) {
                    $relPath = ($line.Substring(6) -split "`t")[0].Trim()
                    $patchTargets += $relPath
                }
                $prev = $line
            }

            $missingForPatch = @($patchTargets | Where-Object { (-not $newFiles.Contains($_)) -and ($missingBeforeStage -contains $_) })
            if ($missingForPatch.Count -gt 0) {
                $skippedUnpacked += [pscustomobject]@{
                    Patch   = (Split-Path $p -Leaf)
                    Missing = $missingForPatch
                }
                continue
            }

            if (Select-String -LiteralPath $p -Pattern '^GIT binary patch$' -Quiet) {
                $out = & git -C $stageDir apply $p 2>&1
            } else {
                $out = & $PatchExe -p1 --ignore-whitespace --batch --forward -i $p -d $stageDir --no-backup-if-mismatch 2>&1
            }
            if ($LASTEXITCODE -ne 0) {
                $failed += [pscustomobject]@{
                    Patch  = (Split-Path $p -Leaf)
                    Output = ($out | Out-String).Trim()
                }
            } else {
                $appliedCount++
            }
        }
    }
    finally {
        Remove-Item $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    return [pscustomobject]@{
        Checked               = $true
        Compatible            = ($failed.Count -eq 0)
        TotalPatches          = $allPatches.Count
        AppliedInDryStage     = $appliedCount
        SkippedMissingUnpack  = $skippedUnpacked
        Failed                = $failed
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

    if ((-not $Force) -and ($candidate.Tag -eq $lock.upstream.tag) -and $alreadyVerified) {
        $result.status = "UP_TO_DATE"
        $result | ConvertTo-Json -Depth 6 | Set-Content -Path $reportPath -Encoding UTF8
        Write-Host "Текущий тег $($candidate.Tag) уже собран и проверен ($manifestPath)."
        return
    }

    # Если кандидат отличается от текущего локального checkout, обновляем или клонируем безопасно
    if (-not (Test-Path (Join-Path $repoDir ".git"))) {
        git clone --recurse-submodules --branch $candidate.Tag --depth 1 $lock.upstream.repository $repoDir
        if ($LASTEXITCODE -ne 0) { throw "Не удалось клонировать $candidate.Tag" }
    } else {
        $currentHead = (git -C $repoDir rev-parse HEAD).Trim()
        $currentTag = (git -C $repoDir describe --tags --exact-match 2>$null)
        if ($currentTag -ne $candidate.Tag) {
            Write-Host "Переключаю checkout в $repoDir с $currentTag ($currentHead) на $($candidate.Tag)..."
            git -C $repoDir fetch --depth 1 origin "refs/tags/$($candidate.Tag):refs/tags/$($candidate.Tag)"
            if ($LASTEXITCODE -ne 0) { throw "Не удалось получить тег $($candidate.Tag)." }
            git -C $repoDir checkout --detach "refs/tags/$($candidate.Tag)"
            if ($LASTEXITCODE -ne 0) { throw "Не удалось переключиться на $($candidate.Tag)." }
            git -C $repoDir submodule update --init --recursive --depth 1
            if ($LASTEXITCODE -ne 0) { throw "Не удалось обновить подмодуль ungoogled-chromium." }
        }
    }

    $customPatches = Get-SeriesPatchList -PatchesDir $customPatchesDir
    $patchExe = Find-PatchExe -RepoDir $repoDir -SevenZipPath $portable7z -BuildRoot $buildRoot
    $patchCheck = Test-PatchCompatibility -RepoDir $repoDir -CustomPatchesDir $customPatchesDir -PatchExe $patchExe -BuildRoot $buildRoot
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
        $result.status = if ($blockers.Count -gt 0) { "CHECK_OK_BUILD_BLOCKED" } else { "CHECK_OK_READY_TO_BUILD" }
        $result | ConvertTo-Json -Depth 6 | Set-Content -Path $reportPath -Encoding UTF8
        Write-Host "CheckOnly завершен: статус=$($result.status), патчей проверено=$($patchCheck.AppliedInDryStage)/$($patchCheck.TotalPatches), блокеров=$($blockers.Count)."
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

    $manifest = [ordered]@{
        tag                        = $candidate.Tag
        product                    = if ($customPatches.Count -gt 0) { "hrenovium" } else { "ungoogled-chromium" }
        chromium_version           = $newChromiumVer
        repo_commit                = $newRepoCommit
        submodule_commit           = $newSubCommit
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
        "Автоустановка отключена по требованиям безопасности. Для установки после проверки выполни вручную:"
        "``````powershell"
        "pwsh -NoProfile -File `".\scripts\install-verified-update.ps1`" -Tag `"$($candidate.Tag)`" -ConfirmInstallation"
        "``````"
    ) | Set-Content -Path (Join-Path $updatesDir "PENDING_USER_CONFIRMATION.md") -Encoding UTF8

    $result.status = "VERIFIED_AND_STAGED"
    $result.staged_dir = $stageOutDir
    $result | ConvertTo-Json -Depth 6 | Set-Content -Path $reportPath -Encoding UTF8
    Write-Host "Сборка $($candidate.Tag) проверена и сохранена в $stageOutDir. Ожидает подтверждения пользователя на установку."
}
finally {
    Remove-Item $runLock -Force -ErrorAction SilentlyContinue
}
