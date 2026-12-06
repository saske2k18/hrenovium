#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$BuildRoot = $(if ($env:HRENOVIUM_BUILD_ROOT) { $env:HRENOVIUM_BUILD_ROOT } else { Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) "chromium-base" }),
    [string]$ProjectRoot = $(if ($env:HRENOVIUM_PROJECT_ROOT) { $env:HRENOVIUM_PROJECT_ROOT } else { Split-Path -Parent $PSScriptRoot }),
    [int]$Jobs = 16,
    [switch]$PersonalNewTab,
    [string]$OutputDirectory,
    [switch]$SkipRunTest
)

$ErrorActionPreference = "Stop"

$repoDir = Join-Path $BuildRoot "ungoogled-chromium-windows"
$srcDir = Join-Path $repoDir "build\src"
$venvScripts = Join-Path $BuildRoot ".venv\Scripts"
$venvPy3 = Join-Path $venvScripts "python3.exe"
$portable7z = Join-Path $BuildRoot "tools\7zip\Files\7-Zip\7z.exe"
$requiredSdk = "10.0.28000.0"
$customPatchDir = Join-Path $ProjectRoot "patches\custom"

function Apply-PersonalPatches {
    & $venvPy3 (Join-Path $ProjectRoot "scripts\apply-personal-patches.py") $srcDir (Join-Path $customPatchDir "series")
    if ($LASTEXITCODE -ne 0) { throw "Не удалось проверить и применить локальную серию патчей." }
}

& (Join-Path $ProjectRoot "scripts\check-env.ps1") -BuildRoot $BuildRoot

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (-not (Test-Path $vswhere)) {
    throw "Блокер: Visual Studio 2022 (vswhere.exe) не установлена. См. docs\install-prerequisites.md."
}
$vsPath = & $vswhere -products * -prerelease -latest -property installationPath
if (-not $vsPath -or -not (Test-Path (Join-Path $vsPath "VC\Auxiliary\Build\vcvars64.bat"))) {
    throw "Блокер: не найден vcvars64.bat в Visual Studio 2022. См. docs\install-prerequisites.md."
}
if (-not (Test-Path "C:\Program Files (x86)\Windows Kits\10\Include\$requiredSdk")) {
    throw "Блокер: не найден Windows SDK $requiredSdk. См. docs\install-prerequisites.md."
}

$sevenZipPath = $null
$appPath7z = Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\7zFM.exe" -ErrorAction SilentlyContinue
if ($appPath7z -and $appPath7z.Path -and (Test-Path (Join-Path $appPath7z.Path "7z.exe"))) {
    $sevenZipPath = Join-Path $appPath7z.Path "7z.exe"
} elseif (Test-Path $portable7z) {
    $sevenZipPath = $portable7z
}
if (-not $sevenZipPath) {
    throw "Блокер: не найден 7z.exe (ни в системе, ни в $portable7z)."
}
if (-not (Test-Path $venvPy3)) {
    throw "Блокер: локальное Python venv не найдено в $venvScripts. Запустите scripts\prepare-sources.ps1."
}

$sevenZipDir = Split-Path $sevenZipPath -Parent
$env:PATH = "$venvScripts;$sevenZipDir;$env:PATH"
$env:SEVENZIP_PATH = $sevenZipPath
Remove-Item Env:PYTHONUTF8 -ErrorAction SilentlyContinue
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = "0"
$env:vs2022_install = $vsPath
$env:WINDOWSSDKDIR = "C:\Program Files (x86)\Windows Kits\10"
$env:GYP_MSVS_VERSION = "2022"

