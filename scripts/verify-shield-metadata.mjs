// A player can become seekable while the shield is already open.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {desktopFixture,component,video,respond,evaluate,waitFor,delay} from './desktop-fixture.mjs';

const [exe,out]=process.argv.slice(2);
const before=process.argv.includes('--before');
const fixture=await readFile('docs/audit-r11/english-fixture.webm');
const article='<!doctype html><meta charset="utf-8"><title>Подготовка видео</title><video muted controls preload="none"></video>';
await desktopFixture(exe,out,(req,res)=>{
 if(req.url==='/film.webm')return video(req,res,fixture);
 respond(res,article);
},async({open,browser})=>{
 const popup=await open(component+'popup.html?host=trial.test&origin=https%3A%2F%2Ftrial.test');
 const ui=expr=>evaluate(popup,expr);
 await waitFor(()=>ui("document.querySelector('#site-ads')?.checked"),'shield');
 const page=await open('https://trial.test/watch');
 const player=expr=>evaluate(page,'(()=>{const v=document.querySelector("video");'+expr+'})()');
 await waitFor(()=>player('return !!v && v.readyState===0'),'no metadata yet');
 await browser.send('Target.activateTarget',{targetId:page.id});
 const {id:tabId,windowId}=await ui('chrome.tabs.query({url:"https://trial.test/*"}).then(t=>t[0])');
 const target={host:'trial.test',tabId,tabUrl:'https://trial.test/watch',windowId,privateWindow:false};
 await ui('setupProtection('+JSON.stringify(target)+')');
 const visible=()=>ui('!document.getElementById("manual-ranges").hidden');
 await ui('document.getElementById("site-protection").click()');
 await waitFor(()=>ui('!document.getElementById("protection-pane").hidden'),'panel');
 await delay(400);
 assert(!await visible());
 await player('v.src="/film.webm";v.preload="auto";v.load()');
 await waitFor(()=>player('return v.readyState>=2'),'new metadata');
 const start=Date.now();
 const found=!!await waitFor(visible,'controls for late player',5400).catch(()=>false);
 const ms=found?Date.now()-start:null;
 if(!found){
   await ui('document.getElementById("protection-back").click();document.getElementById("site-protection").click()');
   await waitFor(visible,'controls when panel reopened');
 }
 await ui('document.getElementById("protection-back").click()');
 await delay(320);
 assert(await ui('document.getElementById("protection-pane").hidden'));
 const report={before,found,ms,reopened:!found};
 await writeFile(join(out,'late.json'),JSON.stringify(report,null,2)+'\n');
 console.log('Late metadata',JSON.stringify(report));
 assert.equal(found,!before);
});
