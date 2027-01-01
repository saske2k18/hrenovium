// Read-only smoke test in a disposable, muted desktop build. No sign-in,
// form submission, cookie acceptance, media copies or page snapshots.
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,evaluate,waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';
const [exe,out,...only]=process.argv.slice(2);
const sites={
  example:'https://www.w3schools.com/html/horse.ogg',
  speech:'https://commons.wikimedia.org/wiki/File:En-us-hello.ogg',
  audio:'https://www.w3schools.com/html/html5_audio.asp',
  lesson:'https://www.w3schools.com/html/html5_video.asp',
  rutube:'https://rutube.ru/video/49baf156de509066f0453ab9c21ea23c/',
  vk:'https://vkvideo.ru/video-230679581_456239576',
};
const profile=await mkdtemp(join(tmpdir(),'hr-public-tools-'));
const child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--mute-audio','--no-default-browser-check',
  '--no-first-run','--disable-background-networking','--disable-audio-input','--remote-debugging-port=0',
  '--window-size=1280,800','--autoplay-policy=user-gesture-required','about:blank'],{stdio:'ignore',windowsHide:true});
const rows=[];
// Some sites keep previews in the document and the actual player in an
// open shadow tree. Only count playback in the main, visible video area.
function allMedia(root=document) {
  const found=[...root.querySelectorAll('video,audio')];
  for(const node of root.querySelectorAll('*')){
    if(node.shadowRoot)found.push(...allMedia(node.shadowRoot));
  }
  return found;
}

