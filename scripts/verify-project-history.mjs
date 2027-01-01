import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {evaluate,waitFor} from './chromium-test-cdp.mjs';
import {desktopFixture,respond,component} from './desktop-fixture.mjs';

const [exe,out]=process.argv.slice(2);
const before=process.argv.includes('--before');
// Only a built-in component may request deferred navigation via windows.create.
const unpacked=process.argv.includes('--test-extension');
const hits=[], report={before,unpacked};
await desktopFixture(exe,out,(req,res)=>{
 if(req.headers.host==='offline.test' && req.url.startsWith('/chapter'))hits.push(req.url);
 respond(res,'<!doctype html><meta charset="utf-8"><title>Справочник</title><article style="max-width:760px;margin:auto">'+('<p>Чтение длинной статьи. Это локальная тестовая страница.</p>'.repeat(250))+'</article>');
},async({open,shot})=>{
 const one=await open('https://offline.test/chapter/1'), two=await open('https://offline.test/chapter/2');
 const ready=async (page,y)=>{
  await waitFor(()=>evaluate(page,'document.readyState==="complete" && !!document.querySelector("article")'),'article');
  await evaluate(page,'scrollTo(0,'+y+')');
  assert.equal(await evaluate(page,'scrollY'),y);
 };
 await ready(one,2600);await ready(two,4200);
 const project=await open(component+'projects.html');
 const run=e=>evaluate(project,e);
 const click=async selector=>{
  const pt=await waitFor(()=>run('(()=>{const e=document.querySelector('+JSON.stringify(selector)+');if(!e||!e.offsetWidth||e.disabled)return;e.scrollIntoView({block:"center"});const b=e.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()'),selector);
  for(const type of ['mouseMoved','mousePressed','mouseReleased'])await project.send('Input.dispatchMouseEvent',{...pt,type,button:'left',clickCount:1});
 };
 const snap=async (tag,w=1150,h=790,color='light')=>{
  const rect=await shot(project,tag,w,h,color);
  report[tag]=rect;
  assert(rect[2]<=rect[0]+1,tag+' horizontal overflow');
 };
 const storage=() => run('(async()=>{const d=await chrome.storage.local.get(null); const item=d["project:"+d.projectIndex?.[0]?.id];return item?{name:item.name,count:item.tabs.length,ys:item.tabs.map(v=>v.y??0),history:d["revisions:"+item.id]?.length||0}:null})()');
 await waitFor(()=>run('document.querySelector("#first")?.offsetWidth>0'),'projects');
 await snap('empty');
 await click('#first');
 await waitFor(()=>run('document.querySelectorAll("#rows input[type=checkbox]").length>=2'),'two tabs');
 if(!before){await click('#remember-scroll');await click('#remember-revisions');}
 await click('#name');
 await run('document.querySelector("#name").select()');
 await project.send('Input.insertText',{text:'Справочник'});
 await snap('editing');
 await click('#save');
 const saved=await waitFor(storage,'saved');
 assert.equal(saved.count,2);report.saved=saved;
 await click('#more');await snap('actions',1120,790,'dark');
 await click('#more');
 if(before){
  assert.deepEqual(saved.ys,[0,0]);assert.equal(saved.history,0);
  assert(!await run('document.querySelector("#revisions")'));
 }else{
  assert.deepEqual(saved.ys,[2600,4200]);
  await click('#edit');await click('#name');await run('document.querySelector("#name").select()');
  await project.send('Input.insertText',{text:'Механика'});await click('#save');
  await waitFor(async()=> (await storage())?.history===1,'first revision');
  await click('#more');await click('#revisions');
  await snap('history');await snap('history-small',406,652,'dark');
  await click('#history-items button[data-restore]');
  await click('#accept');
  await waitFor(async()=> (await storage())?.name==='Справочник','restored');
  report.restoredState=await storage();
  assert.equal(report.restoredState.history,2);
  assert.deepEqual(report.restoredState.ys,[2600,4200]);
  await snap('restored',1024,728);
 }
 hits.length=0;
 await click('#open');
 const opened=()=>run('(async()=>{const current=(await chrome.tabs.getCurrent()).windowId;const tabs=(await chrome.tabs.query({windowType:"normal"})).filter(t=>t.windowId!==current);return tabs.length===2?tabs.map(t=>({id:t.id,active:t.active,loaded:t.status==="complete",url:t.pendingUrl||t.url})):null;})()');
 const pair=await waitFor(async()=>{const a=await opened();return a?.some(t=>t.active&&t.loaded)?a:null},'restored active');
 const active=pair.find(t=>t.active),lazy=pair.find(t=>!t.active);
 if(!unpacked)assert.equal(hits.length,1);
 const check=async(tab)=>{
  const y=before?0:tab.url.endsWith('/1')?2600:4200;
  await waitFor(()=>run('(async()=>{const d=await chrome.scripting.executeScript({target:{tabId:'+tab.id+'},func:()=>document.readyState==="complete"&&!!document.querySelector("article")?scrollY:-1});return d[0]?.result==='+y+'})()'),'scroll '+y);
  return y;
 };
 report.active=await check(active);if(!unpacked)assert.equal(hits.length,1);
 await run('chrome.tabs.update('+lazy.id+',{active:true})'); report.lazy=await check(lazy);
 assert.equal(hits.length,2);
 if(!before){
  await project.send('Page.bringToFront');
  await click('#more');await click('#revisions');await click('#history-clear');await click('#accept');
  await waitFor(async()=>!(await storage()).history,'cleared');
  report.cleared=await storage();
  assert.equal(report.cleared.count,2);
  assert.deepEqual(report.cleared.ys,[2600,4200]);
  const depths=[];
  for(let n=1;n<=7;n++){
    await click('#edit');await click('#name');await run('document.querySelector("#name").select()');
    const label='Справочник '+n;
    await project.send('Input.insertText',{text:label});await click('#save');
    const version=await waitFor(async()=>{const v=await storage();return v?.name===label&&v},'revision '+n);
    depths.push(version.history);
  }
  assert.deepEqual(depths,[1,2,3,4,5,5,5]);report.depths=depths;
  await click('#more');await click('#revisions');
  const labels=await run('Array.from(document.querySelectorAll("#history-items > div > span"),x=>x.firstChild.textContent)');
  assert.deepEqual(labels,[6,5,4,3,2].map(n=>'Справочник '+n));
  report.labels=labels;
  await click('#history-done');
  await click('#edit');await click('#remember-revisions');await click('#save');
  await click('#accept');
  await waitFor(async()=>!(await storage()).history,'turned off');
  report.disabled=await storage();
 }
 await writeFile(join(out,'projects.json'),JSON.stringify(report,null,2)+'\n');
 console.log('PASS',JSON.stringify(report));
});
