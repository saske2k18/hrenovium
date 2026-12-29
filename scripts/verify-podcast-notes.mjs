// Public show notes only. Block remote media. No site playback or profiles.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,waitFor,evaluate} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out]=process.argv.slice(2);
const urls=[
  "https://20sidedstories.podbean.com/e/pokemon-103/",
  "https://digitoolsinaccrualworld.podbean.com/e/starling-expense-cards-copilot-skills-in-excel-pilot-meridian-and-puzzle-ai-close-in-the-loop/",
  "https://christianbookblurb.podbean.com/e/ep52-discovering-god-for-yourself-with-russ-ewell/"
];
const before=process.argv.includes('--before');
const timings=[[784,838],[244,282],[1482,1553]];
function silence(seconds){
 const data=Buffer.alloc(44+seconds*8000,128);
 data.write('RIFF',0);data.writeUInt32LE(data.length-8,4);
 data.write('WAVEfmt ',8);data.writeUInt32LE(16,16);
 data.writeUInt16LE(1,20);data.writeUInt16LE(1,22);
 data.writeUInt32LE(8000,24);data.writeUInt32LE(8000,28);
 data.writeUInt16LE(1,32);data.writeUInt16LE(8,34);
 data.write('data',36);data.writeUInt32LE(data.length-44,40);
 return data;
}
const settings='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html';
assert(exe && out);
const profile=await mkdtemp(join(tmpdir(),'hr-public-notes-'));
const child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--remote-debugging-port=0',
    '--no-first-run','--no-default-browser-check','--mute-audio','--disable-audio-input',
    '--disable-background-networking','--autoplay-policy=user-gesture-required','--window-size=1280,800',
    '--disable-notifications','--disable-sync',settings],{stdio:'ignore',windowsHide:true});
