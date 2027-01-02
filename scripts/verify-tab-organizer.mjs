import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {desktopFixture,respond,component,evaluate,waitFor,delay} from './desktop-fixture.mjs';

const [exe,out]=process.argv.slice(2);
const hits=[],report={};
const origin='https://atlas.test';
await desktopFixture(exe,out,(req,res)=>{
 if(req.headers.host==='atlas.test'&&!req.url.includes('icon'))hits.push(req.url);
 const title=({'/one':'Статья о навигации','/two':'Учебное пособие','/three':'Исследование','/four':'Последняя глава',
   '/copy':'Семинар','/later':'Примеры типографики','/unsafe?token=sample':'Служебная страница','/notes':'Форма для заметок',
   '/guard':'Обработчик выхода'})[req.url]||'Исходный материал';
 respond(res,'<!doctype html><meta charset="utf-8"><title>'+title+'</title><h1>'+title+'</h1><input id="message">');
},async({open,shot,browser})=>{
 // The debug socket can open before Chromium creates the initial window.
 // Wait for that window so the first target cannot land in a second one.
 const initial=await waitFor(async()=>{
   const pages=(await browser.send('Target.getTargets')).targetInfos;
   const blank=pages.find(t=>t.type==='page'&&t.url==='about:blank');
   if(!blank)return false;
   return (await browser.send('Browser.getWindowForTarget',{targetId:blank.targetId})).windowId;
 },'initial browser window');
 const windowOf=async p=>(await browser.send('Browser.getWindowForTarget',{targetId:p.id})).windowId;
 const add=async(path,host=origin)=>{
   const p=await open(host+path);
   assert.equal(await windowOf(p),initial,'sample in initial window');
   await waitFor(()=>evaluate(p,'!!document.querySelector("h1")&&document.readyState==="complete"'),'article '+path);
   return p;
 };
 await add('/one');await add('/two','https://journal.test');
 await add('/three');await add('/four');
 const page=await open(component+'tabs.html');
 assert.equal(await windowOf(page),initial,'organizer in initial window');
 const read=s=>evaluate(page,s);
 const click=async selector=>{
   const s=JSON.stringify(selector);
   await waitFor(()=>read('(()=>{const a=document.querySelector('+s+');return a&&!a.disabled&&a.offsetWidth>0})()'),selector);
   await read('document.querySelector('+s+').click()');
   await delay(120);
 };
 const boxes=(name)=>read('Array.from(document.querySelectorAll("#'+name+' .box"),e=>e.innerText)');
 const shotAt=async(name,w,h,t='light')=>{
   const g=await shot(page,name,w,h,t);report[name]=g;
   assert(await read('document.documentElement.scrollWidth<=document.documentElement.clientWidth'),name+' clips');
 };
 const toggle=async name=>click('[data-section="'+name+'"]');
 const change=async(mode)=>read('(()=>{const s=document.querySelector("#group-by");s.value="'+mode+'";s.dispatchEvent(new Event("change"))})()');
 const view=async()=>{await page.send('Page.bringToFront');await delay(400);await click('#refresh')};
 const status=()=>read('document.querySelector("#status").textContent');
 const queue=()=>read('chrome.storage.local.get("deferredPages").then(x=>x.deferredPages||[])');
 const tabs=()=>read('chrome.tabs.query({currentWindow:true}).then(t=>t.filter(x=>x.url.startsWith("https://")).map(x=>[x.url,x.groupId]))');
 const count=async path=>(await tabs()).filter(t=>t[0]===origin+path).length;
 const choose=async path=>{
   const id=await read('chrome.tabs.query({currentWindow:true}).then(t=>t.find(x=>x.url==='+JSON.stringify(origin+path)+')?.id)');
   assert(id);
   await read('(()=>{const e=document.getElementById("choose");e.value="'+id+'";e.dispatchEvent(new Event("change"))})()');
 };
 const confirm=()=>click('dialog[open] #confirm');
 const cancel=()=>click('dialog[open] #cancel');
 await waitFor(async()=>(await boxes('proposed')).length>0,'group suggestions');
 const starts=(await tabs()).map(t=>t[0]);
 assert.deepEqual(starts,[origin+'/one','https://journal.test/two',origin+'/three',origin+'/four'],'four sample tabs in same window');
 report.fixture=starts.length;
 assert.equal(await read('document.querySelector("#subtitle").innerText.split(" ").pop()'),'4','all four visible to organizer');
 await shotAt('groups',934,864);
 assert((await boxes('proposed')).some(x=>x.includes('Учёба и книги')));
 await change('host');await delay(240);const hosts=await boxes('proposed');
 assert.equal(hosts.length,1);assert(hosts[0].includes('atlas.test'));
 await change('theme');await delay(240);
 await click('#apply');
 await waitFor(async()=> (await tabs()).every(([,g])=>g>=0),'groups applied');
 const grouped=await tabs();
 assert.equal(grouped.length,4);assert.equal(new Set(grouped.map(x=>x[1])).size,2);
 report.grouped=grouped.map(([,id])=>id===grouped[0][1]?'topic':'site');
 // Detach DevTools after preparing each fixture. The native guard protects
 // all targets attached to a debugger, even a blank read-only document.
 (await add('/copy')).close();(await add('/copy')).close();await add('/copy#different');
 await view();await toggle('duplicate');
 await waitFor(async()=>(await boxes('copies')).length===1,'exact duplicates');
 await shotAt('copies',790,760,'dark');
 await click('#copies button');await cancel();
 assert.equal(await count('/copy'),2);
 await click('#copies button');await confirm();
 await waitFor(async()=>await count('/copy')===1,'merged').catch(async e=>{console.log('Merge result',await status());throw e});
 assert.equal(await count('/copy#different'),1);
 await click('#undo');
 await waitFor(async()=>await count('/copy')===2,'restored');
 report.duplicates='exact only, cancel, merge, undo';
 const messy=await add('/notes');
 await evaluate(messy,'document.getElementById("message").value="example"');
 await add('/unsafe?token=sample');
 (await add('/later')).close();
 await view();await toggle('snooze');
 await choose('/unsafe?token=sample');
 assert(await read('document.getElementById("delay").disabled'));
 await choose('/one');
 assert(await read('document.getElementById("delay").disabled'));
 await choose('/notes');
 await click('#delay');await confirm();
 await waitFor(async()=>(await status()).includes('правки'),'unsaved text');
 assert.equal(await count('/notes'),1);
 assert.equal((await queue()).length,0);
 report.protected=['group','sensitive URL','form'];
 if(!process.argv.includes('--test-extension')){
   const guard=await add('/guard');
   await evaluate(guard,'document.body.addEventListener("click",()=>window.onbeforeunload=()=>true)');
   await guard.send('Input.dispatchMouseEvent',{type:'mousePressed',x:200,y:90,button:'left',clickCount:1});
   await guard.send('Input.dispatchMouseEvent',{type:'mouseReleased',x:200,y:90,button:'left',clickCount:1});
   assert(await evaluate(guard,'!!window.onbeforeunload && navigator.userActivation.hasBeenActive'));
   guard.close();
   await view();await choose('/guard');await click('#delay');await confirm();
   await waitFor(async()=>(await status()).includes('защищённая'),'native beforeunload guard');
   assert.equal(await count('/guard'),1);assert.equal((await queue()).length,0);
   report.protected.push('beforeunload');
   await read(`chrome.tabs.query({currentWindow:true}).then(t=>chrome.scripting.executeScript({
     target:{tabId:t.find(x=>x.url==='https://atlas.test/guard').id},
     world:'MAIN',func:()=>{window.onbeforeunload=null}
   }))`);
 }
 await choose('/later');
 assert.equal(await status(),'','clear an earlier warning when the selection changes');
 await shotAt('snooze',390,844);
 await read('document.getElementById("when").value="2000-01-01T10:00"');
 await click('#delay');assert((await status()).includes('время'));
 await read('(()=>{const d=new Date(Date.now()+3600000);document.getElementById("when").value=new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,16)})()');
 await click('#delay');await cancel();
 assert.equal(await count('/later'),1);
 await click('#delay');await confirm();
 await waitFor(async()=>await count('/later')===0&& (await queue()).length===1,'temporarily closed').catch(async e=>{console.log('Delay result',await status());throw e});
 const rows=await queue();assert.deepEqual(Object.keys(rows[0]).sort(),['at','id','url']);
 assert.equal(rows[0].url,origin+'/later');
 await waitFor(()=>read('!!document.querySelector("#queue button")'),'saved entry');
 await shotAt('queued',960,786,'dark');
 await click('#queue .tools button:last-child');await cancel();assert.equal((await queue()).length,1);
 await click('#queue .tools button');
 await waitFor(async()=>await count('/later')===1&&(await queue()).length===0,'open now');
 await view();await choose('/later');await click('#delay');await confirm();
 await waitFor(async()=>await count('/later')===0&&(await queue()).length===1,'rescheduled');
 assert(await read('chrome.alarms.get("hrenovium-snoozed-pages").then(x=>x?.scheduledTime>Date.now())'));
 await read('chrome.storage.local.get("deferredPages").then(({deferredPages:q})=>chrome.storage.local.set({deferredPages:q.map(x=>({...x,at:Date.now()-1}))})).then(()=>chrome.alarms.create("hrenovium-snoozed-pages",{when:Date.now()+700}))');
 await waitFor(async()=>await count('/later')===1&&(await queue()).length===0,'alarm',50000);
 assert(await read('chrome.tabs.getCurrent().then(t=>t.active)'),'focus should stay on organizer');
 await waitFor(async()=>hits.filter(p=>p==='/later').length>=3,'actual request');
 await waitFor(()=>read('chrome.alarms.get("hrenovium-snoozed-pages").then(x=>!x)'),'alarm cleared');
 report.snooze='past date, cancel, schedule, open now, alarm, no focus change';
 report.reopened=hits.filter(p=>p==='/later').length;
 await writeFile(join(out,'organizer.json'),JSON.stringify(report,null,2)+'\n');
 console.log('PASS',JSON.stringify(report));
});
