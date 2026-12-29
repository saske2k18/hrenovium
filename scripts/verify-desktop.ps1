#Requires -Version 7.0
# Run only against an extracted build or Preview with throwaway profiles.
# No live desktop, camera, microphone, system clipboard writes or user downloads.
param(
 [Parameter(Mandatory)][string]$Browser,
 [Parameter(Mandatory)][string]$OutputDirectory,
 [string]$PreviousBrowser,
 [string]$SampleVideo,
 [ValidateRange(1,4)][int]$Parallelism=2,
 [switch]$LongTransfers,
 [string[]]$Cases,
 [int]$Revision=0
)
$ErrorActionPreference='Stop'
$exe=(Resolve-Path -LiteralPath $Browser).Path
if ($exe -match '[\\/]out[\\/]Default[\\/]' -or (Split-Path $exe -Leaf) -ne 'chrome.exe') {
 throw 'Choose chrome.exe from the extracted ZIP or the installed Preview'
}
$base=$PSScriptRoot
if(!$Revision){
 $title=Get-Content -Raw -LiteralPath (Join-Path $base '../README.md')
 if($title -notmatch 'HrenOvium Stable 1\.(\d+)\b'){throw 'Pass -Revision for the release under test.'}
 $Revision=[int]$Matches[1]
}
if($Revision -lt 1){throw 'Invalid target revision'}
$channel=if ($exe -match '[\\/]HrenOvium[\\/]Preview[\\/]builds[\\/]') {'Preview'} else {'Stable'}
$logs=(New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
$tests=@('home-r15','hidden-home','site-marks','youtube-panel','identity-ru','identity-en','diagnostics','private','extensions','pdf',
 'side-content','research-design','settings-design','palette','settings-review','notebook',
 'snapshot','recording','recording-tab','recording-tone','projects','library-r14','hosted-layout',
 'labs','interrupted-update')
if ($PreviousBrowser) {
 $before=(Resolve-Path -LiteralPath $PreviousBrowser).Path
 $tests+='upgrade-notice'
} else {$before=''}
if ($SampleVideo) {
 $sample=(Resolve-Path -LiteralPath $SampleVideo).Path
 $tests+='video-notes'
} else {$sample=''}
if ($Cases) {
 foreach ($test in $Cases) {
  if ($test -notin $tests) {throw "Unknown or unconfigured test $test"}
 }
 $tests=$Cases|Select-Object -Unique
}
$results=$tests | ForEach-Object -ThrottleLimit $Parallelism -Parallel {
 $test=$_
 $entry=$test
 $out=Join-Path $using:logs $test
 $log=$out+'.log'
 $timer=[Diagnostics.Stopwatch]::StartNew()
 $arguments=@($using:exe,$out)
 switch ($test) {
  'settings-review' {$arguments=@($using:exe,$using:channel,"--out=$out","--revision=$using:Revision")}
  'identity-ru' {$entry='preview-identity';$arguments+=@($using:Revision,'ru')}
  'identity-en' {$entry='preview-identity';$arguments+=@($using:Revision,'en-US')}
  'upgrade-notice' {$arguments=@($using:before,$using:exe,$out,'',$using:Revision)}
  'interrupted-update' {
    $arguments+=@('--require-range','--extended')
    if ($using:LongTransfers) {$arguments+='--long-running'}
  }
  'video-notes' {$arguments=@($using:exe,$using:sample,$out)}
  'recording-tone' {$entry='recording-tab';$arguments=@($using:exe,"--capture=$out",'--tone')}
  {$_ -in @('snapshot','private','recording','recording-tab')} {$arguments=@($using:exe,"--capture=$out")}
 }
 $runner=Join-Path $using:base "verify-$entry.mjs"
 node $runner @arguments *> $log
 $rc=$LASTEXITCODE
 Add-Content $log "EXIT=$rc"
 [pscustomobject]@{test=$test;exitCode=$rc;seconds=[math]::Round($timer.Elapsed.TotalSeconds,2)}
}
$results | Sort-Object test | Export-Csv -LiteralPath (Join-Path $logs 'desktop.csv') -NoTypeInformation -Encoding utf8
$results | Sort-Object test | Format-Table
if (@($results).Count -ne @($tests).Count -or @($results | Where-Object exitCode -ne 0).Count) {
 throw "Incomplete desktop regression run. See $logs"
}
