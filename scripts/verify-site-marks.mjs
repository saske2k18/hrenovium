// node scripts/verify-site-marks.mjs CHROME_EXE OUT_DIR
// Uses public host names as offline bookmark labels. No real site is visited.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,waitFor,evaluate} from './chromium-test-cdp.mjs';

const [exe,out]=process.argv.slice(2);
assert(exe && out);
const sites=[
 ['ChatGPT','chatgpt.com'],['YouTube','www.youtube.com'],['ВКонтакте','vk.com'],
 ['Telegram','web.telegram.org'],['Gmail','mail.google.com'],['GitHub','github.com'],
 ['Steam','store.steampowered.com'],['Reddit','www.reddit.com'],['Google Диск','drive.google.com'],
 ['Twitch','twitch.tv'],['Google Карты','maps.google.com'],['Figma','www.figma.com'],
 ['Википедия','ru.wikipedia.org'],['Переводчик','translate.google.com'],['Spotify','open.spotify.com'],
 ['Pinterest','pinterest.com'],['Discord','discord.com'],['Музыка','music.youtube.com'],
 ['Неизвестный адрес','chatgpt.com.invalid'],['Другой сервис','fake-chatgpt.com.invalid'],
 ['Нестандартный порт','chatgpt.com:8443'],['Авторизация','chatgpt.com@not-chatgpt.invalid'],
].map(([title,host])=>({title,url:'https://'+host+'/'}));
const sample=sites.slice(0,18);
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'hr-site-marks-'));
const child=spawn(resolve(exe),['--headless=new','--remote-debugging-port=0','--user-data-dir='+profile,
 '--disable-background-networking','--no-default-browser-check','--no-first-run',
 '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND','--lang=ru','about:blank'],
 {stdio:'ignore',windowsHide:true});
const exited=once(child,'exit');
let browser,page;
try {
  const port=await waitFor(async()=>(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  const endpoint='http://127.0.0.1:'+port+'/json/';
  browser=await connect((await (await fetch(endpoint+'version')).json()).webSocketDebuggerUrl);
  const target=(await (await fetch(endpoint+'list')).json()).find(x=>x.type==='page');
  page=await connect(target.webSocketDebuggerUrl);
  const read=expr=>evaluate(page,expr);
  const run=(fn,...values)=>read('('+fn.toString()+')(...'+JSON.stringify(values)+')');
  const requests=[];
  await page.send('Network.enable');
  page.on('Network.requestWillBeSent',p=>{
    if(/^https?:/.test(p.request.url))requests.push(new URL(p.request.url).host);
  });
  const go=async url=>{
    await page.send('Page.navigate',{url});
    await waitFor(()=>run(h=>location.href===h&&document.readyState==='complete',url),'page '+url);
  };
  const capture=async (name,clip)=>{
    const {data}=await page.send('Page.captureScreenshot',{format:'png',clip});
    await writeFile(join(out,name+'.png'),Buffer.from(data,'base64'));
  };
  const resize=async(width,height,scheme,deviceScaleFactor=1)=>{
    await page.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor});
    await page.send('Emulation.setEmulatedMedia',{features:[
      {name:'prefers-color-scheme',value:scheme},{name:'prefers-reduced-motion',value:'reduce'}]});
    await delay(280);
  };
  await resize(1440,840,'dark');
  await go('chrome://bookmarks/');
  await waitFor(()=>read('!!chrome.bookmarks?.create'),'bookmarks');
  await run(async rows=>{for(const r of rows)await chrome.bookmarks.create({parentId:'1',...r});},sample);
  await go('chrome://new-tab-page-third-party/?skipWelcome=1');
  await waitFor(()=>read('document.querySelectorAll(".home-sites img.site-icon").length===18 && [...document.querySelectorAll(".home-sites img")].every(i=>i.complete)'),'18 offline logos');
  for(const [w,h,mode,scale] of [[1440,840,'dark',1],[1440,840,'light',1],[1200,820,'dark',1.25],[1280,800,'light',2]]){
    await resize(w,h,mode,scale);
    const sizes=await run(()=>[...document.querySelectorAll('.home-sites img')].map(i=>[i.naturalWidth,i.clientWidth]));
    assert.equal(sizes.length,18);
    assert(sizes.every(([n,d])=>n===64 && d*scale<=64));
    // At 2x capture the whole populated column at native resolution. Avoid
    // pushing a multi-megabyte empty wallpaper through the test socket.
    await capture('sites-'+mode+'-'+scale,scale===2?
        {x:0,y:0,width:440,height:h,scale:1}:undefined);
  }
  console.log('PASS 18 offline site logos on a clean profile at 100%, 125%, 200%');
  const probes=await run(async entries=>Promise.all(entries.map(async e=>{
    const i=new Image();
    i.src='chrome://favicon2/?'+new URLSearchParams({pageUrl:e.url,size:64,nativeSize:1,forceEmptyDefaultFavicon:1});
    try{await i.decode();return i.naturalWidth;}catch{return 0;}
  })),sites);
  assert.deepEqual(probes,[...sample.map(()=>64),0,0,0,0]);
  console.log('PASS exact hosts only, look-alikes and custom ports rejected');
  const physical=await run(async()=>Promise.all([16,20,24,32,48,64].map(async n=>{
    const i=new Image();
    i.src='chrome://favicon2/?'+new URLSearchParams({pageUrl:'https://chatgpt.com/',size:16,scaleFactor:(n/16)+'x',showFallbackMonogram:''});
    await i.decode();
    return [i.naturalWidth,i.naturalHeight];
  })));
  assert.deepEqual(physical,[16,20,24,32,48,64].map(n=>[n,n]));
  console.log('PASS 16 DIP list icons returned at six exact physical sizes');
  await resize(1440,840,'light');
  for(const name of ['overview','bookmarks']) {
    await run(n=>document.querySelector('nav [data-collection="'+n+'"]').click(),name);
    const parent=name==='overview'?'#overview-columns':'#collection-list';
    await waitFor(()=>run((selector,n)=>{
      const images=[...document.querySelectorAll(selector+' img.site-icon')];
      return images.length===n&&images.every(i=>i.complete&&i.naturalWidth===64);
    },parent,name==='overview'?8:18),name);
    await capture(name);
  }
  await go('chrome://bookmarks/');
  await waitFor(()=>read('!!chrome.bookmarks?.getChildren'),'manager');
  await delay(600);
  await capture('manager');
  assert.deepEqual(requests,[]);
  console.log('PASS overview and bookmarks without external page or image requests');
} finally {
  page?.close();
  if(browser){void browser.send('Browser.close').catch(()=>{});}else child.kill();
  if(child.exitCode===null)await Promise.race([exited,delay(8000,false,{ref:false})]);
  if(child.exitCode===null){child.kill();await exited;}
  browser?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:10});
}
