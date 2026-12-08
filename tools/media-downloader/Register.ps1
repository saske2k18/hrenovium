param([switch]$Unregister)
$ErrorActionPreference = 'Stop'
$key = 'Software\Chromium\NativeMessagingHosts\org.hrenovium.media'
$manifest = Join-Path $PSScriptRoot 'org.hrenovium.media.json'
$registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey('CurrentUser', 'Registry64')
try {
    if ($Unregister) {
        $existing = $registry.OpenSubKey($key)
        if ($existing) {
            try { $belongsToThisCopy = $existing.GetValue('') -eq $manifest }
            finally { $existing.Dispose() }
            if ($belongsToThisCopy) { $registry.DeleteSubKey($key) }
        }
    } else {
        foreach ($file in 'MediaHost.exe','yt-dlp.exe','ffmpeg.exe','ffprobe.exe','deno.exe','org.hrenovium.media.json') {
            if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot $file) -PathType Leaf)) {
                throw "Missing $file in $PSScriptRoot"
            }
        }
        $hostKey = $registry.CreateSubKey($key)
        try { $hostKey.SetValue('', $manifest, 'String') } finally { $hostKey.Dispose() }
    }
} finally { $registry.Dispose() }
