// Confirm the home shelf and keyboard navigation on an isolated desktop.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out]=process.argv.slice(2);
const language='ru';
assert(exe && out);
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'hr-home-dock-'));
const child=spawn(resolve(exe),['--headless=new','--mute-audio','--no-default-browser-check','--no-first-run',
 '--disable-background-networking','--lang='+language,'--user-data-dir='+profile,'--remote-debugging-port=0','about:blank'],{stdio:'ignore',windowsHide:true});
let browser,page;
try {
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  page=await connect((await (await fetch(endpoint+'/json/list')).json()).find(x=>x.type==='page').webSocketDebuggerUrl);
  await page.send('Page.enable');
  const read=expr=>evaluate(page,expr);
  const go=async url=>{
    await page.send('Page.navigate',{url});
    const host=url==='chrome://newtab/'?'new-tab-page-third-party':new URL(url).hostname;
    await waitFor(()=>read('location.host==='+JSON.stringify(host)+' && document.readyState==="complete"'),url);
    await delay(330);
  };
  const snap=async (name,width=1280,height=820,mode='light')=>{
    await page.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
    await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:mode}]});
    await delay(330);
    const {data}=await page.send('Page.captureScreenshot',{format:'png'});
    await writeFile(join(out,name+'.png'),Buffer.from(data,'base64'));
  };
  const samples=['Архив','Дизайн','Музыка','Проекты','Документы','Словарь','Карты','Календарь','🎵 Записи','Театр','Журнал']
    .map((name,i)=>({name,url:'https://demo'+(i+1)+'.example.org/'}));
  await go('chrome://newtab/');
  await read('document.querySelector("#welcome-skip-btn")?.click()');
  await waitFor(()=>read('!!document.querySelector(".home-start button")'),'empty home');
  assert(await read('document.querySelector("#quick-pins").hidden'));
  await read("localStorage.setItem('personal-new-tab.shortcuts.v1',"+JSON.stringify(JSON.stringify(samples))+")");
  await go('chrome://bookmarks/');
  await waitFor(()=>read('!!chrome.bookmarks?.create'),'bookmarks');
  await read('Promise.all('+JSON.stringify(samples.slice(0,3))+'.map(({name,url})=>chrome.bookmarks.create({parentId:"1",title:name,url})))');
  await go('chrome://newtab/');
  await waitFor(()=>read('document.querySelectorAll("#quick-pins .site-initial").length===8'),'eight locally generated site marks');
  await snap('shelf');
  assert.deepEqual(await read('[...document.querySelectorAll("#quick-pins a")].map(e=>e.href)'),samples.slice(3).map(s=>s.url));
  assert.deepEqual(await read('[...document.querySelectorAll("#quick-pins .site-initial")].map(e=>e.textContent)'),['П','Д','С','К','К','З','Т','Ж']);
  assert(await read('[...document.querySelectorAll("#quick-pins a")].every(e=>e.textContent.trim().length>1)'));
  assert.equal(await read('performance.getEntriesByType("resource").filter(e=>e.name.startsWith("https://demo")||e.name.includes("google.com/s2/favicons")).length'),0);
  await read('document.querySelector("#edit-quick-pins").click()');
  await waitFor(()=>read('document.activeElement?.id==="customize-tiles-btn"'),'focus on editor');
  assert(await read('document.querySelector("#quick-pins").hidden'));
  await read('document.querySelector("[data-collection=home]").click()');
  await waitFor(()=>read('!document.querySelector("#quick-pins").hidden'),'back home');
  console.log('PASS Quick pins show eight unique, locally generated initials and keep focus on edit');
  const press=async key=>{
    for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,key,code:key});
  };
  const nav='[...document.querySelectorAll("nav.collections :is(button,a)")]';
  const position=()=>read(nav+'.indexOf(document.activeElement)');
  let stacked=false;
  for(const [w,h] of [[1440,900],[1050,720],[720,740],[616,768],[488,690],[390,740],[328,720]]){
    await page.send('Emulation.setDeviceMetricsOverride',{width:w,height:h,mobile:false,deviceScaleFactor:1});
    await delay(150);
    const tops=await read(nav+'.map(e=>e.offsetTop)');
    assert.equal(tops.length,11);
    await read(nav+'[0].focus()');
    await press('ArrowRight');assert.equal(await position(),1);
    await press('End');assert.equal(await position(),10);
    await press('Home');assert.equal(await position(),0);
    const count=tops.findIndex(y=>y>tops[0]+12);
    if(count>0) {
      stacked=true;
      await press('ArrowDown');assert.equal(await position(),count);
      await press('ArrowUp');assert.equal(await position(),0);
    }
    assert(await read('document.documentElement.scrollWidth <= innerWidth+1'));
    if(w===616||w===328)await snap('shelf-'+w,w,h,'dark');
  }
  assert(stacked,'Multi-row navigation not exercised');
  console.log('PASS Home, End and cursor keys follow the visible navigation rows at seven desktop widths');
} finally {await closeNativeTestBrowser(child,browser,page?[page]:[]);await removeNativeTestProfile(profile);}
