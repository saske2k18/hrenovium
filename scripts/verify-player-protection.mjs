// Disposable, offline HTTPS origins. The SPKI pin is generated per run. No Internet traffic.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createHash,X509Certificate} from 'node:crypto';
import {createServer} from 'node:https';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out] = process.argv.slice(2);
const before=process.argv.includes('--before');
const fixture=await readFile('docs/audit-r11/english-fixture.webm');
const stream=await readFile('docs/audit-r22/buffer.webm');
const dir=await mkdtemp(join(tmpdir(),'hr-guard-'));
const cert=join(dir,'offline.crt'), key=join(dir,'offline.key');
const optionsURL='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html';
const checks=[];
function check(label, actual, expected) {
  const ok=JSON.stringify(actual)===JSON.stringify(expected);
  checks.push({label,actual,expected,ok});
  console.log(ok?'PASS':before?'BEFORE':'FAIL',label,JSON.stringify(actual));
}
const shell='<!doctype html><meta charset="utf-8"><style>video{width:460px}aside{width:240px;height:40px}</style>'+
    '<main id="story">Article about ads</main><aside class="adsbygoogle">Ad</aside>'+
    '<div class="advice">Advice</div><section class="ad-showcase">Regular content</section>'+
    '<div class="advertisement-banner"><video id="film" controls muted preload="auto" src="/movie.webm"></video></div>';
