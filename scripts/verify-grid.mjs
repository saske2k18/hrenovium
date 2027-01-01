// Run only with synthetic panes in a unique disposable profile. No global input.
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out,...args]=process.argv.slice(2);
assert(exe && out && process.platform==='win32' && !/[\\/]out[\\/]Default[\\/]/i.test(exe));
const before=args.includes('--baseline'),dark=args.includes('--dark');
const output=resolve(out);
const script=fileURLToPath(new URL('./fixtures/native-panes.ps1',import.meta.url));
const run=promisify(execFile);
const screens=[];
if(process.env.HRENOVIUM_NATIVE_TEST_LOG===join(output,'isolated.log')){
  const {appendFileSync}=await import('node:fs');
  function report(...v){appendFileSync(join(output,'isolated.log'),v.map(String).join(' ')+'\n')}
  console.log=report;
  process.on('uncaughtExceptionMonitor',error=>report(String(error.stack??error).slice(0,2000)));
}
await mkdir(output,{recursive:true});
const server=createServer((req,res)=>{
  res.setHeader('content-type','text/html;charset=utf-8');
  if(req.headers.host!=='127.0.0.1:'+server.address().port||!/^\/[0-4]$/.test(req.url))return res.writeHead(404).end();
  const i=Number(req.url[1]);
  const palette=['#dce6fa','#BADBEF','#E7D7BE','#ACDECD','#D3CAF1'];
  const names=['Окно','Источники','Заметки','Обсуждение','Календарь'];
  res.end('<!doctype html><meta charset="utf-8"><title>'+names[i]+'</title>'+
    '<style>body{margin:0;padding:clamp(20px,7vw,72px);color:#152540;background:'+palette[i]+';font:16px/1.5 "Segoe UI",sans-serif}h1{font-size:clamp(22px,6vw,42px);line-height:1.14;letter-spacing:-.03em}span{font-size:14px}div{width:88%;height:8px;margin:12px 0;border-radius:4px;background:#1a284a22}div:last-child{width:61%}</style>'+
    '<span>Проект &nbsp; / &nbsp; 0'+i+'</span><h1>'+names[i]+'</h1><div></div><div></div><div></div>');
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
async function exercise(count){
  const profile=await mkdtemp(join(tmpdir(),'hr-panes-'));
  const origin="http://127.0.0.1:"+server.address().port;
  const urls=Array.from({length:count},(_,i)=>origin+'/'+(i+1));
  await mkdir(join(profile,'Default'));
  await writeFile(join(profile,'Default','Preferences'),JSON.stringify({
    personal_browser:{saved_split_layouts:[{title:'PaneTrial'+count,urls,active:0}]}
  }));
  const cli=['--user-data-dir='+profile,'--remote-debugging-port=0','--no-default-browser-check',
    '--disable-background-networking','--no-first-run','--force-renderer-accessibility',
    '--disable-backgrounding-occluded-windows','--disable-features=CalculateNativeWinOcclusion',
    '--window-size=1220,860','--window-position=5,5','--no-proxy-server','--mute-audio',
    '--lang=ru',
    ...(dark?['--force-dark-mode']:[]),origin+'/0'];
  const child=spawn(resolve(exe),cli,{stdio:'ignore',windowsHide:false});
  const pages=[];
  let browser;
  async function ui(op,name='unused'){
    const {stdout}=await run('powershell.exe',['-NoProfile','-NonInteractive','-File',script,
      '-BrowserPid',String(child.pid),'-Exe',resolve(exe),'-TempProfile',profile,'-Dir',output,
      '-Op',op,'-Count',String(count),'-Name',name],{windowsHide:true,timeout:24000});
    return stdout.trim();
  }
  async function sizes(){
    return Promise.all(pages.map(page=>evaluate(page,
      '({w:innerWidth,h:innerHeight,seen:document.visibilityState==="visible",ready:document.readyState==="complete"&&!!document.querySelector("h1")})')));
  }
  try{
    const port=await waitFor(async()=>Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0]),'port',30000);
    const endpoint='http://127.0.0.1:'+port+'/json/';
    browser=await connect((await (await fetch(endpoint+'version')).json()).webSocketDebuggerUrl);
    const list=async()=>await (await fetch(endpoint+'list')).json();
    await waitFor(async()=>(await list()).some(t=>t.url===origin+'/0'),'starting page');
    await delay(800);
    await ui('palette');
    await delay(550);
    await ui('shot','palette-'+count);
    await ui('enter');
    const all=await waitFor(async()=>{const t=await list();return urls.every(u=>t.some(w=>w.url===u))&&t},'open saved layout');
    for(const url of urls)pages.push(await connect(all.find(t=>t.url===url).webSocketDebuggerUrl));
    const first=await waitFor(async()=>{const a=await sizes();return a.every(p=>p.seen&&p.ready&&p.w>90&&p.h>90)&&a},'visible articles');
    await delay(480);
    await ui('shot','panes-'+count);
    const sliders=JSON.parse(await ui('measure'));
    const record={count,first,sliders};
    console.log(JSON.stringify(record));
    assert.equal(sliders.count,before&&count>2?0:Math.min(count-1,2));
    if(!before||count===2){
      let last=first;
      for(let i=0;i<sliders.count;i++){
        await ui(i?'other':'left');
        const moved=await waitFor(async()=>{
          const a=await sizes();
          return a.every(p=>p.seen&&p.w>90&&p.h>90)&&a.some((p,j)=>Math.abs(p.h-last[j].h)+Math.abs(p.w-last[j].w)>12)&&a;
        },'divider '+(i+1),6500);
        const delta=moved.map((p,j)=>[p.w-last[j].w,p.h-last[j].h]);
        const wider=delta.filter(([w])=>w>15).length;
        const taller=delta.filter(([,h])=>h>15).length;
        assert(count===4?wider===2&&taller===0||taller===2&&wider===0:wider===1&&taller===0,JSON.stringify(delta));
        record['divider'+i]=moved;last=moved;
      }
      await ui('shot','resized-'+count);
      if(count===4)assert.notEqual(first[0].h,last[0].h);
      if(count===4){
        await ui('vertical');
        await delay(850);
        const v=await sizes();record.vertical=v;
        await ui('shot','vertical');
        if(!before)assert(v.every((p,i)=>p.seen&&p.w<last[i].w-8),'no change to vertical tabs');
        await ui('vertical');
        await delay(850);
        const h=await sizes();record.returned=h;
        assert(h.every((p,i)=>p.seen&&Math.abs(p.w-last[i].w)<4));
      }
    }
    screens.push(record);
    await writeFile(join(output,'grid.json'),JSON.stringify(screens,null,2));
  } finally{
    await closeNativeTestBrowser(child,browser,pages);
    await removeNativeTestProfile(profile);
  }
}
try {
  const cases=args.filter(x=>['2','3','4'].includes(x)).map(Number);
  for(const n of cases.length?cases:[2,3,4])await exercise(n);
  console.log('PASS '+(before?'baseline':'native pane resize')+' '+screens.map(x=>x.count).join(','));
} finally{server.closeAllConnections();server.close()}
