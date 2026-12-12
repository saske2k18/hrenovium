// From the repository root:
// node verify-palette.mjs CHROME_EXE OUTPUT
// --stand-only probes the harness on Gold14. It never certifies palette values.
// This test does not inject styles, reload stylesheets or use preference APIs.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const helper=new URL('./chromium-test-cdp.mjs',import.meta.url);
const {connect,evaluate,waitFor}=await import(existsSync(helper)?
    helper:pathToFileURL(resolve('scripts/chromium-test-cdp.mjs')));
const [exe,out,option]=process.argv.slice(2);
assert(exe && out && (!option||option==='--stand-only'),
    'Usage: node verify-palette.mjs CHROME_EXE OUTPUT [--stand-only]');
const stand=option==='--stand-only';
const names=('dusk tide apricot graphite aurora midnight sakura emerald amber ocean lavender '+
    'crimson nordic sunset forest cyber sand plum ice mint chemistry physics neuro mathematics').split(' ');
const keys=['accent','on-accent','accent-ink','panel-bg','tint'].map(k=>'--hr-'+k);
const report={mode:stand?'stand-only; no palette verdict':'live',keys,presets:names.length,
  targets:['settings','embedded','personal','help'],checks:[],failures:[]};
const routes={settings:'chrome://settings/', personal:'chrome://personal-settings/', help:'chrome://settings/help'};
const joined=Object.keys(routes);
const pages={};
const sources=['embedded','personal'];
const expectedApricot={light:'#bb3263',dark:'#ffa1bc'};
const expectedIds=[...names,'wallpaper'].sort();
const walls=[['wallpaper-teal','#00b798'],['wallpaper-orange','#ed7615']];
const fixture=new Map();
const profile=await mkdtemp(join(tmpdir(),'hr-palette15-'));
const output=resolve(out);
await mkdir(output,{recursive:true});
let child,browser,base,stage='startup',scheme='light',initial;
const list=async()=>await (await fetch(base+'/json/list')).json();
const read=(key,fn,...args)=>evaluate(pages[key],'('+fn.toString()+')(...'+JSON.stringify(args)+')');
const media=key=>pages[key].send('Emulation.setEmulatedMedia',{features:[
  {name:'prefers-color-scheme',value:scheme},
  {name:'forced-colors',value:'none'},
  {name:'prefers-reduced-motion',value:'reduce'},
]});
const save=()=>writeFile(join(output,stand?'stand-results.json':'palette-results.json'),
    JSON.stringify(report,null,2)+'\n');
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
function inspect(keys,key) {
  const d=document, root=d.documentElement;
  const personal=['embedded','personal'].includes(key);
  const ui=d.querySelector('settings-ui');
  const menu=ui?.shadowRoot?.querySelector('#leftMenu')?.shadowRoot;
  const active=key==='help'?menu?.querySelector('#menu a[selected],a[selected]'):
      ui?.shadowRoot?.querySelector('#personalLinks a[aria-current]');
  const swatch=d.querySelector('.theme-swatch[aria-selected="true"]');
  const value=(el,property,pseudo)=>el?getComputedStyle(el,pseudo).getPropertyValue(property).trim().toLowerCase():'';
  const rgb=(el,property,pseudo)=>{
    const current=value(el,property,pseudo);
    const match=current.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
    return match?'#'+match.slice(1).map(v=>Number(v).toString(16).padStart(2,'0')).join(''):current;
  };
  const control=id=>d.getElementById(id);
  const selected=personal?swatch?.dataset.theme||null:null;
  const styles=personal?{
    accent:rgb(control('save-btn'),'background-color'),
    text:rgb(control('save-btn'),'color'),
    link:rgb(control('build-link'),'color'),
    check:rgb(swatch,'background-color','::before'),
    toggle:rgb(d.querySelector('.toggle-row input:checked'),'background-color'),
    ...(key==='personal'?{panel:rgb(root,'background-color')}:{})
  }:{
    accent:rgb(active,'background-color'),text:rgb(active,'color'),
    link:value(ui,'--settings-link'),panel:rgb(ui,'background-color')
  };
  return {
    selection:selected,
    selectedOnce:!personal||(control('pref-theme')?.value===selected&&
        d.querySelectorAll('.theme-swatch[aria-selected=true]').length===1),
    dark:matchMedia('(prefers-color-scheme: dark)').matches,
    colors:keys.map(k=>value(root,k)),
    styles,
    hasSheet:[...document.styleSheets].some(s=>s.href?.startsWith('chrome://theme/colors.css?')),
    time:performance.timeOrigin,
  };
}
async function state() {
  const all=await Promise.all(report.targets.map(key=>read(key,inspect,keys,key)));
  return Object.fromEntries(report.targets.map((key,i)=>[key,all[i]]));
}
function summary(data) {
  return Object.fromEntries(report.targets.map(key=>{
    const {time,...rest}=data[key];
    return [key,rest];
  }));
}
const startTimes=data=>Object.fromEntries(report.targets.map(k=>[k,data[k].time]));
const same=(a,b)=>a.length===b.length&&a.every((c,i)=>b[i]===c);
const valid=colors=>colors.every(c=>/^#[0-9a-f]{6}$/.test(c));
async function attach() {
  const outer=pages.settings;
  const {result}=await outer.send('Runtime.evaluate',{
    expression:'document.querySelector("settings-ui").shadowRoot.querySelector("#personalSettings")',
    returnByValue:false});
  assert(result.objectId,'settings iframe owner');
  const {node}=await outer.send('DOM.describeNode',{objectId:result.objectId,depth:0});
  await outer.send('Runtime.releaseObject',{objectId:result.objectId});
  assert(node.frameId,'settings iframe identity');
  const frame=await waitFor(async()=>(await list()).find(t=>t.type==='iframe'&&
      t.url==='chrome://personal-settings/?embedded'&&t.id===node.frameId),'embedded editor');
  pages.embedded=await connect(frame.webSocketDebuggerUrl);
  await media('embedded');
  await pages.settings.send('Page.bringToFront');
  await waitFor(()=>read('embedded',()=>document.readyState==='complete'&&
      !!document.querySelector('.theme-swatch[aria-selected=true]')),'embedded swatches');
  await read('settings',()=>document.querySelector('settings-ui').shadowRoot
      .querySelector('#personalLinks a[href="#appearance-title"]').click());
  await delay(180);
}
async function ready(key,oldTime) {
  await waitFor(()=>read(key,(key,url,old)=>{
    if(location.href.split('#')[0]!==url||document.readyState!=='complete'||performance.timeOrigin===old)return false;
    const ui=document.querySelector('settings-ui')?.shadowRoot;
    if(key==='personal')return !!document.querySelector('.theme-swatch[aria-selected=true]');
    if(key==='help')return !!ui?.querySelector('#leftMenu')?.shadowRoot;
    return !!ui?.querySelector('#personalSettings');
  },key,routes[key],oldTime||0),'ready '+key);
}
async function setup() {
  child=spawn(resolve(exe),['--headless=new','--no-first-run','--no-default-browser-check',
    '--disable-sync','--disable-background-networking','--mute-audio','--no-proxy-server',
    '--disable-background-timer-throttling','--disable-renderer-backgrounding',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--personal-update-feed='+join(profile,'offline'),'--lang=ru',
    '--user-data-dir='+profile,'--remote-debugging-port=0','about:blank'],
    {windowsHide:true,stdio:'ignore'});
  base=await waitFor(async()=>'http://127.0.0.1:'+
      (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(base+'/json/version')).json()).webSocketDebuggerUrl);
  const first=(await list()).find(t=>t.type==='page'&&t.url==='about:blank').id;
  await Promise.all(joined.map(async key=>{
    const id=key==='settings'?first:
        (await browser.send('Target.createTarget',{url:'about:blank'})).targetId;
    const target=await waitFor(async()=>(await list()).find(t=>t.id===id&&t.webSocketDebuggerUrl),key);
    pages[key]=await connect(target.webSocketDebuggerUrl);
    await pages[key].send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await media(key);
  }));
  for (const [label,color] of walls) {
    const png=await read('personal',color=>{
      const canvas=document.createElement('canvas');
      canvas.width=160;canvas.height=90;
      const ctx=canvas.getContext('2d');
      ctx.fillStyle=color;ctx.fillRect(0,0,160,90);
      return canvas.toDataURL('image/png').split(',')[1];
    },color);
    const file=join(profile,label+'.png');
    await writeFile(file,Buffer.from(png,'base64'));
    fixture.set(label,file);
  }
  stage='open settings, personal and help';
  await Promise.all(joined.map(async key=>{
    const nav=await pages[key].send('Page.navigate',{url:routes[key]});
    assert(!nav.errorText);
    await ready(key);
  }));
  stage='identify visible settings iframe';
  await attach();
  for(const key of sources) {
    const ids=await read(key,()=>[...document.querySelectorAll('.theme-swatch')].map(e=>e.dataset.theme).sort());
    assert.deepEqual(ids,expectedIds,'exact preset list');
  }
  await delay(350);
  initial=await state();
  report.initial=summary(initial);
  console.log('READY',names.length,'presets, custom image upload, two live personal editors and About');
}

