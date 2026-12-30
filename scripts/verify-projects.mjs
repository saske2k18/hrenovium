// From project root: node scripts/verify-projects.mjs CHROME_EXE OUT_DIR [SOURCE_DIR]
// Omit SOURCE_DIR to test the bundled component. Supplying it loads just three
// UI files as an unpacked fixture with tabs, tabGroups and storage privileges.
// Browser traffic is intercepted in CDP before any synthetic page loads.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {once} from 'node:events';
import {copyFile,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const [exe,out,fixture] = process.argv.slice(2);
assert(exe && out,'Usage: node verify-projects.mjs CHROME_EXE OUT_DIR [SOURCE_DIR]');
const output=resolve(out);
await mkdir(output,{recursive:true});
const profile=await mkdtemp(join(output,'profile-'));
const downloads=join(profile,'mock-downloads');
await mkdir(downloads);
const args=['--headless=new','--mute-audio','--remote-debugging-pipe','--no-first-run','--disable-sync',
  '--disable-background-networking','--no-default-browser-check','--disable-renderer-backgrounding',
  '--disable-background-timer-throttling','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND',
  '--personal-update-feed='+join(profile,'offline'),'--user-data-dir='+profile,'--lang=ru'];
let id='ndhjhjmpgogamhnpmmbofookpjppfdln';
if (fixture) {
  const path=join(profile,'fixture');
  await mkdir(path);
  const key=generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({format:'der',type:'spki'});
  id=createHash('sha256').update(key).digest('hex').slice(0,32).replace(/./g,
      h=>String.fromCharCode(97+parseInt(h,16)));
  await writeFile(join(path,'manifest.json'),JSON.stringify({
    manifest_version:3, name:'Project fixture',version:'1.0',key:key.toString('base64'),
    permissions:['storage','tabs','tabGroups'],
  }));
  for (const ext of ['html','css','js']) await copyFile(join(fixture,'projects.'+ext),join(path,'projects.'+ext));
  args.push('--load-extension='+path);
}
const base='chrome-extension://'+id+'/projects.html';
const log={mode:fixture?'unpacked':'component',passed:[],screens:[],fixtures:0,exceptions:0,unexpected:0};
let stage='startup',browser,A,B;
const pass=()=>{log.passed.push(stage);console.log('PASS',stage);};
async function wait(read,timeout=9000) {
  const end=Date.now()+timeout;
  while (Date.now()<end) {
    const value=await read();
    if(value)return value;
    await delay(80);
  }
  throw new Error('timeout');
}
async function launch() {
  const proc=spawn(resolve(exe),[...args,'about:blank'],{
    windowsHide:true,stdio:['ignore','ignore','ignore','pipe','pipe'],
  });
  const commands=new Map(),sessions=new Map();
  let next=0,buffer='',closing=false;
  const call=(method,params={},sessionId)=>new Promise((resolve,reject)=>{
    const id=++next;
    const timeout=setTimeout(()=>{commands.delete(id);reject(new Error(method));},15000);
    commands.set(id,{resolve,reject,timeout,method});
    proc.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
  });
  const clear=()=>{
    for(const entry of commands.values()){
      clearTimeout(entry.timeout);
      entry.reject(new Error('browser closed'));
    }
    commands.clear();
  };
  proc.stdio[3].on('error',clear);
  proc.stdio[4].on('error',clear);
  proc.on('exit',clear);
  const target=async message=>{
    const {id,result,error,method,params,sessionId}=message;
    if(id) {
      const job=commands.get(id);
      if(!job)return;
      commands.delete(id);
      clearTimeout(job.timeout);
      if(error)job.reject(new Error('CDP '+job.method+' '+error.code+' '+error.message));
      else job.resolve(result);
    } else if(method==='Target.attachedToTarget') {
      const sid=params.sessionId;
      if(params.targetInfo.type==='page') {
        await call('Fetch.enable',{patterns:[{urlPattern:'http://*'},{urlPattern:'https://*'}]},sid);
        sessions.set(params.targetInfo.targetId,sid);
      }
      if(params.waitingForDebugger)void call('Runtime.runIfWaitingForDebugger',{},sid).catch(()=>{});
    } else if(method==='Fetch.requestPaused') {
      const url=new URL(params.request.url);
      if(url.hostname.endsWith('.invalid')) {
        const html='<!doctype html><meta charset="utf-8"><title>HiddenFixtureTitle</title><p>Local fixture</p>';
        ++log.fixtures;
        await call('Fetch.fulfillRequest',{requestId:params.requestId,responseCode:200,
          responseHeaders:[{name:'Content-Type',value:'text/html; charset=utf-8'}],
          body:Buffer.from(html).toString('base64')},sessionId);
      } else {
        ++log.unexpected;
        await call('Fetch.failRequest',{requestId:params.requestId,errorReason:'BlockedByClient'},sessionId);
      }
    } else if(method==='Runtime.exceptionThrown' && stage==='direct isolated entry'){
      const e=params.exceptionDetails;
      console.error('First load script failure',e.lineNumber,e.exception?.description?.split('\n')[0]?.slice(0,120));
      ++log.exceptions;
    } else if(method==='Runtime.exceptionThrown' &&
        params.exceptionDetails.url?.startsWith('chrome-extension://'+idForFixture+'/projects.js')){
      ++log.exceptions;
    }
  };
  const idForFixture=id;
  proc.stdio[4].setEncoding('utf8');
  proc.stdio[4].on('data',data=>{
    buffer+=data;
    let at;
    while ((at=buffer.indexOf('\0'))!==-1) {
      const line=buffer.slice(0,at);
      buffer=buffer.slice(at+1);
      if(line)void target(JSON.parse(line)).catch(()=>{if(!closing)++log.exceptions;});
    }
  });
  browser={call,sessions,async close(){
    closing=true;
    if(proc.exitCode===null&&proc.signalCode===null) {
      const done=once(proc,'exit');
      void call('Browser.close').catch(()=>{});
      await Promise.race([done,delay(8000,false,{ref:false})]);
      if(proc.exitCode===null&&proc.signalCode===null){proc.kill();await done;}
    }
    clear();
  }};
  await call('Browser.getVersion');
  await call('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:true,flatten:true,
    filter:[{type:'page',exclude:false},{exclude:true}]});
  await call('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
  // The debugging pipe can answer before the first window exists. Wait
  // for our own startup tab instead of racing Target.createTarget.
  await wait(async()=>{
    const {targetInfos}=await call('Target.getTargets');
    return targetInfos.some(t=>t.type==='page' && t.url==='about:blank' && sessions.has(t.targetId));
  },15000);
}
async function page(url=base,newWindow=false) {
  const {targetId}=await browser.call('Target.createTarget',{url:'about:blank',newWindow});
  const sid=await wait(()=>browser.sessions.get(targetId)).catch(()=>{throw Error('Target not attached')});
  const send=(method,args)=>browser.call(method,args,sid);
  // Enable Runtime on the actual project page only. Inactive restored tabs
  // have no renderer to answer Runtime.enable. Blocking their debugger
  // resume on that command can stall the second visible pane indefinitely.
  await send('Runtime.enable',{});
  const nav=await send('Page.navigate',{url});
  assert(!nav.errorText,'project navigation error');
  const read=async(expr)=>{
    const result=await send('Runtime.evaluate',{expression:'(async()=>{const $=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)];return ('+expr+')})()',
      returnByValue:true,awaitPromise:true});
    if(result.exceptionDetails)throw new Error('evaluation '+result.exceptionDetails.lineNumber);
    return result.result.value;
  };
  const ready=expr=>wait(()=>read(expr));
  const top=async()=>{await send('Page.bringToFront');await ready('document.visibilityState==="visible"');};
  const click=async(selector,n=0)=>{
    await top();
    const point=await read('(()=>{const e=all('+JSON.stringify(selector)+')['+n+'];if(!e||!e.checkVisibility()||e.disabled)return null;e.scrollIntoView({block:"center",behavior:"instant"});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()');
    assert(point,'control '+selector);
    for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
  };
  const type=async text=>{
    await read('($("#name").focus(),$("#name").select(),true)');
    await send('Input.insertText',{text});
  };
  const size=async(width,height,dark=false,contrast=false)=>{
    await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:dark?'dark':'light'},
      {name:'forced-colors',value:contrast?'active':'none'}]});
    await delay(140);
  };
  const capture=async name=>{
    await top();
    await delay(180);
    const safe=await read('location.href.startsWith('+JSON.stringify(base)+')&&document.documentElement.scrollWidth<=innerWidth+1&&all("#tools,#scroll,#sheet,#app,aside,#rows,.row").every(e=>!e.checkVisibility()||e.scrollWidth<=e.clientWidth+1)');
    assert(safe,'layout');
    const {data}=await send('Page.captureScreenshot',{format:'png'});
    await writeFile(join(output,name+'.png'),Buffer.from(data,'base64'));
    log.screens.push(name);
  };
  await ready('$("#app")&&!$("#app").hidden').catch(async e=>{
    console.log('Initial project state',await read('({protocol:location.protocol,ready:document.readyState,app:!!$("#app"),hidden:$("#app")?.hidden,extension:!!globalThis.chrome?.runtime?.id,reason:$("#unavailable")?.textContent?.trim().slice(0,100),kind:(await chrome.windows.getCurrent()).type,tab:!!(await chrome.tabs.getCurrent())})'));
    throw e;
  });
  return {send,read,ready,click,type,capture,size,top,targetId};
}

