# Windows PowerShell, disposable QA guest only. All clicks are confined to
# the foreground installer of the expected digest on this test machine.
$ErrorActionPreference='Stop'
if ($PSCommandPath -ine 'D:\QA.PS1' -or
    (Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='D:'").VolumeName -ne 'HRENQA' -or
    (Get-CimInstance Win32_ComputerSystem).Manufacturer -notmatch 'QEMU|Bochs' -or
    @(Get-CimInstance Win32_NetworkAdapter -Filter 'PhysicalAdapter = True').Count) {
    throw 'Only the offline QEMU QA guest may run this file.'
}
$port=[System.IO.Ports.SerialPort]::new('COM1',115200)
$port.Open()
function Report([string]$message) {
    Write-Host $message
    $port.WriteLine($message)
}
function Wait-Result([scriptblock]$Probe,[string]$Name,[int]$Seconds=100) {
    $end=(Get-Date).AddSeconds($Seconds)
    do {
        $test=& $Probe
        if($test){return $test}
        Start-Sleep -Milliseconds 600
    } until ((Get-Date) -ge $end)
    throw "Timeout $Name"
}
function Get-Digest([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Confirm-Bookmark {
    foreach($path in $bookmark,$seed){
        if(!(Test-Path -LiteralPath $path) -or
           !(Select-String -LiteralPath $path -SimpleMatch 'file:///C:/HrenQA/probe.htm' -Quiet)){
            throw 'Test bookmark missing'
        }
    }
}
function Get-Window {
    Get-Process -Name chrome -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $browser -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
}
function Close-TestBrowser {
    $repeat=0
    while($window=Get-Window){
        if(++$repeat -gt 6 -or !$window.CloseMainWindow()){throw 'Could not request a graceful test window close'}
        Start-Sleep -Seconds 3
    }
    $null=Wait-Result {!(Get-Process -Name chrome -ErrorAction SilentlyContinue | Where-Object Path -EQ $browser)} 'browser close'
}
function Confirm-Selection {
    $groups=(Get-Content -LiteralPath $selection -Raw|ConvertFrom-Json).groups -join ','
    if($groups -ne 'media'){throw 'Expected the test media component only'}
}
function Confirm-Files {
    foreach($entry in $meta.files.PSObject.Properties){
        $base=if($entry.Name -eq 'chrome.exe'){$app}else{Join-Path $app $meta.engine}
        $path=Join-Path $base $entry.Name
        if((Get-Digest $path) -ne $entry.Value){throw "Mismatch $($entry.Name)"}
    }
    Report 'Payload OK (exe,dll,pak,ru,en)'
}
function Start-TestBrowser([switch]$Update) {
    $flags=@('--no-first-run','--no-default-browser-check','--mute-audio','--disable-background-networking',
        "--user-data-dir=$testProfile",'--new-window')
    if($Update){$flags+=@('--remote-debugging-port=0',"--personal-update-feed=$root\feed",'about:blank')}
    else{$flags+='file:///C:/HrenQA/probe.htm'}
    $null=Start-Process -FilePath $browser -ArgumentList $flags -WindowStyle Normal -PassThru
    $null=Wait-Result {Get-Window} 'browser window'
    Start-Sleep -Seconds 4
}
function Invoke-TestPage([string]$Expression,[switch]$Settings) {
    $script:sequence++
    $request=if($Settings){
        @{id=$script:sequence;method='Page.navigate';params=@{url='chrome://personal-settings/'}}
    }else{
        @{id=$script:sequence;method='Runtime.evaluate'
            params=@{expression=$Expression;returnByValue=$true;awaitPromise=$true}}
    }
    $data=[Text.Encoding]::UTF8.GetBytes(($request|ConvertTo-Json -Compress))
    $cancel=[Threading.CancellationTokenSource]::new(12000)
    try{
        $null=$socket.SendAsync([ArraySegment[byte]]::new($data),[Net.WebSockets.WebSocketMessageType]::Text,
            $true,$cancel.Token).GetAwaiter().GetResult()
        $buffer=New-Object 'byte[]' 65536
        do{
            $result=$socket.ReceiveAsync([ArraySegment[byte]]::new($buffer),$cancel.Token).GetAwaiter().GetResult()
            if(!$result.EndOfMessage -or !$result.Count){throw 'Unexpected response'}
            $json=[Text.Encoding]::UTF8.GetString($buffer,0,$result.Count)|ConvertFrom-Json
        }until($json.id -eq $script:sequence)
        if($json.error -or $json.result.exceptionDetails -or $json.result.errorText){throw 'Cannot operate test update page'}
        if($Settings){return}
        return $json.result.result.value
    }finally{$cancel.Dispose()}
}
function Start-FeedUpdate {
    $dest="$root\feed\candidate"
    New-Item -ItemType Directory -Force -Path $dest|Out-Null
    Copy-Item 'D:\FEED.JSN' "$dest\release-manifest.json"
    Copy-Item $setup "$dest\HrenOvium-setup-x64.exe"
    if((Get-Digest "$dest\HrenOvium-setup-x64.exe") -ne $meta.setup){throw 'Feed copy mismatch'}
    Start-TestBrowser -Update
    $localPort=[int](Get-Content "$testProfile\DevToolsActivePort" -First 1)
    $tab=Wait-Result {
        $list=Invoke-RestMethod -Uri "http://127.0.0.1:$localPort/json/list" -UseBasicParsing
        $list | Where-Object {$_.type -eq 'page' -and $_.url -in @('about:blank','file:///C:/HrenQA/probe.htm','chrome://newtab/')} |
            Select-Object -First 1
    } 'disposable browser tab'
    if(!$tab.webSocketDebuggerUrl.StartsWith("ws://127.0.0.1:$localPort/devtools/page/")){throw 'Wrong target'}
    $socket=[Net.WebSockets.ClientWebSocket]::new()
    $socket.Options.Proxy=$null
    try {
        $null=$socket.ConnectAsync([uri]$tab.webSocketDebuggerUrl,[Threading.CancellationToken]::None).GetAwaiter().GetResult()
        Invoke-TestPage -Settings
        Start-Sleep -Seconds 2
        $null=Wait-Result {Invoke-TestPage 'document.querySelector("#check-update-btn")?.disabled===false'} 'check enabled'
        $null=Invoke-TestPage 'document.querySelector("#check-update-btn").click()'
        $null=Wait-Result {Invoke-TestPage 'document.querySelector("#confirm-local-update")?.disabled===false'} 'signed offer'
        Report 'Signed update offered by previous browser'
        $null=Invoke-TestPage 'document.querySelector("#confirm-local-update").click()'
        $null=Wait-Result {Invoke-TestPage 'document.querySelector("#install-update-btn")?.disabled===false'} 'installation enabled'
        $null=Invoke-TestPage 'document.querySelector("#install-update-btn").click()'
        Report 'Installation requested in browser'
    }finally{$socket.Dispose()}
}
function Get-Action([Diagnostics.Process]$Process,[string[]]$Names) {
    $Process.Refresh()
    if($Process.HasExited -or !$Process.MainWindowHandle){return}
    $element=[Windows.Automation.AutomationElement]::FromHandle($Process.MainWindowHandle)
    if($element.Current.ProcessId -ne $Process.Id -or $element.Current.Name -ne $title){throw 'Unexpected setup window'}
    $nodes=$element.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition)
    foreach($node in $nodes){
        $n=$node.Current
        if($n.ProcessId -eq $Process.Id -and $n.IsEnabled -and
           !$n.IsOffscreen -and $Names -contains $n.Name.Trim()){return $node}
    }
}
function Invoke-VerifiedControl($Control) {
    # Custom-drawn WinForms controls on this guest appear as UIA panes.
    # Verify both the foreground top-level window and the exact native
    # control under the pointer. Never send input to an arbitrary window.
    $item=$Control.Current
    $rect=$item.BoundingRectangle
    if(!$item.IsEnabled -or $item.IsOffscreen -or $item.ProcessId -ne $proc.Id -or
       $proc.MainWindowTitle -ne $title -or $rect.Width -lt 5 -or $rect.Height -lt 5){
        throw 'Invalid installer target'
    }
    [QAGuestInput]::Click($proc.MainWindowHandle,[IntPtr]$item.NativeWindowHandle,
        [int]($rect.X+$rect.Width/2),[int]($rect.Y+$rect.Height/2))
}
function Confirm-Setup {
    $proc=Wait-Result {Get-Process | Where-Object {$_.MainWindowTitle -eq $title} | Select-Object -First 1} 'setup UI' 240
    $handle=$proc.Handle
    if((Get-Digest $proc.Path) -ne $meta.setup){throw 'Unexpected setup process'}
    Report 'Verified setup process'
    # When the browser closes for an update, the guest console can become
    # active again. Minimize only that console and raise the checked setup.
    if($meta.phase -eq 'feed'){
        $null=[QAGuestInput]::ShowWindow([QAGuestInput]::GetConsoleWindow(),6)
        $null=[QAGuestInput]::SetForegroundWindow($proc.MainWindowHandle)
        Start-Sleep -Seconds 1
    }
    $action=Wait-Result {Get-Action $proc @('Обновить','Установить')} 'setup action' 28
    if($meta.phase -eq 'prepare'){
        $clear=Get-Action $proc @('Снять все','Снять выбор всех компонентов')
        if($clear){
            Invoke-VerifiedControl $clear
            Start-Sleep -Seconds 1
        }
        $box=Get-Action $proc @('Видео и музыка')
        if(!$box){throw 'Media component not offered'}
        Invoke-VerifiedControl $box
        $null=Wait-Result {Get-Action $proc @('Снять все','Снять выбор всех компонентов')} 'selection reflected' 12
    }
    Report 'Visible setup verified'
    Start-Sleep -Seconds 3
    Invoke-VerifiedControl $action
    if($meta.phase -eq 'prepare'){
        Start-Sleep -Seconds 1
        $confirm=Get-Action $proc @('Подтвердить')
        if($confirm){Invoke-VerifiedControl $confirm}
    }
    Report 'Setup action invoked'
    if($meta.phase -eq 'feed'){
        if(!$proc.WaitForExit(480000)){throw 'Installer timeout'}
    }else{
        $finish=Wait-Result {Get-Action $proc @('Открыть','Готово','Повторить')} 'setup success' 480
        if($finish.Current.Name -eq 'Повторить'){throw 'Installer failed'}
        Report 'Interactive setup completed'
        Start-Sleep -Seconds 3
        if(!$proc.CloseMainWindow() -or !$proc.WaitForExit(60000)){throw 'Installer close'}
    }
    $exitCode=[uint32]0
    if(![QAGuestInput]::GetExitCodeProcess($handle,[ref]$exitCode) -or $exitCode -ne 0){
        throw "Installer exit code $exitCode, handle $handle"
    }
    Report 'Installer exit 0'
}
try {
    Report 'Offline Windows QA'
    Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class QAGuestInput {
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window,int command);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [StructLayout(LayoutKind.Sequential)] struct Point {public int x,y;}
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x,int y);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags,uint x,uint y,uint data,UIntPtr info);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("kernel32.dll")] public static extern bool GetExitCodeProcess(IntPtr process,out uint result);
    public static void Click(IntPtr top,IntPtr control,int x,int y) {
        Point p = new Point{x=x,y=y};
        if(control==IntPtr.Zero || top!=GetForegroundWindow() || control!=WindowFromPoint(p) ||
           !SetCursorPos(x,y)) throw new Exception("Test window focus changed");
        System.Threading.Thread.Sleep(120);
        if(top!=GetForegroundWindow() || control!=WindowFromPoint(p))throw new Exception("Installer focus changed");
        mouse_event(2,0,0,0,UIntPtr.Zero);
        mouse_event(4,0,0,0,UIntPtr.Zero);
    }
}
'@
    $null=[QAGuestInput]::SetProcessDPIAware()
    $meta=Get-Content 'D:\META.JSN' -Raw | ConvertFrom-Json
    $title='HrenOvium Stable 1.'+$meta.revision
    $root='C:\HrenQA\ReleaseTest'
    $app=Join-Path $env:LOCALAPPDATA 'Chromium\Application'
    $browser=Join-Path $app 'chrome.exe'
    $selection=Join-Path $env:LOCALAPPDATA 'HrenOvium\Video\selected.json'
    $seed=Join-Path $env:LOCALAPPDATA 'Chromium\User Data\Default\Bookmarks'
    $testProfile="$root\Profile"
    $bookmark="$testProfile\Default\Bookmarks"
    $setup="$root\HrenOvium-setup-x64.exe"
    $dll=Join-Path $app ($meta.engine+'\chrome.dll')
    New-Item -ItemType Directory -Force -Path "$root\components"|Out-Null
    Close-TestBrowser
    if($meta.phase -eq 'prepare'){
        New-Item -ItemType Directory -Force -Path "$testProfile\Default"|Out-Null
        Copy-Item -LiteralPath $seed -Destination $bookmark
    }else{
        $baseline=Get-Content "$root\baseline.json" -Raw | ConvertFrom-Json
        if($baseline.revision -ne $meta.revision-1 -or (Get-Digest $dll) -ne $baseline.dll){
            throw 'Previous verified public build required'
        }
        Report ('Previous stable verified r'+$baseline.revision)
    }
    Confirm-Bookmark
    if($meta.phase -ne 'prepare'){Confirm-Selection}
    Report 'Control bookmark present'
    Copy-Item 'D:\SETUP.EXE' $setup -Force
    Copy-Item 'D:\MEDIA.ZIP' "$root\components\media.zip" -Force
    if((Get-Digest $setup) -ne $meta.setup -or (Get-Digest "$root\components\media.zip") -ne $meta.media){
        throw 'Test file checksum'
    }
    if($meta.phase -eq 'feed'){Start-FeedUpdate}
    else{$null=Start-Process -FilePath $setup -WindowStyle Normal -PassThru}
    Confirm-Setup
    if($meta.phase -eq 'feed'){
        $null=Wait-Result {Get-Window} 'automatic restart' 150
        Report 'Browser restarted automatically'
    }else{Start-TestBrowser}
    $window=Get-Window
    $loaded=$window.Modules | Where-Object ModuleName -EQ 'chrome.dll'|Select-Object -First 1
    if(!$loaded -or $loaded.FileName -ne $dll){throw 'Unexpected loaded library'}
    Confirm-Files
    Confirm-Bookmark
    Confirm-Selection
    Close-TestBrowser
    Confirm-Bookmark
    if($meta.phase -eq 'prepare'){
        @{revision=$meta.revision;dll=(Get-Digest $dll)}|ConvertTo-Json|Set-Content "$root\baseline.json" -Encoding ASCII
    }
    Report ('SUCCESS '+$meta.phase+' r'+$meta.revision+' bookmark+media+startup')
    $port.Close()
    # The script above accepts only the disconnected disposable HRENQA VM.
    Stop-Computer
}catch{
    Report ('FAILED line '+$_.InvocationInfo.ScriptLineNumber+' '+$_.Exception.Message)
    $port.Close()
    throw
}
