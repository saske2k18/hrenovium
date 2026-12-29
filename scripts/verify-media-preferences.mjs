// The only persisted preferences belong to a fresh, disposable test profile.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,evaluate,waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out]=process.argv.slice(2);
const url='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html#privacy';
const profile=await mkdtemp(join(tmpdir(),'hr-site-choices-'));
let child,browser,page;
try{
  await mkdir(out,{recursive:true});
  child=spawn(resolve(exe),['--headless=new','--mute-audio','--no-default-browser-check','--no-first-run',
    '--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND','--no-proxy-server',
    '--user-data-dir='+profile,'--remote-debugging-port=0','about:blank'],{stdio:'ignore',windowsHide:true});
  const base=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\s/)[0],'port');
  browser=await connect((await (await fetch(base+'/json/version')).json()).webSocketDebuggerUrl);
  const {targetId}=await browser.send('Target.createTarget',{url});
  page=await connect((await waitFor(async()=>(await (await fetch(base+'/json/list')).json()).find(p=>p.id===targetId),'extension')).webSocketDebuggerUrl);
  const run=expr=>evaluate(page,expr);
  const shot=async(name)=>{
    const clip=await run(`(()=>{const r=document.getElementById('privacy').getBoundingClientRect();
      return {x:Math.max(0,r.x-16)+scrollX,y:r.y-14+scrollY,width:r.width+32,height:r.height+28,scale:1}})()`);
    const {data}=await page.send('Page.captureScreenshot',{clip,captureBeyondViewport:true});
    await writeFile(join(out,name+'.png'),Buffer.from(data,'base64'));
  };
  async function click(selector){
    const point=await run(`(()=>{
      const el=document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({block:'center',behavior:'instant'});
      const r=el.getBoundingClientRect();
      const p={x:r.x+r.width/2,y:r.y+r.height/2};
      if(!el.contains(document.elementFromPoint(p.x,p.y)))throw Error('control not reachable');
      return p;})()`);
    for(const type of ['mouseMoved','mousePressed','mouseReleased']){
      await page.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
    }
  }
  await waitFor(()=>run('document.querySelector("#blockAds")?.checked && chrome.storage?.local'),'loaded');
  const choices=()=>run('["blockAds","skipSponsors"].map(id=>document.getElementById(id).checked)');
  assert.deepEqual(await choices(),[true,false]);
  assert.equal(await run('document.getElementById("processing").value'),'local');
  for(const [width,height,scale] of [[1000,820,1],[440,780,1.25],[360,720,1.5]]){
    await page.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:scale,mobile:false});
    for(const theme of ['light','dark']){
      await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
      await run('document.querySelector("#privacy").scrollIntoView()');
      await delay(260);
      const info=await run(`(()=>{
        const section=document.querySelector('#privacy');
        const rect=section.getBoundingClientRect();
        const errors=[...section.querySelectorAll('label.toggle')].filter(l=>{
          const a=l.querySelector('input').getBoundingClientRect(),b=l.querySelector('span').getBoundingClientRect();
          return l.scrollWidth>l.clientWidth+1 || b.right>a.left+1 || a.right>rect.right || a.width<23 || a.height<18;
        }).map(l=>l.querySelector('input').id);
        return {width:rect.width,height:rect.height,overflow:document.documentElement.scrollWidth-innerWidth,errors};
      })()`);
      console.log(width,theme,info);
      assert(info.overflow<=1 && info.errors.length===0);
      if(width>=440)await shot('protection-'+width+'-'+theme);
    }
  }
  await click('#skipSponsors');
  assert.deepEqual(await choices(),[true,true]);
  await click('#privacy details summary');
  await click('#adExceptSites');
  await page.send('Input.insertText',{text:'example.test'});
  await click('form button[type="submit"]');
  await waitFor(()=>run('document.getElementById("preferences-result").value.includes("Сохранено")'),'saved');
  const stored=await run('chrome.storage.local.get(["skipSponsors","blockAds","adExceptSites"])');
  assert.deepEqual(stored,{blockAds:true,skipSponsors:true,adExceptSites:['example.test']});
  await waitFor(()=>run('chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.some(r=>r.id===1000 && r.condition.excludedTopDomains?.includes("example.test")))'),'applied');
  await page.send('Page.reload',{ignoreCache:true});
  await waitFor(()=>run('document.getElementById("skipSponsors")?.checked && document.getElementById("adExceptSites").value==="example.test"'),'reload');
  await click('#blockAds');
  await click('form button[type="submit"]');
  await waitFor(()=>run('chrome.declarativeNetRequest.getDynamicRules().then(rs=>!rs.some(r=>r.id===1000))'),'adblock off');
  assert.deepEqual(await choices(),[false,true]);
  console.log('PASS saved choices, reload, per-site exception and independent switches');
}finally{
  if(child)await closeNativeTestBrowser(child,browser,page?[page]:[]);
  await removeNativeTestProfile(profile);
}
