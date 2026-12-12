// Run from the HrenOvium project directory with a disposable headless profile.
// node verify-diagnostics.mjs <chrome.exe> <output> [--before]
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const local = name=>import(pathToFileURL(resolve('scripts',name+'.mjs')));
const {connect, evaluate, waitFor}=await local('chromium-test-cdp');
const {closeNativeTestBrowser, removeNativeTestProfile}=await local('native-browser-uia');
const [exe,out,option] = process.argv.slice(2);
assert(exe && out,'Usage: node verify-diagnostics.mjs EXE OUTPUT [--before]');
const profile=await mkdtemp(join(tmpdir(),'hr-diagnostics-'));
await mkdir(out,{recursive:true});
const child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--remote-debugging-port=0',
  '--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--no-first-run','--no-default-browser-check','--disable-sync','--lang=ru','about:blank'],
  {stdio:'ignore',windowsHide:true});
const connections=[], summary=[], failures=[];
let browser,stage='startup';
const targets={
  version:['','#copy-content'],
  'chrome-urls':['chrome-urls-app','ul a'],
  components:['','#container .component, #container .no-components'],
  flags:['flags-app','flags-experiment'],
  management:['management-ui','.overview-section'],
};
// Only sanitized fixture content is captured. No command lines, personal paths,
// field trial values, account names, current experiments or policy details.
function sanitize(route,r) {
  if(route==='version'){
    for(const el of r.querySelectorAll('td:not(.label)')){
      if(el.id==='version'){
        const span=el.querySelector('#copy-content');
        span.textContent=span.textContent.match(/\b\d+(?:\.\d+){3}\b/)?.[0]||'[версия]';
      } else if(el.id!=='js_engine'&&!el.querySelector('button')){
        el.textContent=({profile_path:'[путь к тестовому профилю]',executable_path:'[путь к приложению]',
          os_type:'Windows',useragent:'[тестовый идентификатор браузера]',
          command_line:'[параметры запуска скрыты]'})[el.id]||'[тестовые данные]';
      }
    }
  }
  if(route==='flags'){
    for(const [index,e] of [...r.querySelectorAll('flags-experiment')].entries()){
      const s=e.shadowRoot;
      if(!s)continue;
      for(const [selector,text] of [['.experiment-name','Example experiment '+(index+1)],
          ['.description','Sample description of an experimental browser feature. This text is for layout verification only.'],
          ['.platforms','Windows'],['.permalink','#example-feature-'+(index+1)]]){
        const el=s.querySelector(selector);if(el)el.textContent=text;
      }
      for(const el of s.querySelectorAll('.links-container a'))el.textContent='Sample link';
      for(const el of s.querySelectorAll('option'))el.textContent='Example';
      for(const el of s.querySelectorAll('textarea,input'))el.value='';
    }
  }
}
try {
  const base=await waitFor(async()=>'http://127.0.0.1:'+
    (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(base+'/json/version')).json()).webSocketDebuggerUrl);
  for(const [name,[tag,ready]] of Object.entries(targets)){
    stage=name+' open';
    const {targetId}=await browser.send('Target.createTarget',{url:'chrome://'+name+'/'});
    const info=await waitFor(async()=>(await (await fetch(base+'/json/list')).json()).find(x=>x.id===targetId),'page');
    const page=await connect(info.webSocketDebuggerUrl);connections.push(page);
    const root=tag?'document.querySelector("'+tag+'")?.shadowRoot':'document';
    const read=cmd=>evaluate(page,'(()=>{const r='+root+';return ('+cmd+')})()');
    await waitFor(()=>read('r?.querySelector('+JSON.stringify(ready)+')?.isConnected'),'ready');
    await delay(350);
    const safe=name!=='management'||await read('!r.host.managed_ && r.querySelector(".page-subtitle").hidden && !r.querySelector("table, promotion-banner")');
    if(name==='flags')await waitFor(()=>read('r.querySelector("flags-experiment").shadowRoot?.querySelector("h2")?.isConnected'),'render');
    if(name==='version')await waitFor(()=>read('!!r.querySelector("#profile_path")?.textContent.trim() && !!r.querySelector("#executable_path")?.textContent.trim()'),'ready paths');
    const cardColors=new Set();
    const snapshot=async(label,width,height,theme,contrast='none')=>{
      stage=name+' '+label;
      await page.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
      await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme},{name:'forced-colors',value:contrast}]});
      await delay(210);
      const metrics=await read(`(()=>{
        const elements=[document.documentElement,...r.querySelectorAll('main, table, #outer, #container, .card, #body-container, .component, .component-actions, .overview-section, #header, ul, li, #flagsTemplate, #tabpanels, .blurb-container, .flex-container, .cr-centered-card-container')];
        for(const e of r.querySelectorAll('flags-experiment'))if(e.offsetHeight)elements.push(...e.shadowRoot.querySelectorAll('.experiment,.flex-container,.experiment-actions'));
        const bad=elements.filter(e=>e.clientWidth && e.scrollWidth>e.clientWidth+1);
        return {overflow:bad.length,first:bad[0]?.localName||null,
          mainWidth:Math.round((r.querySelector('table,ul,.card,#flagsTemplate,#container')||document.body).getBoundingClientRect().width)};
      })()`);
      summary.push({name,label,width,height,...metrics});
      if(metrics.overflow)failures.push(stage+' overflow');
      if(contrast==='none')cardColors.add(await read('getComputedStyle(r.querySelector("#inner, .content, ul, #tabpanels, .card")).backgroundColor'));
      if(!safe)return;
      await read('('+sanitize.toString()+')('+JSON.stringify(name)+',r)');
      await delay(60);
      if(name==='version')assert(await read('["#profile_path","#command_line","#executable_path"].every(id=>r.querySelector(id).textContent.startsWith("["))'));
      if(name==='management')assert(await read('!r.host.managed_ && r.querySelector(".page-subtitle").hidden && !r.querySelector("table, promotion-banner")'));
      const {data}=await page.send('Page.captureScreenshot',{format:'png'});
      await writeFile(join(out,name+'-'+label+'.png'),Buffer.from(data,'base64'));
    };
    await snapshot('light',1280,820,'light');
    await snapshot('dark',1440,820,'dark');
    await snapshot('compact',800,720,'light');
    await snapshot('contrast',1024,760,'light','active');
    await snapshot('small',580,720,'dark');
    if(option!=='--before'){
      stage=name+' heading and theme';
      assert.equal(cardColors.size,2);
      if(name==='version'){
        const logo=await read(`(()=>{
          const heading=r.querySelector('#logo h1');
          const image=heading?.querySelector('img');
          return heading?.textContent.trim()==='HrenOvium' &&
              image?.src==='chrome://theme/current-channel-logo' && image.alt==='' &&
              image.complete && image.naturalWidth>0 && image.offsetWidth===32;
        })()`);
        assert(logo,'HrenOvium version heading and product logo');
      }else{
        assert(await read('r.querySelectorAll("h1 .hr-symbol[aria-hidden=true]").length===1'));
      }
      const type=async(selector,value)=>{
        await read('(()=>{const el=r.querySelector('+JSON.stringify(selector)+'); el.focus(); el.value='+JSON.stringify(value)+';el.dispatchEvent(new Event("input",{bubbles:true}));})()');
      };
      if(name==='version'){
        stage=name+' rows and focus';
        assert(await read('[...r.querySelectorAll("#inner tr")].every(e=>e.cells[0].getAttribute("role")==="rowheader" && (!e.hidden||!e.offsetWidth))'));
        assert(await read('[...r.querySelectorAll(".copy-button")].every(e=>e.getAttribute("aria-label")&&e.getAttribute("aria-describedby")===e.closest("tr").cells[0].id&&e.querySelector(".hr-symbol")&&(!e.offsetWidth||Math.min(e.offsetWidth,e.offsetHeight)>=28))'));
        assert(await read('!!r.querySelector("#js_engine").textContent.trim() && !!r.querySelector("#copyright").textContent.trim()'));
        assert(await read('[...r.querySelectorAll("#inner tr:not([hidden]) .label")].every(e=>e.offsetWidth>e.parentElement.clientWidth*.8)'));
        await read('r.querySelector("#copy-to-clipboard").focus()');
        assert(await read('r.activeElement.id==="copy-to-clipboard"'));
      }
      if(name==='components'){
        stage=name+' names and status';
        assert(await read('[...r.querySelectorAll(".component")].every(e=>e.querySelector("[role=status]")&&[...e.querySelectorAll("button")].every(b=>b.getAttribute("aria-describedby")===e.querySelector(".component-name").id))'));
      }
      if(name==='chrome-urls'){
        stage=name+' filter';
        const rows='r.querySelectorAll("#directory li").length';
        const all=await read(rows);
        assert(all>3);
        const disabled='r.querySelectorAll("#directory li:not(:has(a))").length';
        const count=await read(disabled);
        await type('#filter',' VeRsIoN ');
        await waitFor(()=>read('r.querySelector("#directory a[href^=\\"chrome://version\\"]") && '+rows+'<'+all),'URL filter');
        await type('#filter','hr-no-result-7039237');
        await waitFor(()=>read('r.querySelector("#directory").hidden && !r.querySelector("#empty").hidden'),'no results');
        await type('#filter','');
        await waitFor(()=>read(rows+'==='+all),'restore');
        assert.equal(await read(disabled),count);
        assert(await read('!r.host.commandUrls_?.length || ![...r.querySelectorAll("ul")].at(-1).querySelector("a")'));
      }
      if(name==='flags'){
        stage=name+' panel labels';
        assert(await read('[...r.querySelectorAll("[role=tabpanel]")].every(e=>e.getAttribute("aria-label")&&e.getAttribute("aria-hidden")===String(!e.hasAttribute("selected")))'));
        stage=name+' search';
        await type('#search','hr-no-result-7039237');
        await waitFor(()=>read('!r.querySelector("#tab-content-available .no-match").hidden'),'empty flags');
        await read('r.querySelector(".clear-search").click()');
        await waitFor(()=>read('r.querySelector("#tab-content-available .no-match").hidden && r.activeElement.id==="search" && !r.activeElement.value'),'restore');
      }
      if(name==='management'){
        stage=name+' notice';
        assert(await read('!!r.querySelector("cr-toolbar") && !!r.querySelector(".overview-section").textContent.trim()'));
      }
    }
    await browser.send('Target.closeTarget',{targetId});
    console.log(name,'done');
  }
} catch {
  failures.push(stage+' incomplete');
} finally {
  await closeNativeTestBrowser(child,browser,connections);
  await removeNativeTestProfile(profile);
}
await writeFile(join(out,'report.json'),JSON.stringify({summary,failures},null,2)+'\n');
console.log(JSON.stringify({samples:summary.length,failures}));
if(failures.some(f=>f.includes('incomplete'))||(failures.length&&option!=='--before'))process.exitCode=1;
