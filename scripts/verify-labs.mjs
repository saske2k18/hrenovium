// Exercise only an isolated desktop profile. No sign-in or default-browser changes.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out,language='ru']=process.argv.slice(2);

assert(exe && out);
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'hr-labs-'));
const child=spawn(resolve(exe),['--headless=new','--mute-audio','--no-default-browser-check','--no-first-run',
 '--disable-background-networking','--disable-audio-input','--disable-audio-output','--lang='+language,'--user-data-dir='+profile,'--remote-debugging-port=0','about:blank'],{stdio:'ignore',windowsHide:true});
let browser,page;
try {
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  page=await connect((await (await fetch(endpoint+'/json/list')).json()).find(x=>x.type==='page').webSocketDebuggerUrl);
  await page.send('Page.enable');
  const read=expr=>evaluate(page,expr);
  const go=async url=>{
    await page.send('Page.navigate',{url});
    await waitFor(()=>read('location.href.startsWith('+JSON.stringify(url)+') && document.readyState==="complete"'),url);
    await delay(330);
  };
  const snap=async (name,width=1280,height=820,mode='light')=>{
    await page.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
    await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:mode}]});
    await delay(330);
    const {data}=await page.send('Page.captureScreenshot',{format:'png'});
    await writeFile(join(out,name+'.png'),Buffer.from(data,'base64'));
  };

  await go(pathToFileURL(resolve(fileURLToPath(new URL('../docs/labs/index.html',import.meta.url)))).href);
  assert.equal(await read("document.querySelectorAll('#list a').length"),37);
  const title=()=>read("document.querySelector('h1').innerText");
  assert.equal(await title(),"Разовый доступ к устройствам");
  const validate=async()=> {
    const bad=await read(`[...document.querySelectorAll('body, section,main,#list,aside,article,a,button,strong,small,h1,p,header')].filter(el=>el.clientWidth && el.scrollWidth-el.clientWidth>1).map(el=>el.id||el.tagName)`);
    assert.deepEqual(bad,[]);
  };
  await snap('start',1440,900);
  await validate();
  await read("document.getElementById('picks').children[1].click()");
  assert.equal(await title(),"Разовый доступ к устройствам");
  await snap('priorities',1280,720,'dark');
  await validate();
  await read("document.querySelector('nav button').click(); document.getElementById('q').focus()");
  await page.send("Input.insertText",{text:'цитата'});
  assert.match(await title(),/Цитата/);
  await read("document.getElementById('q').value='XXzzZZnoitem'; document.getElementById('q').dispatchEvent(new Event('input'))");
  assert.match(await title(),/Ничего/);
  await read("document.getElementById('clear').click();document.getElementById('stage').value='shipped';document.getElementById('stage').dispatchEvent(new Event('change'))");
  assert.equal(await read("document.querySelectorAll('#list a').length"),27);
  await read("document.getElementById('next').click()");
  assert.match(await title(),/запись экрана/);
  await read("document.getElementById('prev').click();document.getElementById('case-shot').focus()");
  await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'End',code:'End',windowsVirtualKeyCode:35});
  assert.equal(await read('document.activeElement.id'),'case-lock');
  await read("document.querySelector('nav button').click()");
  await snap('screenshot',1920,1080);
  await read("document.getElementById('stage').value='current';document.getElementById('stage').dispatchEvent(new Event('change'))");
  assert.equal(await read("document.querySelectorAll('#list a').length"),5);
  await read("document.getElementById('q').focus()");
  await page.send("Input.insertText",{text:"SOCKS5"});
  assert.equal(await title(),"Прокси для одного хоста");
  await read("document.querySelector('nav button').click()");
  for(const [w,h] of [[820,650],[1024,728],[1280,800],[1920,1080]]) {
    await page.send('Emulation.setDeviceMetricsOverride',{width:w,height:h,mobile:false,deviceScaleFactor:1});
    for(let i=0;i<37;i++) {
      await read("select(rows["+i+"][0],false)");
      await validate();
    }
  }
  assert.equal(await read("performance.getEntriesByType('resource').filter(r=>r.name.startsWith('http')).length"),0);
  await read("location.hash='#call'");
  await waitFor(async()=>/Видеозвонок/.test(await title()),'call deep link');
  console.log('PASS 37 scenarios, 148 layouts, filters, key navigation and deep link');
} finally {await closeNativeTestBrowser(child,browser,page?[page]:[]);await removeNativeTestProfile(profile);}
