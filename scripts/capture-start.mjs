import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out,style]=process.argv.slice(2);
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
 const inject=async()=>{
   if(!style)return;
   const css=await readFile(join(style,'home.css'),'utf8');
   await read(`(()=>{const s=new CSSStyleSheet();s.replaceSync(${JSON.stringify(css)});document.adoptedStyleSheets=[...document.adoptedStyleSheets,s]})()`);
 };
 await go('chrome://newtab/');
 await waitFor(()=>read('!!document.querySelector(".home-quiet button")'),'empty home');
 await inject();
 await snap('welcome');
 await read('document.querySelector("#welcome-skip-btn")?.click()');
 await snap('home');
 await snap('small',390,740,'dark');
 await read("document.querySelector('.home-quiet button').click()");
 await snap('add');
 await read("document.querySelector('#pin-dialog').close()");
 const samples=['Архив','Дизайн','Музыка','Проекты','Документы','Словарь','Карты','Календарь'].map((name,i)=>({name,url:'https://demo'+(i+1)+'.example.org/'}));
 await read("localStorage.setItem('personal-new-tab.shortcuts.v1',"+JSON.stringify(JSON.stringify(samples))+")");
 await go('chrome://bookmarks/');
 await waitFor(()=>read('!!chrome.bookmarks?.create'),'bookmarks');
 await read('Promise.all('+JSON.stringify(samples)+'.map(({name,url})=>chrome.bookmarks.create({parentId:"1",title:name,url})))');
 await go('chrome://newtab/');
 await waitFor(()=>read('!!document.querySelector(".home-sites li > a")'),'saved sites');
 await inject();
 await snap('sites');
 for(const [w,h] of [[1920,940],[1440,800],[1280,650],[680,740]]) {
   await snap('sites-'+w,w,h);
 }
 await snap('sites-small',390,740,'dark');
 for(const key of ['bookmarks','shortcuts','overview','downloads']) {
   if(key==='shortcuts')await read("document.querySelector('#manage-shortcuts').click()");
   else await read('document.querySelector("nav [data-collection='+key+']").click()');
   await snap(key);
   if(key==='shortcuts') {
     await waitFor(()=>read('document.querySelector("#grid")?.offsetWidth>0'),'editor');
     await snap(key+'-small',390,740,'dark');
     await read("document.querySelector('#manage-shortcuts').click()");
     await waitFor(()=>read('document.querySelectorAll("#collection-list a.site-card-link").length===8'),'return');
     await snap('bookmarks-return',1280,720,'light');
   }
 }
} finally {await closeNativeTestBrowser(child,browser,page?[page]:[]);await removeNativeTestProfile(profile);}
