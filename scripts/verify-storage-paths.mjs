// Verify long UTF-16 paths in a disposable Windows profile. Never save a real path.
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
const profile=await mkdtemp(join(tmpdir(),'hr-база-'));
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
 await go(ext+'record.html');
 await waitFor(()=>read("location.pathname==='/record.html' && document.readyState==='complete'"),'fixture');
 await read(`new Promise((resolve,reject)=>{
   const request=indexedDB.open('fixture',1);
   request.onerror=()=>reject(request.error);
   request.onsuccess=()=>{request.result.close();resolve(true)};
 })`);
 await go('chrome://indexeddb-internals/');
 await waitFor(()=>read("document.querySelector('.indexeddb-path')?.textContent.length>2"),'bucket path');
 const paths=await read(`[...document.querySelectorAll('.indexeddb-path')].map(e=>e.textContent.trim())`);
 assert(paths.some(path=>path.includes('hr-база-')),'UTF-16 path decoding');
 for (const width of [1200,1440,580]) {
   await page.send('Emulation.setDeviceMetricsOverride',{width,height:820,mobile:false,deviceScaleFactor:1});
   await delay(110);
   assert.equal(await read('document.documentElement.scrollWidth-innerWidth'),0);
 }
 await read(`(()=>{
   for(const node of document.querySelectorAll('.indexeddb-path span,.indexeddb-summary span span:nth-child(2)')){
     node.textContent='[Тестовый профиль]'+ (node.closest('.indexeddb-path') ? '/IndexedDB/'+'данные'.repeat(22):'');
   }
 })()`);
 for(const [w,mode] of [[1200,'light'],[1440,'dark'],[580,'dark']])await snap('bucket-'+w,w,820,mode);
 await read("document.querySelector('#origin-filter').value='missing.invalid';document.querySelector('#origin-filter').dispatchEvent(new Event('input'))");
 await waitFor(()=>read("!document.querySelector('.indexeddb-path')"),'filter');
 console.log('PASS Windows paths, long values, filtering and three desktop widths');
} finally {await closeNativeTestBrowser(child,browser,page?[page]:[]);await removeNativeTestProfile(profile);}
