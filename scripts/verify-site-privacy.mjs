// Fresh, regular profile. All network peers and fake devices are local.
// The optional proxy refuses CONNECT. No camera, microphone or OS location.
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {desktopFixture,respond,component,evaluate,waitFor,delay} from './desktop-fixture.mjs';

const [exe,out]=process.argv.slice(2);
const staging=process.argv.includes('--test-extension');
const records=[],calls=[];
function check(label,value,expected=true) {
  records.push({label,value,expected});
  assert.deepEqual(value,expected,label);
  console.log('PASS',label);
}
const alpha='https://article.sandbox.test/';
const other='https://files.sandbox.test/';
const addr='https://assets.test/';
const otherPort='https://article.sandbox.test:8843/';
const probe=createServer((req,res)=>{res.writeHead(503).end()});
probe.on('connect',(req,socket)=>{
  // No network access or forwarding. Record only our known test destination.
  if(req.url==='article.sandbox.test:443')calls.push('article');
  else if(req.url==='files.sandbox.test:443')calls.push('other');
  socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
});
await new Promise(r=>probe.listen(0,'127.0.0.1',r));
const relay=probe.address().port;
function serve(req,res){
  const u=new URL(req.url,'https://'+req.headers.host);
  if(u.pathname==='/trial-sw.js')return respond(res,"self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));",'application/javascript');
  if(u.pathname==='/asset' || u.pathname==='/ad')return respond(res,'ok','text/plain',200,{'Access-Control-Allow-Origin':'*','Cache-Control':'no-store'});
  return respond(res,'<!doctype html><meta charset="utf-8"><title>Контрольная страница</title><p>Проверка разрешений</p>');
}
try{
await desktopFixture(exe,out,serve,async({open,shot,browser})=>{
  const main=await open(alpha);
  const second=await open(other);
  for(const tab of [main,second])await waitFor(()=>evaluate(tab,'document.readyState==="complete"&&!!document.querySelector("p")'),'document');
  const app=await open(component+'privacy.html');
  const errors=[];
  app.on('Runtime.exceptionThrown',v=>{const x=v.exceptionDetails?.exception?.description||'exception';errors.push(x.slice(0,128));console.log('Error: '+x.slice(0,152))});
  app.on('Log.entryAdded',v=>console.log('Log '+v.entry.text.slice(0,140)));
  await app.send('Log.enable');
  await app.send('Runtime.enable');
  const run=q=>evaluate(app,q);
  const wait=(q,title,ms=12000)=>waitFor(()=>run(q),title,ms);
  const clickAt=async(page,expr)=>{
    const point=await evaluate(page,'(()=>{const e='+expr+';if(!e||e.disabled||!e.offsetWidth)throw Error("control not ready");e.scrollIntoView({block:"center",behavior:"instant"});const b=e.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()');
    for(const type of ['mousePressed','mouseReleased'])
      await page.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
  };
  const click=sel=>clickAt(app,'document.querySelector('+JSON.stringify(sel)+')');
  const value=async(id,x,kind='change')=>run('(()=>{let field=document.getElementById('+JSON.stringify(id)+');field.value='+JSON.stringify(x)+';field.dispatchEvent(new Event('+JSON.stringify(kind)+',{bubbles:true}))})()');
  async function pick(host){
    const id=await wait('[...document.getElementById("website").options].find(o=>o.textContent.startsWith('+JSON.stringify(host)+'))?.value','ordinary tab');
    await value('website',id);await delay(320);
  }
  async function page(name){
    await click('nav [href="#'+name+'"]');
    await wait('document.querySelector("nav [aria-current]").hash==="#'+name+'"&&!document.getElementById("'+name+'").hidden','section');
    await delay(410);
  }
  async function snap(name,w=1190,h=890,theme='light'){
    const [iw,,rw]=await shot(app,name,w,h,theme);
    check(name+' width',rw<=iw+1);
    check(name+' controls',await run('[...document.querySelectorAll("button,nav a,select")].filter(n=>n.offsetWidth&&n.tagName!=="SELECT"&&n.scrollWidth>n.clientWidth+3).map(n=>n.id||n.tagName)'),[]);
  }
  async function ask(id,cancel=false){
    await click('#'+id);
    await wait('document.querySelector("dialog").open','confirmation');
    check(id+' owner named',await run('document.querySelector("#question").textContent.includes("sandbox.test")'));
    await click(cancel?'#cancel':'#confirm');
    await wait('!document.querySelector("dialog").open','dialog dismissed');await delay(360);
  }
  const msg='document.querySelector("#state").textContent';
  try {
    await delay(1100);
    console.log("App state",await run('JSON.stringify([location.protocol,location.pathname,document.title,document.body?.innerText.slice(0,115),chrome.runtime?.id,document.getElementById("website")?.options.length])'));
    await wait('document.querySelectorAll("#website option").length>=2','host selector');
    await pick('https://article.');
    await wait('document.querySelectorAll("#devices-list button").length===3','devices');
    await snap('access');
    await snap('access-compact',390,835,'dark');
    await snap('access-night',1130,878,'dark');
    if(staging){
      check('no persistent fallback on older hosts',await run('[...document.querySelectorAll("#devices-list button")].every(e=>e.disabled)'));
    }else{
      for(const [id,permission] of [['camera','camera'],['microphone','microphone'],['location','geolocation']]){
        const state=tab=>evaluate(tab,'navigator.permissions.query({name:'+JSON.stringify(permission)+'}).then(s=>s.state)');
        check('initial '+id,await state(main),'prompt');
        await wait('document.querySelector("#grant-'+id+'")?.disabled===false',id+' control');
        await ask('grant-'+id,true);
        check('decline '+id,await state(main),'prompt');
        await ask('grant-'+id);
        await waitFor(async()=>await state(main)==='granted','temporary '+id);
        check('only named origin '+id,await state(second),'prompt');
        check('other port '+id,await run('chrome.contentSettings.'+id+'.get({primaryUrl:'+JSON.stringify(otherPort)+'}).then(d=>d.setting==="ask"&&!d.hrOneTime)'));
        await click('#grant-'+id);
        await waitFor(async()=>await state(main)==='prompt','revoke '+id);
        check('revoke '+id,true);
      }
    }

    // Only the active report listens to the selected tab. No query strings,
    // paths, or request bodies may reach the rendered data or local storage.
    await page('connections');
    await click('#listen');
    await wait('document.getElementById("listen").textContent==="Остановить"','webRequest listener');
    const fetchSite=async(tab,host,trace)=>evaluate(tab,'fetch('+JSON.stringify(host+'asset?secret='+trace)+',{cache:"no-store"}).then(r=>r.ok,()=>false)');
    check('ordinary cross origin',await fetchSite(main,addr,'private-marker'));
    check('other tab',await fetchSite(second,'https://different.test/','second'));
    await fetchSite(main,alpha,'hidden');
    await wait('document.getElementById("domains").innerText.includes("assets.test")','cross-host count');
    await delay(350);
    check('only host, not URL',await run('!/different\\.test|sandbox\\.test|private-marker|asset\\?/.test(document.getElementById("domains").innerText)'));
    await click('#listen');await delay(200);
    await fetchSite(main,'https://past.test/','end');
    await delay(500);
    check('stop logging',await run('!document.getElementById("domains").innerText.includes("past.test")'));
    await wait('chrome.declarativeNetRequest.getDynamicRules().then(data=>data.some(r=>r.id===1))','default ad rules');
    const blocked=await evaluate(main,'fetch("https://doubleclick.net/ad",{cache:"no-store"}).then(()=>false,()=>true)');
    check('real rule blocked',blocked);
    await delay(370);
    await click('#inspect');
    await wait('!document.getElementById("numbers").hidden','matched rules');
    check('blocking report',await run('Number(document.getElementById("blocked").textContent)>0'));
    await snap('connections');
    await snap('connections-small',390,823,'dark');
    await click('#forget');check('clear observation',await run('!document.getElementById("domains").innerText'));
    check('no persistent log',await run('chrome.storage.local.get(null).then(x=>!/(private-marker|different\\.test|assets\\.test)/.test(JSON.stringify(x)))'));
    await page('proxy');
    await wait('!document.getElementById("save-route").disabled','proxy controlled from extension');
    for(const host of ['u:p@127.0.0.1','host.mock/abc','bad.invalid;DIRECT','bad\\value','http://name.test']){
      await value('address',host);await value('port',String(relay));
      await click('#save-route');await wait(msg+'.includes("IPv4")','reject address');
      check('reject proxy input '+host,await run('!document.querySelector("dialog").open'));
    }
    await value('address','127.0.0.1');await value('port','65536');
    await click('#save-route');await wait(msg+'.includes("IPv4")','reject port');
    await value('port',String(relay));
    await ask('save-route',true);
    check('no silent proxy',await run('chrome.proxy.settings.get({incognito:false}).then(r=>r.levelOfControl==="controllable_by_this_extension")'));
    await ask('save-route');
    await wait(msg+'.includes("Прокси настроен")','route applied');
    check('mandatory PAC',await run('chrome.proxy.settings.get({incognito:false}).then(r=>r.value.pacScript?.mandatory===true)'));
    await snap('routes',1110,829,'dark');
    await snap('routes-small',390,828);
    const relayCheck=await open(alpha+'probe');
    await waitFor(()=>calls.includes('article'),'local proxy CONNECT');
    check('no direct fallback',await waitFor(()=>evaluate(relayCheck,'document.readyState==="complete" && location.href.includes("chrome-error:") || !!document.querySelector("#main-frame-error")'),'denied by local relay'));
    const direct=await open(other+'probe');
    await waitFor(()=>evaluate(direct,'document.title==="Контрольная страница"'),'unrelated direct origin');
    check('no sibling route',!calls.includes('other'));
    await app.send('Page.bringToFront');
    await click('#routes button');
    await wait('document.querySelector("dialog").open','route deletion');
    await click('#confirm');
    await wait(msg+'.includes("Маршрут удалён")','restored proxy');
    const restored=await open(alpha+'direct');
    await waitFor(()=>evaluate(restored,'document.title==="Контрольная страница"'),'restored direct origin');
    check('default proxy restored',await run('chrome.proxy.settings.get({incognito:false}).then(r=>r.levelOfControl==="controllable_by_this_extension"&&r.value.mode==="direct")'));
    for(const t of [relayCheck,direct,restored])await browser.send('Target.closeTarget',{targetId:t.id});
    await app.send('Page.bringToFront');

    await page('storage');
    const readCookie=()=>run('chrome.contentSettings.cookies.get({primaryUrl:'+JSON.stringify(alpha)+'}).then(d=>d.setting)');
    const alternateCookie=()=>run('chrome.contentSettings.cookies.get({primaryUrl:'+JSON.stringify(otherPort)+'}).then(d=>d.setting)');
    const initial=await readCookie(),untouched=await alternateCookie();
    await value('cookie-mode','block');
    await ask('set-cookie',true);
    check('cookie permission unchanged',await readCookie(),initial);
    for(const mode of ['block','session_only','allow']){
      await value('cookie-mode',mode);
      await ask('set-cookie');
      check('cookie '+mode,await readCookie(),mode);
      check('cookie option limited to one port '+mode,await alternateCookie(),untouched);
    }
    const add=async(tab,value)=>evaluate(tab,'localStorage.setItem("keep",'+JSON.stringify(value)+');document.cookie="state=preserved; path=/; secure";true');
    await add(main,'erase');
    await add(second,'sibling');
    const setStores=tab=>evaluate(tab,`(async()=>{
      await new Promise((resolve,reject)=>{
        const request=indexedDB.open('hr-trial',1);
        request.onupgradeneeded=()=>request.result.createObjectStore('records').put('ok','record');
        request.onsuccess=()=>{request.result.close();resolve()};
        request.onerror=()=>reject(request.error);
      });
      const cache=await caches.open('hr-trial');
      await cache.put('/trial-key',new Response('cached'));
      const registration=await navigator.serviceWorker.register('/trial-sw.js',{scope:'/trial-only/'});
      return registration.scope.endsWith('/trial-only/');
    })()`);
    const stores=tab=>evaluate(tab,`(async()=>[
      (await indexedDB.databases()).some(db=>db.name==='hr-trial'),
      !!await caches.match('/trial-key'),
      (await navigator.serviceWorker.getRegistrations()).some(r=>r.scope.endsWith('/trial-only/'))
    ])()`);
    check('registered test worker',await setStores(main));
    check('independent test worker',await setStores(second));
    check('saved database cache and service worker',await stores(main),[true,true,true]);
    const twin=await open(alpha+'two');
    await waitFor(()=>evaluate(twin,'localStorage.keep==="erase"'),'second tab');
    await app.send('Page.bringToFront');
    const resources=[['camera','camera'],['microphone','microphone'],['location','geolocation']];
    const permissions=async tab=>evaluate(tab,'Promise.all('+JSON.stringify(resources.map(r=>r[1]))+'.map(name=>navigator.permissions.query({name}).then(r=>r.state)))');
    if(!staging){
      await page('devices');await pick('https://article.');
      for(const [id] of resources){
        await wait('document.querySelector("#grant-'+id+'")?.disabled===false',id+' control');
        await ask('grant-'+id);
        check('temporary provider '+id,await run('chrome.contentSettings.'+id+'.get({primaryUrl:'+JSON.stringify(alpha)+'}).then(d=>d.hrOneTime===true&&d.setting==="allow")'));
      }
      check('other tab of same origin',await permissions(twin),['granted','granted','granted']);
      await page('storage');
    }
    await value('clear-mode','storage');
    await ask('set-clear',true);
    check('no premature rule',await run('chrome.storage.local.get("hrAutoClean").then(v=>!v.hrAutoClean?.length)'));
    await ask('set-clear');
    await wait('document.querySelector("#clean-rules button")!==null','stored rule');
    await snap('storage');
    await snap('storage-small',390,835,'dark');
    await browser.send('Target.closeTarget',{targetId:main.id});await delay(1450);
    if(!staging)check('grant lives with second tab',await permissions(twin),['granted','granted','granted']);
    check('database cache and service worker with other tab',await stores(twin),[true,true,true]);
    check('keep second tab',await evaluate(twin,'localStorage.keep'),'erase');
    await browser.send('Target.closeTarget',{targetId:twin.id});
    await wait('chrome.storage.session.get("hrLastClean").then(d=>d.hrLastClean?.[0]?.okay===true)','cleanup receipt');
    // Make a second visit shorter than the cleanup debounce. A storage
    // write in a short-lived document still belongs to the selected site.
    const short=await open(alpha+'brief');
    await waitFor(()=>evaluate(short,'document.readyState==="complete"&&!!document.querySelector("p")'),'short visit');
    check('write during short visit',await evaluate(short,'(localStorage.short="temporary")'),'temporary');
    await browser.send('Target.closeTarget',{targetId:short.id});
    await delay(1750);
    const moved=await open(alpha+'leaving');
    await waitFor(()=>evaluate(moved,'document.readyState==="complete"&&!!document.querySelector("p")'),'ready to leave');
    check('short tab storage erased',await evaluate(moved,'localStorage.getItem("short")'),null);
    check('write before navigation',await evaluate(moved,'(localStorage.navigated="temporary")'),'temporary');
    const beforeMove=await run('chrome.storage.session.get("hrLastClean").then(d=>d.hrLastClean[0].time)');
    await moved.send('Page.navigate',{url:addr+'away'});
    await waitFor(()=>evaluate(moved,'document.readyState==="complete"&&location.hostname==="assets.test"'),'left origin');
    await wait('chrome.storage.session.get("hrLastClean").then(d=>d.hrLastClean?.[0]?.time>'+beforeMove+'&&d.hrLastClean[0].okay)','navigation receipt');
    await browser.send('Target.closeTarget',{targetId:moved.id});
    const reopened=await open(alpha+'again');
    await waitFor(()=>evaluate(reopened,'document.readyState==="complete"&&!!document.querySelector("p")'),'clean tab');
    if(!staging)check('last tab revokes temporary permissions',await permissions(reopened),['prompt','prompt','prompt']);
    check('left the origin without closing',await evaluate(reopened,'localStorage.getItem("navigated")'),null);
    check('target database cache and worker erased',await stores(reopened),[false,false,false]);
    check('unrelated database cache and worker retained',await stores(second),[true,true,true]);
    check('storage erased',await evaluate(reopened,'localStorage.getItem("keep")'),null);
    check('cookie kept in storage-only mode',await evaluate(reopened,'document.cookie.includes("state=preserved")'));
    check('unrelated origin retained',await evaluate(second,'localStorage.keep'),'sibling');
    await app.send('Page.bringToFront');
    await click('#refresh');await delay(350);await pick('https://article.');
    if(!staging){
      check('cookie scope',await run('document.getElementById("site-info").innerText.includes("sandbox.test")'));
      await value('clear-mode','site');
      await ask('set-clear');
      const prev=await run('chrome.storage.session.get("hrLastClean").then(d=>d.hrLastClean[0].time)');
      await browser.send('Target.closeTarget',{targetId:reopened.id});
      await delay(1420);
      check('retain until sibling closes',await evaluate(second,'document.cookie.includes("state=preserved")'));
      await browser.send('Target.closeTarget',{targetId:second.id});
      await wait('chrome.storage.session.get("hrLastClean").then(d=>d.hrLastClean?.[0]?.time>'+prev+'&&d.hrLastClean[0].okay)','domain receipt');
      const sibling=await open(other);
      await waitFor(()=>evaluate(sibling,'document.readyState==="complete"&&!!document.querySelector("p")'),'domain fresh');
      check('delete related cookie',await evaluate(sibling,'document.cookie'),'');
      check('no unrelated storage erased',await evaluate(sibling,'localStorage.keep'),'sibling');
      await app.send('Page.bringToFront');
    }
    await click('#clean-rules button');
    await wait('chrome.storage.local.get("hrAutoClean").then(v=>v.hrAutoClean?.length===0)','remove cleanup rule');
    check('no unhandled errors',errors,[]);
  }finally{
    await writeFile(join(out,'privacy.json'),JSON.stringify(records,null,2));
    await writeFile(join(out,'diagnostic.json'),JSON.stringify(await run('({status:document.querySelector("#state")?.textContent,cookie:document.querySelector("#cookie-info")?.textContent,proxy:document.querySelector("#route-info")?.innerText})').catch(()=>({}))));
  }
},['--use-fake-device-for-media-stream'],false,true);
}finally{probe.closeAllConnections();probe.close()}
