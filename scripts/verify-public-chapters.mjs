// Compare normal playback and local chapter skipping on a public interview.
// No account, modified markup, downloaded copy, or recording. Muted test profile.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,evaluate,waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out]=process.argv.slice(2);
assert(exe && out);
const vk=process.argv.includes('--vk');
const url=vk?'https://vkvideo.ru/video-230679581_456239576':'https://rutube.ru/video/49baf156de509066f0453ab9c21ea23c/';
const settings='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html';
const rows=[];
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'hr-public-cues-'));
const child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--mute-audio',
  '--no-default-browser-check','--no-first-run','--disable-background-networking',
  '--window-size=1280,800','--autoplay-policy=user-gesture-required','--remote-debugging-port=0',
  settings],{stdio:'ignore',windowsHide:true});
let browser,options,page;
function observe(start=false){
  const vk=location.hostname==='vkvideo.ru';
  const root=vk?document.querySelector('vk-video-player .shadow-root-container')?.shadowRoot:document;
  const v=[...root?.querySelectorAll('video')||[]].sort((a,b)=>b.clientWidth-a.clientWidth)[0];
  if(start && v){v.muted=true;void v.play().catch(()=>{});}
  const d=document.querySelector(vk?'[data-testid="showmoretext"]:has([data-testid="video_page_show_description_button"]) [data-testid="showmoretext-in"]':'[class*="videopage-description-module__description-text"]');
  const times=d?.innerText.split('\n').map(l=>l.trim()).filter(l=>/^\d+:\d+/.test(l))||[];
  return {players:root?.querySelectorAll('video').length||0,lines:times.length,
    ad:/^00:00\s*[-–—:·|]?\s*Реклама\.?$/iu.test(times[0]),end:/^01:05\b/.test(times[1]),
    duration:v?.duration||0,time:v?.currentTime||0,paused:v?.paused,ready:v?.readyState,seeking:v?.seeking,
    seekable:v?.seekable.length?v.seekable.end(v.seekable.length-1):0,
    undo:!!document.querySelector('html>div[style*="--hr-skip-position"]')};
}
async function pressUndo(){
  const {root}=await page.send('DOM.getDocument',{depth:1});
  const {nodeId}=await page.send('DOM.querySelector',{nodeId:root.nodeId,
    selector:'html>div[style*="--hr-skip-position"]'});
  const shadow=(await page.send('DOM.describeNode',{nodeId,pierce:true})).node.shadowRoots[0];
  assert.equal(shadow.shadowRootType,'closed');
  const shadowId=(await page.send('DOM.pushNodesByBackendIdsToFrontend',{backendNodeIds:[shadow.backendNodeId]})).nodeIds[0];
  const button=(await page.send('DOM.querySelector',{nodeId:shadowId,selector:'[role=status]>button'})).nodeId;
  assert(button);
  const objectId=(await page.send('DOM.resolveNode',{nodeId:button})).object.objectId;
  const {result}=await page.send('Runtime.callFunctionOn',{objectId,returnByValue:true,functionDeclaration:
    'function(){const b=this.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2;return this.textContent==="Вернуть" && this.getRootNode().elementFromPoint(x,y)===this && document.elementFromPoint(x,y)===this.getRootNode().host && {x,y}}'});
  assert(result.value && Number.isFinite(result.value.x));
  for(const type of ['mousePressed','mouseReleased']){
    await page.send('Input.dispatchMouseEvent',{type,...result.value,button:'left',clickCount:1});
  }
}
try{
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  const get=async select=>connect((await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(select),'tab')).webSocketDebuggerUrl);
  options=await get(t=>t.url===settings);
  await waitFor(()=>evaluate(options,'chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.some(r=>r.id===1))'),'network rules');
  for(const enabled of [false,true]){
    const row={service:vk?'VK Видео':'RUTUBE',enabled};
    rows.push(row);
    await evaluate(options,'chrome.storage.local.set({skipSponsors:'+enabled+'})');
    const {targetId}=await browser.send('Target.createTarget',{url:'about:blank'});
    page=await get(t=>t.id===targetId);
    const state=()=>evaluate(page,'('+observe+')()');
    try{
      const answer=await page.send('Page.navigate',{url});
      assert(!answer.errorText,'navigation');
      if(vk){
        const point=await waitFor(()=>evaluate(page,`(()=>{
          if(location.origin+location.pathname!==${JSON.stringify(url)})return;
          const box=document.querySelector('[class*="VideoPlayer__player"] vk-video-player');
          if(!box || box.clientWidth<320 || box.clientHeight<140)return;
          const r=box.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
          const el=document.elementFromPoint(x,y);
          if(el && box.contains(el) && !el.closest('a,form,input,[role=dialog],[data-ad-slot]'))return {x,y};
        })()`),'public VK player',20000);
        for(const type of ['mouseMoved','mousePressed','mouseReleased']){
          await page.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
        }
      }
      await waitFor(async()=>{row.first=await state();return row.first.lines>1 && row.first.players;},'interview',25000);
      assert(await evaluate(page,'location.origin+location.pathname==='+JSON.stringify(url)));
      assert(row.first.ad && row.first.end,'public chapter labels have changed');
      await page.send('Runtime.evaluate',{userGesture:true,expression:'('+observe+')(true)'});
      await waitFor(async()=>{
        row.playing=await state();
        return row.playing.duration>4000 && (enabled?row.playing.undo && row.playing.time>=64.9:
          row.playing.time>.95 && !row.playing.paused);
      },'expected chapter',25000);
      if(enabled){
        assert(row.playing.time<69);
        await pressUndo();
        await waitFor(async()=>{
          row.restored=await state();
          return !row.restored.undo && row.restored.time<30 && !row.restored.paused;
        },'return to skipped segment',12000);
        await delay(1800);
        row.continued=await state();
        assert(row.continued.time>row.restored.time && row.continued.time<35 && !row.continued.undo);
      }else assert(!row.playing.undo && row.playing.time<30);
      row.pass=true;
    }finally{
      console.log(JSON.stringify(row));
      await writeFile(join(out,'chapters.json'),JSON.stringify(rows,null,2)+'\n');
      await page.send('Page.close').catch(()=>{});page.close();page=null;
    }
  }
}finally{
  await closeNativeTestBrowser(child,browser,[page,options].filter(Boolean));
  await removeNativeTestProfile(profile);
}
