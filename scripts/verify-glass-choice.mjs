import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, writeFile, readFile, unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve, join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out]=process.argv.slice(2);
const preview=process.argv.includes('--preview');
assert(exe && out);
const profile=await mkdtemp(join(tmpdir(),'hr-glass-'));
const port=join(profile,'DevToolsActivePort');
await mkdir(out,{recursive:true});
const ntp='chrome://new-tab-page-third-party/';
async function session(run) {
  await unlink(port).catch(()=>{});
  const child=spawn(resolve(exe),['--headless=new','--no-default-browser-check','--no-first-run',
    ...(preview?['--hrenovium-preview']:[]),
    '--disable-background-networking','--mute-audio','--lang=ru','--user-data-dir='+profile,
    '--remote-debugging-port=0','about:blank'],{stdio:'ignore',windowsHide:true});
  let browser,page;
  try {
    const base=await waitFor(async ()=>'http://127.0.0.1:'+(await readFile(port,'utf8')).split(/\r?\n/)[0],'port');
    browser=await connect((await (await fetch(base+'/json/version')).json()).webSocketDebuggerUrl);
    const target=await waitFor(async ()=>(await (await fetch(base+'/json/list')).json())
        .find(p=>p.type==='page' && p.webSocketDebuggerUrl),'initial page');
    page=await connect(target.webSocketDebuggerUrl);
    const read=s=>evaluate(page,s);
    const until=s=>waitFor(()=>read(s),s,10000);
    const go=async url=>{
      await page.send('Page.navigate',{url});
      await until('location.href==='+JSON.stringify(url)+' && document.readyState==="complete"');
    };
    const size=(width,height)=>page.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
    const shot=async label=>{
      await delay(350);
      const {data}=await page.send('Page.captureScreenshot',{format:'png'});
      await writeFile(join(out,label+'.png'),Buffer.from(data,'base64'));
    };
    await size(1152,760);
    await run({go,read,until,shot,size,page});
  } finally {await closeNativeTestBrowser(child,browser,page?[page]:[]);}
}
const reduced='matchMedia("(prefers-reduced-transparency: reduce)").matches';
const blur='getComputedStyle(document.querySelector("#search")).backdropFilter';
try {
  let system;
  await session(async ({go,read,until,shot,size})=>{
    await go('data:text/html,fixture');
    system=await read(reduced);
    await go(ntp+'?firstRun=1');
    await until('document.querySelector("#welcome")?.open && !!document.querySelector("#welcome-glass")');
    await shot('welcome');
    await read('if(!document.querySelector("#welcome-glass").checked)document.querySelector("#welcome-glass").click()');
    await until('!'+reduced);
    await shot('enabled');
    await size(390,740);
    await shot('narrow');
    for(const n of [0,100,25]) {
      await read('(()=>{const e=document.querySelector("#welcome-glass-blur");e.value='+n+';for(const t of ["input","change"])e.dispatchEvent(new Event(t,{bubbles:true}))})()');
      await until(blur+'.includes("blur('+n*.24+'px)")');
    }
    await read('document.querySelector("#welcome-skip-btn").click()');
    await until('!document.querySelector("#welcome").open');
    await go('data:text/html,fixture');
    assert.equal(await read(reduced),system);
    console.log('PASS welcome, 0/100/25, web content unchanged');
  });
  await session(async ({go,read,until,shot})=>{
    await go(ntp);
    await until(blur+'.includes("blur(6px)")');
    assert(!await read('document.querySelector("#welcome").open'));
    await shot('restored');
    await go('chrome://personal-settings/');
    await until('document.querySelector("#pref-glass")?.checked');
    if(preview)await until('document.body.innerText.includes("HrenOvium Preview")');
    await read('document.querySelector("#pref-glass").scrollIntoView({block:"center"})');
    await shot('appearance');
    await read('document.querySelector("#pref-glass").click()');
    await until(reduced);
    await go(ntp);
    await until(blur+'==="none"');
    await shot('opaque');
    console.log('PASS choice survives restart, welcome dismissed, settings disable');
  });
} finally {await removeNativeTestProfile(profile);}
