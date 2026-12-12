# PowerShell 7. Uses only GH_TOKEN in this process. No changes without a named channel.
# -Publish promotes a matching, previously uploaded draft.
param(
    [Parameter(Mandatory)][string]$Dist,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$Commit,
    [Parameter(Mandatory)][ValidateSet('Draft','Publish')][string]$Channel,
    [ValidateRange(1,9223372036854775807)][long]$DraftId,
    [Parameter(Mandatory)][string]$PreviousBrowser,
    [Parameter(Mandatory)][string]$CandidateBrowser
)
$ErrorActionPreference = 'Stop'
if (!$env:GH_TOKEN){throw "Set GH_TOKEN in this process only"}
$Dist=(Resolve-Path -LiteralPath $Dist).Path
$notes=Get-Content -Raw -Encoding utf8 -LiteralPath (Join-Path $Dist 'release-notes.md')
$manifestPath=Join-Path $Dist 'release-manifest.json'
$manifest=Get-Content -Raw -Encoding utf8 -LiteralPath $manifestPath | ConvertFrom-Json
$revision=[int]$manifest.build_revision
$tag="$($manifest.tag)-r$revision"
$releaseName="HrenOvium Stable 1.$revision · Windows x64"
$repo='saske2k18/hrenovium'
$api="https://api.github.com/repos/$repo"
if($manifest.repo_commit -cne $Commit -or !$manifest.verified -or !$manifest.launch_test_passed -or
   $manifest.installed -isnot [bool] -or $manifest.installed -ne $false -or
   $manifest.install_test_passed -isnot [bool] -or
   !$manifest.install_test_passed){
    throw 'Require the checked commit and completed install checks'
}
& node (Join-Path $PSScriptRoot 'verify-release-manifest.mjs') $manifestPath $tag
if ($LASTEXITCODE){throw 'Manifest check failed'}
& python (Join-Path $PSScriptRoot 'verify-release-docs.py') $revision
if ($LASTEXITCODE){throw 'Check the release README'}
if ($Channel -ceq 'Draft'){
    # Serve the exact public, signed bytes locally to two independent profiles.
    # This catches a publisher flag the previous browser may reject, and a
    # mismatch between the browser's real revision and the release label.
    $probe=Join-Path $PSScriptRoot 'verify-public-update.mjs'
    & node $probe $PreviousBrowser available $manifestPath
    if ($LASTEXITCODE){throw 'The previous browser does not offer this release'}
    & node $probe $CandidateBrowser current $manifestPath --stable-candidate
    if ($LASTEXITCODE){throw 'The new browser does not recognize its release'}
}
$headers=@{'User-Agent'='hrenovium-public-release';Accept='application/vnd.github+json';'Cache-Control'='no-cache';
            Authorization=('Bearer '+$env:GH_TOKEN);'X-GitHub-Api-Version'='2022-11-28'}
