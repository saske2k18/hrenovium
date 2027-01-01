param([int]$BrowserPid,[string]$Exe,[string]$TempProfile,[string]$Dir,[ValidateSet('palette','enter','vertical','measure','left','other','shot')][string]$Op,[int]$Count,[string]$Name)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PaneTest {
 [StructLayout(LayoutKind.Sequential)] public struct Rect {public int X,Y,Right,Bottom;}
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint id);
 [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h,uint msg,IntPtr wp,IntPtr lp);
 [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
 delegate bool Callback(IntPtr h,IntPtr l);
 [DllImport("user32.dll")] static extern bool EnumWindows(Callback a,IntPtr l);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
 public static IntPtr[] List(int id) {
  var handles=new System.Collections.Generic.List<IntPtr>();
  EnumWindows((win,a)=>{ if(Ours(win,id)&&IsWindowVisible(win))handles.Add(win);return true;},IntPtr.Zero);
  return handles.ToArray();
 }
 public static bool Ours(IntPtr h,int id) {
  uint got;
  return h!=IntPtr.Zero && GetWindowThreadProcessId(h,out got)!=0 && got==id;
 }
 public static void Post(IntPtr h,int id,int cmd) {
  if(!Ours(h,id))throw new Exception("Target lost");
  if(!PostMessage(h,0x111,(IntPtr)cmd,IntPtr.Zero))throw new Exception("No menu");
 }
 [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
 [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformation(IntPtr handle,int index,System.Text.StringBuilder info,int size,out int count);
 static string Desktop(uint thread){
  int size; var text=new System.Text.StringBuilder(128);
  if(!GetUserObjectInformation(GetThreadDesktop(thread),2,text,256,out size))return "";
  return text.ToString();
 }
 public static bool Active(IntPtr h,int id) {
  if(!Ours(h,id))return false;
  if(GetForegroundWindow()==h)return true;
  uint pid;
  var desk=Desktop(GetWindowThreadProcessId(h,out pid));
  return pid==id && System.Text.RegularExpressions.Regex.IsMatch(desk,"^HrenOviumTest[0-9a-f]{16}$") && Desktop(GetCurrentThreadId())==desk;
 }
 public static void Key(IntPtr h,int id,int code) {
  if(!Active(h,id))throw new Exception("Wrong focus");
  if(!PostMessage(h,0x100,(IntPtr)code,(IntPtr)1)||!PostMessage(h,0x101,(IntPtr)code,(IntPtr)unchecked((int)0xc0000001)))throw new Exception("Keyboard message");
 }
 public static bool Capture(IntPtr h,int id,IntPtr dc){return Ours(h,id)&&PrintWindow(h,dc,2);}
}
'@
$null=[PaneTest]::SetProcessDPIAware()
$proc=Get-Process -Id $BrowserPid
$rootPath=[IO.Path]::GetFullPath($TempProfile)
$dirParent=Split-Path $rootPath -Parent
if(!$rootPath.StartsWith([IO.Path]::GetTempPath(),[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $rootPath -Leaf) -notmatch '^hr-panes-[a-zA-Z0-9_-]+$' -or
    $proc.Path -ne [IO.Path]::GetFullPath($Exe) -or $proc.Name -ne 'chrome' -or
    $proc.Path -like '*\out\Default\*'){throw 'Only an isolated test browser is allowed'}
$cmd=(Get-CimInstance Win32_Process -Filter "ProcessId=$BrowserPid").CommandLine
if(!$cmd.Contains("--user-data-dir=$rootPath") -or !$cmd.Contains("--remote-debugging-port=0")){throw 'Wrong test profile'}
$large=@([PaneTest]::List($BrowserPid)|Where-Object {$b=New-Object PaneTest+Rect;[PaneTest]::GetWindowRect($_,[ref]$b) -and ($b.Right-$b.X) -gt 670 -and ($b.Bottom-$b.Y) -gt 440}|Sort-Object {$b=New-Object PaneTest+Rect;$null=[PaneTest]::GetWindowRect($_,[ref]$b);$b.Right-$b.X} -Descending)
if(!$large.Count){throw 'No visible test browser frame'}
$h=$large[0]
if(![PaneTest]::Ours($h,$BrowserPid)){throw 'Missing test window'}
$elt=[Windows.Automation.AutomationElement]
$tree=[Windows.Automation.TreeScope]
if($Op -eq 'palette'){[PaneTest]::Post($h,$BrowserPid,54047);return}
if($Op -eq 'vertical'){[PaneTest]::Post($h,$BrowserPid,34058);return}
if($Op -eq 'shot'){
 if($Name -notmatch '^[a-z0-9-]+$'){throw 'image'}
 $r=New-Object PaneTest+Rect
 if(![PaneTest]::GetWindowRect($h,[ref]$r)){throw 'bounds'}
 $bmp=[Drawing.Bitmap]::new($r.Right-$r.X,$r.Bottom-$r.Y)
 $g=[Drawing.Graphics]::FromImage($bmp)
 $dc=$g.GetHdc()
 try {if(![PaneTest]::Capture($h,$BrowserPid,$dc)){throw 'capture'}}
 finally{$g.ReleaseHdc($dc);$g.Dispose()}
 $bmp.Save((Join-Path $Dir "$Name.png"),[Drawing.Imaging.ImageFormat]::Png)
 $bmp.Dispose()
 return
}
if($Op -eq 'enter'){
 if(![PaneTest]::Active($h,$BrowserPid)){throw 'Only the focused test window is allowed'}
 $w=$elt::FromHandle($h)
 $all=$w.FindAll($tree::Descendants, [Windows.Automation.Condition]::TrueCondition)
 $matchesFound=@($all|Where-Object {$_.Current.Name -like "*PaneTrial$Count*" -and !$_.Current.IsOffscreen})
 $edits=@($all|Where-Object {$_.Current.ProcessId -eq $BrowserPid -and $_.Current.ControlType -eq [Windows.Automation.ControlType]::Edit -and $_.Current.HasKeyboardFocus})
 if(!$matchesFound.Count -or $edits.Count -ne 1){throw 'Expected layout and focused command search'}
 [PaneTest]::Key($h,$BrowserPid,13)
 return
}
$root=$elt::FromHandle($h)
$cond=[Windows.Automation.PropertyCondition]::new($elt::ControlTypeProperty,[Windows.Automation.ControlType]::Slider)
$all=$root.FindAll($tree::Descendants,$cond)
$handles=@($all|Where-Object {!$_.Current.IsOffscreen -and $_.Current.ProcessId -eq $BrowserPid -and $_.Current.BoundingRectangle.Width -gt 0}|Sort-Object {$_.Current.BoundingRectangle.X})
if($Op -eq 'measure'){
 [pscustomobject]@{count=$handles.Count;rects=@($handles|ForEach-Object {$r=$_.Current.BoundingRectangle;@{w=[int]$r.Width;h=[int]$r.Height}})}|ConvertTo-Json -Compress -Depth 4
 return
}
$which=if($Op -eq 'other'){1}else{0}
if($handles.Count -ne [Math]::Min(2,$Count-1) -or $handles.Count -le $which){throw 'Wrong dividers'}
$target=$handles[$which]
if(![PaneTest]::Active($h,$BrowserPid)){throw 'Suspended during focus change'}
$target.SetFocus()
Start-Sleep -Milliseconds 150
if(!$target.Current.HasKeyboardFocus){throw 'Slider focus rejected'}
$code=if($target.Current.BoundingRectangle.Width -gt $target.Current.BoundingRectangle.Height){40}else{39}
[PaneTest]::Key($h,$BrowserPid,$code)
