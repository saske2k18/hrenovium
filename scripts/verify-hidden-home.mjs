// node scripts/verify-hidden-home.mjs CHROME_EXE OUT_DIR [before]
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
  const target=await waitFor(async()=>(await (await fetch(endpoint+'list')).json())
      .find(x=>x.type==='page' && x.webSocketDebuggerUrl),'initial page');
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
  const k='personal-new-tab.hidden-home.v1';
  const ntp='chrome://new-tab-page-third-party/?skipWelcome=1';
  const settings='chrome://personal-settings/#appearance-title';
  const entries=[...Array.from({length:40},(_,i)=>'https://example.invalid/s'+i),sample[0].url];
  await run((key,items)=>{
    const link=[...document.querySelectorAll('.home-sites li > a')].find(a=>a.href===items.at(-1));
    localStorage.setItem(key,JSON.stringify(items.slice(0,-1)));
    localStorage.setItem('personal-new-tab.compact-grid.v1','true');
    link.nextElementSibling.click();
  },k,entries);
  const loaded=async n=>waitFor(()=>run(n=>document.querySelectorAll('.home-sites img').length===n&&
    [...document.querySelectorAll('.home-sites img')].every(i=>i.complete&&i.naturalWidth===64),n),'logo count '+n);
  await loaded(17);
  await go('chrome://bookmarks/');
  await go(ntp);
  await loaded(17);
  await delay(350);
  assert.deepEqual(await run(key=>JSON.parse(localStorage.getItem(key)),k),entries);
  await capture('home');
  if(process.argv[4]==='before'){
    assert((await read('document.querySelector("#restore-hidden").innerText')).includes('(41)'));
    console.log("PASS reproduced count 41 on 1.17");
  } else {
    assert(await read('!document.querySelector("#home-tools,#restore-hidden")&&!document.body.innerText.includes("Вернуть скрытые")'));
    for(const [width,height] of [[1280,720],[1920,1080],[440,620]]){
      await resize(width,height,'light');
      assert(await read('!document.querySelector("#home-tools,#restore-hidden")&&document.documentElement.scrollHeight<=innerHeight+1'));
    }
    await resize(1280,800,'light');
    await go(settings);
    await waitFor(()=>read('document.querySelector("#restore-hidden")?.textContent.includes("(41)")'),'settings count 41');
    await read('document.querySelector("#restore-hidden").scrollIntoView({block:"center",behavior:"instant"})');
    await delay(350);
    await capture('settings');
    const ok=await read('(()=>{const b=document.querySelector("#restore-hidden"),r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()');
    assert(ok,'reachable from settings');
    await go(ntp);
    await loaded(17);
    assert.deepEqual(await run(key=>JSON.parse(localStorage.getItem(key)),k),entries);
    console.log("PASS 41 hidden addresses persist. No home prompt or layout gap");
    await go(settings);
    await waitFor(()=>read('document.querySelector("#restore-hidden")?.textContent.includes("(41)")'),'settings after tab change');
    await read('document.querySelector("#restore-hidden").focus()');
    for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:type==='keyDown'?'\r':''});
    await waitFor(()=>read('document.querySelector("#restore-hidden").hidden&&document.querySelector("#save-status").textContent.includes("снова")'),'restore done');
    await capture('restored');
    await go(ntp);
    await loaded(18);
    assert.deepEqual(await run(key=>JSON.parse(localStorage.getItem(key)),k),[]);
    assert.equal(await read('localStorage.getItem("personal-new-tab.compact-grid.v1")'),'true');
    assert.deepEqual(requests,[]);
    console.log('PASS explicit settings restore, counters, all bookmarks and grid density');
  }
} finally {
  page?.close();
  if(browser){void browser.send('Browser.close').catch(()=>{});}else child.kill();
  if(child.exitCode===null)await Promise.race([exited,delay(8000,false,{ref:false})]);
  if(child.exitCode===null){child.kill();await exited;}
  browser?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:10});
}