async function apply(label,source) {
  await pages[source==='embedded'?'settings':source].send('Page.bringToFront');
  if(fixture.has(label)) {
    const {result}=await pages[source].send('Runtime.evaluate',{
      expression:'document.querySelector("#wallpaper-file-input")',returnByValue:false});
    assert(result.objectId,'wallpaper file input');
    const start=performance.now();
    await pages[source].send('DOM.setFileInputFiles',{objectId:result.objectId,files:[fixture.get(label)]});
    await pages[source].send('Runtime.releaseObject',{objectId:result.objectId});
    await waitFor(()=>read(source,()=>!document.querySelector('#wallpaper-file-input').disabled&&
        document.querySelector('#wallpaper-status').classList.contains('ok')&&
        document.querySelector('#pref-theme').value==='wallpaper'),'wallpaper upload',6000);
    return start;
  }
  const start=performance.now();
  assert(await read(source,label=>{
    const button=document.querySelector(label==='clear-wallpaper'?'#clear-wallpaper-btn':
        '.theme-swatch[data-theme="'+label+'"]');
    if(!button||button.disabled||!button.offsetWidth)return false;
    button.click();
    return true;
  },label),'enabled swatch or clear control');
  if(label==='clear-wallpaper') {
    await waitFor(()=>read(source,()=>!document.querySelector('#clear-wallpaper-btn').disabled&&
        document.querySelector('#wallpaper-status').classList.contains('ok')&&
        document.querySelector('#pref-theme').value==='dusk'),'wallpaper reset');
  }
  return start;
}

