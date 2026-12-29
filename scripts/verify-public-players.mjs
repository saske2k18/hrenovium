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
  vk:'https://vkvideo.ru/video-222689237_456239461',
  rutube:'https://rutube.ru/video/a3a59fe9ed56593802c6748d4276fa49/',
  youtube:'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
  netflix:'https://www.netflix.com/',
  imdb:'https://www.imdb.com/',
  disney:'https://www.disneyplus.com/',
  spotify:'https://open.spotify.com/',
  annotation:'https://genius.com/',
  podcast:'https://soundcloud.com/nasa',
  music:'https://music.yandex.ru/',
  radio:'https://www.npr.org/podcasts/',
  dzen:'https://dzen.ru/video',
  ok:'https://ok.ru/video',
  smotrim:'https://smotrim.ru/',
  kinopoisk:'https://www.kinopoisk.ru/',
  apple:'https://podcasts.apple.com/us/genre/science/id1533',
  vimeo:'https://vimeo.com/',
  dailymotion:'https://www.dailymotion.com/',
  twitch:'https://www.twitch.tv/',
  bilibili:'https://www.bilibili.com/',
  deezer:'https://www.deezer.com/',
  archive:'https://archive.org/details/opensource_audio',
  reading:'https://archive.org/embed/origin_species_librivox',
  book:'https://librivox.org/the-origin-of-species-by-charles-darwin/',
  speech:'https://commons.wikimedia.org/wiki/File:En-us-hello.ogg',
  audio:'https://www.w3schools.com/html/html5_audio.asp',
  news:'https://www.rbc.ru/',
  help:'https://www.pornhub.com/information',
};
const profile=await mkdtemp(join(tmpdir(),'hr-public-players-'));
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
async function playback(media){
  const visible=v=>{
    const r=v.getBoundingClientRect();
    return Math.max(0,Math.min(innerWidth,r.right)-Math.max(0,r.left))*
           Math.max(0,Math.min(innerHeight,r.bottom)-Math.max(0,r.top));
  };
  const v=media.filter(n=>n.localName==='video' && n.clientWidth>=310 && visible(n)>0)
    .sort((a,b)=>visible(b)-visible(a))[0];
  if(!v)return null;
  v.muted=true;
  const start=v.currentTime;
  await Promise.race([v.play().catch(()=>{}),new Promise(r=>setTimeout(r,6000))]);
  await new Promise(r=>setTimeout(r,2700));
  const result={advanced:v.currentTime-start>.4,metadata:v.readyState>0,error:v.error?.code||0,
    ad:!!v.closest('.ad-showing,.vjs-ad-playing,.ima-ad-playing'),width:v.clientWidth,
    source:!!v.currentSrc,shadow:v.getRootNode()!==document};
  v.pause();return result;
}
let browser,page;
try{
  await mkdir(out,{recursive:true});
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  await browser.send('Browser.setDownloadBehavior',{behavior:'deny'});
  const open=async(url)=>{
    const {targetId}=await browser.send('Target.createTarget',{url});
    return connect((await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(x=>x.id===targetId),'page')).webSocketDebuggerUrl);
  };
  page=await open('chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html');
  await waitFor(()=>evaluate(page,'chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.some(r=>r.id===1))'),'local rules');
  if(only.includes('--without-filter')){
    await evaluate(page,'chrome.storage.local.set({blockAds:false})');
    await waitFor(()=>evaluate(page,'chrome.declarativeNetRequest.getDynamicRules().then(rs=>!rs.some(r=>r.id===1))'),'control group');
  }
  page.close();page=null;
  for(const [site,url] of Object.entries(sites)){
    if(only.some(x=>!x.startsWith('--')) && !only.includes(site))continue;
    const row={site};
    page=await open('about:blank');
    try{
      const req=new Map(),blocked=new Set(),possible=new Set();
      let mainStatus=0,mainId='';
      await page.send('Network.enable');
      if(!['rutube','vk','reading','audio','speech','book'].includes(site)){
        // Check the web interface only. Do not start a stream or keep any media.
        // On the technical help page refuse image requests as well.
        page.on('Fetch.requestPaused',e=>void page.send('Fetch.failRequest',{
          requestId:e.requestId,errorReason:'Aborted'}).catch(()=>{}));
        await page.send('Fetch.enable',{patterns:(site==='help'?['Image','Media']:['Media'])
          .map(resourceType=>({resourceType,requestStage:'Request',urlPattern:'*'}))});
        await page.send('Network.setBlockedURLs',{urls:['*.mp4*','*.m3u8*','*.webm*','*.mp3*','*.m4s*',
          '*.aac*','*.flac*','*.mpd*','*.m4a*','*.ogg*','*.opus*','*googlevideo.com/videoplayback*']});
      }
      page.on('Network.requestWillBeSent',event=>{
        if(event.type==='Document' && !mainId)mainId=event.requestId;
        try{
          const address=new URL(event.request.url);
          if(address.protocol==='https:' || address.protocol==='http:')req.set(event.requestId,address.hostname);
        }catch{}
      });
      page.on('Network.responseReceived',e=>{
        if(e.requestId===mainId)mainStatus=e.response.status;
        const host=req.get(e.requestId);
        if(host && /^(ads?|adserver|adfox|vast|adv|adtech|preroll|vmap|ssp)\./i.test(host))possible.add(host);
      });
      page.on('Network.loadingFailed',e=>{
        if(req.has(e.requestId) && e.errorText.includes('BLOCKED_BY_CLIENT') && e.blockedReason!=='inspector')blocked.add(req.get(e.requestId));
      });
      const nav=async u=>{
        const reply=await Promise.race([page.send('Page.navigate',{url:u}),delay(16000).then(()=>({errorText:'timeout'}))]);
        if(reply.errorText)throw Error(reply.errorText);
        await delay(site==='help'?2000:4700);
      };
      await nav(url);
      if(site==='vk' || site==='rutube'){
        await waitFor(()=>evaluate(page,`(${allMedia})().some(m=>m.clientWidth>310) ||
          !!document.querySelector('[class*="VideoPlayer__player"],#video_player,.video_player')`),
          'visible public player',20000).catch(()=>{});
      }
      if(site==='speech' || site==='book'){
        const point=await evaluate(page,`(()=>{
          if(location.origin+location.pathname!==${JSON.stringify(url)})return null;
          const item=document.querySelector(${JSON.stringify(site==='speech'?
            '#file .mw-tmh-player:has(audio[data-mwtitle="En-us-hello.ogg"]) a.mw-tmh-play[href="/wiki/File:En-us-hello.ogg"][role=button]':
            '.book-page a.play-btn[href="https://www.archive.org/download/origin_species_librivox/origin_of_species_01A_darwin_64kb.mp3"]')});
          if(!item||item.closest('form')||item.download)return null;
          item.scrollIntoView({block:'center',behavior:'instant'});
          const b=item.getBoundingClientRect(),x=b.x+b.width/2,y=b.y+b.height/2;
          return item.contains(document.elementFromPoint(x,y))?{x,y}:null;
        })()`);
        if(point){
          for(const type of ['mouseMoved','mousePressed','mouseReleased']){
            await page.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
          }
          await waitFor(async()=>{
            row.playback=await evaluate(page,`(()=>{
              const v=[...document.querySelectorAll('audio,video')].find(v=>v.currentSrc &&
                /(?:En-us-hello\\.ogg|origin_of_species_01A_darwin_64kb\\.mp3)/i.test(v.currentSrc));
              if(!v)return null;
              return {advanced:v.currentTime>.15,metadata:v.readyState>0,decodedAudio:v.webkitAudioDecodedByteCount>0,
                error:v.error?.code||0,finished:v.ended};
            })()`);
            return row.playback?.advanced && row.playback.decodedAudio;
          },'public speech',18000).catch(()=>{row.error='audio timeout';});
        }else row.error='player inaccessible';
      }
      if(site==='audio'){
        const point=await evaluate(page,`(()=>{
          const v=document.querySelector('audio:has(source[src="horse.ogg"])');
          if(!v || !v.controls || v.closest('a,form'))return null;
          v.muted=true;v.scrollIntoView({block:'center',behavior:'instant'});
          const box=v.getBoundingClientRect(),x=box.left+26,y=box.top+box.height/2;
          return document.elementFromPoint(x,y)===v?{x,y}:null;
        })()`);
        if(point)for(const type of ['mouseMoved','mousePressed','mouseReleased']){
          await page.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
        }
        row.playback=(await page.send('Runtime.evaluate',{returnByValue:true,awaitPromise:true,userGesture:true,expression:`(async()=>{
          const v=document.querySelector('audio:has(source[src="horse.ogg"])');
          if(!v || ![...v.children].every(n=>n.localName==='source' &&
             ['https://www.w3schools.com/html/horse.ogg','https://www.w3schools.com/html/horse.mp3'].includes(n.src)))return null;
          v.muted=true;
          const reason=await Promise.race([v.play().catch(e=>e.name),new Promise(r=>setTimeout(()=>r("timeout"),10000))]);
          await new Promise(r=>setTimeout(r,850));
          v.pause();
          return {tag:v.localName,advanced:v.currentTime>.25,metadata:v.readyState>0,error:v.error?.code||0,
            decodedAudio:v.webkitAudioDecodedByteCount>0,reason:reason||'',ready:v.readyState};
        })()`})).result.value;
      }
      if(site==='reading'){
        // The archive embed builds its player lazily, sometimes after
        // DOMContentLoaded. A short fixed delay sometimes measures a blank shell.
        await waitFor(()=>evaluate(page,`document.readyState!=='loading' &&
          ((${allMedia})().length || !!document.querySelector('ia-bookreader,ia-audio-player,audio-player'))`),
          'public audio player',22000).catch(()=>{});
        const point=await evaluate(page,`(()=>{
          function play(root){
            for(const b of root.querySelectorAll('button,[role="button"]')){
              if(b.closest('form,a') || b.disabled || b.getAttribute('aria-disabled')==='true' ||
                 !b.checkVisibility({opacityProperty:true,visibilityProperty:true}))continue;
              if(!/^(play|play audio|play track|play item)$/i.test((b.title||b.getAttribute('aria-label')||b.innerText).trim()))continue;
              const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
              if(r.width>12 && r.height>12 && b.contains(root.elementFromPoint(x,y)))return {x,y};
            }
            for(const n of root.querySelectorAll('*'))if(n.shadowRoot){
              const p=play(n.shadowRoot);if(p)return p;
            }
          }
          return play(document)||null;
        })()`);
        if(point){
          for(const type of ['mouseMoved','mousePressed','mouseReleased']){
            await page.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
          }
          await delay(3500);
        }
        row.playback=(await page.send('Runtime.evaluate',{returnByValue:true,awaitPromise:true,userGesture:true,expression:`(async ms=>{
          const v=ms.find(m=>m.currentSrc || m.src || m.readyState>0);
          if(!v)return null;
          v.muted=true;
          const start=v.currentTime;
          const reason=await Promise.race([v.play().catch(e=>e.name),new Promise(r=>setTimeout(()=>r("timeout"),22000))]);
          await new Promise(r=>setTimeout(r,2200));
          const data={tag:v.localName,advanced:v.currentTime-start>.4,metadata:v.readyState>0,error:v.error?.code||0,
            source:!!v.currentSrc,audioOnly:v.localName==='audio'||(!v.videoWidth&&!v.videoHeight),
            decodedAudio:v.webkitAudioDecodedByteCount>0,shadow:v.getRootNode()!==document,reason:reason||''};
          v.pause();return data;
        })((${allMedia})())`})).result.value;
      }
      if(site==='vk'){
        row.openedPublicPlayer=await evaluate(page,'location.origin+location.pathname==='+JSON.stringify(url));
        const point=await evaluate(page,`(()=>{
          const box=document.querySelector('[class*="VideoPlayer__player"],#video_player,.video_player');
          if(!box || box.clientWidth<320 || box.clientHeight<140)return null;
          const r=box.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
          const el=document.elementFromPoint(x,y);
          if(!el || !box.contains(el) || el.closest('a,form,input,[role=dialog],[data-ad-slot]'))return null;
          return {x,y};
        })()`);
        if(point && !await evaluate(page,'[...document.querySelectorAll("video")].some(v=>v.clientWidth>310&&!v.paused)')){
          for(const type of ['mouseMoved','mousePressed','mouseReleased']){
            await page.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
          }
          await delay(5500);
        }
      }
      const code=await evaluate(page,'({ready:document.readyState,body:!!document.body?.children.length,guard:!![...document.querySelectorAll("style")].find(x=>x.textContent.startsWith(":where(ins.adsbygoogle")),overlay:document.querySelectorAll("[data-hrenovium-media-download]").length,media:document.querySelectorAll("video,audio").length,metadata:[...document.querySelectorAll("video,audio")].filter(m=>m.readyState>0).length,adContainers:document.querySelectorAll(".ad-showing,.vjs-ad-playing,.ima-ad-playing").length})');
      Object.assign(row,{status:mainStatus,...code,blockedDomains:blocked.size,possibleAdHosts:[...possible].slice(0,8)});
      if(site==='reading')Object.assign(row,await evaluate(page,`(ms=>({media:ms.length,metadata:ms.filter(m=>m.readyState>0).length}))((${allMedia})())`));
      if(['rutube','vk'].includes(site)){
        Object.assign(row,await evaluate(page,`(ms=>({media:ms.length,metadata:ms.filter(m=>m.readyState>0).length}))((${allMedia})())`));
        row.playback=(await page.send('Runtime.evaluate',{returnByValue:true,awaitPromise:true,userGesture:true,
          expression:`(${playback})((${allMedia})())`})).result.value;
        row.overlay=await evaluate(page,'document.querySelectorAll("[data-hrenovium-media-download]:not([hidden])").length');
        const {root}=await page.send('DOM.getDocument',{depth:1});
        const {nodeIds}=await page.send('DOM.querySelectorAll',{nodeId:root.nodeId,
            selector:'[data-hrenovium-media-download]:not([hidden])'});
        row.videoTools=false;
        for(const nodeId of nodeIds.slice(0,5)){
          const shadow=(await page.send('DOM.describeNode',{nodeId,pierce:true})).node.shadowRoots?.at(0);
          if(!shadow)continue;
          const shadowId=(await page.send('DOM.pushNodesByBackendIdsToFrontend',{backendNodeIds:[shadow.backendNodeId]})).nodeIds[0];
          const toggle=(await page.send('DOM.querySelector',{nodeId:shadowId,selector:'#toggle[aria-expanded],#translate-toggle'})).nodeId;
          if(toggle)row.videoTools=true;
        }
        if(site==='rutube'){
          row.descriptionTimes=await evaluate(page,`document.querySelector('.wdp-videopage-description-module__description-text')
            ?.innerText.split('\\n').filter(l=>/^\\d+:\\d+/.test(l)).length||0`);
        }
      }
      const adHost=/^(ads?|adserver|adfox|vast|adv|adtech|preroll|vmap|ssp)\./i;
      row.blockedDomains=blocked.size;
      row.blockedAdHosts=[...blocked].filter(host=>adHost.test(host)).slice(0,8);
      row.possibleAdHosts=[...possible].slice(0,8);
    }catch(e){row.error=/^net::ERR_[A-Z0-9_]+$|^timeout$/.test(e.message)?e.message:'page unavailable';}
    finally{
      rows.push(row);
      console.log(JSON.stringify(row));
      await writeFile(join(out,'public-players.json'),JSON.stringify(rows,null,2)+'\n');
      await page.send('Page.close').catch(()=>{});page.close();page=null;
    }
  }
}finally{
  await closeNativeTestBrowser(child,browser,page?[page]:[]);
  await removeNativeTestProfile(profile);
}
