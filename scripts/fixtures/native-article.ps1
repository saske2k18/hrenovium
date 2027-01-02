param([int]$BrowserPid,[string]$Exe,[string]$TempProfile,[string]$Dir,[ValidateSet('shield')][string]$Op,[int]$Count,[string]$Name)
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

}
'@
$null=[PaneTest]::SetProcessDPIAware()
$proc=Get-Process -Id $BrowserPid
$rootPath=[IO.Path]::GetFullPath($TempProfile)
$dirParent=Split-Path $rootPath -Parent
if(!$rootPath.StartsWith([IO.Path]::GetTempPath(),[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $rootPath -Leaf) -notmatch '^hr-article-[a-zA-Z0-9_-]+$' -or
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
$frame=$elt::FromHandle($h)
if(!$frame.Current.Name.StartsWith('HrenOvium QA Article')){throw 'Wrong document'}
$all=$frame.FindAll($tree::Descendants, [Windows.Automation.Condition]::TrueCondition)
$buttons=@($all|Where-Object {$_.Current.ClassName -eq 'ToolbarButton' -and $_.Current.Name -in 'Щит приватности сайта','Щит приватности сайта · HrenOvium','Защита сайта · HrenOvium' -and $_.Current.ProcessId -eq $BrowserPid -and !$_.Current.IsOffscreen -and $_.Current.IsEnabled})
if($buttons.Count -ne 1){throw 'Toolbar control missing'}
$action=$null
if(!$buttons[0].TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$action)){throw 'Only direct invocation is allowed'}
if(![PaneTest]::Ours($h,$BrowserPid) -or !$frame.Current.Name.StartsWith('HrenOvium QA Article')){throw 'Page changed'}
$action.Invoke()
'PASS real toolbar action'
