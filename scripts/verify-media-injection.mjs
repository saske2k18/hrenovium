// Run in a new browser profile. Count actual V8 scripts, including child frames.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {waitFor,connect,evaluate} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out,option] = process.argv.slice(2);
assert(exe && out);
const baseline=option==='--baseline';
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'hr-injection-'));
const server=createServer((req,res)=>{
  res.setHeader('content-type','text/html;charset=utf-8');
  res.setHeader('Cache-Control','no-store');
  res.end('<!doctype html><meta charset="utf-8"><title>Article</title><article>'+ '<p>Text only</p>'.repeat(250) +
      (req.url==='/'?Array.from({length:5},(_,i)=>'<iframe src="/frame/'+i+'"></iframe>').join(''):'')+'</article>');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const more=[];
if(process.argv.includes('--test-extension')){
  const path=resolve(process.argv[process.argv.indexOf('--test-extension')+1]);
  assert(path.startsWith(resolve(tmpdir())+'\\')&&path.endsWith('\\sites')&&!path.includes(','));
  more.push('--disable-component-extensions-with-background-pages','--load-extension='+path);
}
const child=spawn(resolve(exe),['--headless=new','--remote-debugging-port=0','--mute-audio','--no-default-browser-check',
  '--no-first-run','--disable-sync','--disable-background-networking','--no-proxy-server',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--user-data-dir='+profile,
  '--personal-update-feed='+join(profile,'disabled'),...more,'about:blank'],{stdio:'ignore',windowsHide:true});
let browser,page;
try{
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port',30000);
  const get=async path=>(await fetch(endpoint+path)).json();
  browser=await connect((await get('/json/version')).webSocketDebuggerUrl);
  // The debugger endpoint can be available before the first target exists.
  const info=await waitFor(async()=>(await get('/json/list')).find(t=>
    t.type==='page' && t.url==='about:blank' && t.webSocketDebuggerUrl),'blank test page',15000);
  page=await connect(info.webSocketDebuggerUrl);
  const run=expr=>evaluate(page,expr);
  const counts={},bytes={};
  page.on('Debugger.scriptParsed',({url,length})=>{
    const prefix='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/';
    if(!url.startsWith(prefix))return;
    const name=url.slice(prefix.length);
    counts[name]=(counts[name]||0)+1;
    bytes[name]=(bytes[name]||0)+length;
  });
  const contexts=[];
  page.on('Runtime.executionContextCreated',({context})=>contexts.push(context));
  await page.send('Runtime.enable');
  await page.send('Debugger.enable');
  await page.send('Page.navigate',{url:origin+'/'});
  await waitFor(()=>run('frames.length===5&&document.readyState==="complete"'),'text-only article');
  await delay(1050);
  const snap=()=>({counts:{...counts},sourceChars:{...bytes}});
  const report={baseline,article:snap()};
  const save=async()=>writeFile(join(out,'injection.json'),JSON.stringify(report,null,2)+'\n');
  await save();
  assert.equal(counts['media_guard.js'],6);
  assert.equal(counts['content.js']||0,baseline?6:0);
  if(!baseline)assert.equal(counts['page.js'],6);
  await run('for(let i=0;i<1000;++i){const section=document.createElement("section");section.innerHTML="<b>One</b><em>Two</em>";document.body.appendChild(section)};true');
  await delay(350);
  assert.equal(counts['content.js']||0,baseline?6:0);
  await run('const player=document.createElement("video");document.body.prepend(player);true');
  await waitFor(()=>counts['content.js']>=(baseline?6:1),'first player');
  if(!baseline){
    const frame=(await page.send('Page.getFrameTree')).frameTree.frame.id;
    let replies;
    for(const c of contexts.filter(c=>c.auxData?.frameId===frame && c.auxData?.type==='isolated')){
      const result=await page.send('Runtime.evaluate',{contextId:c.id,awaitPromise:true,returnByValue:true,
        expression:'globalThis.hrenoviumMediaReady && Promise.all(Array.from({length:8},()=>chrome.runtime.sendMessage({type:"loadMediaControls"})))'}).catch(()=>null);
      if(result?.result?.value){replies=result.result.value;break;}
    }
    report.repeatReplies=replies;
    report.repeated=snap();
    await save();
    assert.deepEqual(replies,Array(8).fill(true));
  }
  await run('for(let i=0;i<15;++i){document.body.appendChild(document.createElement("video"))}true');
  await delay(300);
  report.dynamic=snap();
  await save();
  assert.equal(counts['content.js'],baseline?6:1);
  await run('const a=frames[0].document; const b=a.createElement("media-player");b.attachShadow({mode:"open"}).append(a.createElement("audio"));a.body.prepend(b);true');
  await waitFor(()=>counts['content.js']===(baseline?6:2),'child shadow player');
  report.frames=snap();
  await save();
  console.log('PASS isolated scripts',JSON.stringify(report));
}finally{
  try{await closeNativeTestBrowser(child,browser,[page].filter(Boolean))}finally{
    server.closeAllConnections();server.close();
    if(child.exitCode!==null)await removeNativeTestProfile(profile);
  }
}
