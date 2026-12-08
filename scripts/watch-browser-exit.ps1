param([Parameter(Mandatory)][int]$BrowserPid)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class BrowserExit {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetExitCodeProcess(SafeProcessHandle process, out uint code);
}
'@

$browserProcess = [Diagnostics.Process]::GetProcessById($BrowserPid)
try {
    # Keep a handle to this exact process, even if Windows reuses its PID.
    $handle = $browserProcess.SafeHandle
    [Console]::WriteLine('ready')
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $deadline = [TimeSpan]::FromMinutes(5)
    while ($timer.Elapsed -lt $deadline) {
        [uint32]$code = 259 # STILL_ACTIVE
        if (![BrowserExit]::GetExitCodeProcess($handle, [ref]$code)) {
            throw [ComponentModel.Win32Exception]::new()
        }
        if ($code -ne 259) {
            if ($code -ne 0) { throw "chrome.exe PID $BrowserPid exited with $code" }
            $browserProcess.Refresh()
            if ($browserProcess.MainWindowHandle -eq [IntPtr]::Zero) {
                [Console]::WriteLine("GetExitCodeProcess($BrowserPid)=0, main window closed, elapsed $($timer.Elapsed)")
                return
            }
        }
        Start-Sleep -Milliseconds 125
    }
    throw "Timed out waiting for clean exit of chrome.exe PID $BrowserPid"
} finally {
    $browserProcess.Dispose()
}
