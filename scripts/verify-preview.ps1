#Requires -Version 7.0
param(
 [Parameter(Mandatory)][string]$Browser,
 [Parameter(Mandatory)][string]$OutputDirectory,
 [ValidateRange(1,4)][int]$Parallelism=2
)
$ErrorActionPreference='Stop'
$exe=(Resolve-Path -LiteralPath $Browser).Path
if ($exe -match '[\\/]out[\\/]Default[\\/]' -or (Split-Path $exe -Leaf) -ne 'chrome.exe') {
 throw 'Choose chrome.exe from the extracted ZIP or the installed Preview'
}
$base=$PSScriptRoot
$logs=(New-Item -ItemType Directory $OutputDirectory -Force).FullName
$tests=@('media-downloads','r10-home','personal-new-tab','stage2-navigation','audit-webui','personal-glass-controls','unified-settings','standard-window-layout','tab-research','personal-localization','stage1-saved-groups','lazy-restore','workspace','remaining-features','first-run-import','update-notice','narrow-certificates','6k-wallpapers')
$results=$tests | ForEach-Object -ThrottleLimit $Parallelism -Parallel {
 $test=$_
 $log=Join-Path $using:logs "$test.log"
 $arguments=@()
 switch ($test) {
  'personal-new-tab' {$arguments=@('--hrenovium','--search-fixture')}
  'first-run-import' {$arguments=@('--password-import','--autofill')}
  'update-notice' {$arguments=@('--download-progress')}
  'media-downloads' {$arguments=@('--capture',"$using:logs\media")}
 }
 node "$using:base\verify-$test.mjs" $using:exe @arguments *> $log
 $rc=$LASTEXITCODE
 Add-Content $log "EXIT=$rc"
 [pscustomobject]@{test=$test;exitCode=$rc;passes=(Select-String -LiteralPath $log -Pattern '^PASS').Count}
}
$results | Sort-Object test | Export-Csv -LiteralPath (Join-Path $logs 'regression.csv') -NoTypeInformation -Encoding utf8
$results | Sort-Object test | Format-Table
if ($results.Count -ne $tests.Count -or @($results | Where-Object {$_.exitCode -ne 0 -or !$_.passes}).Count) {
 throw "Incomplete regression run. See $logs"
}
