param(
 [Parameter(Mandatory)][string]$Work,
 [switch]$Preview,
 [string]$Installer,
 [string]$Output,
 [string]$Source='D:\chromium-base\ungoogled-chromium-windows\build\src',
 [string]$Icon
)
$ErrorActionPreference='Stop'
$header=Join-Path $Source 'chrome\browser\ui\webui\hrenovium_build_version.h'
$entry=Select-String -LiteralPath $header -Pattern '^inline constexpr int kCurrentHrenoviumBuildRevision = (\d+);$'
if (@($entry).Count -ne 1){throw "Missing or ambiguous revision in $header"}
$revision=[int]$entry.Matches[0].Groups[1].Value
if ($revision -lt 1 -or $revision -gt 65534){throw "Invalid revision $revision"}
if (!$Icon){$Icon=Join-Path $Source 'chrome\app\theme\chromium\win\chromium.ico'}
if (!$Output) {
  $filename=if ($Preview) {'HrenOvium-Preview-setup-x64.exe'} else {'HrenOvium-setup-x64.exe'}
  $Output=Join-Path "dist/hrenovium-r$revision" $filename
}
if ($Preview) {
  if (!$Installer) { $Installer=Join-Path (Split-Path $Output) 'HrenOvium-windows-x64.zip' }
  if ([IO.Path]::GetExtension($Installer) -ne '.zip') {throw 'Preview requires a release ZIP'}
} elseif (!$Installer) { throw 'Specify -Installer with the installer from this release or use -Preview for a local ZIP' }
$Installer=(Resolve-Path -LiteralPath $Installer).Path
$root=$PSScriptRoot
$Work=[IO.Path]::GetFullPath($Work)
$runtime=Join-Path $Work 'runtime'
if (!(Test-Path "$runtime\python.exe")) {
  New-Item $Work -ItemType Directory -Force | Out-Null
  & curl.exe -fsSL --retry 2 -o "$Work\python.zip" https://www.python.org/ftp/python/3.13.3/python-3.13.3-embed-amd64.zip
  if ($LASTEXITCODE -or (Get-FileHash "$Work\python.zip").Hash -ne '59FF76E16E6597DE47474FB22BE69E7191A89116910D728AB735079B078E52DB'){throw 'Python digest mismatch'}
  Expand-Archive "$Work\python.zip" $runtime
  Add-Content "$runtime\python313._pth" 'Lib\site-packages'
  py -3.13 -m pip install -r "$root\windows.lock" --only-binary=:all: --no-deps --require-hashes --no-compile --target "$runtime\Lib\site-packages"
  if($LASTEXITCODE){throw 'Runtime packages failed'}
}
$crt=Get-Item 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Redist\MSVC\*\x64\Microsoft.VC143.CRT'|Sort-Object FullName -Descending|Select-Object -First 1
Copy-Item "$crt\msvcp140*.dll","$crt\concrt140.dll" $runtime -Force
$compiler="$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$common=@('/nologo','/target:winexe','/platform:x64','/optimize+',"/win32icon:$Icon",'/r:System.IO.Compression.dll','/r:System.IO.Compression.FileSystem.dll','/r:System.Web.Extensions.dll',"/resource:$root\catalog.json,catalog")
& $compiler @common "/out:$Work\Components.exe" "$root\Setup.cs"
if ($LASTEXITCODE){throw 'Components compilation failed'}
& $compiler /nologo /target:exe /platform:x64 /optimize+ "/out:$Work\StudioHost.exe" "$root\StudioHost.cs"
if ($LASTEXITCODE){throw 'Native host compilation failed'}
$metadataRoot = Join-Path (Join-Path $env:SystemDrive 'Program Files (x86)') 'Windows Kits\10\UnionMetadata'
$winmd = Get-ChildItem -LiteralPath $metadataRoot -Directory |
  Where-Object { $_.Name -match '^10\.0\.\d+\.0$' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'Windows.winmd')) } |
  Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$winmd) { throw 'Windows SDK with Windows.winmd is required for the local OCR host.' }
& $compiler /nologo /target:exe /platform:x64 /optimize+ /r:System.Runtime.dll /r:System.Runtime.WindowsRuntime.dll /r:System.Web.Extensions.dll "/r:$($winmd.FullName)\Windows.winmd" "/out:$Work\OcrHost.exe" "$root\OcrHost.cs"
if ($LASTEXITCODE){throw 'OCR host compilation failed'}
py -3.13 "$root\pack.py" $Work $root
if ($LASTEXITCODE){throw 'Core packaging failed'}
New-Item -ItemType Directory -Force (Split-Path $Output) | Out-Null
$label=if ($Preview) {"HrenOvium Preview 1.$revision"} else {"HrenOvium Stable 1.$revision"}
$identity=Join-Path $Work 'setup-revision.cs'
  [IO.File]::WriteAllText($identity,@"
using System.Reflection;
[assembly: AssemblyFileVersion("1.0.0.$revision")]
[assembly: AssemblyProduct("$label")]
[assembly: AssemblyTitle("$label")]
internal static class SetupBuild {
    public const string Label = "$label";
}
"@,[Text.UTF8Encoding]::new($false))
$common += @("/define:BUNDLE")
if ($Preview) { $common += "/define:PREVIEW" }
& $compiler @common "/resource:$Work\core.zip,core" "/resource:$Installer,browser" "/out:$Output" "$identity" "$root\Setup.cs"
if ($LASTEXITCODE){throw 'Setup compilation failed'}
Get-FileHash $Output
