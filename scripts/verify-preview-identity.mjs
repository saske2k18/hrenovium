// Exercise only an isolated desktop profile. No sign-in or default-browser changes.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out,revision='15',language='ru']=process.argv.slice(2);
const staged=process.argv.includes('--identity-only');
assert(exe && out && /^\d+$/.test(revision));
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'hr-identity-'));
const child=spawn(resolve(exe),['--headless=new','--mute-audio','--no-default-browser-check','--no-first-run',
 '--disable-background-networking','--lang='+language,'--user-data-dir='+profile,'--remote-debugging-port=0','about:blank'],{stdio:'ignore',windowsHide:true});
let browser,page;
try {
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  const target=await waitFor(async()=>{
    const list=await (await fetch(endpoint+'/json/list')).json();
    return list.find(item=>item.type==='page' && item.webSocketDebuggerUrl);
  },'browser tab');
  page=await connect(target.webSocketDebuggerUrl);
  await page.send('Page.enable');
  const read=expr=>evaluate(page,expr);
  const go=async url=>{
    await page.send('Page.navigate',{url});
    await waitFor(()=>read('location.href.startsWith('+JSON.stringify(url)+') && document.readyState==="complete"'),url);
    await delay(330);
  };
  const find=(selector,expr)=>read(`(()=>{
    const elements=root=>[...root.querySelectorAll("*")].flatMap(e=>e.shadowRoot?[e,...elements(e.shadowRoot)]:[e]);
    const e=elements(document).find(el=>el.matches(${JSON.stringify(selector)}));
    return e && (${expr});
  })()`);
  const snap=async (name,width=1280,height=820,mode='light')=>{
    await page.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
    await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:mode}]});
    await delay(330);
    const {data}=await page.send('Page.captureScreenshot',{format:'png'});
    await writeFile(join(out,name+'.png'),Buffer.from(data,'base64'));
  };
  const contrast=async selector=>{
    const [ink,background]=await find(selector,'[getComputedStyle(e).color,getComputedStyle(e).backgroundColor]');
    const lightness=value=>{
      assert.match(value,/^rgb\(/,'Expected an opaque color on '+selector+': '+value);
      const [r,g,b]=value.match(/[\d.]+/g).slice(0,3).map(v=>Number(v)/255)
        .map(n=>n<0.04045?n/12.92:Math.pow((n+0.055)/1.055,2.4));
      return 0.2126*r+0.7152*g+0.0722*b;
    };
    const [low,high]=[ink,background].map(lightness).sort((a,b)=>a-b);
    const ratio=(high+.05)/(low+.05);
    assert(ratio>=4.5,selector+' contrast '+ratio.toFixed(2)+' '+ink+' '+background);
    console.log('Contrast',selector,ratio.toFixed(2));
  };
  const preview=/[\\/]HrenOvium[\\/]Preview[\\/]builds[\\/]/i.test(resolve(exe));
  const label=Number(revision)<15 ? 'HrenOvium r'+revision :
      'HrenOvium '+(preview?'Preview':'Stable')+' 1.'+revision;
  await go('chrome://version/');
  assert(await read('document.body.innerText.includes('+JSON.stringify(label)+')'),'chrome://version label');
  await go('chrome://certificate-manager/');
  assert(await find('#crsMenuItem','!!e.querySelector("cr-icon")?.shadowRoot?.querySelector("svg circle[fill=\\"#e87097\\"]")'),'certificate list uses HrenOvium artwork');
  await snap('certificates');
  await go('chrome://policy/');
  const alert=await find('#command-line-arguments-warning','!!e.querySelector("cr-icon")?.shadowRoot?.querySelector("svg path")');
  if(alert!==undefined && alert!==null)assert(alert,'Missing warning symbol');
  console.log('PASS Certificate list artwork and policy alert check');
  await go('chrome://personal-settings/');
  assert.equal(await find('#build-link','e.textContent.trim()'),label);
  assert.deepEqual(await find('#pref-dwell','[...e.options].map(o=>o.value)'),['180','320','650','0']);
  assert.equal(await find('#pref-dwell','e.value'),'320');
  await snap('topbar');
  for(const ms of ['650','0','180','320']) {
    await read(`(()=>{const e=document.querySelector('#pref-dwell');document.querySelector('#save-status').textContent='';e.value='${ms}';e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(()=>find('#save-status','e.textContent.trim()'),'save '+ms);
    await page.send('Page.reload',{ignoreCache:true});
    await delay(350);
    await waitFor(()=>read('document.readyState==="complete" && document.querySelector("#pref-dwell")?.value==='+JSON.stringify(ms)),'reload '+ms);
    if(ms==='0')await snap('only-keys',1440,900,'dark');
  }
  await read('document.querySelector("#pref-top-bar-pinned").click()');
  await waitFor(()=>find('#edge-behavior','!e.getClientRects().length'),'pinned');
  await read('document.querySelector("#pref-top-bar-pinned").click()');
  await waitFor(()=>find('#edge-behavior','e.getClientRects().length>0'),'unpinned');
  console.log('PASS Four dwell choices survive reload and hide on pin');
  await find('#build-link','e.click()');
  await waitFor(()=>find('#hrenoviumBuild','e.textContent.trim() === '+JSON.stringify(label)),'About label');
  assert.equal(await find('#browserGuide','e.href'),'chrome://ungoogled-first-run/');
  assert(!await read(`(()=>{const walk=r=>[...r.querySelectorAll("*")].some(e=>
    [...e.childNodes].some(n=>n.nodeType===3&&/^Chromium (обязан|is made possible)/.test(n.textContent.trim()))||
    (e.shadowRoot && walk(e.shadowRoot)));return walk(document)})()`),'incorrect product in credits');
  await snap('about',1280,820);
  await snap('about-dark',1440,900,'dark');
  if(Number(revision)>=15){
    await waitFor(()=>find('#productLogo','e.complete && e.naturalWidth >= 128 && e.currentSrc.endsWith("/hrenovium.svg")'),'vector product logo');
    assert(await find('#engineDetails','!e.open && !e.querySelector(".secondary").checkVisibility() && !/[0-9]+[.][0-9]+[.][0-9]+/.test(e.innerText)'),'engine details hidden until requested');
    await find('#engineDetails summary','e.click()');
    assert(await find('#engineDetails','e.open && e.querySelector(".secondary").checkVisibility() && /[0-9]+[.][0-9]+[.][0-9]+/.test(e.innerText)'));
    await snap('engine-details',1280,820);
    await find('#engineDetails summary','e.click()');
  }
  await find('#openUpdates','e.click()');
  await waitFor(()=>find('settings-ui','location.hash==="#updates-title" && e.shadowRoot?.querySelector("#container")?.scrollTop>100'),'updates in view');
  await snap('updates',1280,820);
  await go('chrome://settings/help');
  await waitFor(()=>find('#browserGuide','e.getClientRects().length>0'),'guide link available again');
  await find('#browserGuide','e.click()');
  await waitFor(()=>read('location.host==="ungoogled-first-run"'),'guide opened');
  console.log('PASS Revision matches chrome://version, Preferences and About. Guide opens');
  if(!staged) {
    for(const [name,heading,img] of [['intro','.title','#product-logo-animation'],['default-browser','#header-title','#icon'],['default-browser-modal','#title','#icon']]) {
      await go('chrome://'+name+'/');
      const title=await waitFor(()=>find(heading,'e.textContent.trim()'),name);
      assert(title.includes('HrenOvium')&&!title.includes('Chromium'),title);
      assert(await find(img,'e.complete && e.naturalWidth>0'),name+' logo');
      const url=await find(img,'e.currentSrc');
      const {frameTree}=await page.send('Page.getResourceTree');
      const bytes=await page.send('Page.getResourceContent',{frameId:frameTree.frame.id,url});
      const svg=bytes.base64Encoded?Buffer.from(bytes.content,'base64').toString('utf8'):bytes.content;
      assert(svg.includes('HrenOvium')&&svg.includes('#e87097')&&!svg.includes('Chromium'),name+' logo identity');
      const primary=({'intro':'#acceptSignInButton','default-browser':'#open-settings-link','default-browser-modal':'#confirm-button'})[name];
      await snap(name);
      await contrast(primary);
      await snap(name+'-dark',1440,900,'dark');
      await contrast(primary);
      if(name==='intro') {
        await find('#acceptSignInButton','e.click()');
        assert(await waitFor(()=>find('#profileGuide','e.getClientRects().length > 0'),'profile guide'));
        // The confirmation navigates away from the calling renderer.
        // Return the evaluation reply before it releases the frame.
        await find('#declineSignInButton','setTimeout(()=>e.click(),0)');
        await waitFor(()=>read('location.host!=="intro" && location.protocol==="chrome:"'),'open new tab');
      }
    }
    console.log('PASS Hosted product names and three actual logo resources. Profile help and standalone continue');
  }
} finally {await closeNativeTestBrowser(child,browser,page?[page]:[]);await removeNativeTestProfile(profile);}