Push-Location $repoDir
try {
    $preparedFlag = Join-Path $srcDir ".uc_prepared"
    $hasClonedSrc = (Test-Path (Join-Path $srcDir "BUILD.gn")) -and
                    (Test-Path (Join-Path $srcDir "tools\gn\bootstrap\last_commit_position.h")) -and
                    (Test-Path (Join-Path $srcDir "build\util\LASTCHANGE"))

    if ($PersonalNewTab -and -not $hasClonedSrc) {
        throw "Выполните scripts\prepare-sources.ps1 перед сборкой с пользовательскими патчами."
    }

    if ($hasClonedSrc -and (-not (Test-Path $preparedFlag))) {
        Write-Host "Исходники уже клонированы; выполняю подготовку (MINIBRANCH, prune, unpack, patches, domain_substitution)..."
        $prepPy = @"
import shutil, subprocess, sys
from pathlib import Path

root = Path(r'$repoDir')
src = root / 'build' / 'src'
cache = root / 'build' / 'download_cache'
sevenz = r'$sevenZipPath'

sys.path.insert(0, str(root / 'ungoogled-chromium' / 'utils'))
import downloads, prune_binaries, patches, domain_substitution
from _common import ENCODING, ExtractorEnum, get_logger

subprocess.run([sys.executable, str(src / 'build' / 'util' / 'lastchange.py'), '--minibranch-out', str(src / 'build' / 'util' / 'MINIBRANCH')], check=True)

info_win = downloads.DownloadInfo([root / 'downloads.ini'])
downloads.retrieve_downloads(info_win, cache, None, True, False)
downloads.check_downloads(info_win, cache, None)

unremovable = prune_binaries.prune_files(src, (root / 'pruning.list').read_text(encoding=ENCODING).splitlines())
if unremovable:
    raise RuntimeError(f'Files could not be pruned: {unremovable}')

directx = src / 'third_party' / 'microsoft_dxheaders' / 'src'
esbuild = src / 'third_party' / 'devtools-frontend' / 'src' / 'third_party' / 'esbuild'
if directx.exists():
    shutil.rmtree(directx)
    directx.mkdir()
if esbuild.exists():
    shutil.rmtree(esbuild)
    esbuild.mkdir()

extractors = {ExtractorEnum.SEVENZIP: sevenz, ExtractorEnum.WINRAR: '_use_registry'}
downloads.unpack_downloads(info_win, cache, None, src, extractors)

patch_bin = src / 'third_party' / 'git' / 'usr' / 'bin' / 'patch.exe'
patches.apply_patches(patches.generate_patches_from_series(root / 'ungoogled-chromium' / 'patches', resolve=True), src, patch_bin_path=patch_bin)
patches.apply_patches(patches.generate_patches_from_series(root / 'patches', resolve=True), src, patch_bin_path=patch_bin)

domain_substitution.apply_substitution(root / 'ungoogled-chromium' / 'domain_regex.list', root / 'domain_substitution.list', src, None)
installer_py = src / 'chrome' / 'tools' / 'build' / 'win' / 'create_installer_archive.py'
if installer_py.exists():
    txt = installer_py.read_text(encoding='utf-8')
    old_fn = """def GetLZMAExec(build_dir):
    # Taken from ungoogled-chromium's _extraction.py file, modified for Python 2
    import winreg
    sub_key_7zfm = 'SOFTWARE\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\App Paths\\\\7zFM.exe'"""
    new_fn = """def GetLZMAExec(build_dir):
    import shutil
    import winreg
    env_7z = os.environ.get('SEVENZIP_PATH')
    if env_7z and os.path.isfile(env_7z):
        return env_7z
    which_7z = shutil.which('7z')
    if which_7z:
        return which_7z
    sub_key_7zfm = 'SOFTWARE\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\App Paths\\\\7zFM.exe'"""
    if old_fn in txt:
        installer_py.write_text(txt.replace(old_fn, new_fn, 1), encoding='utf-8')
(src / '.uc_prepared').write_text('ok', encoding='utf-8')
print('Preparation complete.')
"@
        & $venvPy3 -c $prepPy
        if ($LASTEXITCODE -ne 0) { throw "Подготовка build\src перед сборкой завершилась с кодом $LASTEXITCODE." }
    }

    if ($PersonalNewTab) {
        Apply-PersonalPatches
    } elseif (Test-Path (Join-Path $srcDir "chrome\browser\resources\new_tab_page_third_party\personal_new_tab.ts")) {
        throw "В этом дереве применены пользовательские патчи. Для сборки из него задайте -PersonalNewTab."
    }

    $buildStartedAt = [DateTime]::UtcNow
    if ((Test-Path $preparedFlag) -or ($hasClonedSrc)) {
        $gnExe = Join-Path $srcDir "out\Default\gn.exe"
        $buildNinja = Join-Path $srcDir "out\Default\build.ninja"
        if ((Test-Path $gnExe) -and (-not (Test-Path $buildNinja))) {
            Write-Host "Генерирую build.ninja (gn gen out\Default)..."
            $vcvars = Join-Path $vsPath "VC\Auxiliary\Build\vcvars64.bat"
            cmd.exe /c "call `"$vcvars`" >nul && cd /d `"$srcDir`" && `"out\Default\gn.exe`" gen out\Default --fail-on-unused-args"
            if ($LASTEXITCODE -ne 0) { throw "gn gen завершился с кодом $LASTEXITCODE." }
        }
        do {
            Write-Host "Запускаю Windows x64 release сборку (build.py --ci --7z-path $sevenZipPath -j $Jobs)..."
            & $venvPy3 "build.py" "--ci" "--7z-path" $sevenZipPath "-j" "$Jobs"
            $rc = $LASTEXITCODE
            if ($rc -eq 124) {
                Write-Host "Достигнут лимит таймаута 3.5ч этапа --ci, продолжаю сборку..."
            } elseif ($rc -ne 0) {
                throw "Сборка build.py завершилась с кодом $rc."
            }
        } while ($rc -eq 124)
    } else {
        Write-Host "Запускаю полный цикл build.py (--7z-path $sevenZipPath -j $Jobs)..."
        & $venvPy3 "build.py" "--7z-path" $sevenZipPath "-j" "$Jobs"
        if ($LASTEXITCODE -ne 0) { throw "Сборка build.py завершилась с кодом $LASTEXITCODE." }
        Write-Host "Упаковываю релизные артефакты (package.py)..."
        & $venvPy3 "package.py" "--cpu-arch" "64bit"
        if ($LASTEXITCODE -ne 0) { throw "Упаковка package.py завершилась с кодом $LASTEXITCODE." }
    }

    $distDir = if ($OutputDirectory) {
        [IO.Path]::GetFullPath($OutputDirectory, $ProjectRoot)
    } else {
        Join-Path $ProjectRoot $(if ($PersonalNewTab) { "dist\hrenovium" } else { "dist" })
    }
    New-Item -ItemType Directory -Path $distDir -Force | Out-Null
    $buildTag = (git -C $repoDir describe --tags --exact-match).Trim()
    if ($LASTEXITCODE -ne 0) { throw "Текущему коммиту упаковки нужен точный тег." }
    $artifacts = @(
        (Get-Item -LiteralPath (Join-Path $repoDir "build\ungoogled-chromium_${buildTag}_windows_x64.zip")),
        (Get-Item -LiteralPath (Join-Path $repoDir "build\ungoogled-chromium_${buildTag}_installer_x64.exe"))
    )
    if ($artifacts | Where-Object { $_.LastWriteTimeUtc -lt $buildStartedAt -or $_.Length -eq 0 }) {
        throw "Сборка не создала оба свежих пакета для $buildTag."
    }
    $sums = foreach ($artifact in $artifacts) {
        $name = $artifact.Name
        if ($PersonalNewTab) {
            $name = if ($artifact.Extension -eq ".exe") { "HrenOvium C.exe" } else { "HrenOvium_${buildTag}_windows_x64.zip" }
        }
        $copy = Join-Path $distDir $name
        Copy-Item -LiteralPath $artifact.FullName -Destination $copy -Force
        "{0}  {1}" -f (Get-FileHash -LiteralPath $copy).Hash.ToLowerInvariant(), $name
    }
    if ($PersonalNewTab) {
        $sums | Set-Content -LiteralPath (Join-Path $distDir "SHA256SUMS.txt") -Encoding ascii
    }

    if (-not $SkipRunTest) {
        $zip = $artifacts | Where-Object Extension -eq ".zip" | Select-Object -First 1
        $smokeDirectory = New-Item -ItemType Directory -Path (
            Join-Path ([IO.Path]::GetTempPath()) "hrenovium-smoke-$([guid]::NewGuid().ToString('N'))")
        $profile = Join-Path $smokeDirectory.FullName "profile"
        $unpacked = Join-Path $smokeDirectory.FullName "portable"
        $stdout = Join-Path $smokeDirectory.FullName "dom.html"
        $stderr = Join-Path $smokeDirectory.FullName "browser.log"
        $proc = $null
        try {
            [IO.Compression.ZipFile]::ExtractToDirectory($zip.FullName, $unpacked)
            $chrome = @(Get-ChildItem -LiteralPath $unpacked -Filter "chrome.exe" -File -Recurse)
            if ($chrome.Count -ne 1) { throw "В архиве должен быть один chrome.exe." }
            $arguments = @(
                "--user-data-dir=`"$profile`"", "--no-first-run",
                "--no-default-browser-check", "--disable-background-networking",
                "--headless=new", "--dump-dom",
                "data:text/html,%3Ctitle%3Ehrenovium-build-smoke%3C%2Ftitle%3E"
            )
            $proc = Start-Process -FilePath $chrome[0].FullName -ArgumentList $arguments `
                -RedirectStandardOutput $stdout -RedirectStandardError $stderr `
                -PassThru -WindowStyle Hidden
            if (-not $proc.WaitForExit(30000)) {
                throw "Браузер из ZIP не завершил проверку за 30 секунд."
            }
            if ($proc.ExitCode -ne 0 -or
                -not (Select-String -LiteralPath $stdout -SimpleMatch "hrenovium-build-smoke" -Quiet)) {
                throw "Распакованный браузер не прошёл проверку загрузки страницы."
            }
            Write-Host "Распакованный релиз загрузил страницу и завершил работу."
        } finally {
            if ($proc -and -not $proc.HasExited) {
                $proc.Kill($true)
                $proc.WaitForExit()
            }
            # The isolated directory is the exact path created by this invocation.
            if ((Resolve-Path -LiteralPath $smokeDirectory.FullName).Path -eq
                $smokeDirectory.FullName) {
                Remove-Item -LiteralPath $smokeDirectory.FullName -Recurse -Force
            }
        }
    }

}
finally {
    Pop-Location
}
