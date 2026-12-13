$ErrorActionPreference = 'Stop'

[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)

[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing

Add-Type @"

using System;

using System.Runtime.InteropServices;



public static class Stage2Win32 {
  [DllImport("user32.dll")]
  public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);

  [StructLayout(LayoutKind.Sequential)]

  public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X, Y; }



  [StructLayout(LayoutKind.Sequential)]

  public struct INPUT {

    public uint type;

    public InputUnion U;

  }



  [StructLayout(LayoutKind.Explicit)]

  public struct InputUnion {

    [FieldOffset(0)] public MOUSEINPUT mi;

    [FieldOffset(0)] public KEYBDINPUT ki;

  }



  [StructLayout(LayoutKind.Sequential)]

  public struct MOUSEINPUT {

    public int dx, dy;

    public uint mouseData, dwFlags, time;

    public IntPtr dwExtraInfo;

  }



  [StructLayout(LayoutKind.Sequential)]

  public struct KEYBDINPUT {

    public ushort wVk, wScan;

    public uint dwFlags, time;

    public IntPtr dwExtraInfo;

  }



  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);

  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool altTab);

  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wp, IntPtr lp);
  public static bool TestWheel(IntPtr hwnd, uint pid, int delta) {
    RECT rect;
    if (!MatchesProcess(hwnd,pid) || hwnd!=GetForegroundWindow() ||
        !GetWindowRect(hwnd,out rect) || delta < -1440 || delta > 1440) return false;
    int x=(rect.Left+rect.Right)/2,y=(rect.Top+rect.Bottom)/2;
    return OwnsPoint(x,y,pid) && PostMessage(hwnd,0x20A,(IntPtr)(delta<<16),
        (IntPtr)((x&65535)|(y<<16)));
  }
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(
      IntPtr hwnd, int attribute, out RECT rect, int size);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
  [DllImport("gdi32.dll")] public static extern uint GetPixel(IntPtr dc, int x, int y);

  public static uint ScreenColor(int x, int y) {
    IntPtr dc = GetDC(IntPtr.Zero);
    if (dc == IntPtr.Zero) return UInt32.MaxValue;
    try { return GetPixel(dc, x, y); }
    finally { ReleaseDC(IntPtr.Zero, dc); }
  }

  public static bool MatchesProcess(IntPtr hwnd, uint expectedPid) {
    uint pid;
    return hwnd != IntPtr.Zero &&
        GetWindowThreadProcessId(hwnd, out pid) != 0 && pid == expectedPid;
  }

  public static bool OwnsPoint(int x, int y, uint expectedPid) {
    return MatchesProcess(WindowFromPoint(new POINT { X = x, Y = y }), expectedPid);
  }

  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);

  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);

  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();



  [DllImport("user32.dll")] public static extern bool SetWindowPos(
      IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);

  // A real click is sometimes required by Windows foreground restrictions.
  // Bring only the fresh fixture window above other windows and verify ownership
  // of the point before issuing input. Always restore the normal stacking level.
  public static void FocusFixture(IntPtr hwnd, uint pid) {
    RECT bounds;
    if (!MatchesProcess(hwnd, pid) || MatchesProcess(GetForegroundWindow(), pid) ||
        !GetWindowRect(hwnd, out bounds)) return;
    const uint flags = 0x0001 | 0x0002 | 0x0010; // NOSIZE | NOMOVE | NOACTIVATE
    if (!SetWindowPos(hwnd, new IntPtr(-1), 0, 0, 0, 0, flags)) return;
    try {
      int x = (bounds.Left + bounds.Right) / 2;
      int y = (bounds.Top + bounds.Bottom) / 2;
      if (OwnsPoint(x, y, pid)) ClickAt(x, y, false);
    } finally {
      SetWindowPos(hwnd, new IntPtr(-2), 0, 0, 0, 0, flags);
    }
  }

  public static void ForceForeground(IntPtr hWnd) {

    if (IsIconic(hWnd)) ShowWindow(hWnd, 9);

    BringWindowToTop(hWnd);

    IntPtr fg = GetForegroundWindow();

    uint pid;

    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out pid) : 0;

    uint curThread = GetCurrentThreadId();

    if (fgThread != 0 && fgThread != curThread) {

      AttachThreadInput(curThread, fgThread, true);

    }

    SetForegroundWindow(hWnd);

    if (fgThread != 0 && fgThread != curThread) {

      AttachThreadInput(curThread, fgThread, false);

    }

  }



  public static void ClickAt(int x, int y, bool rightButton) {

    SetCursorPos(x, y);

    System.Threading.Thread.Sleep(25);

    INPUT[] inputs = new INPUT[2];

    inputs[0].type = 0;

    inputs[0].U.mi.dwFlags = rightButton ? 0x0008u : 0x0002u;

    inputs[1].type = 0;

    inputs[1].U.mi.dwFlags = rightButton ? 0x0010u : 0x0004u;

    SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));

  }



  public static void MoveSmooth(int x, int y) {

    SetCursorPos(x + 1, y + 1);

    INPUT[] inputs = new INPUT[2];

    inputs[0].type = 0;

    inputs[0].U.mi.dx = 1;

    inputs[0].U.mi.dy = 0;

    inputs[0].U.mi.dwFlags = 0x0001; // MOVE

    inputs[1].type = 0;

    inputs[1].U.mi.dx = -1;

    inputs[1].U.mi.dy = -1;

    inputs[1].U.mi.dwFlags = 0x0001; // MOVE

    SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));

    SetCursorPos(x, y);

  }



  public static void DragBetween(int x1, int y1, int x2, int y2, int steps) {

    SetCursorPos(x1, y1);

    System.Threading.Thread.Sleep(30);

    INPUT down = new INPUT();

    down.type = 0;

    down.U.mi.dwFlags = 0x0002;

    SendInput(1, new INPUT[] { down }, Marshal.SizeOf(typeof(INPUT)));

    System.Threading.Thread.Sleep(30);

    for (int i = 1; i <= steps; i++) {

      int cx = x1 + ((x2 - x1) * i) / steps;

      int cy = y1 + ((y2 - y1) * i) / steps;

      SetCursorPos(cx, cy);

      System.Threading.Thread.Sleep(18);

    }

    INPUT up = new INPUT();

    up.type = 0;

    up.U.mi.dwFlags = 0x0004;

    SendInput(1, new INPUT[] { up }, Marshal.SizeOf(typeof(INPUT)));

  }



  public static void SendVkCombo(ushort[] vks) {

    INPUT[] inputs = new INPUT[vks.Length * 2];

    for (int i = 0; i < vks.Length; i++) {

      inputs[i].type = 1;

      inputs[i].U.ki.wVk = vks[i];

      inputs[i].U.ki.wScan = (ushort)MapVirtualKey(vks[i], 0);

      inputs[i].U.ki.dwFlags = 0;

    }

    for (int i = 0; i < vks.Length; i++) {

      int idx = vks.Length + i;

      ushort vk = vks[vks.Length - 1 - i];

      inputs[idx].type = 1;

      inputs[idx].U.ki.wVk = vk;

      inputs[idx].U.ki.wScan = (ushort)MapVirtualKey(vk, 0);

      inputs[idx].U.ki.dwFlags = 0x0002; // KEYUP

    }

    SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));

  }



  public static void SendUnicodeString(string s) {

    INPUT[] inputs = new INPUT[s.Length * 2];

    for (int i = 0; i < s.Length; i++) {

      ushort ch = (ushort)s[i];

      inputs[2 * i].type = 1;

      inputs[2 * i].U.ki.wScan = ch;

      inputs[2 * i].U.ki.dwFlags = 0x0004; // UNICODE

      inputs[2 * i + 1].type = 1;

      inputs[2 * i + 1].U.ki.wScan = ch;

      inputs[2 * i + 1].U.ki.dwFlags = 0x0004 | 0x0002;

    }

    SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));

  }

}

