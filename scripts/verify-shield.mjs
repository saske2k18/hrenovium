// End-to-end shield checks. All hostnames and requests, including subscriptions,
// resolve to the process-local HTTPS server. The profile is discarded afterwards.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {desktopFixture,component,video,respond,evaluate,waitFor,delay} from './desktop-fixture.mjs';

const [exe,out]=process.argv.slice(2);
const before=process.argv.includes('--before');
const fixture=await readFile('docs/audit-r11/english-fixture.webm');
const article='<!doctype html><meta charset="utf-8"><title>Контрольная страница</title>'+
  '<style>body{margin:8% 12%;font:19px system-ui}video{display:block;width:560px;max-width:100%}'+
  'aside{padding:18px;border:1px solid #ccc}button{padding:10px}</style>'+
  '<main><h1>Проверка защиты</h1><p>Обычный текст страницы</p></main>'+
  '<aside id="promoBox"><b>Проверочный баннер</b></aside><aside id="sibling">Похожий элемент</aside>'+
  '<div class="adsbygoogle">Известная реклама</div>'+
  '<video muted controls src="/film.webm"></video>'+
  '<button id="popup">Продолжить</button><a id="direct" href="https://safe.test/ok" target="_blank">Справка</a>'+
  '<script>popup.onclick=()=>window.open("https://popads.net/redirect","_blank");</script>';
