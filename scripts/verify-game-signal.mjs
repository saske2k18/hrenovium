// Optional desktop-only foreground detector test. No global input or screenshots.
// A small window of our own is shown for five seconds and closes on a timer.
import {spawn,execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {desktopFixture,evaluate,waitFor,delay,respond} from './desktop-fixture.mjs';

const [exe,out]=process.argv.slice(2);
const observe=process.argv.includes('--observe-foreground');
assert(observe!==process.argv.includes('--show-fixture'),'Choose --observe-foreground or --show-fixture');
const source=String.raw`using System;
using System.Drawing;
using System.Windows.Forms;
using System.Runtime.InteropServices;
class Signal : Form {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  int hits=0, ticks=0;
  [STAThread] static int Main() {
    var sample=new Signal();
    Application.Run(sample);
    return sample.hits>=10 ? 0 : 2;
  }
  Signal(){
    Text="HrenOvium • Проверка игрового режима";
    ClientSize=new Size(390,60);MaximizeBox=false;StartPosition=FormStartPosition.CenterScreen;
    FormBorderStyle=FormBorderStyle.FixedDialog;
    Controls.Add(new Label(){Text="Тестовое окно закроется через пять секунд.",
      Font=SystemFonts.MessageBoxFont,TextAlign=ContentAlignment.MiddleCenter,Dock=DockStyle.Fill});
    var test=new Timer(){Interval=200};
    test.Tick+=delegate {
      if(GetForegroundWindow()==Handle)hits++;
      if(++ticks>=25){test.Stop();Close();}
    };
    Shown+=delegate {test.Start();};
  }
}`;
await desktopFixture(exe,out,(_req,res)=>respond(res,''),async({open,dir})=>{
  const page=await open('chrome://personal-settings/#tabs-title');
  const read=expr=>evaluate(page,expr);
  const name='HrenOviumGameFixture.exe';
  // This alternative never changes focus. Only a basename is read and is
  // used in the disposable profile for one sample. Never include it in logs.
  const foregroundName=()=>{
    const script=`Add-Type -Name Signal -Namespace Test -MemberDefinition '
      [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
      [System.Runtime.InteropServices.DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);'
      [uint32]$id=0;$null=[Test.Signal]::GetWindowThreadProcessId([Test.Signal]::GetForegroundWindow(),[ref]$id);
      if($id){[Console]::Write((Get-Process -Id $id).Name+'.exe')}`;
    const value=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],
      {windowsHide:true,stdio:['ignore','pipe','ignore'],encoding:'utf8'}).trim();
    if(!/^[A-Za-z0-9._ -]{1,60}\.exe$/i.test(value))throw Error('No matching foreground application');
    return value;
  };
  const file=join(dir,name);
  const cs=join(dir,'signal.cs');
  if(!observe){
  await writeFile(cs,'\ufeff'+source);
  execFileSync(join(process.env.WINDIR,'Microsoft.NET','Framework64','v4.0.30319','csc.exe'),
    ['/nologo','/target:winexe','/out:'+file,'/r:System.Drawing.dll','/r:System.Windows.Forms.dll',cs],{windowsHide:true});
  }
  await waitFor(()=>read('document.querySelector("#pref-gaming")?.value==="0" && document.getElementById("memory-stats")?.textContent.length>0'),'settings',30000);
  await read('document.getElementById("pref-gaming").focus()');
  for(const type of ['rawKeyDown','keyUp'])await page.send('Input.dispatchKeyEvent',
    {type,key:'ArrowDown',code:'ArrowDown',windowsVirtualKeyCode:40,nativeVirtualKeyCode:40});
  await waitFor(()=>read('document.getElementById("pref-gaming").value==="1" && !document.getElementById("game-auto").hidden'),'automatic');
  await delay(400);
  await read('(()=>{const e=document.getElementById("game-apps");e.value="'+name+'";e.dispatchEvent(new Event("change",{bubbles:true}));document.querySelector("#usage-panel").open=true;return true})()');
  const status=()=>read('document.getElementById("game-state").hidden?"":document.getElementById("game-state").textContent');
  const waitText=async re=>waitFor(async()=>re.test(await status()),'game detector '+re,8500);
  const waiting=/Ожидание запуска игры|Waiting for a game/;
  await waitText(waiting);
  if(observe){
    const change=async app=>{
      await read('(()=>{const e=document.getElementById("game-apps");e.value='+JSON.stringify(app)+';e.dispatchEvent(new Event("change",{bubbles:true}));return true})()');
    };
    const processName=foregroundName();
    await change(processName);
    const active=await waitText(/Игровой режим работает|Game mode active/).catch(()=>false);
    const stableForeground=foregroundName()===processName;
    await change('');
    const released=await waitText(waiting).catch(()=>false);
    const report={stableForeground,active,released,exclusiveDirect3D:false};
    await writeFile(join(out,'foreground.json'),JSON.stringify(report,null,2)+'\n');
    console.log(report);
    assert(stableForeground && active && released);
    return;
  }
  const sample=spawn(file,[],{stdio:'ignore',windowsHide:false});
  const exit=new Promise((res,rej)=>{sample.once('exit',res);sample.once('error',rej);});
  const active=await waitText(/Игровой режим работает|Game mode active/).catch(()=>false);
  const foreground=(await exit)===0;
  const released=await waitText(waiting).catch(()=>false);
  const report={ownWindow:true,foreground,active,released,exclusiveDirect3D:false};
  console.log(report);
  await writeFile(join(out,'foreground.json'),JSON.stringify(report,null,2)+'\n');
  assert(foreground && active && released);
},['--lang=ru']);