"@



[void][Stage2Win32]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
$inputPid = 0

function Get-MainWindow([int]$targetPid) {
  $handle = (Get-Process -Id $targetPid -ErrorAction SilentlyContinue).MainWindowHandle
  if ($handle -and [Stage2Win32]::MatchesProcess($handle, [uint32]$targetPid)) {
    return [System.Windows.Automation.AutomationElement]::FromHandle($handle)
  }


  $cond = New-Object System.Windows.Automation.PropertyCondition(

    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $targetPid)

  $wins = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(

    [System.Windows.Automation.TreeScope]::Children, $cond)

  for ($i = 0; $i -lt $wins.Count; $i++) {

    $w = $wins.Item($i)

    $r = $w.Current.BoundingRectangle

    if ($r.Width -gt 200 -and $r.Height -gt 200) { return $w }

  }

  return $null

}



function To-NodeInfo($el) {

  $r = $el.Current.BoundingRectangle

  $w = [double]::IsInfinity($r.Width) ? 0 : [int][Math]::Round($r.Width)

  $h = [double]::IsInfinity($r.Height) ? 0 : [int][Math]::Round($r.Height)

  return @{

    name = $el.Current.Name

    controlType = $el.Current.ControlType.ProgrammaticName

    className = $el.Current.ClassName

    automationId = $el.Current.AutomationId

    isOffscreen = [bool]$el.Current.IsOffscreen

    hasFocus = [bool]$el.Current.HasKeyboardFocus
    isEnabled = [bool]$el.Current.IsEnabled

    rect = @{

      left = [double]::IsInfinity($r.Left) ? 0 : [int][Math]::Round($r.Left)

      top = [double]::IsInfinity($r.Top) ? 0 : [int][Math]::Round($r.Top)

      right = [double]::IsInfinity($r.Right) ? 0 : [int][Math]::Round($r.Right)

      bottom = [double]::IsInfinity($r.Bottom) ? 0 : [int][Math]::Round($r.Bottom)

      width = $w

      height = $h

    }

  }

}



