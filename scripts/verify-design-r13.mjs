import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out]=process.argv.slice(2);
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'hr-home-'));
const child=spawn(resolve(exe),['--headless=new','--mute-audio','--no-default-browser-check','--no-first-run',
 '--disable-background-networking','--lang=ru','--user-data-dir='+profile,'--remote-debugging-port=0','about:blank'],{stdio:'ignore',windowsHide:true});
let browser,page;
try {

 const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
 browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
 page=await connect((await (await fetch(endpoint+'/json/list')).json()).find(x=>x.type==='page').webSocketDebuggerUrl);

 const go=async url=>{await page.send('Page.navigate',{url});await delay(400)};
 const read=expr=>evaluate(page,expr);
 const snap=async (name,width=1280,height=800,mode='light')=>{
   await page.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
   await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:mode}]});
   await delay(310);
   const {data}=await page.send('Page.captureScreenshot',{format:'jpeg',quality:94});
   await writeFile(join(out,name+'.jpg'),Buffer.from(data,'base64'));
   const state=await read(`[document.documentElement.scrollWidth-innerWidth,document.querySelector('.collections')?.offsetHeight]`);
   console.log(name,...state);
   if(state[0]>1)throw Error('Horizontal page overflow');
 };
 const ext = 'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/';
 await go("chrome://ungoogled-first-run/");
 assert.equal(await read("document.querySelector('h1')?.innerText"),"Первые шаги в HrenOvium");
 await snap('guide',960,825);
 await read("document.querySelector('a.start').click()");
 await waitFor(()=>read("document.querySelector('#welcome')?.open"),'import wizard');
 await snap('onboard',390,670,'dark');
 await read("document.querySelector('#welcome-skip-btn').click()");
 for (const w of [320,390,550,561,680,820,1030,1041,1080,1200,1440]) {
   await page.send('Emulation.setDeviceMetricsOverride',{width:w,height:740,mobile:false,deviceScaleFactor:1});
   await delay(55);
   const layout=await read(`(()=>{
     const nav=document.querySelector('.collections'), buttons=Array.from(nav.children);
     const visible=buttons.filter(b=>{const r=b.getBoundingClientRect();return b.title && r.x>=0 && r.right<=innerWidth && r.bottom<=innerHeight && b.querySelector('svg')});
     return [visible.length,nav.scrollWidth-nav.clientWidth,document.documentElement.scrollWidth-innerWidth];
   })()`);
   const hasHomeGrid = await read("!!document.querySelector('#manage-shortcuts')");
   assert.deepEqual(layout,[hasHomeGrid ? 10 : 11,0,0],'Navigation at '+w+'px '+layout);
 }
 console.log('PASS Help opens import, all destinations fit at 11 widths');
 await go(ext+'options.html');
 await waitFor(()=>read("!!document.querySelector('#slower')?.value"),'video key');
 await read("document.querySelector('#adExceptSites').value='bad://host';document.querySelector('form').requestSubmit()");
 await waitFor(()=>read("document.querySelector('.advanced').open && document.activeElement.id==='adExceptSites'"),'invalid domain revealed',2500);
 await read("document.querySelector('#adExceptSites').value='example.org';document.querySelector('#adExceptSites').dispatchEvent(new Event('input'));document.querySelector('form').requestSubmit()");
 await waitFor(()=>read("document.querySelector('#preferences-result')?.value.includes('Сохранено')"),'form feedback',2500);
 await read("chrome.storage.local.set({blockAds:false})");
 await go(ext+'popup.html?host=example.org&origin=https%3A%2F%2Fexample.org');
 assert(await read("document.querySelector('#site-ads').disabled && !!document.querySelector('#site-reader').offsetWidth && !document.querySelector('.not-site').offsetWidth"));
 await snap('shield',348,580);
 await go(ext+'popup.html');
 assert(await read("!!document.querySelector('.not-site').offsetWidth && !document.querySelector('.badge-off').offsetWidth && !document.querySelector('#site-controls').offsetWidth"));
 console.log('PASS Hidden invalid field, save output, active and internal page shield states');
 await go('chrome://settings/#layout-title');
 await waitFor(()=>read("!!document.querySelector('settings-ui')"),'settings');
 await snap('layout',1200,820);
 await go('chrome://extensions/');
 await read("chrome.developerPrivate?.updateProfileConfiguration({inDeveloperMode:true})");
 await snap('extensions-dev',1200,800);
 console.log('PASS Settings and extensions opened');
} finally {await closeNativeTestBrowser(child,browser,page?[page]:[]);await removeNativeTestProfile(profile);}