const calls=[];
let offline=false,revision=1;
function serve(req,res){
  const u=new URL(req.url,'https://'+req.headers.host);
  calls.push([u.hostname,u.pathname,Boolean(req.headers.cookie)]);
  if(u.pathname==='/film.webm')return video(req,res,fixture);
  if(u.hostname==='easylist.to') {
    const privacy=u.pathname.includes('privacy');
    if(privacy && offline)return respond(res,'busy','text/plain',503);
    return respond(res,'[Adblock Plus 2.0]\n! Title: '+(privacy?'EasyPrivacy':'EasyList')+'\n'+
      Array.from({length:20000},(_,i)=>'||a'+String((privacy?20000:0)+i).padStart(5,'0')+'.synth.test^').join('\n')+
      '\n||a40000.synth.test^\n@@||child.a40000.synth.test^\n','text/plain');
  }
  if(u.hostname==='lists.test')return respond(res,offline?'Busy':'! Synthetic list\n||ads'+revision+'.test^\n','text/plain',offline?503:200);
  if(u.pathname==='/watch')return respond(res,article);
  respond(res,'OK','text/plain');
}
const checks=[],geometry={};
function check(name,actual,expected=true){
  checks.push({name,actual,expected,pass:JSON.stringify(actual)===JSON.stringify(expected)});
  console.log(checks.at(-1).pass?'PASS':before?'BEFORE':'FAIL',name,JSON.stringify(actual));
}
await desktopFixture(exe,out,serve,async ({open,shot,browser})=>{
  const options=await open(component+'options.html#privacy');
  const ext=expr=>evaluate(options,expr);
  await waitFor(()=>ext("document.querySelector('#blockAds')?.checked && chrome.storage?.local"),'options');
  await waitFor(()=>ext("chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.some(x=>x.id===200))"),'ruleset');
  const snap=async (page,name,w,h,t='light')=>{
    const g=geometry[name]=await shot(page,name,w,h,t);
    check(name+' fits',g[2]<=g[0]+1);
  };
  await ext("document.querySelector('#privacy').scrollIntoView()");
  await snap(options,'subscriptions',1080,860);
  const popup=await open(component+'popup.html?host=trial.test&origin=https%3A%2F%2Ftrial.test');
  await waitFor(()=>evaluate(popup,"document.querySelector('#site-ads')?.checked"),'shield');
  await snap(popup,'shield',384,600);
  const page=await open('https://trial.test/watch');
  const run=expr=>evaluate(page,expr);
  await waitFor(()=>run('document.querySelector("video")?.readyState>=2'),'playable');
  await delay(700);
  await snap(page,'trial',1070,828);
  const tabId=await ext('chrome.tabs.query({url:"https://trial.test/*"}).then(t=>t[0].id)');
  assert(Number.isInteger(tabId));
  check('online list scheduling control',await ext('!!document.querySelector("#autoFilterUpdates")'));
  check('shield actions reachable',await evaluate(popup,'!!document.querySelector("#site-protection")'));
  const click=async (client,selector)=>{
    const xy=await evaluate(client,'(()=>{const e=document.querySelector('+JSON.stringify(selector)+'); e.scrollIntoView({block:"center"}); const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()');
    for(const type of ['mouseMoved','mousePressed','mouseReleased'])await client.send('Input.dispatchMouseEvent',{...xy,type,button:type==='mouseMoved'?'none':'left',clickCount:1});
  };
  await click(page,'#popup');
  await delay(400);
  const tabs=await ext("chrome.tabs.query({url:'https://popads.net/*'}).then(list=>list.map(x=>x.id))");
  check('ad popup suppressed',tabs.length,0);
  if(tabs.length)await ext('chrome.tabs.remove('+JSON.stringify(tabs)+')');
  await run("location.assign('https://popads.net/forced')");
  await delay(500);
  check('origin preserved after forced ad',await run("location.hostname"),'trial.test');
  if(before)return;
  await click(page,'#direct');
  const legit=await waitFor(()=>ext("chrome.tabs.query({url:'https://safe.test/*'}).then(z=>z[0]?.id)"),'ordinary link');
  check('ordinary new tab opens',Number.isInteger(legit));
  await ext('chrome.tabs.remove('+legit+')');
  const set=data=>ext('chrome.storage.local.set('+JSON.stringify(data)+')');
  const pref=key=>ext('chrome.storage.local.get("'+key+'").then(s=>s["'+key+'"])');
  const rules=()=>ext('chrome.declarativeNetRequest.getDynamicRules().then(rs=>rs.map(r=>({id:r.id,s:r.condition.requestDomains?.length,first:r.condition.requestDomains?.[0],x:r.condition.excludedTopDomains})))');
  check('no unsolicited lists',calls.every(([host])=>host!=='easylist.to' && host!=='lists.test'));
  await ext('document.querySelector("details.advanced").open=true;document.getElementById("filterSubscriptionUrls").value="https://lists.test/entries";document.getElementById("autoFilterUpdates").click();true');
  await ext('document.querySelector("details.advanced").scrollIntoView({block:"start"});scrollBy(0,-82);true');
  await snap(options,'schedule',980,900);
  await click(options,'#refreshSubscriptionsBtn');
  await waitFor(async()=>(await rules()).some(r=>r.id===100 && r.first==='ads1.test'),'subscription');
  const alarm=()=>ext('chrome.alarms.get("hrenovium-filter-update").then(a=>a?.scheduledTime)');
  await waitFor(()=>alarm(),'subscription alarm');
  check('scheduled for tomorrow',(await alarm())-Date.now()>86000000);
  const fetchOK=host=>run('fetch('+JSON.stringify('https://'+host+'/fixture')+').then(r=>r.ok,()=>false)');
  check('blocks subscription',await fetchOK('ads1.test'),false);
  offline=true;
  const refresh=()=>ext('chrome.runtime.sendMessage({type:"refreshSubscriptions"})');
  check('broken list reported',(await refresh()).ok,false);
  check('last good filter retained',await fetchOK('ads1.test'),false);
  offline=false;revision=2;
  await set({lastSubscriptionAttempt:0});
  await ext('chrome.alarms.create("hrenovium-filter-update",{when: Date.now()+250})');
  await waitFor(async()=>(await rules()).some(r=>r.id===100 && r.first==='ads2.test'),'automatic list');
  check('automatic swap old and new',[await fetchOK('ads1.test'),await fetchOK('ads2.test')],[true,false]);
  check('lists without cookies',calls.filter(([h])=>h==='lists.test').every(x=>!x[2]));
  await set({autoFilterUpdates:false});
  await waitFor(async()=>!(await alarm()),'alarm stops');
  check('disabled source no alarm',!(await alarm()));
  await ext('document.querySelector("#onlineDomainList").click()');
  await click(options,'#updateDomains');
  await waitFor(async()=>(await pref('domainCount'))===40000,'domain list update',30000);
  await waitFor(async()=>(await rules()).some(r=>r.id===1000 && r.first==='a00000.synth.test'),'domain rules live');
  check('third party update applied',await fetchOK('a00002.synth.test'),false);
  check('allow list ancestor kept',await fetchOK('a40000.synth.test'));
  await waitFor(()=>ext('!document.querySelector("#updateDomains").disabled'),'update complete');
  offline=true;
  await click(options,'#updateDomains');
  await waitFor(()=>pref('domainUpdateFailed'),'incomplete pair refused');
  check('old base kept when privacy unavailable',await fetchOK('a00002.synth.test'),false);
  offline=false;
  await ext('document.querySelector("#onlineDomainList").scrollIntoView({block:"start"});true');
  await snap(options,'list-dark',860,710,'dark');
  await snap(options,'list-small',390,798);
  await set({onlineDomainList:false,skipSponsors:true,speechAdHints:true});
  await waitFor(async()=>(await rules()).some(r=>r.id===1000 && r.first!=='a00000.synth.test'),'offline default');
  await waitFor(async()=>!(await alarm()),'domain alarm stops');
  check('back to local base',await fetchOK('a00002.synth.test'));
  await browser.send('Target.activateTarget',{targetId:page.id});
  const windowId=await ext('chrome.tabs.get('+tabId+').then(t=>t.windowId)');
  const ui=expr=>evaluate(popup,expr);
  // A standalone shield normally has no authority over another tab. Exercise
  // its production binding with the identity of our own isolated origin only.
  const target={host:'trial.test',tabId,tabUrl:'https://trial.test/watch',windowId,privateWindow:false};
  await ui('setupProtection('+JSON.stringify(target)+')');
  const openRules=async()=>{
    await ui('document.querySelector("#site-protection").click()');
    await waitFor(()=>ui('!document.querySelector("#manual-ranges").hidden'),'media choices');
  };
  await openRules();
  await snap(popup,'rules',354,598);
  await snap(popup,'rules-dark',322,598,'dark');
  await browser.send('Target.activateTarget',{targetId:page.id});
  check('fresh match to inspect',await fetchOK('ads2.test'),false);
  await ui('document.getElementById("inspect-rules").click()');
  await delay(400);
  console.log('Rule feedback',await ui('document.getElementById("rule-feedback").textContent'),await ui('document.getElementById("rule-items").textContent'));
  await waitFor(()=>ui('document.getElementById("rule-items").textContent.includes("№100 ")'),'matched rule');
  check('active document rule identified',await ui('!!document.querySelector("#rule-items button")'));
  await ui('document.getElementById("rule-items").scrollIntoView({block:"end"});true');
  await snap(popup,'matches',380,600);
  const disable='[...document.querySelectorAll("#rule-items>div")].find(r=>r.textContent.includes("№100 ")).querySelector("button").click()';
  await ui(disable);
  await waitFor(async()=>(await rules()).some(r=>r.id===100 && r.x?.includes('trial.test')),'exception');
  check('disabled on one site',await fetchOK('ads2.test'));
  const second=await open('https://elsewhere.test/other');
  await waitFor(()=>evaluate(second,'location.hostname==="elsewhere.test" && document.readyState==="complete"'),'second site');
  check('other site still protected',await evaluate(second,'fetch("https://ads2.test/file").then(()=>true,()=>false)'),false);
  await browser.send('Target.activateTarget',{targetId:page.id});
  await ui(disable);
  await waitFor(async()=>(await rules()).some(r=>r.id===100 && !r.x?.includes('trial.test')),'restored');
  check('rule restored',await fetchOK('ads2.test'),false);
  await ui('document.getElementById("site-navigation").click()');
  const entry=()=>ext('chrome.scripting.getRegisteredContentScripts({ids:["hrenovium-ad-navigation"]}).then(a=>a[0]?.excludeMatches || [])');
  await waitFor(async()=>(await entry()).some(v=>v.includes('trial.test')),'navigation opt-out');
  await page.send('Page.reload');
  await waitFor(()=>run('document.querySelector("video")?.readyState>=2'),'site excepted');
  await click(page,'#popup');
  const allowed=await waitFor(()=>ext("chrome.tabs.query({url:'https://popads.net/*'}).then(z=>z[0]?.id)"),'allowed popup');
  check('navigation exception works',Number.isInteger(allowed));
  await ext('chrome.tabs.remove('+allowed+')');
  await ui('document.getElementById("site-navigation").click()');
  await waitFor(async()=>(await entry()).length===0,'navigation restored');
  await browser.send('Target.activateTarget',{targetId:page.id});
  const player=expr=>run('(()=>{const v=document.querySelector("video");'+expr+'})()');
  const seek=async pos=>{
    await player('v.pause();v.currentTime='+pos+';return true;');
    await waitFor(()=>player('return !v.seeking && Math.abs(v.currentTime-'+pos+')<.1'),'position');
  };
  const again=async()=>{
    await ui('document.getElementById("protection-back").click()');
    await openRules();
  };
  const button=async id=>ui('document.getElementById('+JSON.stringify(id)+').click()');
  const draft=async()=>ui('!document.getElementById("range-cancel").hidden');
  await seek(1.25);
  await again();
  await button('range-start');
  await waitFor(draft,'start');
  await button('range-end');
  await waitFor(()=>ui('document.getElementById("range-status").textContent.includes("0,65")'),'short range');
  check('zero length rejected',await draft());
  await button('range-cancel');
  await waitFor(async()=>!(await draft()),'cancel');
  await button('range-start');
  await waitFor(draft,'new start');
  await seek(9);
  await again();
  check('draft survives closing panel',await draft());
  await button('range-end');
  await waitFor(()=>ui('!!document.querySelector("#range-items button")'),'saved');
  await ui('scrollTo(0,0);true');
  await snap(popup,'saved',376,600);
  await browser.send('Target.activateTarget',{targetId:page.id});
  const segments=()=>ext('chrome.storage.local.getKeys().then(ks=>ks.filter(k=>k.startsWith("segments:")))');
  check('only digest key', (await segments()).every(s=>/^segments:[0-9a-f]{64}$/.test(s)));
  check('saved bounds',await pref((await segments())[0]),[[1.25,9]]);
  await page.send('Page.reload');
  await waitFor(()=>player('return v.readyState>=2'),'new page');
  await again();
  await seek(1.4);
  await player('return v.play()');
  await waitFor(()=>player('return v.currentTime>=8.96'),'saved jump',3000);
  check('saved segment auto skipped',await player('v.pause();return v.currentTime>=8.96'));
  const shadowButton=async(match,field='id')=>{
    const {root}=await page.send('DOM.getDocument',{depth:-1,pierce:true});
    const find=n=>{
      if(n.nodeName==='BUTTON' && (field==='id'?n.attributes?.some((k,i,a)=>k==='id'&&a[i+1]===match):
        n.children?.some(c=>c.nodeValue===match)))return n;
      for(const child of [...(n.children||[]),...(n.shadowRoots||[])]){
        const result=find(child);if(result)return result;
      }
    };
    return find(root)?.backendNodeId;
  };
  const point=async(x,y)=>{
    for(const type of ['mouseMoved','mousePressed','mouseReleased'])await page.send('Input.dispatchMouseEvent',{x,y,type,button:type==='mouseMoved'?'none':'left',clickCount:1});
  };
  const pressShadow=async(match,field)=>{
    const backendNodeId=await waitFor(()=>shadowButton(match,field),'button '+match,3500);
    const {model:{border:b}}=await page.send('DOM.getBoxModel',{backendNodeId});
    await point((b[0]+b[4])/2,(b[1]+b[5])/2);
  };
  await pressShadow('Вернуть','text');
  await waitFor(()=>player('return v.currentTime<3'),'undo');
  await player('return v.play()');await delay(400);
  check('undo does not skip again',await player('v.pause();return v.currentTime<5'));
  await button('site-sponsors');
  await waitFor(async()=>(await pref('sponsorExceptions'))?.includes('trial.test'),'sponsor exception');
  await seek(2);await player('return v.play()');await delay(520);
  check('sponsor exception respected',await player('v.pause();return v.currentTime<5'));
  await button('site-sponsors');
  await waitFor(async()=>!(await pref('sponsorExceptions'))?.includes('trial.test'),'sponsor restored');
  await ui('document.querySelector("#range-items button").click()');
  await waitFor(async()=>!(await segments()).length,'removed');
  check('segment removed from profile',(await segments()).length,0);
  await seek(2);await player('return v.play()');await delay(520);
  check('deleted range no skip',await player('v.pause();return v.currentTime<5'));
  const isolated=fn=>ext('chrome.scripting.executeScript({target:{tabId:'+tabId+'},func:'+fn+'}).then(rs=>rs[0].result)');
  await seek(11);
  await isolated('()=>{const v=document.querySelector("video");globalThis.hrenoviumAnalyzePhrase(v,{start:10,end:11,text:"Спонсор этого выпуска — тест"});globalThis.hrenoviumAnalyzePhrase(v,{start:21,end:22,text:"Возвращаемся к нашему видео"});return true;}');
  await player('return v.play()');
  await waitFor(()=>shadowButton('Пропустить','text'),'suggestion');
  check('recognized phrases require confirmation',await player('return v.currentTime<15'));
  await pressShadow('Пропустить','text');
  await waitFor(()=>player('return v.currentTime>=20.96'),'suggestion approved',2200);
  check('approved exact speech hint',await player('v.pause();return v.currentTime>=20.96'));
  await pressShadow('Вернуть','text');
  await waitFor(()=>player('return v.currentTime<15'),'speech undo');
  check('speech hint rollback',await player('return v.currentTime<15'));
  const pick=()=>ext('chrome.scripting.executeScript({target:{tabId:'+tabId+'},files:["element_picker.js"]}).then(r=>r[0].result)');
  const visible=()=>run('!!document.querySelector("#promoBox").offsetWidth');
  check('start picker',await pick());
  for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  check('escape leaves content',await visible());
  check('reopen picker',await pick());
  const xy=await run('(()=>{const b=document.querySelector("#promoBox").getBoundingClientRect();return [b.left+8,b.top+14]})()');
  await point(...xy);
  await snap(page,'pick',1070,828);
  await pressShadow('save');
  await waitFor(async()=>!(await visible()),'hidden');
  check('only selected element hidden',await run('[promoBox,sibling,document.querySelector("main"),document.querySelector("video")].map(e=>!!e.offsetWidth)'),[false,true,true,true]);
  await page.send('Page.reload');
  await waitFor(()=>player('return v.readyState>=2'),'loaded');
  check('persisted cosmetic rule',await visible(),false);
  await again();
  await waitFor(()=>ui('!!document.querySelector("#hidden-items button")'),'cosmetic rule');
  await ui('document.querySelector("#hidden-items button").click()');
  await waitFor(visible,'restore');
  check('cosmetic undo',await visible());
  await set({filterSubscriptionUrls:[]});
  await waitFor(async()=>!(await rules()).some(r=>r.id===100),'deleted list retired');
  check('no cached rules for deleted list',await pref('cachedSubscriptionRules'),'');
  check('removed subscription no longer blocks',await fetchOK('ads2.test'));

});
await writeFile(join(out,'shield.json'),JSON.stringify({before,geometry,checks},null,2)+'\n');
if(!before)assert(checks.every(c=>c.pass),'shield failures');
