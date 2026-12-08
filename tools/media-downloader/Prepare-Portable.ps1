param([Parameter(Mandatory)][string]$BrowserDirectory)
$ErrorActionPreference = 'Stop'
$root = (Get-Item -LiteralPath $BrowserDirectory).FullName
if (!(Test-Path -LiteralPath (Join-Path $root 'chrome.exe') -PathType Leaf)) {
    throw 'Pass the extracted HrenOvium browser directory containing chrome.exe.'
}
& (Join-Path $PSScriptRoot 'Build.ps1') -OutputDirectory (Join-Path $root 'media-downloader')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Start HrenOvium Media.cmd') -Destination $root -Force
