import {createServer} from 'node:http';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname,basename} from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,waitFor,evaluate} from './chromium-test-cdp.mjs';
// Usage: node scripts/verify-project-start.mjs BROWSER OUTPUT [--baseline] [--short]
const [binary,out,...args]=process.argv.slice(2);
assert(binary && out);
const baseline=args.includes('--baseline'), short=args.includes('--short');
const repeats=short ? 1 : 3;
await mkdir(out,{recursive:true});
const counts=[...Array.from({length:repeats},()=>({size:24,active:0})),
  {size:12,active:4,pinned:2},
  {size:12,active:3,pinned:2,pair:2}, {size:12,active:2,pair:2},
  {size:12,active:1,pair:8},
  ...(short ? [] : [{size:1,active:0},{size:120,active:14,pinned:3}]),
  ...(baseline ? [] : [{size:12,active:3,pinned:2,all:true}])];
const report=[];
const origin='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/projects.html';
for(const {size,active,pinned=0,all=false,pair=-1} of counts){
  const first=new Map(),totals=new Map();
  const profile=await mkdtemp(join(tmpdir(),'hr-offline-project-'));
  const requests=new Map(), ready=new Set();
  const server=createServer((req,res)=>{
    const m=/^\/(chapter|seen)\/(\d+)$/.exec(req.url);
    if(!m){res.writeHead(204);res.end();return}
    const i=+m[2];
    if(m[1]==='seen'){ready.add(i);res.writeHead(204);res.end();return}
    if(!first.has(i))first.set(i,performance.now());
    totals.set(i,(totals.get(i) || 0)+1);
    requests.set(i,performance.now());
    res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'});
    res.end('<!doctype html><meta charset="utf-8"><title>Chapter '+i+'</title><article>'+('<p>Local page to check project startup</p>'.repeat(300))+'</article><script>window.onload=()=>fetch("/seen/'+i+'")</script>');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  let child,bc,tab;
  try{
    child=spawn(binary,['--user-data-dir='+profile,'--headless=new','--no-default-browser-check','--no-first-run','--disable-sync','--disable-background-networking','--no-proxy-server','--mute-audio','--remote-debugging-port=0','--host-resolver-rules=MAP *.test:80 127.0.0.1:'+server.address().port+', MAP * ~NOTFOUND','--personal-update-feed='+join(profile,'disabled'),'--window-size=1280,800',origin],{stdio:'ignore',windowsHide:true});
    const p=await waitFor(async()=>Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0]),'tmp');
    const get=async path=>(await fetch('http://127.0.0.1:'+p+path)).json();
    bc=await connect((await get('/json/version')).webSocketDebuggerUrl);
    const t=await waitFor(async()=>(await get('/json/list')).find(t=>t.url===origin),'launcher');
    tab=await connect(t.webSocketDebuggerUrl);
    const run=expr=>evaluate(tab,expr);
    await waitFor(()=>run('document.readyState==="complete" && !!chrome.storage?.local && document.querySelector("#app")?.hidden===false'),'loaded');
    const stats=async()=>{
      const list=(await bc.send('SystemInfo.getProcessInfo')).processInfo;
      assert(list.some(e=>e.id===child.pid && e.type==='browser'));
      const ids=list.map(r=>Number(r.id)).filter(i=>Number.isSafeInteger(i)&&i>0);
      const n=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command','(Get-Process -Id '+ids.join(',')+' -ErrorAction Ignore |Measure-Object -Property PrivateMemorySize64 -Sum).Sum'],{windowsHide:true,encoding:'utf8'});
      return [Math.round(+n.trim()/1048576),list.length,Math.round(list.reduce((s,p)=>s+p.cpuTime*1000,0))];
    };
    await run(`(async()=>{if((await chrome.storage.local.get("projectIndex")).projectIndex)throw Error('fresh profile required');
      const n=${size},id=crypto.randomUUID(),name="Тестовый проект";
      const item={id,name,version:1,revision:crypto.randomUUID(),updated:Date.now(),active:${active},
        tabs:Array.from({length:n},(_,i)=>({pin:i<${pinned},pair:i===${pair},group:n>1&&i>=n/2?0:-1,url:"http://reading"+i%6+".test/chapter/"+i})),
        groups:n>1?[{title:"Closed",color:"blue",collapsed:true}]:[]};
      await chrome.storage.local.set({projectIndex:[{id,name}],['project:'+id]:item});return true})()`);
    await waitFor(()=>run('!!document.querySelector("#open")?.getClientRects().length && !document.querySelector("#open").disabled && !document.querySelector("#app").hasAttribute("aria-busy")'),'ready');
    await delay(350);
    const before=await stats();
    const begin=performance.now();
    await tab.send('Page.bringToFront');
    const click=async selector=>{
    const point=await run('(()=>{const e=document.querySelector('+JSON.stringify(selector)+');e.scrollIntoView({block:"center",behavior:"instant"});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return location.href==='+JSON.stringify(origin)+' && e.contains(document.elementFromPoint(x,y)) ? {x,y}:null})()');
    assert(point);
    for(const type of ['mousePressed','mouseReleased'])await tab.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
    };
    if(all) {
      await click('#more');
      await waitFor(()=>run('!document.querySelector("#menu").hidden'),'menu');
      await writeFile(join(out,'load-all.png'),Buffer.from((await tab.send('Page.captureScreenshot')).data,'base64'));
    }
    await click(all?'#load-all':'#open');
    const state=()=>run(`(async()=>{const id=(await chrome.tabs.getCurrent()).windowId;const w=(await chrome.windows.getAll({populate:true,windowTypes:['normal']})).find(w=>w.id!==id); if(!w) return null;
      const gr=await chrome.tabGroups.query({windowId:w.id});return {pair:${pair}<0||(w.tabs[${pair}].splitViewId>=0 && w.tabs[${pair}].splitViewId===w.tabs[${pair+1}].splitViewId),correct:w.tabs.every((t,i)=>t.url==="http://reading"+i%6+".test/chapter/"+i && t.pinned===(i<${pinned}) && !t.incognito && !t.pendingUrl && (t.groupId>=0)===(i>=${size}/2)),
        unloaded:w.tabs.filter(t=>t.status==='unloaded').length,count:w.tabs.length,active:w.tabs.findIndex(t=>t.active),complete:w.tabs.filter(t=>t.status==='complete').length,discarded:w.tabs.filter(t=>t.discarded).length,collapsed:gr.filter(g=>g.collapsed).length};})()`);
    await waitFor(async()=>(await state())?.count===size,'project');
    await delay(2700);
    if((baseline||all)&&size>24) await waitFor(()=>ready.size===size,'cold large restore',30000);
    const status=await state();
    const after=await stats();
    const visiblePair=pair>=0 && (active===pair || active===pair+1);
    const expected=all||baseline?size:visiblePair?2:1;
    const record={size,active,pinned,pair,all,baseline,seen:ready.size,uniqueRequests:requests.size,
      totalRequests:[...totals.values()].reduce((s,n)=>s+n,0),inCollapsed:[...ready].filter(i=>i>=size/2).length,
      status,before,after,delta:after[0]-before[0],cpuDeltaMs:after[2]-before[2],
      firstRequestMs:Math.round((first.get(active)??begin)-begin)};
    report.push(record);
    console.log(JSON.stringify(record));
    await writeFile(join(out,'projects.json'),JSON.stringify(report,null,2)+'\n');
    assert.equal(status.active,active);
    assert(status.correct);
    assert.equal(status.collapsed,size===1?0:1);

    assert.equal(ready.size,expected);
    assert.equal(requests.size,expected);
    assert.equal(totals.get(active),1);
    if(!baseline && !all) assert.equal(status.unloaded,size-expected);
    if(size===24){
      await delay(2050);record.mid=await stats();
      await delay(2050);record.idle=await stats();
      assert.equal(requests.size,expected);
    }
    assert(status.pair);
    if(!baseline && !all && size>1 && pair<0){
      // A user switch into a folded group must open only that page.
      for (const index of [size-1,1,active]) {
        await run(`(async()=>{const id=(await chrome.tabs.getCurrent()).windowId;
          const w=(await chrome.windows.getAll({populate:true,windowTypes:['normal']})).find(w=>w.id!==id);
          const t=w.tabs[${index}];
          if (!t || t.incognito || t.url!=='http://reading${index%6}.test/chapter/${index}') throw Error('fixture');
          await chrome.tabs.update(t.id,{active:true});return true})()`);
        await waitFor(async()=>ready.has(index)&&(await state())?.active===index,'activate');
      }
      await delay(400);
      record.afterSwitch=await state();
      assert.equal(requests.size,3);
      assert.equal(record.afterSwitch.complete,3);
      assert.equal(record.afterSwitch.unloaded,size-3);
      assert(record.afterSwitch.correct);
      assert([...totals.values()].every(n=>n===1));
    }
    await writeFile(join(out,'projects.json'),JSON.stringify(report,null,2)+'\n');
  }finally{
    try{tab?.close(); if(bc)await bc.send("Browser.close").catch(()=>{});bc?.close()}finally{
     server.closeAllConnections();server.close();
     for(let i=0;i<80&&child?.exitCode===null;i++)await delay(100);
     if(child?.exitCode!=null && dirname(resolve(profile))===resolve(tmpdir()) && /^hr-offline-project-[A-Za-z0-9]+$/.test(basename(profile)))await rm(profile,{recursive:true,force:true,maxRetries:3,retryDelay:160});
    }
  }
}