const storage='(await chrome.storage.local.get("projectIndex")).projectIndex||[]';
const load='(async()=>{const {projectIndex:[p]}=await chrome.storage.local.get("projectIndex");const k="project:"+p.id;return (await chrome.storage.local.get(k))[k]})()';
const title='История городской среды';
const changed='Архивы и фотографии';
const sources=[
  'https://library.example.invalid/catalogue?utm_source=hidden#home',
  'https://atlas.example.invalid/maps',
  'https://city.example.invalid/articles/urban-design',
  'https://city.example.invalid/photos?page=2',
  'https://museum.example.invalid/archive?id=92',
  'https://museum.example.invalid/exhibitions',
  'http://books.example.invalid/reading',
  'https://unused.example.invalid/page',
];
const reject=[
  'https://hidden.example.invalid/authorize?code=HiddenToken',
  'https://hidden.example.invalid/invite/HiddenToken',
  'https://hidden.example.invalid/article?signature=HiddenToken',
  'https://hidden.example.invalid/auth/HiddenToken',
  'https://hidden.example.invalid/preview#access_token=HiddenToken',
  'https://hidden.example.invalid/article?unknown=HiddenToken',
  'https://hidden.example.invalid/data/a5bb4ce3076b13931262691a2d96',
  'https://hidden.example.invalid/temporary/HiddenToken',
  'https://hidden.example.invalid/%74oken/HiddenToken',
  'https://hidden.example.invalid/sample%3Fkey%3DHiddenToken',
  'https://hidden.example.invalid/session/42',
  'https://hidden.example.invalid/#:~:text=HiddenToken',
  'https://guest.example.invalid/read',
  'https://hidden.example.invalid/guest?auth=private',
  'https://hidden.example.invalid/exports#session=secret',
  'https://hidden.example.invalid/file?X-Amz-Signature=hidden',
  'https://hidden.example.invalid/share/clipboard',
  'about:blank',
];
const expected=sources.slice(0,7);
expected[0]='https://library.example.invalid/catalogue';
try {
  await launch();
  stage='direct isolated entry';
  A=await page();
  await A.size(1280,720);
  await A.capture('empty');
  assert.deepEqual(await A.read(storage),[]);
  await A.read('($("#first").click(),true)');
  assert.equal(await A.read('$("#editor").hidden'),true);
  assert.equal(await A.read('$("#rows").childElementCount'),0);
  assert.equal(await A.read('typeof chrome.tabs.createSplit'),'function');
  if(!fixture)assert.match(await A.read('getComputedStyle(document.documentElement).getPropertyValue("--hr-accent").trim()'),/^#[a-f0-9]{6}$/i);
  pass();
  stage='synthetic pinned tabs, groups and split';
  const create='(async()=>{const self=await chrome.tabs.getCurrent();const ids=[];'+
      'for(const url of '+JSON.stringify([...sources,...reject])+') {'+
      ' const tab=await chrome.tabs.create({windowId:self.windowId,url:"about:blank",active:false,pinned:ids.length<2});ids.push(tab.id);}'+
      'const first=await chrome.tabs.group({tabIds:ids.slice(2,4)});'+
      'const last=await chrome.tabs.group({tabIds:ids.slice(4,6)});'+
      'await chrome.tabGroups.update(first,{title:"Городская среда",color:"purple"});'+
      'await chrome.tabGroups.update(last,{title:"Фонды музея",color:"green",collapsed:true});'+
      'await chrome.tabs.update(ids[2],{active:true});'+
      'await chrome.tabs.createSplit(ids.slice(2,4));'+
      'await chrome.tabs.update(ids[3],{active:true});'+
      'await chrome.tabs.update(self.id,{active:true});'+
      'return {ids,windowId:self.windowId};})()';
  const original=await A.read(create);
  await wait(()=>browser.sessions.size>=original.ids.length+2);
  await A.read('(async()=>{const ids='+JSON.stringify(original.ids)+',urls='+JSON.stringify([...sources,...reject])+';for(const [i,url] of urls.entries())await chrome.tabs.update(ids[i],{url});return true;})()');
  await A.ready('(await chrome.tabs.query({windowId:'+original.windowId+'})).every(t=>!t.pendingUrl)');
  assert(log.fixtures>=sources.length);
  const state=await A.read('(await chrome.tabs.query({windowId:'+original.windowId+'})).filter(t=>'+JSON.stringify(original.ids)+'.includes(t.id)).map(t=>[t.pinned,t.groupId,t.splitViewId])');
  assert(state[0][0]&&state[1][0]&&state[2][2]>=0&&state[2][2]===state[3][2]);
  assert.equal(await A.read('$("#rows").childElementCount'),0);
  await A.send('Page.navigate',{url:base+'#active='+original.ids[3]});
  const before=await A.read('performance.timeOrigin');
  await A.send('Page.reload',{ignoreCache:true});
  await wait(()=>A.read('performance.timeOrigin!=='+before).catch(()=>false));
  await A.ready('location.hash==="#active='+original.ids[3]+'"&&$("#app")&&!$("#app").hidden');
  pass();
  stage='unrelated window, private context and local file';
  const extra=await A.read('(await chrome.windows.create({url:"about:blank",focused:false})).id');
  await A.read('(async()=>{const [tab]=await chrome.tabs.query({windowId:'+extra+'});await chrome.tabs.update(tab.id,{url:"https://other.example.invalid/outside"});return true;})()');
  const {browserContextId}=await browser.call('Target.createBrowserContext');
  const anonymous=await browser.call('Target.createTarget',{browserContextId,url:'about:blank'});
  const sid=await wait(()=>browser.sessions.get(anonymous.targetId));
  await browser.call('Page.navigate',{url:'https://confidential.example.invalid/archive'},sid);
  const localFile=join(profile,'mock-document.html');
  await writeFile(localFile,'<!doctype html><title>Synthetic local document</title>');
  // Open the file as the user, without granting the component file access.
  await A.top();
  const local=await browser.call('Target.createTarget',{url:'about:blank',background:true});
  const localSession=await wait(()=>browser.sessions.get(local.targetId));
  const fileURL=pathToFileURL(localFile).href;
  await browser.call('Page.navigate',{url:fileURL},localSession);
  await A.ready('(await chrome.tabs.query({windowId:'+original.windowId+'})).some(t=>t.url==='+JSON.stringify(fileURL)+')');
  await A.top();
  pass();
  stage='explicit choice and exclusion';
  await A.click('#first');
  await A.ready('!$("#editor").hidden');
  await A.size(1440,900);
  await A.type(title);
  assert.equal(await A.read('all(".row").length'),sources.length);
  assert.equal(await A.read('/file:|confidential|other\\.example|mock-document|hidden/i.test($("#rows").innerText)'),false);
  await A.capture('selection');
  await browser.call('Target.disposeBrowserContext',{browserContextId});
  assert.equal(await A.read('all(".row input[type=radio]").findIndex(e=>e.checked)'),3);
  assert.equal(await A.read('$("#rows").innerText.includes("hidden")'),false);
  assert.equal(await A.read('$("#rows").innerText.includes("HiddenFixtureTitle")'),false);
  await A.click('.row input[type=checkbox]',7);
  assert.deepEqual(await A.read(storage),[]);
  assert.equal(await A.read('$("#all").indeterminate'),true);
  await A.click('#all');
  assert.equal(await A.read('$("#all").checked'),true);
  await A.click('#all');
  assert.equal(await A.read('$("#save").disabled'),true);
  await A.click('#all');
  await A.click('.row input[type=checkbox]',7);
  await A.click('.row input[type=radio]',3);
  assert.equal(await A.read('all(".row input[type=radio]")[3].checked'),true);
  await A.click('#save');
  await A.ready('$("#editor").hidden && !$("#sheet").hidden');
  const item=await A.read(load);
  assert.deepEqual(await A.read(storage),[{id:item.id,name:title}]);
  assert.match(item.id,/^[a-f\d-]{36}$/);
  assert.deepEqual(item.tabs.map(t=>t.url),expected);
  assert.equal(item.active,3);
  assert.equal(item.tabs[2].pair,true);
  assert.deepEqual(item.groups,[{title:'Городская среда',color:'purple',collapsed:false},
    {title:'Фонды музея',color:'green',collapsed:true}]);
  assert.doesNotMatch(JSON.stringify(item),/hidden|unused|utm_|tabId|splitViewId|windowId|favicon|session|signature|token/i);
  assert.equal(await A.read('$("#notes").getAttribute("href")'),'notebook.html#project='+item.id+'&name='+encodeURIComponent(title));
  await A.capture('project');
  await A.size(680,760,true);
  await A.capture('project-dark');
  await A.size(320,680,false);
  await A.capture('compact');
  await A.size(1280,720,true,true);
  await A.capture('contrast');
  pass();
  stage='restart and restore in a new window';
  await browser.close();browser=null;
  await launch();
  A=await page();await A.size(1340,800,true);
  assert.deepEqual(await A.read(load),item);
  const source=await A.read('(await chrome.tabs.getCurrent()).windowId');
  const beforeWindows=await A.read('(await chrome.windows.getAll({windowTypes:["normal"]})).map(w=>w.id)');
  const baseline=await A.read('(await chrome.tabs.query({windowId:'+source+'})).map(t=>t.id)');
  await A.capture('reopened');
  await A.click('#open');
  await A.ready('!$("#app").hasAttribute("aria-busy")');
  const newWindow=await wait(()=>A.read('(await chrome.windows.getAll({windowTypes:["normal"]})).find(w=>!'+JSON.stringify(beforeWindows)+'.includes(w.id))'));
  // A restored split can initially expose a debugger target without a live
  // renderer. Resume it again when the second visible pane starts loading.
  const resumed=new Set();
  await wait(async()=>{
    const pending=await A.read('(await chrome.tabs.query({windowId:'+newWindow.id+'})).filter(t=>t.pendingUrl).length');
    if(!pending)return true;
    for (const sid of browser.sessions.values()) {
      if(resumed.has(sid))continue;
      resumed.add(sid);
      void browser.call('Runtime.runIfWaitingForDebugger',{},sid)
        .catch(()=>{}).finally(()=>resumed.delete(sid));
    }
    await delay(240);
    return false;
  }).catch(()=>{throw Error('timeout waiting for attached split renderers')});
  const restored=await A.read('(await chrome.tabs.query({windowId:'+newWindow.id+'})).map(t=>({url:t.url,pin:t.pinned,active:t.active,group:t.groupId,pair:t.splitViewId}))');
  log.recovery={previous:beforeWindows.length,tabs:restored.length,matched:restored.map(t=>expected.indexOf(t.url))};
  assert.deepEqual(restored.map(t=>t.url),expected);
  assert.deepEqual(restored.map(t=>t.pin),item.tabs.map(t=>t.pin));
  assert.equal(restored.findIndex(t=>t.active),3);
  assert(restored[2].pair>=0&&restored[2].pair===restored[3].pair);
  const groups=await A.read('await chrome.tabGroups.query({windowId:'+newWindow.id+'})');
  assert.equal(groups.length,2);
  for(const [j,g] of item.groups.entries()){
    const actual=groups.find(g=>g.id===restored[item.tabs.findIndex(t=>t.group===j)].group);
    assert.deepEqual({title:actual.title,color:actual.color,collapsed:actual.collapsed},g);
    assert.deepEqual(restored.map(t=>t.group===actual.id),item.tabs.map(t=>t.group===j));
  }
  assert.deepEqual(await A.read('(await chrome.tabs.query({windowId:'+source+'})).map(t=>t.id)'),baseline);
  assert.equal(await A.read('$("#notice").hidden'),true);
  pass();
  stage='export sanitized plaintext';
  await A.top();
  await A.click('#more');await A.click('#export');
  const file=await wait(()=>readFile(join(downloads,'HrenOvium-links.txt'),'utf8').catch(()=>false));
  assert.deepEqual(file.trim().split(/\r?\n/),expected);
  pass();
  stage='rename, remove selected tab and split fallback';
  await A.click('#edit');await A.type(changed);
  await A.click('.row input[type=checkbox]',2);
  await A.click('#save');await A.ready('$("#editor").hidden');
  const smaller=await A.read(load);
  assert.equal(smaller.name,changed);
  assert.equal(smaller.id,item.id);
  assert.equal(smaller.active,2);
  assert.equal(smaller.tabs.length,6);
  assert(smaller.tabs.every(t=>!t.pair));
  pass();
  stage='two editors preserve competing work';
  B=await page(base,true);
  await B.size(1280,800);
  await B.click('#edit');await B.type('Вторая версия');
  await A.click('#edit');await A.type('Первая версия');
  await A.click('#save');await A.ready('$("#editor").hidden');
  await B.ready('$("#save").textContent==="Сохранить копию"');
  assert.equal(await B.read('$("#name").value'),'Вторая версия');
  await B.click('#save');await B.ready('$("#editor").hidden');
  const entries=await A.read(storage);
  assert.deepEqual(entries.map(p=>p.name),['Вторая версия','Первая версия']);
  assert.equal(entries[1].id,item.id);
  assert.notEqual(entries[0].id,item.id);
  pass();
  stage='delete only after confirmation';
  await B.ready('!$("#app").hasAttribute("aria-busy")');
  await B.click('#more');await B.click('#remove');await B.ready('$("#confirm").open');
  await B.click('#keep');
  await B.ready('!$("#confirm").open&&!$("#app").hasAttribute("aria-busy")');
  assert.deepEqual(await B.read(storage),entries);
  await B.click('#more');await B.click('#remove');await B.ready('$("#confirm").open');
  await B.click('#accept');
  await B.ready('!$("#confirm").open&&!$("#app").hasAttribute("aria-busy")');
  assert.deepEqual(await B.read(storage),entries.slice(1));
  assert.equal(await B.read('Boolean((await chrome.storage.local.get("project:'+entries[0].id+'"))["project:'+entries[0].id+'"])'),false);
  pass();
  stage='append and quota protection';
  await B.top();
  const added=await B.read('(await chrome.tabs.create({active:false,url:"about:blank",windowId:(await chrome.tabs.getCurrent()).windowId})).id');
  const publicLink='https://archives.example.invalid/books/'+Array(220).fill('page').join('/');
  await B.read('(async()=>{await chrome.tabs.update('+added+',{url:'+JSON.stringify(publicLink)+'});return true;})()');
  await B.ready('(await chrome.tabs.get('+added+')).url.startsWith("https://archives.")&&!(await chrome.tabs.get('+added+')).pendingUrl');
  stage='append selected extra tab';
  await B.click('#edit'); await B.click('#append');
  await B.ready('all(".row").length===7');
  assert.equal((await B.read(load)).tabs.length,6);
  pass();
  stage='quota protection';
  await B.read('(async()=>{const s=chrome.storage.local;const used=await s.getBytesInUse(null);await s.set({fixturePadding:"p".repeat(s.QUOTA_BYTES-used-180)});return true;})()');
  await B.click('#save');
  await B.ready('!$("#notice").hidden&&$("#notice").textContent.includes("места")');
  assert.equal((await B.read(load)).tabs.length,6);
  assert.equal(await B.read('$("#editor").hidden'),false);
  await B.read('(async()=>{await chrome.storage.local.remove("fixturePadding");return true;})()');
  await B.click('#save');await B.ready('$("#editor").hidden');
  const extended=await B.read(load);
  assert.equal(extended.tabs.at(-1).url,publicLink);
  await B.size(320,640,true);
  await B.read('(document.querySelector(".row:last-child").scrollIntoView({block:"start"}),true)');
  await B.capture('long-link');
  pass();
  stage='keyboard discard confirmation';
  await B.read('($("#scroll").scrollTop=0,true)');
  await B.click('#edit');await B.type('Только черновик');
  await B.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await B.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await B.ready('$("#confirm").open');
  await B.click('#accept');await B.ready('$("#editor").hidden');
  assert.deepEqual(await B.read(load),extended);
  pass();
  stage='reject damaged data';
  const count=await B.read('(await chrome.windows.getAll()).length');
  await B.read('(async()=>{const item=await '+load+';item.tabs[0].url="https://hidden.example.invalid/invite/HiddenToken";await chrome.storage.local.set({["project:"+item.id]:item});return true;})()');
  await B.ready('!$("#notice").hidden&&$("#notice").classList.contains("error")');
  await B.click('#open');
  await B.ready('!$("#app").hasAttribute("aria-busy")');
  assert.equal(await B.read('(await chrome.windows.getAll()).length'),count);
  await B.read('(async()=>{const p='+JSON.stringify(extended)+';await chrome.storage.local.set({["project:"+p.id]:p});return true;})()');
  pass();
  stage='no external traffic or unhandled errors';
  assert.equal(log.unexpected,0);
  assert.equal(log.exceptions,0);
  pass();

} catch(error) {
  log.failure={stage,message:error.name,line:error.stack?.match(/verify-projects\.mjs:(\d+)/)?.[1]};
  console.error('FAIL',stage,error.name, log.failure.line);
  if(/^(CDP |Target not attached|timeout)/.test(error.message))console.error(error.message.slice(0,125));
  process.exitCode=1;
} finally {
  if(browser) await browser.close();
  await writeFile(join(output,'projects-report.json'),JSON.stringify(log,null,2)+'\n');
  await rm(profile,{recursive:true,force:true,maxRetries:12,retryDelay:200});
}