function issues(data,wanted,previous,retained) {
  const result=[];
  const primary=data.settings.colors;
  for(const key of report.targets) {
    const row=data[key];
    const fail=msg=>result.push(key+': '+msg);
    if(row.dark!==(scheme==='dark'))fail('media mismatch');
    if(sources.includes(key)&&(!row.selectedOnce||row.selection!==wanted))fail('selection');
    if(stand)continue;
    if(!valid(row.colors)) {fail('missing #rrggbb tokens');continue;}
    if(!same(row.colors,primary))fail('palette differs from settings');
    if(previous&&same(row.colors,previous[key].colors))fail('unchanged palette');
    if(retained&&!same(row.colors,retained))fail('changed after reload');
    const [accent,text,link,panel]=row.colors;
    if(wanted==='apricot'&&accent!==expectedApricot[scheme])fail('apricot accent');
    for(const [prop,actual] of Object.entries(row.styles)) {
      const expected=({accent,text,link,panel,check:accent,toggle:accent})[prop];
      if(actual!==expected)fail('rendered '+prop);
    }
    const ratio=ratios(row.colors);
    if(ratio.accentText<4.5)fail('accent/text below 4.5');
    if(ratio.linkPanel<4.5)fail('link/panel below 4.5');
  }
  return result;
}
async function settle(wanted,old,retained,limit) {
  const deadline=performance.now()+limit;
  let observed,errors,stable,matched;
  do {
    observed=await state();
    errors=issues(observed,wanted,old,retained);
    if(!stand&&!matched&&Object.values(observed).every(item=>valid(item.colors)&&
        same(item.colors,observed.settings.colors))&&
        (!old||!same(observed.settings.colors,old.settings.colors))&&
        (!retained||same(observed.settings.colors,retained)))matched=performance.now();
    if(!errors.length && stable&&same(observed.settings.colors,stable))break;
    stable=errors.length?null:observed.settings.colors;
    if(errors.length&&errors.every(e=>e.includes('below 4.5')))break;
    await delay(80);
  } while(performance.now()<deadline);
  return {observed,errors,matched};
}
async function refresh(keys,previous) {
  if(keys.includes('settings')) {
    pages.embedded.close();
    delete pages.embedded;
  }
  await Promise.all(keys.map(async key=>{
    await pages[key].send('Page.reload',{ignoreCache:false});
    await ready(key,previous[key].time);
    await media(key);
  }));
  if(keys.includes('settings'))await attach();
}