$vkMap = @{
  CTRL = 0x11; ALT = 0x12; SHIFT = 0x10;
  ENTER = 0x0D; ESC = 0x1B; ESCAPE = 0x1B; TAB = 0x09; BACKSPACE = 0x08; BACK = 0x08;
  SPACE = 0x20; DELETE = 0x2E; HOME = 0x24; END = 0x23;
  UP = 0x26; DOWN = 0x28; LEFT = 0x25; RIGHT = 0x27;
  F1 = 0x70; F2 = 0x71; F3 = 0x72; F4 = 0x73; F5 = 0x74; F6 = 0x75;
  F7 = 0x76; F8 = 0x77; F9 = 0x78; F10 = 0x79; F11 = 0x7A; F12 = 0x7B;
}
foreach ($c in 0x30..0x39) { $vkMap[[string][char]$c] = $c }
foreach ($c in 0x41..0x5A) { $vkMap[[string][char]$c] = $c }



while (($line = [Console]::In.ReadLine()) -ne $null) {

  if ([string]::IsNullOrWhiteSpace($line)) { continue }

  try {

    $req = ConvertFrom-Json $line

    $cmd = $req.cmd

    if ($cmd -eq 'ping') {

      Write-Output (ConvertTo-Json @{ok = $true} -Compress)

      continue

    }

    if ($cmd -eq 'focusWindow' -or $cmd -eq 'windowInfo') {
      $win = Get-MainWindow ([int]$req.pid)
      if (-not $win) { Write-Output (ConvertTo-Json @{ok = $false; error = 'no_window'} -Compress); continue }
      $hwnd = [IntPtr][int64]$win.Current.NativeWindowHandle
      if ($cmd -eq 'focusWindow') {
        [Stage2Win32]::ForceForeground($hwnd)
        $inputPid = [int]$req.pid
        if ($req.focusFixture) { [Stage2Win32]::FocusFixture($hwnd, [uint32]$inputPid) }
      }
      $rect = New-Object Stage2Win32+RECT
      [void][Stage2Win32]::GetWindowRect($hwnd, [ref]$rect)
      $crect = New-Object Stage2Win32+RECT
      [void][Stage2Win32]::GetClientRect($hwnd, [ref]$crect)
      $cpt = New-Object Stage2Win32+POINT
      $cpt.X = 0; $cpt.Y = 0
      [void][Stage2Win32]::ClientToScreen($hwnd, [ref]$cpt)
      $fg = [Stage2Win32]::MatchesProcess([Stage2Win32]::GetForegroundWindow(), [uint32]$req.pid)
      Write-Output (ConvertTo-Json @{
        ok = $true
        foreground = $fg
        rect = @{
          left = $rect.Left; top = $rect.Top; right = $rect.Right; bottom = $rect.Bottom
          width = ($rect.Right - $rect.Left); height = ($rect.Bottom - $rect.Top)
        }
        client = @{
          left = $cpt.X; top = $cpt.Y
          right = ($cpt.X + $crect.Right); bottom = ($cpt.Y + $crect.Bottom)
          width = $crect.Right; height = $crect.Bottom
        }
      } -Depth 4 -Compress)
      continue
    }

    if ($cmd -in 'moveMouse','clickPoint','drag','keys','typeText') {
      $fg = [Stage2Win32]::GetForegroundWindow()
      if (-not [Stage2Win32]::MatchesProcess($fg, [uint32]$inputPid)) { throw 'Test browser is not foreground' }
      if ($cmd -eq 'clickPoint' -and -not [Stage2Win32]::OwnsPoint([int]$req.x, [int]$req.y, [uint32]$inputPid)) {
        throw 'Click point is outside the test browser'
      }
      if ($cmd -eq 'drag' -and -not [Stage2Win32]::OwnsPoint([int]$req.x1, [int]$req.y1, [uint32]$inputPid)) {
        throw 'Drag start is outside the test browser'
      }
    }
    if ($cmd -eq 'windowPixel') {
      $win = Get-MainWindow ([int]$req.pid)
      if (-not $win) { throw 'No test window' }
      $hwnd = [IntPtr][int64]$win.Current.NativeWindowHandle
      $rect = New-Object Stage2Win32+RECT
      [void][Stage2Win32]::GetWindowRect($hwnd, [ref]$rect)
      $bitmap = [Drawing.Bitmap]::new($rect.Right - $rect.Left, $rect.Bottom - $rect.Top)
      try {
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        try {
          $dc = $graphics.GetHdc()
          try {
            if (-not [Stage2Win32]::PrintWindow($hwnd, $dc, 2)) { throw 'PrintWindow failed' }
          } finally { $graphics.ReleaseHdc($dc) }
        } finally { $graphics.Dispose() }
        if ($req.path) { $bitmap.Save($req.path, [Drawing.Imaging.ImageFormat]::Png) }
        $pixel = $bitmap.GetPixel([int]$req.x - $rect.Left, [int]$req.y - $rect.Top)
        Write-Output (ConvertTo-Json @{ok = $true; color = [Drawing.ColorTranslator]::ToWin32($pixel)} -Compress)
      } finally { $bitmap.Dispose() }
      continue
    }
    if ($cmd -eq 'captureWindow') {
      $hwnd = [Stage2Win32]::GetForegroundWindow()
      if (-not [Stage2Win32]::MatchesProcess($hwnd, [uint32]$inputPid)) {
        throw 'Test browser is not foreground'
      }
      if ($req.fixtureFrame) {
        $main = Get-MainWindow ([int]$req.pid)
        if (-not $main) { throw 'Fixture window missing' }
        $hwnd = [IntPtr][int64]$main.Current.NativeWindowHandle
        if (-not [Stage2Win32]::MatchesProcess($hwnd,[uint32]$inputPid)) {
          throw 'The main window does not belong to the fixture'
        }
      }
      $rect = New-Object Stage2Win32+RECT
      if (-not [Stage2Win32]::GetWindowRect($hwnd, [ref]$rect)) {
        throw 'Unable to locate the test window'
      }
      if ($req.visibleFrameOnly) {
        $frame = New-Object Stage2Win32+RECT
        # DWMWA_EXTENDED_FRAME_BOUNDS excludes the transparent resize margins.
        if ([Stage2Win32]::DwmGetWindowAttribute($hwnd, 9, [ref]$frame, 16) -eq 0) {
          $rect = $frame
        }
      }
      if (($rect.Right - $rect.Left) -le 0 -or ($rect.Bottom - $rect.Top) -le 0) {
        throw 'Test window has empty bounds'
      }
      $bitmap = [Drawing.Bitmap]::new(
          ($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top))
      try {
        $graphics = [Drawing.Graphics]::FromImage($bitmap)
        try {
          if ($req.fixtureFrame) {
            for ($x = $rect.Left + 18; $x -lt $rect.Right - 14; $x += 60) {
              for ($y = $rect.Top + 18; $y -lt $rect.Bottom - 14; $y += 60) {
                if (-not [Stage2Win32]::OwnsPoint($x, $y, [uint32]$inputPid)) {
                  throw 'The test frame is obscured'
                }
              }
            }
          }
          $graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bitmap.Size)
        } finally {
          $graphics.Dispose()
        }
        $bitmap.Save([string]$req.path, [Drawing.Imaging.ImageFormat]::Png)
      } finally {
        $bitmap.Dispose()
      }
      Write-Output (ConvertTo-Json @{ok = $true} -Compress)
      continue
    }
    if ($cmd -eq 'screenColor') {
      $x = [int]$req.x
      $y = [int]$req.y
      if (-not [Stage2Win32]::OwnsPoint($x, $y, [uint32]$inputPid)) { throw 'Sample point is outside the test browser' }
      Write-Output (ConvertTo-Json @{ok = $true; color = [Stage2Win32]::ScreenColor($x, $y)} -Compress)
      continue
    }
    if ($cmd -eq 'moveMouse') {

      [Stage2Win32]::MoveSmooth([int]$req.x, [int]$req.y)

      Write-Output (ConvertTo-Json @{ok = $true} -Compress)

      continue

    }

    if ($cmd -eq 'clickPoint') {

      [Stage2Win32]::ClickAt([int]$req.x, [int]$req.y, [bool]$req.rightButton)

      Write-Output (ConvertTo-Json @{ok = $true} -Compress)

      continue

    }

    if ($cmd -eq 'drag') {

      [Stage2Win32]::DragBetween([int]$req.x1, [int]$req.y1, [int]$req.x2, [int]$req.y2, [int]($req.steps ? $req.steps : 12))

      Write-Output (ConvertTo-Json @{ok = $true} -Compress)

      continue

    }

    if ($cmd -eq 'testWheel') {
      $win = Get-MainWindow ([int]$req.pid)
      if (!$win -or $inputPid -ne $req.pid -or ![Stage2Win32]::TestWheel(
          [IntPtr][int64]$win.Current.NativeWindowHandle,[uint32]$inputPid,[int]$req.delta)) {
        throw 'Wheel target is not the active test browser'
      }
      Write-Output (ConvertTo-Json @{ok = $true} -Compress)
      continue
    }
    if ($cmd -eq 'keys') {

      $codes = @()

      foreach ($k in $req.keys) { $codes += [uint16]$vkMap[$k.ToUpper()] }

      [Stage2Win32]::SendVkCombo([uint16[]]$codes)

      Write-Output (ConvertTo-Json @{ok = $true} -Compress)

      continue

    }

    if ($cmd -eq 'typeText') {

      [Stage2Win32]::SendUnicodeString([string]$req.text)

      Write-Output (ConvertTo-Json @{ok = $true} -Compress)

      continue

    }

    if ($cmd -eq 'focusedInfo') {

      $el = [System.Windows.Automation.AutomationElement]::FocusedElement

      if (-not $el) { Write-Output (ConvertTo-Json @{ok = $true; item = $null} -Compress); continue }

      Write-Output (ConvertTo-Json @{ok = $true; item = (To-NodeInfo $el)} -Compress)

      continue

    }

    if ($cmd -eq 'find') {

      $win = Get-MainWindow ([int]$req.pid)

      if (-not $win) { Write-Output (ConvertTo-Json @{ok = $false; error = 'no_window'} -Compress); continue }

      $condition = [System.Windows.Automation.Condition]::TrueCondition
      if ($req.name) {
        $condition = [System.Windows.Automation.PropertyCondition]::new(
          [System.Windows.Automation.AutomationElement]::NameProperty, [string]$req.name,
          [System.Windows.Automation.PropertyConditionFlags]::IgnoreCase)
      }
      $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)

      $out = New-Object System.Collections.Generic.List[object]

      for ($i = 0; $i -lt $all.Count; $i++) {

        $el = $all.Item($i)

        $ct = $el.Current.ControlType.ProgrammaticName

        $nm = $el.Current.Name

        if ($req.className -and $el.Current.ClassName -ne $req.className) { continue }
        if ($req.controlType -and $ct -ne $req.controlType) { continue }

        if ($req.name -and $nm -ne $req.name) { continue }

        if ($req.nameContains -and ($null -eq $nm -or -not $nm.Contains([string]$req.nameContains))) { continue }

        $info = To-NodeInfo $el

        if ($req.onlyVisible -and ($info.isOffscreen -or $info.rect.width -le 0 -or $info.rect.height -le 0)) { continue }

        $out.Add($info)

      }

      Write-Output (ConvertTo-Json @{ok = $true; items = $out} -Depth 6 -Compress)

      continue

    }

    if ($cmd -eq 'activate') {
      $win = Get-MainWindow ([int]$req.pid)
      if (-not $win) { Write-Output (ConvertTo-Json @{ok = $false; error = 'no_window'} -Compress); continue }
      $name = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::NameProperty, [string]$req.name)
      if ($req.includeOwnedWindows) {
        $condition = [System.Windows.Automation.PropertyCondition]::new(
          [System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$req.pid)
        $roots = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
          [System.Windows.Automation.TreeScope]::Children, $condition)
        $items = @($roots | ForEach-Object {
          $_.FindAll([System.Windows.Automation.TreeScope]::Subtree, $name)
        } | ForEach-Object { $_ })
      } else {
        $items = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $name)
      }
      $activated = $false
      for ($i = 0; $i -lt $items.Count; $i++) {
        $el = $items.Item($i)
        if ($el.Current.ControlType.ProgrammaticName -ne $req.controlType -or
            $el.Current.IsOffscreen -or -not $el.Current.IsEnabled) { continue }
        $pattern = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
          $pattern.Invoke()
          $activated = $true
          break
        }
        if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
          $pattern.Select()
          $activated = $true
          break
        }
      }
      Write-Output (ConvertTo-Json @{ok = $true; activated = $activated} -Compress)
      continue
    }

    if ($cmd -eq 'selectionItem') {
      $win = Get-MainWindow ([int]$req.pid)
      if (-not $win) { Write-Output (ConvertTo-Json @{ok = $false; error = 'no_window'} -Compress); continue }
      $name = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::NameProperty, [string]$req.name)
      $items = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $name)
      $pattern = $null
      for ($i = 0; $i -lt $items.Count; $i++) {
        $el = $items.Item($i)
        if ($el.Current.ControlType -eq [System.Windows.Automation.ControlType]::ListItem -and
            $el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
          break
        }
      }
      if (-not $pattern) { Write-Output (ConvertTo-Json @{ok = $true; found = $false} -Compress); continue }
      $selected = $pattern.Current.IsSelected
      if ($req.select) { $pattern.Select() }
      Write-Output (ConvertTo-Json @{ok = $true; found = $true; selected = $selected} -Compress)
      continue
    }

    if ($cmd -eq 'toolbarChildren') {

      $win = Get-MainWindow ([int]$req.pid)

      if (-not $win) { Write-Output (ConvertTo-Json @{ok = $false; error = 'no_window'} -Compress); continue }

      $anchorCond = New-Object System.Windows.Automation.PropertyCondition(

        [System.Windows.Automation.AutomationElement]::NameProperty, 'Боковая панель')

      $anchor = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $anchorCond)

      if (-not $anchor) { Write-Output (ConvertTo-Json @{ok = $true; items = @()} -Compress); continue }

      $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker

      $parent = $walker.GetParent($anchor)

      $items = @()

      $child = $walker.GetFirstChild($parent)

      while ($child) {

        $info = To-NodeInfo $child

        if (-not $info.isOffscreen -and $info.rect.width -gt 0 -and $info.rect.height -gt 0) {

          $items += $info

        }

        $child = $walker.GetNextSibling($child)

      }

      Write-Output (ConvertTo-Json @{ok = $true; items = ($items | Sort-Object { $_.rect.left })} -Depth 6 -Compress)

      continue

    }

    Write-Output (ConvertTo-Json @{ok = $false; error = "unknown_cmd:$cmd"} -Compress)

  } catch {

    Write-Output (ConvertTo-Json @{ok = $false; error = $_.Exception.Message} -Compress)

  }

}
