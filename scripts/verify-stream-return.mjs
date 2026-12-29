// Real MediaSource with a deferred segment. Disposable loopback player only.
// No page-specific methods or test hooks in the browser implementation.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,waitFor,evaluate} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out]=process.argv.slice(2);
assert(exe && out,'CHROME_EXE OUT [--before]');
const before=process.argv.includes('--before');
const fixture=await readFile('docs/audit-r22/buffer.webm');
const magic=Buffer.from('1f43b675','hex');
const cluster=fixture.indexOf(magic,fixture.indexOf(magic)+4);
assert(cluster>0);
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'hr-undo-order-'));
const prefsURL='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html';
const server=createServer((req,res)=>{
 if(req.url==='/buffer.webm'){
  res.writeHead(200,{'Content-Type':'video/webm'});res.end(fixture);return;
 }
 res.writeHead(200,{'Content-Type':'text/html;charset=utf-8','Cache-Control':'no-store'});
 res.end('<!doctype html><meta charset="utf-8"><style>video{display:block;width:480px}button{position:absolute;left:8px;top:570px;width:160px;height:40px}</style>'+
   '<video id="film" muted controls></video><button id="manual">Seek in player</button>');
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--mute-audio',
  '--no-first-run','--no-default-browser-check','--disable-background-networking',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--autoplay-policy=no-user-gesture-required','--window-size=1280,800','--remote-debugging-port=0',prefsURL],
  {stdio:'ignore',windowsHide:true});
let browser,prefs,page;
const results=[];
async function click(x,y){
 for(const type of ['mouseMoved','mousePressed','mouseReleased']){
  await page.send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
 }
}
async function position(){
 const root=(await page.send('DOM.getDocument',{depth:-1,pierce:true})).root;
 const buttons=[];
 function find(n){
  if(n.nodeName==='BUTTON' && n.children?.some(c=>c.nodeValue==='Вернуть'))buttons.push(n);
  for(const item of [...n.children||[],...n.shadowRoots||[]])find(item);
 }
 find(root);assert.equal(buttons.length,1);
 const [q]=(await page.send('DOM.getContentQuads',{nodeId:buttons[0].nodeId})).quads;
 return [(q[0]+q[4])/2,(q[1]+q[5])/2];
}
async function setup(mark){
 const bytes=await fetch('/buffer.webm').then(r=>r.arrayBuffer());
 const ms=new MediaSource();
 film.src=URL.createObjectURL(ms);
 await new Promise(resolve=>ms.addEventListener('sourceopen',resolve,{once:true}));
 const source=ms.addSourceBuffer('video/webm; codecs="vp8"');
 const append=part=>new Promise((resolve,reject)=>{
  source.addEventListener('updateend',resolve,{once:true});
  source.addEventListener('error',reject,{once:true});
  source.appendBuffer(part);
 });
 await append(bytes.slice(0,mark));ms.duration=12;
 window.fill=()=>append(bytes.slice(mark));
 window.events=[];
 // A listener on the player can already see the corrected time inside
 // the old event. Take the sample at the beginning of event propagation.
 document.addEventListener('seeking',e=>{if(e.target===film)events.push(Math.round(film.currentTime*1000));},true);
 manual.addEventListener('click',e=>{if(e.isTrusted)film.currentTime=6;});
 addEventListener('keydown',e=>{if(e.isTrusted && e.code==='ArrowRight'){e.preventDefault();film.currentTime=6;}});
}
async function trial(name){
 const read=s=>evaluate(page,s);
 const row={name};
 try{
  await evaluate(prefs,'chrome.storage.local.set({skipSponsors:true})');
  const url=origin+'/'+name;
  await page.send('Page.navigate',{url});
  await waitFor(()=>read('location.href==='+JSON.stringify(url)+' && !!window.film && !!window.manual'),'fixture');
  await read('('+setup+')('+cluster+')');
  await waitFor(()=>read('film.readyState>=2 && film.buffered.end(0)<6 && film.seekable.end(0)>6'),'initial cluster');
  await delay(110);
  await read('(()=>{const t=film.addTextTrack("chapters");t.mode="hidden";t.addCue(new VTTCue(1,6,"Sponsor"));film.currentTime=1.15;void film.play()})()');
  await waitFor(()=>read('film.seeking && film.readyState<2 && film.currentTime>=5.96 && !!document.querySelector(\'html>div[style*="--hr-skip-position"]\')'),'suspended skip');
  const filled=name==='ready-late';
  if(filled){
    await read('window.fill()');
    await waitFor(()=>read('!film.seeking && film.readyState>=2 && film.currentTime>=5.96'),'already buffered');
  }
  // Wait for the browser to present the overlay before targeting it.
  await read('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))');
  await click(...await position());
  await waitFor(()=>read('!document.querySelector(\'html>div[style*="--hr-skip-position"]\')'),'dismissed overlay',1200);
  await delay(140);
  row.pending=await read('film.seeking && film.currentTime>=5.96');
  assert.equal(row.pending,!filled);
  if(name==='while-pending')await click(90,587);
  if(!filled)await read('window.fill()');
  if(name==='while-pending'){
    await waitFor(()=>read('!film.seeking && film.readyState>=2'),'destination');
  }else{
    await waitFor(()=>read('!film.seeking && film.readyState>=2 && film.currentTime<4'),'restored',5000);
    row.restored=await read('film.currentTime');
    await delay(name==='later'?2900:360);
    row.at=await read('film.currentTime');
    if(name==='pointer')await click(90,587);
    else if(name==='keyboard'){
      for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,code:'ArrowRight',key:'ArrowRight',windowsVirtualKeyCode:39});
    }else if(name==='other-time')await read('film.currentTime=8');
    else if(name!=='normal'){
      if(name==='new-route')await read('history.replaceState(null,"","/different-episode")');
      if(name==='disabled'){await evaluate(prefs,'chrome.storage.local.set({skipSponsors:false})');await delay(180);}
      // An old buffered transition reports the previous destination after undo.
      await read('film.currentTime=6');
      if(name==='bounded'){
        await delay(380);
        row.correction=await read('film.currentTime');
        await read('film.currentTime=6');
      }
    }
  }
  await delay(780);
  row.time=await read('film.currentTime');
  row.seeks=await read('events');
  row.again=await read('!!document.querySelector(\'html>div[style*="--hr-skip-position"]\')');
  row.playing=await read('!film.paused && !film.seeking');
  const needsReturn=['normal','late','ready-late'].includes(name);
  const returns=row.seeks.filter(t=>t>=900&&t<4000).length;
  row.pass=!!(row.playing && !row.again && (needsReturn?row.time>row.at && row.time<4.2:
      name==='other-time'?row.time>=8:row.time>=5.96) && (name!=='bounded'||(row.correction>=1 && row.correction<4 && returns===3)));
 }catch(e){
   row.error=e.message.slice(0,130);row.pass=false;
   row.info=await read('[film.currentTime,film.readyState,film.duration,film.paused,film.seeking,window.events]').catch(()=>null);
 }
 results.push(row);console.log(JSON.stringify(row));
 await writeFile(join(out,'undo.json'),JSON.stringify(results,null,2)+'\n');
}
try{
 const port=await waitFor(async()=>(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
 const base='http://127.0.0.1:'+port;
 browser=await connect((await (await fetch(base+'/json/version')).json()).webSocketDebuggerUrl);
 const get=async select=>connect((await waitFor(async()=>(await (await fetch(base+'/json/list')).json()).find(select),'tab')).webSocketDebuggerUrl);
 prefs=await get(t=>t.url===prefsURL);
 await waitFor(()=>evaluate(prefs,'!!document.querySelector("#skipSponsors") && !!chrome.storage?.local'),'settings');
 const {targetId}=await browser.send('Target.createTarget',{url:'about:blank'});
 page=await get(t=>t.id===targetId);
 for(const name of ['normal','late','ready-late','while-pending','pointer','keyboard','other-time','new-route','disabled','bounded','later'])await trial(name);
 if(!before)assert(results.every(r=>r.pass),'playback after undo');
}finally{
 await closeNativeTestBrowser(child,browser,[prefs,page].filter(Boolean));
 server.closeAllConnections();server.close();await removeNativeTestProfile(profile);
}
