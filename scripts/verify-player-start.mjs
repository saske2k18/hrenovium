// Deliberately swallow one loader message in an isolated, local document.
// The ad guard must attach before the worker replies and controls must recover.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {desktopFixture,component,video,respond,evaluate,waitFor,delay} from './desktop-fixture.mjs';
const [exe,out]=process.argv.slice(2);
const before=process.argv.includes('--before');
const fixture=await readFile('docs/audit-r11/english-fixture.webm');
const report=[];
await desktopFixture(exe,out,(req,res)=>{
  if(req.url==='/clip.webm')return video(req,res,fixture);
  respond(res,'<!doctype html><meta charset="utf-8"><title>Контрольная страница</title><p>До появления плеера</p>');
},async({open})=>{
  const panel=await open(component+'options.html');
  const ext=expr=>evaluate(panel,expr);
  await waitFor(()=>ext("!!document.querySelector('#blockAds')?.checked"),'control');
  await ext('chrome.storage.local.set({blockAds:true,skipSponsors:true})');
  const page=await open('https://vkvideo.ru/video-100_10');
  const read=expr=>evaluate(page,expr);
  for(let n=0;n<3;n++){
    if(n)await page.send('Page.navigate',{url:'https://vkvideo.ru/video-100_'+(10+n)});
    await waitFor(()=>read('location.pathname==="/video-100_'+(10+n)+'" && document.readyState==="complete"'),'text loaded');
    const invoke=async fn=>ext('chrome.tabs.query({url:"https://vkvideo.ru/*"}).then(t=>chrome.scripting.executeScript({target:{tabId:t[0].id},func:'+fn+'})).then(x=>x[0].result)');
    await waitFor(()=>invoke('()=>!!globalThis.hrenoviumObservePlayerRoot'),'guard');
    await delay(350);
    const cold=await invoke('()=>!globalThis.hrenoviumMediaReady');
    if(n!==1)assert(await invoke('()=>{const send=chrome.runtime.sendMessage.bind(chrome.runtime);globalThis.count=0;'+
        'chrome.runtime.sendMessage=(m,...rest)=>{if(m?.type==="loadMediaControls" && ++globalThis.count<='+(n===0?1:2)+')return new Promise(()=>{});return send(m,...rest)};return true}'));
    await read('(()=>{const el=document.createElement("vk-video-player");const host=document.createElement("div");host.className="shadow-root-container";'+
      'const root=host.attachShadow({mode:"open"});root.innerHTML=\'<div data-player><div class="ad-slot">Реклама</div><video style="width:420px;height:300px" controls muted src="/clip.webm"></video></div>\';'+
      'window.ad=root.querySelector(".ad-slot");window.movie=root.querySelector("video");el.append(host);document.body.append(el);return true;})()');
    const point=await read('(()=>{const r=movie.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
    await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
    await waitFor(()=>read('movie.readyState>=2'),'playable');
    const early=await read('!ad.offsetWidth');
    await read('(()=>{const tr=movie.addTextTrack("chapters");tr.mode="hidden";tr.addCue(new VTTCue(1,6,"Реклама"));movie.currentTime=1.2;return movie.play()})()');
    await delay(320);
    const skipped=await read('movie.pause();movie.currentTime>=5.96');
    const control=await waitFor(()=>read('!!document.querySelector("[data-hrenovium-media-download]:not([hidden])")'),'controls',3600).catch(()=>false);
    // A cold worker can legitimately take longer than the first watchdog
    // interval. Count the resulting controllers independently of messages.
    const count=await invoke('()=>globalThis.count||0');
    await delay(480);
    const panels=await read('document.querySelectorAll("[data-hrenovium-media-download]").length');
    const hovered=await read('!!document.querySelector("[data-hrenovium-media-download][data-pointer-near]")');
    const stopped=await invoke('()=>globalThis.count||0')===count;
    report.push({round:n,cold,early,skipped,control,count,panels,hovered,stopped});
    console.log(JSON.stringify(report.at(-1)));
  }
});
await writeFile(join(out,'shadow-start.json'),JSON.stringify(report,null,2)+'\n');
if(!before)assert(report.every(r=>r.cold && (r.round===1 || r.early) && r.skipped && r.control &&
  r.stopped && r.hovered && r.panels===1 && r.count>=[2,0,3][r.round] && r.count<=4),
  'lost worker message, duplicate UI, runaway retries, or missing early protection');