$assets=[ordered]@{
   'HrenOvium-setup-x64.exe'='application/octet-stream'
   'HrenOvium-windows-x64.zip'='application/zip'
   'HrenOvium-Media-Module-x64.zip'='application/zip'
   'release-manifest.json'='application/json'
   'SHA256SUMS.txt'='text/plain'
}
$checks=@{}
foreach($name in $assets.Keys){
    $file=Get-Item -LiteralPath (Join-Path $Dist $name)
    $hash=(Get-FileHash -LiteralPath $file.FullName).Hash.ToLowerInvariant()
    $checks[$name]=@{length=$file.Length;digest="sha256:$hash";path=$file.FullName}
    if ($name -match '\.(exe|zip)$'){
        $item=@($manifest.artifacts.PSObject.Properties.Value|Where-Object file -CEQ $name)
        if ($item.Count -ne 1 -or $item[0].sha256 -cne $hash -or $item[0].bytes -ne $file.Length -or
            $item[0].url -cne "https://github.com/$repo/releases/download/$tag/$name"){throw "Manifest mismatch $name"}
        if ("$hash  $name" -cnotin (Get-Content -LiteralPath (Join-Path $Dist 'SHA256SUMS.txt'))){throw "Hash mismatch $name"}
    }
}
function Read-ReleaseApi([string]$Path){
    $result=Invoke-RestMethod -Uri "$api/$Path" -Headers $headers -TimeoutSec 45 -MaximumRedirection 0
    # Emit one record per entry even when the REST cmdlet returns a JSON array
    # as a single pipeline object.
    foreach($entry in $result){$entry}
}
function Write-ReleaseApi([string]$Method,[string]$Path,[hashtable]$Payload){
    $json=$Payload|ConvertTo-Json -Depth 6
    return Invoke-RestMethod -Uri "$api/$Path" -Method $Method -Headers $headers -TimeoutSec 60 -MaximumRedirection 0 -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json))
}
function Confirm-ReleaseAsset($Item){
    $expected=$checks[$Item.name]
    return ($null -ne $expected -and $Item.state -ceq 'uploaded' -and
            $Item.size -eq $expected.length -and $Item.digest -ceq $expected.digest)
}
if ((Read-ReleaseApi 'commits/main').sha -cne $Commit){throw 'main has moved or source not pushed'}
$latest=Read-ReleaseApi 'releases/latest'
if ($latest.tag_name -ceq $tag){throw "Already public: $tag"}
if ($latest.tag_name -match '-r(\d+)$' -and [int]$Matches[1] -ge $revision){throw 'Refusing to replace a newer release'}
$existing=if ($PSBoundParameters.ContainsKey('DraftId')) {
    $specified=Read-ReleaseApi "releases/$DraftId"
    if ($specified.id -ne $DraftId -or $specified.tag_name -cne $tag){throw 'Draft does not match this revision'}
    $specified
}else{
    Read-ReleaseApi 'releases?per_page=50'|Where-Object tag_name -CEQ $tag|Select-Object -First 1
}
if ($existing -and (!$existing.draft -or $existing.target_commitish -cne $Commit -or $existing.prerelease)){
    throw 'Tag already belongs to a different release'
}
if (!$existing) {
    if ($Channel -ne 'Draft'){throw 'Create and verify a draft first'}
    $existing=Write-ReleaseApi 'Post' 'releases' @{
       tag_name=$tag;target_commitish=$Commit;name=$releaseName;
       draft=$true;prerelease=$false;body=$notes
    }
}
$id=[long]$existing.id
if($existing.name -cne $releaseName -or !$existing.draft -or $id -lt 1 -or $existing.tag_name -cne $tag -or $existing.target_commitish -cne $Commit){
    throw 'Draft not confirmed'
}
if($Channel -ceq 'Draft'){
    $upload="https://uploads.github.com/repos/$repo/releases/$id/assets"
    foreach($name in $assets.Keys){
        for($attempt=1;$attempt -le 3;$attempt++){
            $current=Read-ReleaseApi "releases/$id/assets"|Where-Object name -CEQ $name|Select-Object -First 1
            if ($current -and (Confirm-ReleaseAsset $current)){break}
            if($current){
                if ($current.state -ne 'starter' -or $current.size -ne 0){throw "Inspect existing draft item $name"}
                $again=Read-ReleaseApi "releases/$id"
                if(!$again.draft -or $again.target_commitish -cne $Commit){throw 'Draft changed during upload'}
                Invoke-RestMethod -Method Delete -Uri "$api/releases/assets/$([long]$current.id)" -Headers $headers -TimeoutSec 45 -MaximumRedirection 0 | Out-Null
            }
            try {
                $uri=$upload+'?name='+[uri]::EscapeDataString($name)
                $uploaded=Invoke-RestMethod -Method Post -Uri $uri -Headers $headers -InFile $checks[$name].path -ContentType $assets[$name] -TimeoutSec 900 -MaximumRedirection 0
                if(Confirm-ReleaseAsset $uploaded){break}
            }catch{if($attempt -eq 3){throw}}
        }
        "Checked $name"
    }
}
$draft=Read-ReleaseApi "releases/$id"
if($draft.name -cne $releaseName -or !$draft.draft -or $draft.prerelease -or $draft.tag_name -cne $tag -or $draft.target_commitish -cne $Commit -or
   $draft.assets.Count -ne $assets.Count -or @($draft.assets|Where-Object {!(Confirm-ReleaseAsset $_)}).Count){
   throw 'Unexpected draft state, size or digest'
}
"Verified all five assets in draft $id"
if($Channel -ceq 'Publish'){
    if ((Read-ReleaseApi 'commits/main').sha -cne $Commit -or (Read-ReleaseApi 'releases/latest').id -ne $latest.id){throw 'Repository changed'}
    $live=Write-ReleaseApi 'Patch' "releases/$id" @{draft=$false;make_latest='true';body=$notes}
    if($live.name -cne $releaseName -or $live.draft -or $live.prerelease -or $live.tag_name -cne $tag){throw 'Could not confirm publication'}
    $live.html_url
}
