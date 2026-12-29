// Upgrade a disposable profile from 1.22 or 1.21 and reopen it.
import {spawn} from 'node:child_process';
import {mkdtemp,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {connect,evaluate,waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [oldExe,newExe]=process.argv.slice(2);
assert(oldExe && newExe);
const url='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html';
async function run(profile,exe,phase,enabled){
  const child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--mute-audio',
    '--no-first-run','--no-default-browser-check','--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1','--remote-debugging-port=0',url],
    {stdio:'ignore',windowsHide:true});
  let browser,page;
  try{
    const endpoint=await waitFor(async()=>{
      const [port,path]=(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/);
      const base='http://127.0.0.1:'+port;
      const info=await (await fetch(base+'/json/version')).json();
      if(!info.webSocketDebuggerUrl.endsWith(path))return;
      browser=await connect(info.webSocketDebuggerUrl);
      return base;
    },'isolated session');
    const target=await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(x=>x.url===url),'settings');
    page=await connect(target.webSocketDebuggerUrl);
    const read=js=>evaluate(page,js);
    await waitFor(()=>read('!!document.querySelector("#blockAds") && !!chrome.storage?.local'),'UI');
    const version=await read('chrome.runtime.getManifest().version');
    if(phase>0)assert.equal(version,'1.5.2');
    const prefs={blockAds:enabled,skipSponsors:!enabled,adExceptSites:['sample.test'],
      customFilterRules:'||ads.example.test^\n@@||allowed.example.test^$third-party',
      dubPrefs:{voice:'ru_RU-dmitri-medium',to:'ru',method:'live',display:'one',original:'42',gain:'90'}};
    if(phase===0){
      await read('chrome.storage.local.set('+JSON.stringify(prefs)+')');
    }else{
      await waitFor(()=>read('chrome.storage.local.get("filterRevision").then(v=>v.filterRevision===chrome.runtime.getManifest().version)'),'migrated filters');
    }
    const ids='chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.map(r=>r.id))';
    await waitFor(async()=>{
      const rules=await read(ids);
      return enabled?rules.includes(100)&&rules.includes(2):!rules.includes(1)&&rules.includes(3);
    },'filters selected');
    await delay(350);
    const state=await read('chrome.storage.local.get('+JSON.stringify(Object.keys(prefs))+')');
    assert.deepEqual(state,prefs);
    const result=await read('chrome.declarativeNetRequest.getDynamicRules().then(rs=>({ids:rs.map(r=>r.id),'+
        'n:rs.filter(r=>r.id>=1000).reduce((a,r)=>a+r.condition.requestDomains.length,0),'+
        'except:rs.filter(r=>r.action.type==="block").every(r=>r.condition.excludedTopDomains?.includes("sample.test"))}))');
    assert.equal(result.ids.includes(1),enabled);
    assert.equal(result.n>60000,(phase>0||version==='1.5.1')&&enabled);
    const newFormats=await read('chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.some(r=>r.condition.regexFilter?.includes("m4a")))');
    assert.equal(newFormats,phase>0&&enabled);
    if(phase>0)assert.equal(result.except,true);
    console.log('PASS',phase===0?'previous':phase===1?'upgrade':'restart',
        {enabled,domains:result.n,rules:result.ids.length});
  }finally{await closeNativeTestBrowser(child,browser,page?[page]:[]);}
}
for(const enabled of [true,false]){
  const dir=await mkdtemp(join(tmpdir(),'hr-update-guard-'));
  try{
    for(const [phase,exe] of [oldExe,newExe,newExe].entries())await run(dir,exe,phase,enabled);
  }finally{await removeNativeTestProfile(dir);}
}