async function verify(label,source) {
  const wanted=fixture.has(label)?'wallpaper':label==='clear-wallpaper'?'dusk':label;
  const name=scheme+'/'+label;
  stage=name+' before';
  const before=await state();
  const oldTimes=startTimes(before);
  stage=name+' selection';
  const start=await apply(label,source);
  stage=name+' live';
  const live=await settle(wanted,before,null,2600);
  const elapsedMs=Math.round(performance.now()-start);
  const current=live.observed.settings.colors;
  for(const key of report.targets) {
    if(live.observed[key].time!==oldTimes[key])live.errors.push(key+': document reloaded during selection');
  }
  const ratiosActual=valid(current)?ratios(current):null;
  const record={label,scheme,source,elapsedMs,colors:current,ratios:ratiosActual};
  if(live.matched)record.tokenMs=Math.round(live.matched-start);
  report.checks.push(record);
  const reloadAll=label==='apricot'||label==='clear-wallpaper'||fixture.has(label);
  const reload=reloadAll?joined:['personal','help'];
  if(label==='apricot'&&!stand) {
    // Capture only the appearance section of the disposable profile.
    await pages.settings.send('Page.bringToFront');
    await read('settings',()=>document.querySelector('settings-ui').shadowRoot
        .querySelector('#personalLinks a[href="#appearance-title"]').click());
    await delay(340);
    const {data}=await pages.settings.send('Page.captureScreenshot',{format:'png'});
    await writeFile(join(output,'apricot-'+scheme+'.png'),Buffer.from(data,'base64'));
  }
  stage=name+' reload';
  await refresh(reload,live.observed);
  const after=await settle(wanted,null,current,3000);
  record.reloaded=reload;
  for(const key of report.targets) {
    const changed=after.observed[key].time!==live.observed[key].time;
    if(changed!==(reloadAll||reload.includes(key)))after.errors.push(key+': reload identity');
  }
  if(label==='clear-wallpaper') {
    const saved=report.checks.find(c=>c.scheme===scheme&&c.label==='dusk');
    if(saved&&!same(saved.colors,current))live.errors.push('reset did not restore dusk colors');
  }
  if(live.errors.length||after.errors.length) {
    report.failures.push({name,live:live.errors,reload:after.errors});
    record.live=summary(live.observed);
    record.after=summary(after.observed);
    process.exitCode=1;
    console.error('FAIL',name,live.errors.join(', '),after.errors.join(', '));
  } else console.log(stand?'STAND':'PASS',name,source,elapsedMs+'ms',current[0]||'legacy');
  await save();
}
async function test() {
  if(!stand) {
    stage='initial live tokens';
    await waitFor(async()=>Object.values(await state()).every(row=>valid(row.colors)),'live palette',4000);
  }
  for(const mode of ['light','dark']) {
    scheme=mode;
    await Promise.all(report.targets.map(media));
    await delay(260);
    const selected=(await state()).personal.selection;
    const queue=stand?['apricot','forest','dusk']:[...names];
    if(queue[0]===selected)queue.push(queue.shift());
    queue.push(...walls.map(([name])=>name),'clear-wallpaper');
    for(let i=0;i<queue.length;i++) {
      await verify(queue[i],sources[(i+Number(mode==='dark'))%sources.length]);
    }
  }
  if(!stand) {
    const all=report.checks.filter(row=>names.includes(row.label));
    assert.equal(all.length,48);
    const min=k=>Math.min(...report.checks.map(v=>v.ratios?.[k]??0));
    const maxTime=Math.max(...report.checks.map(v=>v.elapsedMs));
    const distinct={};
    for(const mode of ['light','dark']) {
      const set=new Set(all.filter(r=>r.scheme===mode).map(r=>r.colors.join(' ')));
      distinct[mode]=set.size;
      if(set.size===1)report.failures.push({name:mode+' static palette'});
      const wallpapers=report.checks.filter(row=>row.scheme===mode&&fixture.has(row.label));
      if(wallpapers.length!==2||same(wallpapers[0].colors,wallpapers[1].colors)) {
        report.failures.push({name:mode+' wallpaper colors did not change'});
      }
    }
    for(const label of [...names,...fixture.keys()]) {
      const pair=report.checks.filter(r=>r.label===label);
      if(pair.length!==2||same(pair[0].colors,pair[1].colors))report.failures.push({name:label+' light/dark'});
    }
    report.metrics={accentTextMin:min('accentText'),linkPanelMin:min('linkPanel'),
        maxLiveMs:maxTime,maxTokenMs:Math.max(...report.checks.map(v=>v.tokenMs||0)),distinctPresets:distinct};
    report.passed=!report.failures.length;
    if(!report.passed)process.exitCode=1;
    console.log(JSON.stringify(report.metrics));
  } else console.log('STAND ONLY. No judgment about palette or contrast.');
}

try {
  await setup();
  await test();
  report.complete=true;
} catch(error) {
  report.error={stage,name:error.name,line:error.stack?.match(/verify-palette\.mjs:(\d+)/)?.[1]};
  console.error('ERROR',stage,error.name);
  process.exitCode=1;
} finally {
  if(child&&child.exitCode===null&&child.signalCode===null) {
    const done=once(child,'exit');
    if(browser)void browser.send('Browser.close').catch(()=>{});
    await Promise.race([done,delay(8000,false,{ref:false})]);
    if(child.exitCode===null&&child.signalCode===null){child.kill();await done;}
  }
  for(const p of Object.values(pages))p.close();
  browser?.close();
  await save();
  await rm(profile,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
