// Read-only HrenOvium desktop QA. Compare the same public landing pages,
// without an owner profile, account, clicks, media playback, or form input.
// Never write page text, subresource URLs, network headers or screenshots.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,waitFor,evaluate} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out,...only]=process.argv.slice(2);
assert(exe && out,'CHROME_EXE OUT [HOST ...]');
await mkdir(out,{recursive:true});
const groups={
 'russian-federation/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com rutube.ru kinopoisk.ru ivi.ru okko.tv',
 'arts-and-entertainment/tv-movies-and-streaming/':'youtube.com netflix.com imdb.com disneyplus.com rutube.ru',
 'russian-federation/arts-and-entertainment/music/':'music.yandex.ru genius.com muzofond.fm zvuk.com zvuch.com',
 'arts-and-entertainment/music/':'spotify.com genius.com soundcloud.com music.yandex.ru npr.org',
 'russian-federation/':'yandex.ru google.com dzen.ru vk.ru youtube.com',
 '':'google.com youtube.com facebook.com instagram.com chatgpt.com',
 'russian-federation/news-and-media/':'rbc.ru rambler.ru news.mail.ru sportsdzen.ru ria.ru',
 'news-and-media/':'yahoo.co.jp yahoo.com nytimes.com news.yahoo.co.jp globo.com',
 'russian-federation/e-commerce-and-shopping/':'ozon.ru wildberries.ru avito.ru market.yandex.ru dns-shop.ru',
 'e-commerce-and-shopping/':'amazon.com temu.com walmart.com ebay.com ozon.ru',
 'reference-materials/':'wikipedia.org quora.com maps.google.com yelp.com deepl.com',
 'united-states/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com netflix.com imdb.com disneyplus.com peacocktv.com',
 'germany/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com netflix.com ardmediathek.de ndr.de zdf.de',
 'brazil/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com netflix.com primevideo.com hbomax.com disneyplus.com',
 'japan/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com tenki.jp weathernews.jp nicovideo.jp tbs.co.jp',
 'india/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com hotstar.com netflix.com imdb.com kisskh.is',
 'france/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com netflix.com bfmtv.com programme-tv.net canalplus.com',
 'spain/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com netflix.com rtve.es primevideo.com filmaffinity.com',
 'united-kingdom/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com netflix.com imdb.com sky.com itv.com',
 'canada/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com netflix.com imdb.com primevideo.com disneyplus.com',
 'mexico/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com netflix.com disneyplus.com cinepolis.com primevideo.com',
 'turkey/arts-and-entertainment/tv-movies-and-streaming/':'youtube.com hdfilmcehennemi.nl netflix.com webdramaturkey2.com filmmakinesi.to',
 'united-states/arts-and-entertainment/music/':'spotify.com genius.com npr.org soundcloud.com iheart.com',
 'germany/arts-and-entertainment/music/':'spotify.com soundcloud.com swr3.de genius.com thomann.de',
 'brazil/arts-and-entertainment/music/':'spotify.com letras.mus.br cifraclub.com.br radios.com.br radiosaovivo.net',
 'japan/arts-and-entertainment/music/':'radiko.jp uta-net.com spotify.com hmv.co.jp tower.jp',
 'india/arts-and-entertainment/music/':'spotify.com jiosaavn.com y2mate.gs smule.com genius.com',
 'france/arts-and-entertainment/music/':'rtl.fr spotify.com radiofrance.fr deezer.com soundcloud.com',
 'spain/arts-and-entertainment/music/':'cadenaser.com spotify.com cope.es ondacero.es letras.com',
 'united-kingdom/arts-and-entertainment/music/':'spotify.com genius.com soundcloud.com hmv.com bandcamp.com',
 'canada/arts-and-entertainment/music/':'radio-canada.ca spotify.com genius.com soundcloud.com ultimate-guitar.com',
 'mexico/arts-and-entertainment/music/':'spotify.com letras.com y2mate.gs genius.com emisoras.com.mx',
 'turkey/arts-and-entertainment/music/':'spotify.com canliradyodinle.fm genius.com lyricstranslate.com mp3semti.com',
};
const more='vkvideo.ru smotrim.ru premier.one dailymotion.com vimeo.com twitch.tv podcasts.apple.com podcast.ru mave.stream castbox.fm podbean.com spreaker.com player.fm podchaser.com overcast.fm pocketcasts.com audioboom.com soundstream.media radio.net librivox.org';
const hosts=new Map();
for(const [group,s] of Object.entries(groups))for(const [i,host] of s.split(' ').entries()){
  if(!hosts.has(host))hosts.set(host,[]);
  hosts.get(host).push({group,rank:i+1});
}
for(const host of more.split(' '))if(!hosts.has(host))hosts.set(host,[]);
for(const host of only)assert(hosts.has(host));
const order=[...hosts.keys()].filter(h=>!only.length||only.includes(h));
const www=new Set('youtube.com kinopoisk.ru ivi.ru netflix.com imdb.com disneyplus.com spotify.com npr.org google.com facebook.com instagram.com rbc.ru rambler.ru yahoo.co.jp yahoo.com nytimes.com globo.com ozon.ru wildberries.ru avito.ru dns-shop.ru amazon.com temu.com walmart.com ebay.com wikipedia.org quora.com yelp.com deepl.com dailymotion.com twitch.tv podbean.com spreaker.com podchaser.com radio.net peacocktv.com ardmediathek.de ndr.de zdf.de primevideo.com hbomax.com nicovideo.jp tbs.co.jp iheart.com swr3.de thomann.de letras.mus.br cifraclub.com.br radios.com.br uta-net.com hmv.co.jp hotstar.com bfmtv.com programme-tv.net canalplus.com rtve.es filmaffinity.com jiosaavn.com smule.com rtl.fr radiofrance.fr deezer.com cope.es ondacero.es letras.com sky.com itv.com ultimate-guitar.com'.split(' '));
const settings='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html';
const pairs=[];
const profiles=[];
async function launch(blockAds){
 const profile=await mkdtemp(join(tmpdir(),'hr-public-pair-'));
 const child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--remote-debugging-port=0',
    '--no-first-run','--no-default-browser-check','--mute-audio','--disable-audio-input',
    '--disable-background-networking','--autoplay-policy=user-gesture-required','--window-size=1280,800',
    '--disable-notifications','--disable-sync',settings],{stdio:'ignore',windowsHide:true});
 const record={profile,child,pages:new Set()};profiles.push(record);
 const port=await waitFor(async()=>(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
 const endpoint='http://127.0.0.1:'+port;
 const targets=()=>fetch(endpoint+'/json/list').then(r=>r.json());
 const browser=record.browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
 await browser.send('Browser.setDownloadBehavior',{behavior:'deny'});
 const pageFor=async select=>{
   const t=await waitFor(async()=>(await targets()).find(select),'test tab');
   const ws=await connect(t.webSocketDebuggerUrl);record.pages.add(ws);return ws;
 };
 const prefs=await pageFor(t=>t.url===settings);
 await waitFor(()=>evaluate(prefs,'chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.some(x=>x.id===1000))'),'local list');
 if(!blockAds){
  await evaluate(prefs,'chrome.storage.local.set({blockAds:false})');
  await waitFor(()=>evaluate(prefs,'chrome.declarativeNetRequest.getDynamicRules().then(rs=>!rs.some(x=>x.id===1||x.id===1000))'),'off');
 }
 return async(host)=>{
  const {targetId}=await browser.send('Target.createTarget',{url:'about:blank'});
  const page=await pageFor(t=>t.id===targetId);
  const target='https://'+(www.has(host)?'www.':'')+host+'/';
  const tracked=new Set(),cross=new Set(),testRequests=new Set();
  const attempted=new Map();
  const row={blockAds,status:0};
  const same=h=>h===host||h.endsWith('.'+host);
  const restricted=['muzofond.fm','zvuch.com','kisskh.is','y2mate.gs','hdfilmcehennemi.nl',
    'webdramaturkey2.com','filmmakinesi.to','mp3semti.com'].includes(host);
  row.documentOnly=restricted;
  let main,deniedMedia=0;
  try{
   await page.send('Network.enable');
   await page.send('Network.setBypassServiceWorker',{bypass:true});
   await page.send('Network.setCacheDisabled',{cacheDisabled:true});
   await page.send('Network.setBlockedURLs',{urls:['*.mp3*','*.m4a*','*.aac*','*.mp4*','*.flac*','*.ogg*','*.webm*',
     '*.mpd*','*.m3u8*','*.m4s*','*.opus*','*.wav*','*.ts?*','*/videoplayback*','*/audio/stream*','*/music/stream*']});
   const topFrame=(await page.send('Page.getFrameTree')).frameTree.frame.id;
   page.on('Fetch.requestPaused',e=>{
    if(restricted && e.frameId===topFrame && e.resourceType==='Document' &&
       e.request.method==='GET' && same(new URL(e.request.url).hostname)){
       void page.send('Fetch.continueRequest',{requestId:e.requestId}).catch(()=>{});
       return;
    }
    if(e.networkId)testRequests.add(e.networkId);
    if(e.resourceType==='Media')deniedMedia++;
    void page.send('Fetch.failRequest',{requestId:e.requestId,errorReason:'Aborted'}).catch(()=>{});
   });
   await page.send('Fetch.enable',{patterns:[{urlPattern:'*',requestStage:'Request',...(restricted?{}:{resourceType:'Media'})}]});
   page.on('Network.requestWillBeSent',e=>{
    if(e.type==='Document'&&!main)main=e.requestId;
    try{
     const u=new URL(e.request.url);
     if(/^https?:$/.test(u.protocol))attempted.set(e.requestId,u.hostname);
    }catch{}
   });
   page.on('Network.responseReceived',e=>{if(e.requestId===main)row.status=e.response.status;});
   page.on('Network.loadingFailed',e=>{
    const h=attempted.get(e.requestId);
    if(h && e.requestId!==main && !testRequests.has(e.requestId) &&
       e.errorText==='net::ERR_BLOCKED_BY_CLIENT' && e.blockedReason!=='inspector'){
       tracked.add(h); if(!same(h))cross.add(h);
    }
   });
   const step=async()=>{
    const r=await page.send('Page.navigate',{url:target});
    if(r.errorText)throw Error(r.errorText);
    await delay(restricted?2300:4100);
    const signals=await evaluate(page,'('+function(){
     const q=s=>[...document.querySelectorAll(s)].slice(0,200).filter(n=>n.getClientRects().length>0).length;
     const guard=[...document.querySelectorAll('style')].find(x=>x.textContent.startsWith(':where(ins.adsbygoogle'));
     return {guard:!!guard,body:!!document.body?.children.length,content:document.body?.innerText.trim().length>100,
      headings:q('h1,h2,[role=heading]'),links:q('a[href]'),controls:q('button,[role=button],input,select'),
      media:document.querySelectorAll('video,audio').length,origin:location.hostname};
    }+')()');
    row.sameDomain=same(signals.origin);delete signals.origin;
    Object.assign(row,signals);
   };
   await Promise.race([step(),delay(18200,undefined,{ref:false}).then(()=>{throw Error('timeout')})]);
  }catch(e){
   row.error=/^net::ERR_[A-Z0-9_]+$|^timeout$/.test(e.message)?e.message:'unavailable';
   if(row.error==='unavailable')console.warn('Protocol check',host,String(e.message).split('http')[0].slice(0,95));
  }
  finally{
   row.blockedDomains=tracked.size;row.otherDomains=cross.size;row.mediaDeniedForTest=deniedMedia;
   row.adServers=[...tracked].filter(h=>/^(ads?|adservice|adserver|adfox|vast|ssp|advert|banner|adtech)\./i.test(h)).slice(0,5);
   page.close();record.pages.delete(page);
   await browser.send('Target.closeTarget',{targetId}).catch(()=>{});
  }
  return row;
 };
}
try{
 const sessions=[await launch(true),await launch(false)];
 for(const [index,host] of order.entries()){
   const row={host,ranks:hosts.get(host)};
   for(const i of [index%2,1-index%2])row[i?'without':'with']=await sessions[i](host);
   pairs.push(row);
   await writeFile(join(out,'public-results.json'),JSON.stringify(pairs,null,2)+'\n');
   console.log(index+1,host,row.with.status,row.without.status,row.with.guard,row.with.blockedDomains,row.without.blockedDomains);
 }
}finally{
 for(const record of profiles){
   await closeNativeTestBrowser(record.child,record.browser,[...record.pages]);
   await removeNativeTestProfile(record.profile);
 }
}