const seen=[];
const sb=[];
async function serve(req,res) {
  const url = new URL(req.url,'https://'+req.headers.host);
  seen.push([url.hostname,url.pathname]);
  const send=(type,data,status=200,extra={})=>{
    res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','Access-Control-Allow-Origin':'*',
       'Content-Length':Buffer.byteLength(data),...extra});res.end(data);
  };
  if(url.hostname==='sponsor.ajay.app') {
    sb.push(url.pathname);
    return send('application/json',JSON.stringify([{videoID:'Fixture0001',segments:[
      {actionType:'skip',category:'sponsor',segment:[1,6],videoDuration:45}]}]));
  }
  if(url.pathname==='/movie.webm'){
    const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
    const start=range?+range[1]:0,end=Math.min(range?.[2]?+range[2]:fixture.length-1,fixture.length-1);
    return send('video/webm',fixture.subarray(start,end+1),range?206:200,{'Accept-Ranges':'bytes',
      ...(range?{'Content-Range':'bytes '+start+'-'+end+'/'+fixture.length}:{})});
  }
  if(url.pathname==='/inside'){
    return send('text/html; charset=utf-8',shell+`<script>
      window.addEventListener('load',async()=>{
        await new Promise(r=>setTimeout(r,450));
        const tr=film.addTextTrack("chapters");tr.mode="hidden";
        tr.addCue(new VTTCue(1,6,"Sponsor"));
        film.currentTime=1.1;await film.play();
        const network=await fetch('https://ads.example.test/vast.xml').then(r=>r.ok,()=>false);
        await new Promise(r=>setTimeout(r,600));
        film.pause();parent.postMessage({network,adVisible:!!document.querySelector('.adsbygoogle').offsetWidth,
          skipped:film.currentTime>=5.96},'https://frame.test');
      });
    </script>`);
  }
  if(url.pathname==='/strict'){
    return send('text/html; charset=utf-8',shell,200,{'Content-Security-Policy':"style-src 'none'; script-src 'none'"});
  }
  if(url.pathname==='/embed/Fixture0002'){
    return send('text/html; charset=utf-8',shell+`<ytd-ad-slot-renderer style="width:60px;height:20px">Ad</ytd-ad-slot-renderer>
      <script>
        window.ytInitialPlayerResponse={playerAds:[1],videoDetails:{title:"Example"}};
        addEventListener('load',()=>setTimeout(()=>{
          parent.postMessage({ads:!!window.ytInitialPlayerResponse.playerAds,
            slot:!!document.querySelector('ytd-ad-slot-renderer').getClientRects().length,
            intact:window.ytInitialPlayerResponse.videoDetails.title==='Example'},'*');
        },950))
      </script>`);
  }
  if(url.pathname==='/fixture' || url.pathname==='/watch' || url.pathname.startsWith('/embed/')){
    return send('text/html; charset=utf-8',shell);
  }
  return send('text/plain','control');
}
let server,browser,child,options,page;
try {
  await mkdir(out,{recursive:true});
  execFileSync(process.env.OPENSSL || 'C:/Program Files/Git/usr/bin/openssl.exe',
    ['req','-x509','-newkey','rsa:2048','-keyout',key,'-out',cert,'-days','1','-nodes',
     '-subj','/CN=offline.test','-addext','subjectAltName=DNS:offline.test'],{stdio:'pipe',windowsHide:true});
  const crt=await readFile(cert);
  const spki=createHash('sha256').update(new X509Certificate(crt).publicKey.export({type:'spki',format:'der'})).digest('base64');
  server=createServer({cert:crt,key:await readFile(key)},serve);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port;
  const profile=join(dir,'profile');
  child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--mute-audio','--no-default-browser-check',
    '--no-first-run','--disable-background-networking','--no-proxy-server','--disable-quic','--remote-debugging-port=0',
    '--ignore-certificate-errors-spki-list='+spki,'--host-resolver-rules=MAP * 127.0.0.1:'+port,
    '--window-size=1060,880','--autoplay-policy=no-user-gesture-required','about:blank'],{stdio:'ignore',windowsHide:true});
  const portFile=join(profile,'DevToolsActivePort');
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(portFile,'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  const open=async(url)=>{
    const {targetId}=await browser.send('Target.createTarget',{url});
    return connect((await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(x=>x.id===targetId),'page')).webSocketDebuggerUrl);
  };
  options=await open(optionsURL+'#privacy');
  const ext=expr=>evaluate(options,expr);
  const read=expr=>evaluate(page,expr);
  await waitFor(()=>ext("document.querySelector('#blockAds')?.checked && chrome.storage?.local"),'options');
  const rules=()=>ext('chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.map(r=>r.id))');
  if(process.argv.includes('--diagnose')){
    console.log('component',await ext('chrome.runtime.getManifest().version'),
      await ext('fetch(chrome.runtime.getURL("ad_domains.txt")).then(async r=>[r.status,(await r.text()).length],e=>e.message)'));
    const sw=await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(x=>
      x.type==='service_worker' && x.url===optionsURL.replace('options.html','worker.js')),'worker');
    const probe=await connect(sw.webSocketDebuggerUrl);
    try{
      console.log('DNR probe',await evaluate(probe,'updateFilter().then(()=>"ok",e=>e.message)'));
      console.log('regexes',await evaluate(probe,'Promise.all(adPathPatterns.map(regex=>chrome.declarativeNetRequest.isRegexSupported({regex})))'));
    } finally {probe.close();}
  }
  await waitFor(async()=>(await rules()).includes(1),'DNR');
  for(const mode of ['light','dark']){
    await options.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:mode}]});
    await ext("document.querySelector('#privacy').scrollIntoView();");
    await delay(120);
    const size=await ext("(()=>{const n=document.querySelector('#privacy');return [Math.round(n.offsetWidth),Math.round(n.offsetHeight),document.body.scrollWidth-innerWidth]})()");
    console.log('privacy',mode,size);
    assert(size[2]<=1);
    await writeFile(join(out,'privacy-'+mode+'.png'),Buffer.from((await options.send('Page.captureScreenshot')).data,'base64'));
  }
  const state=async(settings,rule,on=true)=>{
    await ext('chrome.storage.local.set('+JSON.stringify(settings)+')');
    if(rule)await waitFor(async()=>(await rules()).includes(rule)===on,'rule '+rule+' = '+on);
    await delay(180);
  };
  await state({skipSponsors:true});
  page=await open('about:blank');
  const visit=async(host,path='/fixture')=>{
    const url='https://'+host+path;
    const nav=await page.send('Page.navigate',{url});
    assert(!nav.errorText,nav.errorText);
    await waitFor(()=>read('location.href==='+JSON.stringify(url)+' && document.querySelector("#film")?.readyState>=2'),'movie '+host);
    await delay(180);
  };
  const fetchOK=url=>read('fetch('+JSON.stringify(url)+',{cache:"no-store"}).then(r=>r.ok,()=>false)');
  async function embedded(){
    await visit('frame.test');
    await read(`window.addEventListener('message',e=>{
      if(e.origin==='https://podcasts.test' && e.source===document.querySelector('iframe').contentWindow)
        window.embeddedResult=e.data;
    });document.body.insertAdjacentHTML('afterbegin','<iframe src="https://podcasts.test/inside" allow="autoplay" width="510" height="380"></iframe>')`);
    return waitFor(()=>read('window.embeddedResult'),'child protection');
  }
  async function youtubeEmbed(host){
    await visit(host);
    await read(`window.addEventListener('message',e=>{
      if(e.origin==='https://www.youtube-nocookie.com' && e.source===document.querySelector('iframe').contentWindow)
        window.embedResult=e.data;
    });document.body.insertAdjacentHTML('beforeend','<iframe src="https://www.youtube-nocookie.com/embed/Fixture0002" width="510" height="380"></iframe>')`);
    return waitFor(()=>read('window.embedResult'),'embedded YouTube');
  }
  async function undo(checkPosition=false,pending=false){
    const tree=(await page.send('DOM.getDocument',{depth:-1,pierce:true})).root;
    const find=n=>{
      if(n.nodeName==='BUTTON' && n.children?.some(c=>c.nodeValue==='Вернуть'))return n;
      for(const child of [...(n.children||[]),...(n.shadowRoots||[])]){
        const result=find(child);if(result)return result;
      }
    };
    const button=find(tree);
    if(!button){
      if(checkPosition)check('undo inside video above controls',false,true);
      return false;
    }
    const [quad]=(await page.send('DOM.getContentQuads',{nodeId:button.nodeId})).quads;
    if(checkPosition){
      const rect=await read('film.getBoundingClientRect().toJSON()');
      check('undo inside video above controls',quad[0]>rect.left && quad[4]<rect.right &&
        quad[1]>rect.top && quad[5]<=rect.bottom-46,true);
    }
    if(pending)assert(await read('film.seeking && film.readyState<2 && film.currentTime>=5.96'),'unbuffered seek required');
    for(const type of ['mouseMoved','mousePressed','mouseReleased']){
      await page.send('Input.dispatchMouseEvent',{type,x:(quad[0]+quad[4])/2,y:(quad[1]+quad[5])/2,
          button:'left',clickCount:1});
    }
    let waited=true;
    if(pending){
      await delay(155);
      waited=await read('film.seeking && film.currentTime>=5.96');
      await read('window.fillBuffer()');
      await waitFor(()=>read('!film.seeking && film.currentTime<4'),'buffered return',4500).catch(()=>{waited=false;});
    }
    await read('film.play()');
    await delay(550);
    return await read('film.pause();film.currentTime>=1 && film.currentTime<4') && waited;
  }
  const stateOfPage=()=>read("['#story','.adsbygoogle','.advice','.ad-showcase','#film'].map(s=>!!document.querySelector(s)?.getClientRects().length)");
  async function cue(kind,text,from=1,to=6,tag='video'){
    const js='(async()=>{let m=document.querySelector("video");if('+JSON.stringify(tag)+'==="audio"){m.remove();m=document.createElement("audio");m.src="/movie.webm";m.controls=true;document.body.append(m);await new Promise(r=>m.onloadedmetadata=r);}window.player=m;m.pause();m.currentTime=1.3;const tr=m.addTextTrack('+JSON.stringify(kind)+',"Test","ru");tr.mode="hidden";const cue=new VTTCue('+from+','+to+','+JSON.stringify(text)+');tr.addCue(cue);await m.play();})()';
    await read(js);await delay(510);
    return read('player.pause();player.currentTime>=5.96');
  }
  const matrix=[
    ['video.test','https://ads.example.test/vast.xml','https://cdn.example.test/documentary-vast.mp4'],
    ['rutube.ru','https://a.rutube.ru/api/v1/ad?format=preroll','https://pic.rutube.ru/video/main.mp4'],
    ['vkvideo.ru','https://ad.mail.ru/vp/123?duration=30','https://vkvideo.ru/video_ext.php?id=42'],
    ['www.pornhub.com','https://ads.trafficjunky.net/ads?format=vast','https://cdn.phncdn.com/videos/main.mp4'],
    ['podcasts.test','https://cdn.podcasts.test/ads/preroll.mp3','https://cdn.podcasts.test/episode.mp3'],
    ['news.test','https://i.adnxs.com/ad?id=1','https://cdn.news.test/news/article.json'],
    ['music.test','https://cdn.music.test/advertising/vmap.xml','https://cdn.music.test/song.mp3'],
    ['open.spotify.com','https://spclient.spotify.com/audio-ads/slot','https://spclient.spotify.com/stream/episode'],
    ['soundcloud.com','https://api.soundcloud.com/sponsored-tracks/1','https://api.soundcloud.com/tracks/1'],
    ['music.yandex.ru','https://music.yandex.ru/audio_ads/spot','https://music.yandex.ru/api/tracks/1'],
    ['vimeo.com','https://player.vimeo.com/api/ads/get','https://player.vimeo.com/video/1'],
    ['dzen.ru','https://video.dzen.ru/adserver/tag','https://video.dzen.ru/watch/1'],
    ['ok.ru','https://ok.ru/video_ads?mix=1','https://ok.ru/video/1'],
  ];
  for (const [host,ad,normal] of matrix){
    await visit(host);
    check(host+' network',[await fetchOK(ad),await fetchOK(normal)],[false,true]);
    check(host+' layout',await stateOfPage(),[true,false,true,true,true]);
    check(host+' chapter',await cue('chapters',host==='podcasts.test'?'Sponsor break':'Рекламная интеграция',1,6,
        /podcasts|music|spotify|soundcloud/.test(host)?'audio':'video'),true);
  }
  check('outside YouTube no sponsor lookup',sb.length,0);
  await visit('plain.test','/strict');
  check('strict content security policy',await stateOfPage(),[true,false,true,true,true]);
  await visit('plain.test');
  await read(`const embedded=document.createElement('iframe');
    embedded.srcdoc='<div class="ad-slot">Ad</div><article>Text</article>';
    document.body.append(embedded)`);
  await waitFor(()=>read('!!embedded.contentDocument.querySelector("article")'),'inline document');
  await delay(400);
  check('inline frame',await read('!embedded.contentDocument.querySelector(".ad-slot").offsetWidth && !!embedded.contentDocument.querySelector("article").offsetWidth'),true);
  await visit('www.youtube.com','/watch?v=Fixture0001');
  await read('film.parentElement.id="movie_player";film.className="html5-main-video";film.currentTime=1.3;film.play()');
  await delay(750);
  check('YouTube hash and skip',await read('film.pause();film.currentTime>=5.95') && sb.some(s=>/^\/api\/skipSegments\/[a-f0-9]{4}$/.test(s)),true);
  check('undo YouTube skip',await undo(),true);
  await visit('www.youtube-nocookie.com','/embed/Fixture0001');
  await read('film.parentElement.id="movie_player";film.className="html5-main-video";film.currentTime=1.3;film.play()');
  await delay(750);
  check('privacy-enhanced YouTube embed',await read('film.pause();film.currentTime>=5.95'),true);
  await visit('plain.test');
  check('neutral chapter',await cue('chapters','Как работает реклама'),false);
  await visit('plain.test');
  check('ordinary subtitle',await cue('subtitles','Реклама'),false);
  await visit('plain.test');
  check('oversized interval',await cue('chapters','Sponsor',0,50),false);
  await visit('plain.test');
  check('metadata',await cue('metadata','{"type":"ad_break"}'),true);
  if(!before){
    for(const theme of ['light','dark']){
      await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
      await delay(80);
      const name=theme==='dark'?'sponsor-undo.png':'sponsor-undo-light.png';
      await writeFile(join(out,name),Buffer.from((await page.send('Page.captureScreenshot')).data,'base64'));
      const clip=await read('(()=>{const {x,y,width,height}=film.getBoundingClientRect();return {x,y,width,height,scale:1}})()');
      const shot=await page.send('Page.captureScreenshot',{clip});
      await writeFile(join(out,'player-'+name),Buffer.from(shot.data,'base64'));
    }
  }
  check('undo and no repeat',await undo(true),true);
  await visit('plain.test');
  // Use native MediaSource seeking. A JS getter in the page is invisible
  // in the extension's isolated world. Hold back the second WebM cluster
  // until the user has clicked "return" while the destination is missing.
  await read(`(async()=>{
    const bytes=Uint8Array.from(atob("${stream.toString('base64')}"),ch=>ch.charCodeAt(0));
    const ms=new MediaSource();film.src=URL.createObjectURL(ms);
    await new Promise(resolve=>ms.addEventListener('sourceopen',resolve,{once:true}));
    const b=ms.addSourceBuffer('video/webm; codecs="vp8"');
    const append=part=>new Promise((resolve,reject)=>{
      b.addEventListener('updateend',resolve,{once:true});
      b.addEventListener('error',reject,{once:true});b.appendBuffer(part);
    });
    const mark=${stream.indexOf(Buffer.from('1f43b675','hex'),stream.indexOf(Buffer.from('1f43b675','hex'))+4)};
    await append(bytes.slice(0,mark));ms.duration=12;
    window.fillBuffer=()=>append(bytes.slice(mark));
  })()`);
  await waitFor(()=>read('film.readyState>=2 && film.buffered.end(0)<6 && film.seekable.end(0)>6'),'initial cluster');
  await cue('chapters','Sponsor');
  check('undo during player buffering',await undo(false,true),true);
  for(const [name,target] of [['fullscreen player','film.parentElement'],['fullscreen video','film']]){
    await visit('plain.test');
    const entered=await page.send('Runtime.evaluate',{expression:target+'.requestFullscreen()',
      awaitPromise:true,userGesture:true,returnByValue:true});
    assert(!entered.exceptionDetails && await read('!!document.fullscreenElement'),'fixture fullscreen');
    check(name+' skip',await cue('chapters','Ad break'),true);
    if(!before)await writeFile(join(out,name.replace(' ','-')+'.png'),Buffer.from((await page.send('Page.captureScreenshot')).data,'base64'));
    if(target==='film'){
      await read("window.clicks=0; film.addEventListener('click',()=>++window.clicks)");
      const {x,y}=await read('({x:innerWidth-340,y:innerHeight-100})');
      for(const type of ['mouseMoved','mousePressed','mouseReleased']){
        await page.send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
      }
      await delay(350);
      check('fullscreen click outside undo',await read('film.pause();[window.clicks,film.currentTime>=5.96]'),[1,true]);
    }
    check(name+' undo',await undo(),true);
    await read('document.exitFullscreen()');
  }
  await visit('plain.test');
  await read('const tr=film.addTextTrack("subtitles");tr.mode="hidden";tr.addCue(new VTTCue(1,2,"This episode is sponsored by our test partner."));tr.addCue(new VTTCue(6,7,"Now back to the video."));film.currentTime=1.1;film.play()');
  await delay(500);
  check('paired sponsor captions',await read('film.pause();film.currentTime>=5.96'),true);
  await visit('transcript.test');
  await read(`const parts=film.addTextTrack("captions","EN","en");
    for (const [a,b,t] of [[1,1.9,'This episode is'],[1.9,3,'sponsored by the museum.'],
        [6,7,'Now back to'],[7,8,'the video.']])parts.addCue(new VTTCue(a,b,t));
    parts.mode='disabled';film.currentTime=1.25;film.play()`);
  await delay(700);
  check('split caption boundaries',await read('film.pause();[film.currentTime>=5.96,parts.mode]'),[true,'hidden']);
  await visit('transcript.test');
  await read(`const parts=film.addTextTrack("subtitles","RU","ru");parts.mode='hidden';
    for (const [a,b,t] of [[1,1.9,'Спонсор этого выпуска — музей.'],[2.2,2.8,'История.'],
        [6,7,'А теперь возвращаемся к видео.']])parts.addCue(new VTTCue(a,b,t));
    film.currentTime=3.25;film.play()`);
  await delay(710);
  check('start inside a paired segment',await read('film.pause();film.currentTime>=5.96'),true);
  await read('film.currentTime=7;film.play()');
  await delay(580);
  check('ordinary passage after sponsor',await read('film.pause();film.currentTime>=7 && film.currentTime<9'),true);
  await visit('transcript.test');
  await read(`const parts=film.addTextTrack("captions","EN","en");
    for(const [a,b,t] of [[1,1.9,'This episode is'],[3.2,4.2,'sponsored by a museum.'],
        [6,7,'Now back to the video.']])parts.addCue(new VTTCue(a,b,t));
    parts.mode='hidden';film.currentTime=1.25;film.play()`);
  await delay(600);
  check('no bridging over a gap',await read('film.pause();film.currentTime>=5.96'),false);
  await visit('transcript.test');
  await read('film.insertAdjacentHTML("beforeend",\'<track kind="subtitles" src="https://track.test/private.vtt" srclang="en">\');film.play()');
  await delay(680);
  check('no new cross-site subtitle request',seen.some(([h,p])=>h==='track.test' && p==='/private.vtt'),false);
  await visit('rutube.ru');
  await read(`film.insertAdjacentHTML("afterend",'<div class="advert-banner">Ad</div><span class="wdp-videopage-description-module__description-text"><span data-type="timecode">00:01</span> Реклама.<br><span data-type="timecode">00:06</span> Вопросы</span>');
    film.currentTime=1.25;film.play()`);
  await delay(640);
  check('RUTUBE description and banner',await read('film.pause();[film.currentTime>=5.96,!document.querySelector(".advert-banner").offsetWidth]'),[true,true]);
  await visit('plain.test');
  await read('const tr=film.addTextTrack("subtitles");tr.mode="hidden";tr.addCue(new VTTCue(1,3,"This episode is sponsored by our test partner."));film.currentTime=1.1;film.play()');
  await delay(500);
  check('no guessed end',await read('film.pause();film.currentTime>=5.96'),false);
  await visit('player.test');
  await read('film.parentElement.setAttribute("data-player","");film.insertAdjacentHTML("afterend",\x27<button data-testid="skip-ad">Пропустить рекламу</button><button>Пропустить</button>\x27);document.querySelectorAll("button").forEach(b=>b.onclick=()=>b.dataset.hit="yes");film.play()');
  await delay(750);
  check('only dedicated visible ad control',await read('film.pause();[...document.querySelectorAll("button")].map(b=>!!b.dataset.hit)'),[true,false]);
  await visit('player.test');
  await read('film.parentElement.setAttribute("data-player","");film.insertAdjacentHTML("afterend",\x27<form><button data-testid="skip-ad">Skip Ad</button></form>\x27);document.querySelector("button").onclick=e=>{e.preventDefault();document.body.dataset.hit="yes"};film.play()');
  await delay(750);
  check('no form actions',await read('film.pause();!!document.body.dataset.hit'),false);
  await visit('rutube.ru');
  check('SSP and query containment',[await fetchOK('https://ads.gpm-ssp.ru/slot/42'),await fetchOK('https://rutube.ru/video?q=/vast.xml')],[false,true]);
  check('scope of first-party rules',[await fetchOK('https://rutube.ru/api/ads/list'),await fetchOK('https://rutube.ru/video?return=/api/ads/list'),await fetchOK('https://imasdk.googleapis.com/js/sdkloader/ima3.js')],[false,true,true]);
  await visit('ads.vk.ru');
  check('ad dashboard is usable',await fetchOK('https://ads.vk.ru/ui/app.js'),true);
  await visit('vkvideo.ru');
  check('same provider ad service',[await fetchOK('https://ads.vk.ru/slot/234'),await fetchOK('https://api.vk.ru/method/video.getAds?format=json'),await fetchOK('https://api.vk.ru/method/video.get?player=1')],[false,false,true]);
  await visit('ads.test');
  check('format boundaries',await Promise.all(['vast-tag.json','preroll.webm','mid-roll.mp3','audio_ad.aac','ad-break.ogg','ads/creative/1','adsbygoogle.js','show_ads.js','vmap/v1','advertising/serve','player.js','vastness.json','events/audio-ads-conference.mp4'].map(x=>fetchOK('https://ads.test/'+x))),[false,false,false,false,false,false,false,false,false,false,true,true,true]);
  await visit('player.test');
  await read(`film.parentElement.setAttribute('data-player','');
    film.insertAdjacentHTML('afterend','<div role="button" class="ima-skip-button" aria-disabled="true">Skip Ad</div>');
    document.querySelector('[role=button]').onclick=e=>e.currentTarget.dataset.hit='yes';film.play()`);
  await delay(800);
  check('countdown untouched',await read('!document.querySelector("[role=button]").dataset.hit'),true);
  await read('document.querySelector("[role=button]").setAttribute("aria-disabled","false")');
  await delay(1400);
  check('available ad button',await read('film.pause();!!document.querySelector("[role=button]").dataset.hit'),true);
  check('cross-origin player',await embedded(),{network:false,adVisible:false,skipped:true});
  await visit('vkvideo.ru');
  await read(`window.movie=document.querySelector('video');
    const wrap=document.createElement('vk-video-player');
    const component=document.createElement('div');component.className='shadow-root-container';
    const root=component.attachShadow({mode:'open'});
    root.innerHTML='<div data-player><div class="ad-slot">Ad</div></div>';
    window.slot=root.querySelector('.ad-slot');
    root.querySelector('[data-player]').append(movie);
    wrap.append(component);document.body.prepend(wrap);`);
  await waitFor(()=>read('movie.readyState>=2'),'component player');
  await delay(320);
  await read('movie.currentTime=1.3;const tr=movie.addTextTrack("chapters");tr.mode="hidden";tr.addCue(new VTTCue(1,6,"Реклама"));movie.play()');
  await delay(650);
  check('shadow player',await read('movie.pause();[movie.currentTime>=5.96,!slot.offsetWidth,!!document.querySelector("[data-hrenovium-media-download]:not([hidden])")]'),[true,true,true]);
  await read(`movie.textTracks[0].removeCue(movie.textTracks[0].cues[0]);
    document.body.insertAdjacentHTML('beforeend','<video></video><div data-testid="video_page_additional_info">00:01 Спонсор выпуска<br>00:06 Разбор</div>');
    history.pushState({},'','/video-30_95');
    movie.currentTime=1.25;movie.play()`);
  await delay(690);
  check('VK watch description with other previews',await read('movie.pause();movie.currentTime>=5.96'),true);
  await read(`history.pushState({},'','/feed');movie.currentTime=1.25;movie.play()`);
  await delay(690);
  check('VK description not used in feed',await read('movie.pause();movie.currentTime>=5.96'),false);
  await read(`movie.getRootNode().firstElementChild.insertAdjacentHTML('beforeend','<video hidden></video>');
    document.querySelector('[data-testid="video_page_additional_info"]').remove();
    document.body.insertAdjacentHTML('beforeend','<div data-testid="showmoretext"><div data-testid="showmoretext-in">00:01 — Реклама<br>00:06 Разбор</div><span data-testid="video_page_show_description_button">Ещё</span></div>');
    history.pushState({},'','/video-30_97');movie.currentTime=1.25;movie.play()`);
  await delay(690);
  check('VK collapsible description with standby player',await read('movie.pause();movie.currentTime>=5.96'),true);
  await read(`document.querySelector('[data-testid="video_page_show_description_button"]').remove();
    history.pushState({},'','/video-30_98');movie.currentTime=1.25;movie.play()`);
  await delay(690);
  check('VK unrelated expandable text',await read('movie.pause();movie.currentTime>=5.96'),false);
  await visit('podcasts.test');
  await read(`film.remove();document.body.insertAdjacentHTML('beforeend','<article class="podcast-episode"><audio id="one" controls src="/movie.webm"></audio><div class="show-notes">00:01 Ad break<br>00:06 News</div></article><article class="podcast-episode"><audio id="two" controls src="/movie.webm"></audio></article>')`);
  await waitFor(()=>read('one.readyState>=1 && two.readyState>=1'),'both episodes ready');
  for(const [which,expected] of [['one',true],['two',false]]){
    await read(which+'.currentTime=1.24;'+which+'.play()');
    await delay(620);
    check('episode-specific notes '+which,await read(which+'.pause();'+which+'.currentTime>=5.96'),expected);
  }
  await visit('plain.test');
  await read('film.insertAdjacentHTML("afterend",\x27<script type="application/ld+json">{"@type":"VideoObject","contentUrl":"/movie.webm","hasPart":[{"@type":"Clip","name":"Sponsor","startOffset":1,"endOffset":6}]}</script>\x27);film.currentTime=1.2;film.play()');
  await delay(550);
  check('structured chapter',await read('film.pause();film.currentTime>=5.96'),true);
  for(const [name,markup,expected] of [
    ['timestamped chapters','<ol class="chapters"><li>00:00 Начало</li><li>00:01 — Реклама</li><li>00:06 Продолжение</li></ol>',true],
    ['episode JSON','<script type="application/json" data-media-chapters>{"chapters":[{"startTime":1,"title":"Sponsor"},{"startTime":6,"title":"Part 2"}]}</script>',true],
    ['timecoded notes','<div class="show-notes">00:01 Sponsored by Example<br>00:06 First steps</div>',true],
    ['no final boundary','<ol data-chapters><li>0:00 Начало</li><li>0:01 Реклама</li></ol>',false],
    ['out of order notes','<ol data-chapters><li>0:01 Ad</li><li>0:06 Lesson</li><li>0:03 Chapter</li></ol>',false],
    ['comment not a chapter','<div class="comments"><div class="show-notes">00:01 Sponsor<br>00:06 First steps</div></div>',false],
    ['unrelated second player','<video></video><div class="chapters">0:01 Реклама<br>0:06 Продолжение</div>',false],
    ['unrelated metadata','<script type="application/ld+json">{"@type":"VideoObject","contentUrl":"/other.webm","hasPart":[{"@type":"Clip","name":"Sponsor","startOffset":1,"endOffset":6}]}</script>',false],
  ]){
    await visit('chapters.test');
    await read('film.insertAdjacentHTML("afterend",'+JSON.stringify(markup)+');film.currentTime=1.25;film.play()');
    await delay(580);
    check(name,await read('film.pause();film.currentTime>=5.96'),expected);
  }
  await visit('press.test');
  await read('film.currentTime=1.25;film.play()');
  await delay(80);
  await read('const tr=film.addTextTrack("chapters");tr.mode="hidden";tr.addCue(new VTTCue(1,6,"Publicité"))');
  await delay(650);
  check('late chapter',await read('film.pause();film.currentTime>=5.95'),true);
  await state({adExceptSites:['rutube.ru','frame.test']},2);
  check('cross-origin exception',await embedded(),{network:true,adVisible:true,skipped:false});
  const requests=sb.length;
  check('YouTube on exempt parent',await youtubeEmbed('frame.test'),{ads:true,slot:true,intact:true});
  check('no sponsor request on exempt parent',sb.length,requests);
  check('YouTube on ordinary parent',await youtubeEmbed('other.test'),{ads:false,slot:false,intact:true});
  await visit('rutube.ru');
  check('site exception', [await fetchOK(matrix[1][1]),await cue('chapters','Реклама'),(await stateOfPage())[1]],[true,false,true]);
  await state({adExceptSites:[],blockAds:false},1,false);
  await visit('music.test');
  check('independent sponsors',[await fetchOK(matrix[6][1]),await cue('chapters','Реклама'),(await stateOfPage())[1]],[true,true,true]);
  await state({skipSponsors:false,blockAds:true},1);
  await visit('rutube.ru');
  check('independent ads',[await fetchOK(matrix[1][1]),await cue('chapters','Реклама')],[false,false]);
  assert(seen.some(([host,path])=>host==='pic.rutube.ru' && path==='/video/main.mp4'));
  await writeFile(join(out,'protection.json'),JSON.stringify(checks,null,2)+'\n');
  console.log('Summary',checks.filter(c=>c.ok).length,'/',checks.length);
  if(!before)assert(checks.every(c=>c.ok),'protection failures');
} finally {
  if(child)await closeNativeTestBrowser(child,browser,[page,options].filter(Boolean));
  if(server){server.closeAllConnections();server.close();}
  await removeNativeTestProfile(dir);
}