// Act only on the closed shadow tree of the installed component, in this
// disposable browser. Never click through an overlay or accept a site dialog.
let coveredByConsent;
async function click(page,id,inspect=false){
  let hover=0;
  const button=await waitFor(async()=>{
    const root=(await page.send('DOM.getDocument',{depth:1})).root;
    const {nodeIds}=await page.send('DOM.querySelectorAll',{nodeId:root.nodeId,
        selector:'[data-hrenovium-media-download]:not([hidden])'});
    for(const nodeId of nodeIds.slice(0,6)){
      const shadow=(await page.send('DOM.describeNode',{nodeId,pierce:true})).node.shadowRoots?.find(t=>t.shadowRootType==='closed');
      if(!shadow)continue;
      const shadowId=(await page.send('DOM.pushNodesByBackendIdsToFrontend',{backendNodeIds:[shadow.backendNodeId]})).nodeIds[0];
      const element=(await page.send('DOM.querySelector',{nodeId:shadowId,selector:id==='toggle'?'button#toggle,button#translate-toggle':'button#'+id})).nodeId;
      if(!element)continue;
      const {object}=await page.send('DOM.resolveNode',{nodeId:element});
      const {result}=await page.send('Runtime.callFunctionOn',{objectId:object.objectId,returnByValue:true,
        functionDeclaration:`function(){
          const r=this.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
          const root=this.getRootNode();
          const el=document.elementFromPoint(x,y);
          const target=root.elementFromPoint(x,y);
          if(r.width&&r.height&&el!==root.host&&el?.id==='fast-cmp-iframe')return {consent:true};
          if(r.width&&r.height&&el===root.host&&!this.contains(target)&&!root.host.hasAttribute('data-pointer-near'))return {hover:true,x,y};
          if(this.disabled||!target||!this.contains(target)||el!==root.host||!r.width||!r.height||
             !root.querySelector('#details')||!root.host.hasAttribute('data-hrenovium-media-download'))return null;
          return {x,y};
        }`});
      if(result.value?.consent){coveredByConsent=true;continue;}
      if(result.value?.hover){
        if(hover++<4)await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:result.value.x+(hover%2),y:result.value.y});
        continue;
      }
      if(result.value)return result.value;
    }
  },id,4200);
  if(inspect)return;
  for(const type of ['mouseMoved','mousePressed','mouseReleased']){
    await page.send('Input.dispatchMouseEvent',{...button,type,button:type==='mouseMoved'?'none':'left',clickCount:1});
  }
  await delay(240);
}
function getMain(media,tag){
  const candidates=media.filter(m=>m.localName===tag&&m.clientWidth>=100&&!m.srcObject&&!m.mediaKeys);
  return candidates.sort((a,b)=>b.clientWidth-a.clientWidth)[0];
}
let browser,page;
try{
  await mkdir(out,{recursive:true});
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  await browser.send('Browser.setDownloadBehavior',{behavior:'deny'});
  for(const [name,url] of Object.entries(sites)){
    if(only.length&&!only.includes(name))continue;
    coveredByConsent=false;
    const item={site:name,playing:false,panel:false,sound:false,restored:false};
    let tag=['audio','speech'].includes(name)?'audio':'video';
    const current=expression=>evaluate(page,`(()=>{const player=(${getMain})((${allMedia})(),'${tag}');return player&&(${expression});})()`);
    let stage='open';
    try{
      const {targetId}=await browser.send('Target.createTarget',{url});
      const address=await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(t=>t.id===targetId)?.webSocketDebuggerUrl,'test tab');
      page=await connect(address);
      await page.send('Page.enable');
      await page.send('Page.bringToFront');
      stage='media';
      if(name==='example')tag=await waitFor(()=>evaluate(page,'document.querySelector("video,audio")?.localName'),'served clip');
      await waitFor(()=>current('true'),'media',22000);
      if(!await evaluate(page,'location.origin==='+JSON.stringify(new URL(url).origin)))throw Error();
      const run=fn=>page.send('Runtime.evaluate',{userGesture:true,awaitPromise:true,returnByValue:true,
        expression:`(${fn})((${getMain})((${allMedia})(),'${tag}'))`});
      await run(async m=>{
        m.scrollIntoView({block:'center',behavior:'instant'});
        m.muted=false;
        if(m.localName==='audio'||m.duration<4){m.loop=true;m.playbackRate=.5;}
        await Promise.race([m.play().catch(()=>{}),new Promise(r=>setTimeout(r,4500))]);
      });
      stage='playing';
      await waitFor(()=>current('player.readyState>=2 && !player.paused && player.currentTime>0.04'),'media started',16500);
      // Chromium can present a direct OGG response in a video element.
      // duration may still be NaN at the first play() above.
      if (await current('player.duration > 0 && player.duration < 4')) {
        await run(m=>{m.loop=true;m.playbackRate=.5;});
        item.shortLoop=!!await current('player.loop && player.playbackRate===.5');
      }
      if(name==='rutube')await delay(2000);
      if(await current('player.getBoundingClientRect().top>innerHeight-60')){
        await run(m=>m.scrollIntoView({block:'center',behavior:'instant'}));
        await delay(240);
      }
      const start=await current('player.currentTime');
      const pt=await current('(()=>{const r=player.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
      await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',...pt});
      await delay(330);
      item.playing=(await current('player.currentTime'))!==start;
      stage='button';
      if(tag==='audio')await click(page,'audio-tools');
      else{
        await click(page,'toggle');
        stage='player tools';
        try{await click(page,'player-tools');}catch{
          // On MSE sites a newly detected playlist may replace the
          // translation-only menu between pointing and opening.
          await click(page,'toggle');
          await click(page,'player-tools');
        }
      }
      await click(page,'sound-on',true);
      item.panel=true;
      stage='audio track';
      await run(m=>{m.muted=false;if(m.paused)void m.play().catch(()=>{});});
      await waitFor(()=>current('!player.paused && !player.muted && player.volume>0'),'original audio',2500);
      stage='effect on';
      await click(page,'sound-on');
      await delay(180);
      item.sound=!!await waitFor(()=>current('player.muted && !player.paused'),'effect on',3500);
      if(item.sound){
        stage='bypass';
        await click(page,'sound-on');
      }
      item.restored=!!await waitFor(()=>current('!player.muted'),'effect off',3500);
      stage='done';
    }catch{
      item.unavailable=stage;
      if(coveredByConsent)item.consentOverControl=true;
      if(page) item.observation=await evaluate(page,`(()=>{
        const seen=e=>{const r=e.getBoundingClientRect();
          return r.width>0&&r.height>0&&r.bottom>0&&r.right>0&&r.y<innerHeight&&r.x<innerWidth;
        };
        const roots=Array.from(document.querySelectorAll('[data-hrenovium-media-download]'));
        const layers=roots.filter(seen).map(e=>{
          const r=e.getBoundingClientRect();
          const front=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
          return front===e?'panel':front?.localName==='iframe'?'frame':front?'covered':'outside';
        });
        return {controls:roots.length,layers,consent:[...document.querySelectorAll(
            '#fast-cmp-iframe,#onetrust-banner-sdk,iframe[title*="consent" i],[aria-modal="true"]')].some(seen)};
      })()`).catch(()=>null);
    }
    finally{
      if(page){
        await page.send('Page.close').catch(()=>{});page.close();page=null;
      }
      rows.push(item);
      console.log(JSON.stringify(item));
      await writeFile(join(out,'public-tools.json'),JSON.stringify(rows,null,2)+'\n');
    }
  }
}finally{
  await closeNativeTestBrowser(child,browser,page?[page]:[]);
  await removeNativeTestProfile(profile);
}
