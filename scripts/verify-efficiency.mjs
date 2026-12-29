// Compare identical, offline, disposable Windows profiles in alternating order.
// Test-page input only. No desktop or user-profile automation.
import {spawn,execFile} from 'node:child_process';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,mkdir,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {evaluate,connect,waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const args=process.argv.slice(2);
const reopen=args.includes('--reopen');
const [out,passes,...builds] = args.filter(v=>v!=='--reopen');
assert(builds.length && Number(passes)>0,'OUT_FOLDER PASSES PATH_TO_CHROME [OTHER_BUILD] [--reopen]');
await mkdir(out,{recursive:true});
const fixture='<!doctype html><meta charset="utf-8"><title>Контрольная страница</title>'+
  '<style>body{font:15px system-ui}input{width:260px}section{display:flex;gap:15px}</style>'+
  '<input><output></output><main>'+
  Array.from({length:3000},(_,i)=>'<section><span>Строка '+i+'</span><b>Данные</b><time>09.00</time></section>').join('')+
  '</main><script>document.querySelector("input").oninput=e=>document.querySelector("output").value=e.target.value</script>';
const server=createServer((req,res)=>{
  res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'});
  res.end(req.url.startsWith('/sample')?fixture:'');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin=n=>'http://scene'+n+'.localhost:'+server.address().port+'/sample';
const median=a=>a.toSorted((x,y)=>x-y)[Math.floor(a.length/2)];
const round=x=>Number(x.toFixed(2));
const rows=[];
async function run(exe,index,pass){
  const profile=await mkdtemp(join(tmpdir(),'hr-perf-'));
  try{
    if(reopen){
      await launch(profile,exe,index,pass,true);
      // Only remove the endpoint written by this test, after a clean exit.
      await rm(join(profile,'DevToolsActivePort'),{force:true});
    }
    await launch(profile,exe,index,pass,false);
  }finally{await removeNativeTestProfile(profile);}
}
async function launch(profile,exe,index,pass,prepare){
  const start=performance.now();
  const child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--remote-debugging-port=0',
    '--no-first-run','--no-default-browser-check','--disable-background-networking','--no-proxy-server',
    '--disable-audio-input','--disable-audio-output','--window-size=1280,800',
    '--personal-update-feed=http://127.0.0.1:'+server.address().port+'/offline',origin(0)],
    {stdio:'ignore',windowsHide:true});
  const pages=[];
  let browser;
  try {
    const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
    const targets=async()=>(await fetch(endpoint+'/json/list')).json();
    browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
    const pageFor=async(url)=>{
      const p=await connect((await waitFor(async()=>(await targets()).find(x=>x.type==='page' && x.url===url),url)).webSocketDebuggerUrl);
      pages.push(p);
      await waitFor(()=>evaluate(p,'document.readyState==="complete" && document.querySelectorAll("section").length===3000'),'fixture');
      return p;
    };
    const first=await pageFor(origin(0));
    if(prepare){
      const url='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html';
      const {targetId}=await browser.send('Target.createTarget',{url});
      const target=await waitFor(async()=>(await targets()).find(x=>x.id===targetId && x.url===url),'settings');
      const settings=await connect(target.webSocketDebuggerUrl);
      pages.push(settings);
      await waitFor(()=>evaluate(settings,
        'chrome.declarativeNetRequest.getDynamicRules().then(list=>list.some(r=>r.id===1))'),'installed filters');
      await delay(800);
      return;
    }
    const startupMs=round(performance.now()-start);
    const proc=async()=> (await browser.send('SystemInfo.getProcessInfo')).processInfo;
    const memory=async()=>{
      const list=(await proc()).map(i=>Number(i.id)).filter(i=>Number.isSafeInteger(i)&&i>0);
      assert(list.includes(child.pid));
      const {stdout}=await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',
        '$p=Get-Process -Id '+list.join(',')+' -ErrorAction SilentlyContinue;'+
        '($p|Measure-Object -Property PrivateMemorySize64 -Sum).Sum;($p|Measure-Object -Property WorkingSet64 -Sum).Sum'],{windowsHide:true});
      const [privateMiB,workingSetSumMiB]=stdout.trim().split(/\s+/).map(n=>round(Number(n)/1048576));
      assert(privateMiB>0&&workingSetSumMiB>0);
      return {privateMiB,workingSetSumMiB};
    };
    await delay(800);
    const one=await memory();
    for(let i=1;i<8;i++){
      await browser.send('Target.createTarget',{url:origin(i),background:true});
      await pageFor(origin(i));
    }
    await first.send('Page.bringToFront');
    await delay(1400);
    const eight=await memory();
    const before=await proc();
    const t0=performance.now();
    await delay(6000);
    const after=await proc();
    const elapsed=performance.now()-t0;
    const idleCorePct=round(100000*after.reduce((acc,p)=>{
      const prior=before.find(b=>p.id===b.id);
      return acc+(prior ? Math.max(0,p.cpuTime-prior.cpuTime) : p.cpuTime);
    },0)/elapsed);
    await first.send('Performance.enable');
    const metrics=async()=>Object.fromEntries((await first.send('Performance.getMetrics')).metrics.map(x=>[x.name,x.value]));
    const begin=await metrics();
    const motion=await evaluate(first,'('+ (async function(){
      const times=[];
      const list=[...document.querySelectorAll('section')];
      const frame=()=>new Promise(r=>requestAnimationFrame(r));
      let last=await frame();
      for(let i=0;i<180;i++){
        list[i].style.opacity='.99';
        list[i].className='row-'+i;
        list[i].lastChild.textContent=String(i);
        const t=await frame();
        times.push(t-last);
        last=t;
      }
      return times.filter(v=>v>25).length;
    }).toString()+')()');
    const end=await metrics();
    const taskMs=round(1000*(end.TaskDuration-begin.TaskDuration));
    const scriptMs=round(1000*(end.ScriptDuration-begin.ScriptDuration));
    const inputs=[],switches=[];
    await evaluate(first,'document.querySelector("input").focus()');
    for(let i=1;i<=16;i++){
      const t=performance.now();
      await first.send('Input.insertText',{text:'x'});
      assert.equal(await evaluate(first,'document.querySelector("output").value.length'),i);
      inputs.push(performance.now()-t);
    }
    for(const i of [1,2,3,4,5,6,7,0]){
      const t=performance.now();
      await pages[i].send('Page.bringToFront');
      await evaluate(pages[i],'new Promise(r=>requestAnimationFrame(()=>r(document.hidden)))').then(v=>assert.equal(v,false));
      switches.push(performance.now()-t);
    }
    await evaluate(first,'('+ (function(){
      const root=document.createElement('div');
      root.id='onetrust-banner-sdk';
      document.body.append(root);
      setTimeout(()=>{
        const button=document.createElement('button');
        button.id='onetrust-reject-all-handler';
        button.hidden=true;
        button.onclick=()=>document.title='done';
        root.append(button);
        setTimeout(()=>button.hidden=false,120);
      },120);
    }).toString()+')()');
    await waitFor(()=>evaluate(first,"document.title==='done'"),'lazy cookie form');
    await evaluate(first,'document.body.insertAdjacentHTML("beforeend", "<div class=tp-backdrop></div>")');
    await waitFor(()=>evaluate(first,"!document.querySelector('.tp-backdrop')"),'annoyance removed');
    // A feed of unplayed clips. No media file is fetched or decoded.
    const feedStart=await first.send('Memory.getDOMCounters');
    await evaluate(first,'('+ (function(){
      const feed=document.createElement('div');
      feed.style.cssText='display:grid;grid-template-columns:repeat(5,160px);gap:4px';
      for(let i=0;i<20;i++){
        const video=document.createElement('video');
        video.preload='none';
        video.src='/clip'+i+'.mp4';
        video.width=160;video.height=90;
        feed.append(video);
      }
      document.body.prepend(feed);
      window.scrollTo(0,0);
    }).toString()+')()');
    await waitFor(()=>evaluate(first,'document.querySelectorAll("[data-hrenovium-media-download]").length===20'),'20 previews');
    await delay(800);
    const feedEnd=await first.send('Memory.getDOMCounters');
    const feedNodes=feedEnd.nodes-feedStart.nodes;
    const feedListeners=feedEnd.jsEventListeners-feedStart.jsEventListeners;
    const feed=await memory();
    // Include native shadow trees. Memory.getDOMCounters also counts
    // Chromium's built-in media controls and nodes pending collection.
    const treeSizes=async selector=>{
      const {result}=await first.send('Runtime.evaluate',{expression:'document.querySelector('+JSON.stringify(selector)+')'});
      const {node}=await first.send('DOM.describeNode',{objectId:result.objectId,depth:-1,pierce:true});
      const count=root=>1+[...root.children||[],...root.shadowRoots||[]].reduce((n,c)=>n+count(c),0);
      return {nodes:count(node),roots:node.shadowRoots?.map(r=>r.shadowRootType)||[]};
    };
    const videoTree=await treeSizes('video');
    const buttonTree=await treeSizes('[data-hrenovium-media-download]');
    const row={index,pass,reopened:reopen,feedNodes,feedListeners,videoTree,buttonTree,feed,startupMs,one,eight,idleCorePct,taskMs,scriptMs,framesOver25ms:motion,
      inputRoundTripMs:round(median(inputs)),switchFrameMs:round(median(switches))};
    rows.push(row);
    console.log(JSON.stringify(row));
    await writeFile(join(out,'performance.json'),JSON.stringify(rows,null,2)+'\n');
  } finally {
    await closeNativeTestBrowser(child,browser,pages);
    if(prepare)assert.equal(child.exitCode,0,'Cannot reuse a profile without a clean exit');
  }
}
try {
  for(let pass=0;pass<Number(passes);pass++){
    const order=[...builds.keys()];
    if(pass%2)order.reverse();
    for(const index of order)await run(builds[index],index,pass);
  }
} finally {server.closeAllConnections();server.close()}