let browser,prefs;
const pages=new Set(),results=[];
try{
 await mkdir(out,{recursive:true});
 const port=await waitFor(async()=>(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
 const endpoint='http://127.0.0.1:'+port;
 const targets=()=>fetch(endpoint+'/json/list').then(r=>r.json());
 browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
 await browser.send('Browser.setDownloadBehavior',{behavior:'deny'});
 const pageFor=async select=>{
   const t=await waitFor(async()=>(await targets()).find(select),'test tab');
   const ws=await connect(t.webSocketDebuggerUrl);pages.add(ws);return ws;
 };
 prefs=await pageFor(t=>t.url===settings);
 await waitFor(()=>evaluate(prefs,'chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.some(x=>x.id===1000))'),'local list');
 await evaluate(prefs,'chrome.storage.local.set({skipSponsors:true})');
 for(const [index,url] of urls.entries()){
  const [start,end]=timings[index];
  const audio=silence(Math.max(end+45,Math.ceil((end-start)*2)));
  const {targetId}=await browser.send('Target.createTarget',{url:'about:blank'});
  const p=await pageFor(t=>t.id===targetId);
  let row={site:new URL(url).hostname,start,end,servedLocally:0},main;
  try{
   await p.send('Network.enable');
   await p.send('Network.setBypassServiceWorker',{bypass:true});
   const answer=async e=>{
     const {requestId,request,resourceType}=e;
     if(resourceType!=='Media' || request.method!=='GET'){
        return p.send('Fetch.failRequest',{requestId,errorReason:'Aborted'});
     }
     const range=/^bytes=(\d+)-(\d*)$/.exec(request.headers.Range||request.headers.range||'');
     const a=range?+range[1]:0,b=Math.min(+(range?.[2]||audio.length-1),audio.length-1);
     if(a>b||row.servedLocally>=20)return p.send('Fetch.failRequest',{requestId,errorReason:'Aborted'});
     const fields={'Content-Type':'audio/wav','Accept-Ranges':'bytes','Content-Length':String(b-a+1),
        'Access-Control-Allow-Origin':new URL(url).origin,'Access-Control-Allow-Credentials':'true',
        'Cache-Control':'no-store','X-Source':'silence'};
     if(range)fields['Content-Range']='bytes '+a+'-'+b+'/'+audio.length;
     row.servedLocally++;
     return p.send('Fetch.fulfillRequest',{requestId,responseCode:range?206:200,
       responseHeaders:Object.entries(fields).map(([name,value])=>({name,value})),
       body:audio.subarray(a,b+1).toString('base64')});
   };
   p.on('Fetch.requestPaused',e=>void answer(e).catch(()=>{}));
   await p.send('Fetch.enable',{patterns:['Media','Image','XHR','Fetch','Other'].map(resourceType=>({resourceType,requestStage:'Request',urlPattern:'*'}))});
   p.on('Network.requestWillBeSent',e=>{if(e.type==='Document'&&!main)main=e.requestId;});
   p.on('Network.responseReceived',e=>{if(e.requestId===main)row.status=e.response.status;});
   await p.send('Page.navigate',{url});
   const inspect=expression=>evaluate(p,expression);
   await waitFor(()=>inspect('location.hostname==='+JSON.stringify(new URL(url).hostname)+
    ' && document.readyState==="complete" && (()=>{const list=document.querySelectorAll("button.play-button.e-r-play-button,.episode-detail-top button.play-button");return list.length===1 && !list[0].disabled && list[0].getClientRects().length>0})()'),'episode',25000);
   await delay(1550);
   const action=await p.send('Runtime.evaluate',{expression:'document.querySelector("button.play-button.e-r-play-button,.episode-detail-top button.play-button").click()',userGesture:true});
   assert(!action.exceptionDetails);
   await waitFor(()=>inspect('document.querySelector("audio")?.readyState>=2'),'player',7000);
   assert(row.servedLocally>0);
   row.duration=await inspect('document.querySelector("audio").duration');
   assert(Math.abs(row.duration-(audio.length-44)/8000)<.1);
   row.marked=await inspect('!!document.querySelector(".episode-is-in-player")');
   row.noteCount=await inspect('document.querySelectorAll(".episode-description,.episode-detail-bottom .episode-content").length');
   const result=await p.send('Runtime.evaluate',{expression:'(async()=>{const m=document.querySelector("audio");m.currentTime='+(start+.1)+';await m.play()})()',awaitPromise:true,userGesture:true});
   assert(!result.exceptionDetails);
   await delay(920);
   row.at=await inspect('document.querySelector("audio").currentTime');
   row.skipped=row.at>=end-.06 && row.at<end+3;
   if(row.skipped){
     const root=(await p.send('DOM.getDocument',{depth:-1,pierce:true})).root;
     const find=n=>{
       if(n.nodeName==='BUTTON' && n.children?.some(c=>c.nodeValue==='Вернуть') && n.attributes?.includes('button'))return n;
       for(const kid of [...(n.children||[]),...(n.shadowRoots||[])]){
         const res=find(kid);if(res)return res;
       }
     };
     const button=find(root);assert(button);
     const {object}=await p.send('DOM.resolveNode',{nodeId:button.nodeId});
     const hit=await p.send('Runtime.callFunctionOn',{objectId:object.objectId,returnByValue:true,
       functionDeclaration:'function(){const root=this.getRootNode();if(this.textContent!=="Вернуть" || root.mode!=="closed" || this.parentElement.getAttribute("role")!=="status")return false; const {x,y,width,height}=this.getBoundingClientRect();const point={x:x+width/2,y:y+height/2};if(root.elementFromPoint(point.x,point.y)!==this || document.elementFromPoint(point.x,point.y)!==root.host)return false;return point;}'});
     assert(hit.result.value);
     for(const type of ['mouseMoved','mousePressed','mouseReleased']){
       await p.send('Input.dispatchMouseEvent',{type,...hit.result.value,button:'left',clickCount:1});
     }
     await delay(950);
     row.backAt=await inspect('document.querySelector("audio").currentTime');
     row.returned=row.backAt>=start-.1 && row.backAt<start+3;
   }
   await inspect('document.querySelector("audio").pause()');
   row.pass=!!(row.skipped&&row.returned);
  }catch(e){row.error=e.message.split('http')[0].slice(0,65);row.pass=false;}
  finally{
    results.push(row);console.log(JSON.stringify(row));
    await writeFile(join(out,'notes.json'),JSON.stringify(results,null,2)+'\n');
    p.close();pages.delete(p);await browser.send('Target.closeTarget',{targetId}).catch(()=>{});
  }
 }
 if(!before)assert(results.every(r=>r.pass),'podcast chapter checks');
}finally{
 await closeNativeTestBrowser(child,browser,[...pages]);await removeNativeTestProfile(profile);
}
