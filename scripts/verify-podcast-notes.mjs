// Use original public show notes and silence in a throwaway profile.
// Only --original-talks plays the three specified interviews on their own sites.
// Playback stays muted. Do not retain media, account details or request URLs.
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
  "https://christianbookblurb.podbean.com/e/ep52-discovering-god-for-yourself-with-russ-ewell/",
  "https://podcast.ru/e/.UIZTPnpdws",
  "https://podcast.ru/e/3vDjW_aSB2l",
  "https://podcast.ru/e/6N7F408YMk7",
  "https://mave.stream/e/0y1uPY4mdM",
  "https://mave.stream/e/VG0921H8A1",
  "https://mave.stream/e/COVjM8e1VL"
];
const before=process.argv.includes('--before');
const interview=process.argv.includes('--original-talks');
const skip=!process.argv.includes('--without-skip');
assert(interview || skip,'The no-skip comparison is available for original interviews');
// Check the exact address and title before requesting any original audio.
const talks=new Map([
 [urls[1],['Starling Expense Cards, Copilot Skills in Excel',3005]],
 [urls[3],['#217 – Ильнур Садыков',3233]],
 [urls[6],['#231 – Егор Толстой',3614]]
]);
assert(!interview||(!before && !process.argv.includes('--additional')));
const timings=[[784,838],[244,282],[1482,1553],[43,98],[116,189],[114,178],[166,219],[60,130],[62,110]];
assert.equal(urls.length,timings.length);
const additional=process.argv.includes('--additional');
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
 await evaluate(prefs,'chrome.storage.local.set({skipSponsors:'+skip+'})');
 assert.equal(await evaluate(prefs,'chrome.storage.local.get("skipSponsors").then(p=>p.skipSponsors)'),skip);
 for(const [index,url] of urls.entries()){
  if(interview && !talks.has(url))continue;
  if(additional && index<3)continue;
  const [start,end]=timings[index];
  const audio=interview?null:silence(Math.max(end+45,Math.ceil((end-start)*2)));
  const {targetId}=await browser.send('Target.createTarget',{url:'about:blank'});
  const p=await pageFor(t=>t.id===targetId);
  let row={site:new URL(url).hostname,start,end,servedLocally:0},main;
  try{
   await p.send('Network.enable');
   await p.send('Network.setBypassServiceWorker',{bypass:true});
   if(interview){row.publicMedia=0;row.skipEnabled=skip;}
   const answer=async e=>{
     const {requestId,request,resourceType}=e;
     // Only fetch the public episode metadata requested by the site's own UI.
     // Do not send analytics or write operations. By default serve local silence.
     const u=new URL(request.url);
     if(u.origin===new URL(url).origin &&
        (u.origin==='https://podcast.ru' && request.method==='POST' && u.pathname==='/graphql' &&
         request.postData && !/\bmutation\b/i.test(request.postData) ||
         u.origin==='https://mave.stream' && request.method==='GET' && u.pathname.startsWith('/api/stream/episodes/'))){
       return p.send('Fetch.continueRequest',{requestId});
     }
     if(resourceType!=='Media' || request.method!=='GET'){
        return p.send('Fetch.failRequest',{requestId,errorReason:'Aborted'});
     }
     if(interview){
       if(u.protocol!=='https:')return p.send('Fetch.failRequest',{requestId,errorReason:'Aborted'});
       return p.send('Fetch.continueRequest',{requestId});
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
   p.on('Network.responseReceived',e=>{
     if(e.requestId===main)row.status=e.response.status;
     if(interview && e.type==='Media' && e.response.mimeType.startsWith('audio/') &&
        [200,206].includes(e.response.status))row.publicMedia++;
   });
   await p.send('Page.navigate',{url});
   const inspect=expression=>evaluate(p,expression);
   const endpoint=new URL(url);
   const external=endpoint.hostname==='podcast.ru';
   const mave=endpoint.hostname==='mave.stream';
   const controls=external?'button[class*="Header_play-episode__"]':mave?'button.play-button[aria-label="Слушать"]':
     'button.play-button.e-r-play-button,.episode-detail-top button.play-button';
   const slider='.player [class*="TrackProgress_progressContainer__"] input[type="range"][aria-label="PC.ST player"]';
   const activeButton='[...document.querySelectorAll('+JSON.stringify(controls)+')].filter(e=>e.getClientRects().length&&!e.disabled)';
   const player=external?'document.querySelector('+JSON.stringify(slider)+')':'document.querySelector("audio")';
   const time=external?'Number('+player+'?.getAttribute("aria-valuenow"))':player+'?.currentTime';
   await waitFor(()=>inspect('location.origin+location.pathname==='+JSON.stringify(endpoint.origin+endpoint.pathname)+
    ' && document.readyState==="complete" && '+activeButton+'.length===1'),'episode',25000);
   await delay(1550);
   const click=async expression=>{
    const action=await p.send('Runtime.evaluate',{expression,userGesture:true,awaitPromise:true});
    assert(!action.exceptionDetails);
   };
   if(interview){
     const [title]=talks.get(url);
     assert(await inspect('document.title.trim().startsWith('+JSON.stringify(title)+')'));
     if(external)assert(await inspect('document.querySelectorAll("button[data-time=\\"00:43\\"]").length===1 && document.querySelectorAll("button[data-time=\\"01:38\\"]").length===1'));
   }
   await click('(()=>{const b='+activeButton+';if(b.length!==1)throw Error();b[0].click()})()');
   const duration=external?'Number('+player+'?.max)':player+'?.duration';
   await waitFor(()=>inspect(external?time+'>0':player+'?.readyState>=2'),'player',8500);
   if(interview)assert(row.publicMedia>0 && !row.servedLocally);else assert(row.servedLocally>0);
   row.duration=await inspect(duration);
   if(interview)assert(Math.abs(row.duration-talks.get(url)[1])<45);
   else assert(Math.abs(row.duration-(audio.length-44)/8000)<.1);
   if(external||mave)await waitFor(()=>inspect('!!navigator.mediaSession?.metadata?.title && document.title.startsWith(navigator.mediaSession.metadata.title)'),'active episode',9000);
   row.marked=await inspect(external||mave?
    '!!navigator.mediaSession?.metadata?.title && document.title.startsWith(navigator.mediaSession.metadata.title)':
    '!!document.querySelector(".episode-is-in-player")');
   row.noteCount=await inspect('document.querySelectorAll('+JSON.stringify(external?'[class*="Episode_episode-description__"]':
    mave?'meta[property="og:description"]':'.episode-description,.episode-detail-bottom .episode-content')+').length');
   if(external||mave)assert(row.marked && row.noteCount===1);
   if(external){
     const key=[Math.floor(start/60),start%60].map(n=>String(n).padStart(2,'0')).join(':');
     const button='[class*="Episode_episode-description__"] button[data-time="'+key+'"]';
     await click('(()=>{const b=document.querySelectorAll('+JSON.stringify(button)+');if(b.length!==1 || !b[0].getClientRects().length)throw Error();b[0].click()})()');
   }else{
     await click('(async()=>{const m=document.querySelector("audio");m.currentTime='+(start+.1)+';await m.play()})()');
   }
   if(!skip){
     await waitFor(async()=>{
       const at=await inspect(time);
       return at>=start && at<start+3;
     },'timecode in control run',6500);
     row.at=await inspect(time);
     await delay(3500);
     row.continued=await inspect(time);
     row.skipped=await inspect('!!document.querySelector(\'html>div[style*="--hr-skip-position"]\')') || row.continued>=end-.06;
     row.pass=!row.skipped && row.continued>row.at+1 && row.continued<start+9;
     continue;
   }
   if(interview)await waitFor(async()=>{
     const now=await inspect(time);
     return now>=end-.06 && now<end+3;
   },'original player skip',8000);
   else await delay(1400);
   row.at=await inspect(time);
   row.skipped=row.at>=end-.06 && row.at<end+3;
   if(row.skipped){
     if(interview)await waitFor(()=>inspect('!!document.querySelector(\'html>div[style*="--hr-skip-position"]\')'),'undo control',4000);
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
     if(interview)await waitFor(async()=>{
       const now=await inspect(time);
       return now>=start-.1 && now<start+3;
     },'original player undo',6500);
     else await delay(950);
     row.backAt=await inspect(time);
     row.returned=row.backAt>=start-.1 && row.backAt<start+3;
     if(interview){
       await delay(2200);
       row.continued=await inspect(time);
       assert(row.continued>row.backAt && row.continued<start+7,'No repeated skip');
     }
   }
   if(!external)await inspect('document.querySelector("audio").pause()');
   row.pass=!!(row.skipped&&row.returned);
  }catch(e){row.error=e.message.split('http')[0].slice(0,65);row.pass=false;}
  finally{
    results.push(row);console.log(JSON.stringify(row));
    await writeFile(join(out,!skip?'without-skip.json':interview?'talks.json':'notes.json'),JSON.stringify(results,null,2)+'\n');
    p.close();pages.delete(p);await browser.send('Target.closeTarget',{targetId}).catch(()=>{});
  }
 }
 if(interview)assert.equal(results.length,talks.size);
 if(!before)assert(results.every(r=>r.pass),'podcast chapter checks');
}finally{
 await closeNativeTestBrowser(child,browser,[...pages]);await removeNativeTestProfile(profile);
}
