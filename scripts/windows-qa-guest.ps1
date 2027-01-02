# Windows PowerShell, disposable QA guest only. All clicks are confined to
# the verified installer or a separate verified browser in this offline guest.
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
function Read-PaneGeometry {
    $list=Invoke-RestMethod -UseBasicParsing -Uri "http://127.0.0.1:$localPort/json/list"
    $cells=@()
    foreach($url in $urls){
        $tab=$list | Where-Object {$_.type -eq 'page' -and $_.url -eq $url} | Select-Object -First 1
        if(!$tab -or !$tab.webSocketDebuggerUrl.StartsWith("ws://127.0.0.1:$localPort/devtools/page/")){return}
        $socket=[Net.WebSockets.ClientWebSocket]::new()
        $socket.Options.Proxy=$null
        try{
            $null=$socket.ConnectAsync([uri]$tab.webSocketDebuggerUrl,[Threading.CancellationToken]::None).GetAwaiter().GetResult()
            $dim=Invoke-TestPage 'document.querySelector("h1")&&document.visibilityState==="visible"?({w:innerWidth,h:innerHeight}):null'
            if(!$dim -or $dim.w -lt 100 -or $dim.h -lt 100){return}
            $cells+=$dim
        }finally{$socket.Dispose()}
    }
    if($cells.Count -eq $urls.Count){return $cells}
}
function Test-PaneResize([int]$Count) {
    if($Count -notin 2,3,4 -or (Get-Window)){throw 'Only a fresh guest window may be used'}
    $profile="$root\PaneTest$Count"
    if(Test-Path $profile){throw 'Use a fresh guest profile'}
    $null=New-Item -ItemType Directory -Path "$profile\Default" -Force
    $urls=@(1..$Count|ForEach-Object {$origin+'/'+$_})
    $data=@{personal_browser=@{saved_split_layouts=@(@{title="PaneTrial$Count";urls=$urls;active=0})}}
    $data|ConvertTo-Json -Compress -Depth 6|Set-Content "$profile\Default\Preferences" -Encoding ASCII
    $flags=@('--no-first-run','--no-default-browser-check','--mute-audio','--disable-background-networking',
        "--user-data-dir=$profile",'--remote-debugging-port=0','--no-proxy-server','--force-renderer-accessibility',
        '--disable-backgrounding-occluded-windows','--disable-features=CalculateNativeWinOcclusion',
        '--window-size=1160,658','--window-position=12,8','--lang=ru',($origin+'/0'))
    $appProcess=Start-Process -FilePath $browser -ArgumentList $flags -WindowStyle Normal -PassThru
    $win=Wait-Result {Get-Window} 'pane test browser'
    $h=$win.MainWindowHandle
    $proc=Get-CimInstance Win32_Process -Filter ('ProcessId='+$win.Id)
    if($win.Id -ne $appProcess.Id -or $win.Path -ne $browser -or !$proc.CommandLine.Contains("--user-data-dir=$profile") -or
       (Get-Digest $browser) -ne $meta.files.'chrome.exe'){throw 'Only the verified guest executable may receive a drag'}
    $null=[QAGuestInput]::SetForegroundWindow($h)
    $localPort=[int](Wait-Result {Get-Content "$profile\DevToolsActivePort" -First 1 -ErrorAction SilentlyContinue} 'pane test port')
    $null=Wait-Result {
        (Invoke-RestMethod -Uri "http://127.0.0.1:$localPort/json/list" -UseBasicParsing) |
          Where-Object {$_.url -eq $origin+'/0' -and $_.title -eq 'QA 0'}
    } 'pane home'
    Start-Sleep -Seconds 2
    [QAGuestInput]::Palette($h,$win.Id,$false)
    $node=[Windows.Automation.AutomationElement]::FromHandle($h)
    $tree=[Windows.Automation.TreeScope]::Descendants
    $null=Wait-Result {
        $items=$node.FindAll($tree,[Windows.Automation.Condition]::TrueCondition)
        $found=@($items|Where-Object {$_.Current.Name -like "*PaneTrial$Count*" -and !$_.Current.IsOffscreen})
        $edits=@($items|Where-Object {$_.Current.ProcessId -eq $win.Id -and $_.Current.ControlType -eq [Windows.Automation.ControlType]::Edit -and $_.Current.HasKeyboardFocus})
        $found.Count -and $edits.Count -eq 1
    } 'pane layout in focused palette' 25
    [QAGuestInput]::Palette($h,$win.Id,$true)
    $cells=@(Wait-Result {Read-PaneGeometry} 'visible panes')
    $cond=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,[Windows.Automation.ControlType]::Slider)
    $howMany=[Math]::Min(2,$Count-1)
    for($i=0;$i -lt $howMany;$i++){
        Start-Sleep -Milliseconds 650
        $dividers=@($node.FindAll($tree,$cond) | Where-Object {!$_.Current.IsOffscreen -and $_.Current.ProcessId -eq $win.Id} | Sort-Object {$_.Current.BoundingRectangle.X})
        if($dividers.Count -ne $howMany){throw 'Missing browser dividers'}
        $r=$dividers[$i].Current.BoundingRectangle
        if($r.Width -lt 2 -or $r.Height -lt 2 -or [Math]::Min($r.Width,$r.Height) -gt 12){throw 'Not a divider'}
        $movesX=$r.Width -lt $r.Height
        $cx=[int]($r.X+$r.Width/2)
        $cy=[int]($r.Y+$r.Height/2)
        Report "Grid $Count left drag $i axisX=$movesX at $cx $cy"
        [QAGuestInput]::Drag($h,$win.Id,$cx,$cy,$movesX)
        Start-Sleep -Milliseconds 850
        $next=@(Wait-Result {Read-PaneGeometry} 'resized cells')
        $pos=0;$neg=0
        $sizes=@()
        for($j=0;$j -lt $Count;$j++){
            $dx=$next[$j].w-$cells[$j].w
            $dy=$next[$j].h-$cells[$j].h
            if(($movesX -and $dy) -or (!$movesX -and $dx)){throw 'Unexpected resize axis'}
            $delta=$dx+$dy
            if($delta -gt 18){$pos++}
            if($delta -lt -18){$neg++}
            $sizes+=[string]$delta
        }
        Report ('Grid delta '+($sizes -join ','))
        $expected=if($Count -eq 4){2}else{1}
        if($pos -ne $expected -or $neg -ne $expected){throw 'Wrong pane motion'}
        $cells=$next
    }
    Report "Pointer resize $Count verified"
    if($Count -eq 2 -and $meta.revision -ge 29){
        [QAGuestInput]::Palette($h,$win.Id,$false)
        $field=Wait-Result {
            $items=$node.FindAll($tree,[Windows.Automation.Condition]::TrueCondition)
            $edits=@($items|Where-Object {$_.Current.ProcessId -eq $win.Id -and $_.Current.ControlType -eq [Windows.Automation.ControlType]::Edit -and $_.Current.HasKeyboardFocus})
            if($edits.Count -ne 1 -or $edits[0].Current.ClassName -eq 'OmniboxViewViews'){return}
            if(!@($items|Where-Object {$_.Current.Name -like '*PaneTrial2*' -and !$_.Current.IsOffscreen}).Count){return}
            $edits[0]
        } 'second palette on verified test browser' 35
        $value=$field.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
        if($value.Current.Value -or !$field.Current.HasKeyboardFocus){throw 'Use only an empty palette'}
        [QAGuestInput]::SearchTerm($h,$win.Id)
        $null=Wait-Result {$value.Current.Value -eq 'resize' -and $field.Current.HasKeyboardFocus} 'test string' 12
        if(!$field.Current.HasKeyboardFocus -or $field.Current.ProcessId -ne $win.Id){throw 'Test field changed'}
        [QAGuestInput]::SearchShortcut($h,$win.Id)
        $page='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/research.html'
        $null=Wait-Result {
            (Invoke-RestMethod -Uri "http://127.0.0.1:$localPort/json/list" -UseBasicParsing) |
                Where-Object {$_.url -eq $page -and $_.title -like 'Поиск по браузеру*'}
        } 'clean search URL after shortcut' 35
        $null=Wait-Result {
            $items=$node.FindAll($tree,[Windows.Automation.Condition]::TrueCondition)
            $term=@($items|Where-Object {$_.Current.AutomationId -eq 'query' -and $_.Current.ProcessId -eq $win.Id})
            if($term.Count -ne 1 -or $term[0].GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value -ne 'resize'){return}
            @($items|Where-Object {$_.Current.Name -match '^Найдено: [1-9]'}).Count -gt 0
        } 'palette query in local results' 35
        Report 'Ctrl+Enter verified with filled search field, local hits and clean URL'
    }
    Close-TestBrowser
}
function Test-GuestIdleLock {
    if($meta.phase -ne 'manual' -or $meta.revision -lt 31 -or (Get-Window) -or
       $root -ne 'C:\HrenQA\ReleaseTest' -or [QAGuestInput]::IsLocked()){
        throw 'Only the unlocked manual QA guest can test idle time'
    }
    $profile="$root\IdleTrial"
    if(Test-Path $profile){throw 'Use a fresh guest profile'}
    $flags=@('--no-first-run','--no-default-browser-check','--mute-audio','--disable-background-networking',
        "--user-data-dir=$profile",'--remote-debugging-port=0','--no-proxy-server','--force-renderer-accessibility',
        '--window-size=1134,654','--window-position=12,8','--lang=en-US','about:blank')
    $appProcess=Start-Process -FilePath $browser -ArgumentList $flags -WindowStyle Normal -PassThru
    $win=Wait-Result {Get-Window} 'idle test browser'
    $h=$win.MainWindowHandle
    $proc=Get-CimInstance Win32_Process -Filter ('ProcessId='+$win.Id)
    if($win.Id -ne $appProcess.Id -or $win.Path -ne $browser -or !$proc.CommandLine.Contains("--user-data-dir=$profile") -or
       (Get-Digest $browser) -ne $meta.files.'chrome.exe' -or (Get-Digest $dll) -ne $meta.files.'chrome.dll'){
        throw 'Only the installed test build may be used for idle simulation'
    }
    $null=[QAGuestInput]::SetForegroundWindow($h)
    $localPort=[int](Wait-Result {Get-Content "$profile\DevToolsActivePort" -First 1 -ErrorAction SilentlyContinue} 'idle port')
    $tab=Wait-Result {
        (Invoke-RestMethod -Uri "http://127.0.0.1:$localPort/json/list" -UseBasicParsing) |
          Where-Object {$_.type -eq 'page' -and $_.url -eq 'about:blank'}|Select-Object -First 1
    } 'fresh idle test page'
    if(!$tab.webSocketDebuggerUrl.StartsWith("ws://127.0.0.1:$localPort/devtools/page/")){throw 'Wrong target'}
    $socket=[Net.WebSockets.ClientWebSocket]::new()
    $socket.Options.Proxy=$null
    try {
        $null=$socket.ConnectAsync([uri]$tab.webSocketDebuggerUrl,[Threading.CancellationToken]::None).GetAwaiter().GetResult()
        Invoke-TestPage -Settings
        Start-Sleep -Seconds 3
        $null=Wait-Result {Invoke-TestPage 'location.href==="chrome://personal-settings/" && document.getElementById("pref-idle-lock")?.value==="0" && document.getElementById("lock-confirm").hidden'} 'idle off by default'
        $ready=Invoke-TestPage '(()=>{const e=document.getElementById("pref-idle-lock");e.value="5";e.dispatchEvent(new Event("change",{bubbles:true}));const b=document.getElementById("lock-apply");b.scrollIntoView({block:"center",behavior:"instant"});return !document.getElementById("lock-confirm").hidden && b.textContent.includes("Windows")})()'
        if(!$ready){throw 'Idle control is missing'}
        Start-Sleep -Milliseconds 850
        $node=[Windows.Automation.AutomationElement]::FromHandle($h)
        # Navigation from an empty tab can leave focus in the address bar.
        # First use the non-committing action and verify both the restored
        # default and actual document focus before enabling Windows lock.
        $cancelCondition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty,'lock-cancel')
        $cancelButton=Wait-Result {
            $available=@($node.FindAll([Windows.Automation.TreeScope]::Descendants,$cancelCondition)|Where-Object {
                $_.Current.ProcessId -eq $win.Id -and $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and
                $_.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and $_.Current.Name -eq 'Cancel'
            })
            if($available.Count -eq 1){$available[0]}
        } 'guest cancel control' 24
        $c=$cancelButton.Current.BoundingRectangle
        $canCancel=Invoke-TestPage '(()=>{const b=document.getElementById("lock-cancel");const r=b.getBoundingClientRect();return location.href==="chrome://personal-settings/" && !document.hidden && document.getElementById("pref-idle-lock").value==="5" && b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()'
        if(!$canCancel -or $c.Width -lt 30 -or $c.Height -lt 15){throw 'Guest cancel target changed'}
        [QAGuestInput]::ConfirmIdle($h,$win.Id,[int]($c.Left+$c.Width/2),[int]($c.Top+$c.Height/2))
        $null=Wait-Result {Invoke-TestPage 'document.hasFocus() && document.activeElement===document.getElementById("pref-idle-lock") && document.querySelector("#lock-confirm").hidden && document.querySelector("#pref-idle-lock").value==="0"'} 'guest cancel and focus' 14
        Report 'Cancel restored default and focus in the guest settings page'
        $ready=Invoke-TestPage '(()=>{const e=document.getElementById("pref-idle-lock");e.value="5";e.dispatchEvent(new Event("change",{bubbles:true}));const b=document.getElementById("lock-apply");b.scrollIntoView({block:"center",behavior:"instant"});return !document.getElementById("lock-confirm").hidden && b.textContent.includes("Windows")})()'
        if(!$ready){throw 'Idle control is missing'}
        Start-Sleep -Milliseconds 850
        $node=[Windows.Automation.AutomationElement]::FromHandle($h)
        $condition=[Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty,'lock-apply')
        $btn=Wait-Result {
            $all=@($node.FindAll([Windows.Automation.TreeScope]::Descendants,$condition)|Where-Object {
                $_.Current.ProcessId -eq $win.Id -and $_.Current.IsEnabled -and !$_.Current.IsOffscreen -and
                $_.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and $_.Current.Name -like '*Windows*'
            })
            if($all.Count -eq 1){$all[0]}
        } 'confirm visible' 30
        $b=$btn.Current.BoundingRectangle
        if($b.Width -lt 50 -or $b.Height -lt 15){throw 'Button geometry'}
        $still=Invoke-TestPage '(()=>{const b=document.getElementById("lock-apply");const r=b.getBoundingClientRect();return location.href==="chrome://personal-settings/" && document.hasFocus() && document.getElementById("pref-idle-lock").value==="5" && b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()'
        if(!$still){throw 'Idle target changed'}
        $elapsed=[Diagnostics.Stopwatch]::StartNew()
        [QAGuestInput]::ConfirmIdle($h,$win.Id,[int]($b.Left+$b.Width/2),[int]($b.Top+$b.Height/2))
        $null=Wait-Result {Invoke-TestPage 'document.querySelector("#lock-confirm").hidden&&!document.querySelector("#pref-idle-lock").disabled&&document.querySelector("#pref-idle-lock").value==="5"'} 'idle setting saved' 12
        Report '5 minute Windows lock enabled by click in the disconnected fresh guest profile'
    }finally{$socket.Dispose()}
    $null=Wait-Result {
        $prefs="$profile\Default\Preferences"
        (Test-Path -LiteralPath $prefs) -and (Select-String -Quiet -LiteralPath $prefs -Pattern '"idle_lock_minutes"\s*:\s*5\s*[,}]')
    } 'persisted idle setting' 25
    $next=60
    while(![QAGuestInput]::IsLocked()){
        if($elapsed.Elapsed.TotalSeconds -gt 410 -or $win.HasExited){throw 'Waiting for idle lock'}
        if($elapsed.Elapsed.TotalSeconds -ge $next){
            Report ('Unlocked at '+[int]$elapsed.Elapsed.TotalSeconds+' seconds')
            $next+=60
        }
        Start-Sleep -Milliseconds 850
    }
    if($elapsed.Elapsed.TotalSeconds -lt 299 -or $win.HasExited){throw 'Premature guest lock'}
    Report ('WTSSessionInfoEx changed from unlocked to locked after '+[int]$elapsed.Elapsed.TotalSeconds+' seconds')
    Close-TestBrowser
    Confirm-Bookmark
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
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint mode);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h,uint msg,IntPtr wp,IntPtr lp);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
    static void CheckBrowser(IntPtr h,int id) {
        uint pid;
        if(h==IntPtr.Zero || h!=GetForegroundWindow() || GetWindowThreadProcessId(h,out pid)==0 || pid!=id)
            throw new Exception("Test browser focus changed");
    }
    public static void Palette(IntPtr top,int id,bool enter) {
        CheckBrowser(top,id);
        if(!enter) {
            if(!PostMessage(top,0x111,(IntPtr)54047,IntPtr.Zero))throw new Exception("Palette command");
        }else if(!PostMessage(top,0x100,(IntPtr)13,(IntPtr)1)||
                 !PostMessage(top,0x101,(IntPtr)13,(IntPtr)unchecked((int)0xc0000001)))
            throw new Exception("Palette selection");
    }
    [DllImport("user32.dll")] static extern void keybd_event(byte key,byte scan,uint flags,UIntPtr info);
    public static void SearchTerm(IntPtr top,int id) {
        foreach(char c in "resize") {
            CheckBrowser(top,id);
            if(!PostMessage(top,0x102,(IntPtr)(int)c,(IntPtr)1))
                throw new Exception("Test string");
        }
    }
    public static void SearchShortcut(IntPtr top,int id) {
        CheckBrowser(top,id);
        keybd_event(17,29,0,UIntPtr.Zero);
        try {
            System.Threading.Thread.Sleep(125);
            CheckBrowser(top,id);
            keybd_event(13,28,0,UIntPtr.Zero);
            keybd_event(13,28,2,UIntPtr.Zero);
        } finally { keybd_event(17,29,2,UIntPtr.Zero); }
    }
    static void Pointer(IntPtr top,int id,int x,int y) {
        CheckBrowser(top,id);
        if(GetAncestor(WindowFromPoint(new Point{x=x,y=y}),2)!=top || !SetCursorPos(x,y))
            throw new Exception("Pointer outside the test browser");
        System.Threading.Thread.Sleep(125);
    }
    // The test only observes the Windows session state. The browser has
    // to request its own lock through the normal, opt-in preference.
    [DllImport("wtsapi32.dll", EntryPoint="WTSQuerySessionInformationW")]
    static extern bool QuerySession(IntPtr server, int id, int kind,
                                    out IntPtr data, out int bytes);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr data);
    public static bool IsLocked() {
        int id = System.Diagnostics.Process.GetCurrentProcess().SessionId;
        IntPtr data; int size;
        if(!Environment.Is64BitProcess || id<=0 ||
           !QuerySession(IntPtr.Zero,id,25,out data,out size))
            throw new Exception("WTS session unavailable");
        try {
            // WTSINFOEXW.Level == 1, followed by the 8-byte aligned union
            // WTSINFOEX_LEVEL_W. Check the session id before using SessionFlags.
            if(size<20 || Marshal.ReadInt32(data)!=1 || Marshal.ReadInt32(data,8)!=id)
                throw new Exception("Unexpected WTSSessionInfoEx layout");
            int flags = Marshal.ReadInt32(data,16);
            if(flags!=0 && flags!=1)throw new Exception("Unknown session state");
            return flags==0;
        } finally { WTSFreeMemory(data); }
    }
    public static void ConfirmIdle(IntPtr top,int id,int x,int y) {
        Pointer(top,id,x,y);
        CheckBrowser(top,id);
        if(IsLocked() || GetAncestor(WindowFromPoint(new Point{x=x,y=y}),2)!=top)
            throw new Exception("Idle confirmation target changed");
        mouse_event(2,0,0,0,UIntPtr.Zero);
        mouse_event(4,0,0,0,UIntPtr.Zero);
    }
    public static void Drag(IntPtr top,int id,int x,int y,bool movesX) {
        Pointer(top,id,x,y);
        CheckBrowser(top,id);
        mouse_event(2,0,0,0,UIntPtr.Zero);
        try {
            System.Threading.Thread.Sleep(170);
            for(int j=1;j<=6;j++)Pointer(top,id,x+(movesX?8*j:0),y+(movesX?0:8*j));
        } finally { mouse_event(4,0,0,0,UIntPtr.Zero); }
    }
    static System.Net.Sockets.TcpListener listener;
    public static int Serve() {
        var local=new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback,0);
        local.Start(); listener=local;
        System.Threading.ThreadPool.QueueUserWorkItem(delegate(object state){
            try{
                for(int n=0;n<150;n++){
                    var client=local.AcceptTcpClient();
                    System.Threading.ThreadPool.QueueUserWorkItem(delegate(object obj){
                        using(var c=(System.Net.Sockets.TcpClient)obj){
                            try {
                                c.ReceiveTimeout=10000;c.SendTimeout=5000;
                                var stream=c.GetStream();
                                var buffer=new byte[4096];
                                int count=stream.Read(buffer,0,buffer.Length);
                                if(count<=0)return;
                                var request=System.Text.Encoding.ASCII.GetString(buffer,0,count);
                                if(!request.StartsWith("GET /"))return;
                                string index=request.Length>5 ? request.Substring(5,1) : "0";
                                if(!"01234".Contains(index))index="0";
                                string body="<!doctype html><meta charset=utf-8><title>QA "+index+"</title><body style='background:#e8effb;font:24px Segoe UI;padding:7%'><h1>Page "+index+"</h1>Pane resize test";
                                var bytes=System.Text.Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: "+body.Length+"\r\nConnection: close\r\n\r\n"+body);
                                stream.Write(bytes,0,bytes.Length);
                            }catch(System.IO.IOException){}
                             catch(System.Net.Sockets.SocketException){}
                        }
                    },client);
                }
            }catch(System.Net.Sockets.SocketException){}
             catch(ObjectDisposedException){}
        });
        return ((System.Net.IPEndPoint)local.LocalEndpoint).Port;
    }
    public static void StopPages() {if(listener!=null)listener.Stop();}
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
    if($meta.phase -eq 'manual' -and $meta.revision -ge 28){
        $origin='http://127.0.0.1:'+([QAGuestInput]::Serve())
        try {foreach($panes in 2,3,4){Test-PaneResize $panes}}
        finally {[QAGuestInput]::StopPages()}
        Confirm-Bookmark
        if($meta.revision -ge 31){Test-GuestIdleLock}
    }
    if($meta.phase -eq 'prepare'){
        @{revision=$meta.revision;dll=(Get-Digest $dll)}|ConvertTo-Json|Set-Content "$root\baseline.json" -Encoding ASCII
    }
    # The locked, offline manual test has no reusable state. The browser
    # already exited normally. Do not unlock the guest or force a shutdown.
    if($meta.phase -eq 'manual' -and $meta.revision -ge 31){
        if(![QAGuestInput]::IsLocked() -or (Get-Window)){throw 'Invalid end state for idle check'}
        Confirm-Bookmark
        Report 'Locked QA overlay complete with test browser closed'
        Report ('SUCCESS manual r'+$meta.revision+' bookmark+media+startup')
        $port.Close()
        return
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
