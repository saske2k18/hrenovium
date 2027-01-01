// From project root: node scripts/verify-settings-review.mjs EXE [Stable|Preview] [--preview-switch] [--out=DIR]
// All files remain in the temporary directory under the system test directory. No external fixtures.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,evaluate,waitFor} from './chromium-test-cdp.mjs';
const opts=process.argv.slice(2);
const [exe,channel='Stable',flag]=opts.filter(o=>!o.startsWith('--out=')&&!o.startsWith('--revision='));
assert(exe && existsSync(exe) && ['Stable','Preview'].includes(channel));
assert(!flag||flag==='--preview-switch'&&channel==='Preview');
const revision=opts.find(o=>o.startsWith('--revision='))?.slice(11)||
    (await readFile(new URL('../README.md',import.meta.url),'utf8')).match(/HrenOvium Stable 1\.(\d+)\b/)?.[1];
assert(/^[1-9]\d*$/.test(revision),'Pass --revision for the release under test');
const expected='HrenOvium '+channel+' 1.'+revision;
const profile=await mkdtemp(join(tmpdir(),'hr-review-'));
const out=opts.find(o=>o.startsWith('--out='))?.slice(6);
const output=out?resolve(out):await mkdtemp(join(tmpdir(),'hr-review-'+channel+'-'));
await mkdir(output,{recursive:true});
const report={expected,checks:[],errors:[],blue:[],skipped:['options.html triggers a native helper','native tab strip']};
const errors=report.errors, pages={};
const list=async()=>await (await fetch(base+'/json/list')).json();
let child,browser,base,stage='startup',scheme='light';
const read=(key,fn,...args)=>evaluate(pages[key],'('+fn.toString()+')(...'+JSON.stringify(args)+')');
const media=key=>pages[key].send('Emulation.setEmulatedMedia',{features:[
  {name:'prefers-color-scheme',value:scheme},
  {name:'forced-colors',value:'none'},
  {name:'prefers-reduced-motion',value:'reduce'},
]});
const ratios=colors=>{
  const lum=color=>{
    const v=color.slice(1).match(/../g).map(x=>{
      const c=parseInt(x,16)/255;
      return c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4;
    });
    return v[0]*0.2126+v[1]*0.7152+v[2]*0.0722;
  };
  const contrast=(a,b)=>(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
  const [a,b,c,d]=colors.map(lum);
  return {accentText:contrast(a,b),linkPanel:contrast(c,d)};
};

async function setup() {
  child=spawn(resolve(exe),[...(flag?['--hrenovium-preview']:[]),'--headless=new','--no-first-run','--no-default-browser-check',
    '--disable-sync','--disable-background-networking','--mute-audio','--no-proxy-server',
    '--disable-background-timer-throttling','--disable-renderer-backgrounding',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--personal-update-feed='+join(profile,'offline'),'--lang=ru',
    '--user-data-dir='+profile,'--remote-debugging-port=0','about:blank'],
    {windowsHide:true,stdio:'ignore'});
  base=await waitFor(async()=>'http://127.0.0.1:'+
      (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(base+'/json/version')).json()).webSocketDebuggerUrl);
  const first=await waitFor(async()=>(await list()).find(t=>t.type==='page'&&
      t.url==='about:blank'&&t.webSocketDebuggerUrl)?.id,'initial settings tab',20000);
  await Promise.all(['settings','personal','tool'].map(async key=>{
    const id=key==='settings'?first:
        (await browser.send('Target.createTarget',{url:'about:blank'})).targetId;
    const target=await waitFor(async()=>(await list()).find(t=>t.id===id&&t.webSocketDebuggerUrl),key);
    pages[key]=await connect(target.webSocketDebuggerUrl);
    await pages[key].send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await media(key);
  }));

}

