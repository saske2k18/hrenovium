param(
    [Parameter(Mandatory)][string]$OutputDirectory,
    [string]$CacheDirectory = (Join-Path $env:LOCALAPPDATA 'HrenOvium/MediaBuildCache')
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$output = [IO.Path]::GetFullPath($OutputDirectory)
$cache = [IO.Path]::GetFullPath($CacheDirectory)
[IO.Directory]::CreateDirectory((Join-Path $output 'licenses')) | Out-Null
[IO.Directory]::CreateDirectory($cache) | Out-Null
foreach ($asset in (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'dependencies.json') | ConvertFrom-Json)) {
    $file = Join-Path $cache $asset.file
    if (!(Test-Path -LiteralPath $file) -or (Get-FileHash -LiteralPath $file).Hash -ne $asset.sha256) {
        $partial = Join-Path $cache ([Guid]::NewGuid().ToString() + '.tmp')
        try {
            & curl.exe -fsSL --retry 2 -o $partial $asset.url
            if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $partial).Hash -ne $asset.sha256) {
                throw "Failed to verify $($asset.file)"
            }
            Copy-Item -LiteralPath $partial -Destination $file -Force
        } finally { if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial } }
    }
    if ($asset.output) {
        Copy-Item -LiteralPath $file -Destination (Join-Path $output $asset.output) -Force
    } else {
        $zip = [IO.Compression.ZipFile]::OpenRead($file)
        try {
            foreach ($mapping in $asset.entries.PSObject.Properties) {
                $entry = $zip.GetEntry($mapping.Name)
                if (!$entry) { throw "Missing archive entry $($mapping.Name)" }
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $output $mapping.Value), $true)
            }
        } finally { $zip.Dispose() }
    }
}
$compiler = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
& $compiler /nologo /target:exe /platform:x64 /optimize+ /r:System.Web.Extensions.dll "/out:$output/MediaHost.exe" (Join-Path $PSScriptRoot 'MediaHost.cs')
if ($LASTEXITCODE -ne 0) { throw "MediaHost compilation failed" }
foreach ($file in 'Register.ps1','Connect.cmd','Disconnect.cmd','README.md','org.hrenovium.media.json','dependencies.json') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination $output -Force
}
Write-Output $output