function inspect(expected,action,selector) {
  function deep(root,nodes=[]) {
    for(const element of root.querySelectorAll('*')) {
      nodes.push(element);
      if(element.shadowRoot)deep(element.shadowRoot,nodes);
    }
    return nodes;
  }
  const visible=e=>e&&e.checkVisibility({visibilityProperty:true,opacityProperty:true})&&e.getClientRects().length;
  const nodes=deep(document), get=s=>nodes.find(e=>e.matches(s)&&visible(e));
  const ui=document.querySelector('settings-ui')?.shadowRoot;
  const left=ui?.querySelector('#leftMenu')?.shadowRoot;
  const active=ui?.querySelector('#personalLinks a[aria-current]')||
      left?.querySelector('a[aria-current],a[selected]');
  const target=selector==='active'?active:selector==='inactive'?
      [...left?.querySelectorAll('a[href^="/"]')||[]].find(e=>visible(e)&&e!==active):
      selector?get(selector):null;
  if(action==='point') {
    if(!target)return null;
    // The pinned sidebar shares an outer scroller with the settings content.
    // Centering it there changes the active section before the mouse arrives.
    if(target.closest('#personalLinks')) {
      target.scrollIntoView({block:'nearest',container:'nearest',behavior:'instant'});
    } else {
      target.scrollIntoView({block:'center',behavior:'instant'});
    }
    const r=target.getBoundingClientRect();
    return {x:r.x+r.width/2,y:r.y+r.height/2};
  }
  const tools=location.protocol==='chrome-extension:';
  const fallback=document.querySelector('#hrenovium-palette');
  const css=getComputedStyle(document.documentElement);
  const vars=['accent','on-accent','accent-ink','panel-bg','tint'].map(k=>css.getPropertyValue('--hr-'+k).trim().toLowerCase());
  if(action==='ready'){
    if(document.readyState!=='complete')return false;
    if(location.hostname==='settings')return !!left&&!!ui.querySelector('#personalSettings')&&
        (location.pathname==='/help'?!!get('#hrenoviumBuild'):true);
    if(location.hostname==='personal-settings')return !!get('.theme-swatch[aria-selected=true]');
    if(location.hostname==='version')return !!get('#version');
    if(location.hostname==='extensions')return !!get('extensions-manager');
    return !!document.body;
  }
  const canvas=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
  const pixel=value=>{
    canvas.clearRect(0,0,1,1);
    canvas.fillStyle='transparent'; canvas.fillStyle=value;
    canvas.fillRect(0,0,1,1);
    return Array.from(canvas.getImageData(0,0,1,1).data);
  };
  const hex=v=>{
    const [r,g,b,a]=pixel(v);
    return a===255?'#'+[r,g,b].map(n=>n.toString(16).padStart(2,'0')).join(''):null;
  };
  const colors=e=>e&&visible(e)?[hex(getComputedStyle(e).backgroundColor),hex(getComputedStyle(e).color)]:null;
  if(action==='hover')return target?{hover:target.matches(':hover'),colors:colors(target)}:null;
  const prod=get('#productLogo'), versionLogo=get('#logo h1 img');
  const build=get('#hrenoviumBuild');
  const notes=get('#engineDetails');
  const personal=get('#build-link');
  const buttons=nodes.filter(e=>e.matches('button:enabled,cr-button:not([disabled]),a,summary,[role="radio"],#bar,#knob,#checkmark,[role="switch"],.description-header')&&visible(e));
  const blue=new Set();
  for(const item of buttons) {
    const s=getComputedStyle(item);
    for(const prop of ['color','backgroundColor',...(item.matches(':focus-visible')?['outlineColor']:[])]) {
      const [r,g,b,a]=pixel(s[prop]);
      if(a>48&&b>r+48&&b>g+18&&g>r+5)
          blue.add(item.localName+'#'+(item.id||'')+' '+prop+' '+s[prop]);
    }
  }
  return {
    vars,blue:[...blue].slice(0,12),buttons:buttons.length,
    label:build?build.textContent.trim()===expected:null,
    logo:!!(prod?.complete&&prod.naturalWidth===256&&prod.src==='chrome://settings/images/hrenovium.svg'),
    links:get('#openUpdates')?.href==='chrome://settings/#updates-title'&&get('#browserGuide')?.href==='chrome://ungoogled-first-run/',
    collapsed:notes?!notes.open&&/\d+\.\d+\.\d+\.\d+/.test(notes.textContent):false,
    version:!!get('#version')?.textContent.includes(expected),
    brand:!!(versionLogo?.complete&&versionLogo.naturalWidth>0&&versionLogo.src==='chrome://theme/current-channel-logo'),
    personal:!!(personal?.textContent.trim()===expected&&personal.href==='chrome://settings/help'&&get('.settings-wordmark')?.textContent.trim()===expected),
    summary:!!document.querySelector('#update-summary')?.textContent.includes(expected),
    active:active?.getAttribute('href'),selected:colors(active),
    primary:colors(get('.primary:enabled,button[type=submit]:enabled')),
    palette:tools?!!fallback?.sheet:undefined,
  };
}
const probe=(key,action,selector)=>read(key,inspect,expected,action,selector);
const move=(key,x,y)=>pages[key].send('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
async function open(key,url) {
  await pages[key].send('Page.bringToFront');
  await move(key,0,0);
  const old=await read(key,()=>performance.timeOrigin);
  const nav=await pages[key].send('Page.navigate',{url});
  assert(!nav.errorText);
  await waitFor(async()=>await read(key,(url,old)=>location.href===url&&performance.timeOrigin!==old,url,old)
      &&await probe(key,'ready'),'ready',8500);
  await delay(350);
}
const check=(condition,reason)=>{if(!condition)errors.push(stage+' '+reason);};
const shot=async(key,name)=>{
  const {data}=await pages[key].send('Page.captureScreenshot',{format:'png'});
  await writeFile(join(output,scheme+'-'+name+'.png'),Buffer.from(data,'base64'));
};
const review=async(key,apricot=true)=>{
  const data=await probe(key);
  report.checks.push({stage,...data});
  if(data.blue.length&&apricot)report.blue.push({stage,observed:data.blue});
  const vars=data.vars;
  const valid=vars.every(v=>/^#[a-f0-9]{6}$/.test(v));
  check(valid,'CSS tokens');
  if(valid) {
    const {accentText,linkPanel}=ratios(vars);
    check(Math.min(accentText,linkPanel)>=4.5,'contrast');
    if(apricot)check(vars[0]===(scheme==='light'?'#bb3263':'#ffa1bc'),'Apricot');
    if(data.selected)check(data.selected[0]===vars[0]&&data.selected[1]===vars[1],'selection colors');
    if(data.primary)check(data.primary[0]===vars[0]&&data.primary[1]===vars[1],'primary button');
  }
  return data;
};
async function hover(key,selector) {
  const pos=await probe(key,'point',selector);
  if(!pos){check(false,'missing '+selector);return;}
  await delay(80);
  await move(key,pos.x,pos.y);
  await delay(240);
  const result=await probe(key,'hover',selector);
  check(result?.hover,'hover '+selector);
  if(result?.colors?.every(Boolean)) {
    const contrast=ratios(result.colors.concat(result.colors)).accentText;
    result.contrast=Number(contrast.toFixed(3));
    check(contrast>=4.5,'hover contrast '+selector);
  }
  report.checks.push({stage,selector,...result});
  await move(key,0,0);
}
async function choose(id,want) {
  await pages.personal.send('Page.bringToFront');
  await read('personal',id=>{
    const button=document.querySelector(id==='reset'?'#reset-colors-btn':'.theme-swatch[data-theme='+id+']');
    button.scrollIntoView({block:'center',behavior:'instant'});button.click();
  },id);
  await waitFor(async()=>await read('personal',id=>document.querySelector('.theme-swatch[aria-selected="true"]')?.dataset.theme===(id==='reset'?'dusk':id),id)
      &&(await probe('personal')).vars[0]===want,'selected palette',5000);
  await delay(350);
}
const help=async(first=false)=>{
  const data=await review('settings',!first);
  for(const name of ['logo','label','links','collapsed'])check(data[name],name);
  check(data.active==='/help','Help menu');
  await hover('settings','#openUpdates');
  await hover('settings','active');
  await hover('settings','inactive');
  if(!first)await shot('settings','help');
};
async function test(){
  stage='direct cold Help';
  await open('settings','chrome://settings/help');
  await help(true);
  stage='personal';
  await open('personal','chrome://personal-settings/');
  const personal=await review('personal',false);
  check(personal.personal,'labels');
  check(personal.summary,'updater label');
  for(scheme of ['light','dark']){
    stage=scheme+' reset settings and choose Apricot';
    await Promise.all(Object.keys(pages).map(media));
    await choose('reset',scheme==='light'?'#265fbc':'#98bfff');
    await choose('apricot',scheme==='light'?'#bb3263':'#ffa1bc');
    await review('personal');
    await hover('personal','#reset-colors-btn');
    await shot('personal','personal');
    stage=scheme+' live settings';
    await pages.settings.send('Page.bringToFront');
    await delay(250);
    await review('settings');
    stage=scheme+' direct Help';
    await open('settings','chrome://settings/help');
    await help();
    stage=scheme+' root';
    await open('settings','chrome://settings/');
    await read('settings',()=>document.querySelector('settings-ui').shadowRoot.querySelector('#personalLinks a[href="#appearance-title"]').click());
    await delay(550);
    const root=await review('settings');
    check(root.active==='#appearance-title','root highlight');
    await hover('settings','active');
    check((await probe('settings')).active===root.active,'root selection after hover');
    await shot('settings','overview');
    for(const [path,section] of Object.entries({system:'system',search:'search',searchEngines:'search',privacy:'privacy',security:'privacy',appearance:'appearance',fonts:'appearance',reset:'reset'})){
      stage=scheme+' '+path;
      try {
        await open('settings','chrome://settings/'+path);
        const info=await review('settings');
        check(info.active==='/'+section,'selected menu item');
        if(path==='fonts')check(!info.blue.some(s=>s.includes('#knob ')),'font slider follows Apricot');
        await hover('settings','active');
        await hover('settings','inactive');
        await shot('settings',path);
      } catch(error) {check(false,error.name);}
    }
    stage=scheme+' version';
    await open('tool','chrome://version/');
    const version=await review('tool');
    check(version.brand&&version.version,'version and logo');
    stage=scheme+' extensions';
    await open('tool','chrome://extensions/');
    await review('tool');
    for(const name of ['research','import','popup','shot','record','projects','notebook']){
      stage=scheme+' '+name;
      try{
        await open('tool','chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/'+name+'.html');
        const result=await review('tool');
        check(result.palette,'palette loaded');
        if(result.primary)await hover('tool','.primary:enabled,button[type=submit]:enabled');
        if(['notebook','record','research'].includes(name))await shot('tool',name);
      }catch(error){check(false,error.name);}
    }
    stage=scheme+' live notebook and settings reset';
    const want=scheme==='light'?'#265fbc':'#98bfff';
    await choose('reset',want);
    for(const key of ['settings','tool']){
      await pages[key].send('Page.bringToFront');
      await delay(650);
      const result=await review(key,false);
      check(result.vars[0]===want,key+' reset live');
    }
  }
  report.finished=true;
}
try{
  await setup();
  await test();
}catch(error){
  errors.push(stage+' '+error.name+' line '+(error.stack?.match(/verify-settings-review\.mjs:(\d+)/)?.[1]||'?'));
}finally{
  if(child&&child.exitCode===null&&child.signalCode===null){
    const done=once(child,'exit');
    if(browser)void browser.send('Browser.close').catch(()=>{});
    await Promise.race([done,delay(8000,false,{ref:false})]);
    if(child.exitCode===null&&child.signalCode===null){child.kill();await done;}
  }
  for(const p of Object.values(pages))p.close();
  browser?.close();
  await writeFile(join(output,'report.json'),JSON.stringify(report,null,2)+'\n');
  await rm(profile,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  console.log(JSON.stringify({channel,checks:report.checks.length,reviewBlue:report.blue.length,errors}));
  if(errors.length)process.exitCode=1;
}
