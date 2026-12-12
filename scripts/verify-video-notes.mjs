import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,readFile,writeFile,mkdir,cp,readdir,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';
import {createHash, generateKeyPairSync} from 'node:crypto';

// HrenOvium, an ordinary seekable fixture (>= 20 s), result directory.
// Optional unpacked sources use an independent origin on an older browser.
const [exe,file,out,fixture] = process.argv.slice(2);
assert(exe && file && out, 'Usage: node verify-video-notes.mjs CHROME_EXE VIDEO_WEBM OUT_DIR [SOURCE]');
const profile=await mkdtemp(join(tmpdir(),'hr-video-notes-'));
const downloads=join(profile,'files');
await mkdir(downloads);
await mkdir(out,{recursive:true});
const video=await readFile(file);
const server=createServer((req,res)=>{
 if(req.url.startsWith('/film.webm')){
   const match=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
   const start=Number(match?.[1]||0);
   const end=Math.min(Number(match?.[2]||video.length-1),video.length-1);
   if(start>end){res.writeHead(416);res.end();return;}
   res.writeHead(match?206:200,{'Content-Type':'video/webm','Accept-Ranges':'bytes','Content-Length':end-start+1,
      ...(match?{'Content-Range':'bytes '+start+'-'+end+'/'+video.length}:{})});
   res.end(video.subarray(start,end+1));return;
 }
 if (!req.url.startsWith('/lesson')) return res.writeHead(404).end();
 res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
 res.end('<!doctype html><title>Свет и цвет · Практикум</title><style>'+(fixture?'[data-hrenovium-media-download]{display:none!important}':'')+'body{margin:40px;color:#242126;font:18px Segoe UI}video{display:block;margin:20px auto}</style>'+
   '<h1>Свет и цвет</h1><video id="media" controls muted width="760" height="428" src="/film.webm?sig=NOT-FOR-EXPORT"></video>'+
   '<script>const track=media.addTextTrack("subtitles","Test","en");track.mode="hidden";'+
   'track.addCue(new VTTCue(0,9,"Light travels in a straight line."));'+
   'track.addCue(new VTTCue(10,17,"A prism separates the colours."));</script>');
});
let id='ndhjhjmpgogamhnpmmbofookpjppfdln', hostSelector='data-hrenovium-media-download';
const extra=[];
let browser, page, child, endpoint, baseUrl, pages=[];
const errors=[];
const ready=async(p,expr)=>waitFor(()=>evaluate(p,expr),expr,30000);
const list=async()=>await (await fetch(endpoint+'/json/list')).json();
const get=async(test,key)=>{
  const t=await waitFor(async()=>(await list()).find(t=>t.type==='page' && test(t)),key,30000);
  const p=await connect(t.webSocketDebuggerUrl);
  p.on('Runtime.exceptionThrown',evt=>errors.push(evt.exceptionDetails.exception?.description||evt.exceptionDetails.text));
  await p.send('Runtime.enable');
  await p.send('Page.enable');
  pages.push(p);
  return p;
};
async function start(){
  await rm(join(profile,'DevToolsActivePort'),{force:true});
  child=spawn(resolve(exe),['--headless=new','--disable-audio-input','--disable-audio-output','--mute-audio',
    '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--personal-update-dry-run','--personal-update-feed='+baseUrl+'/no-feed','--disable-features=MediaRouter','--no-default-browser-check','--no-first-run','--disable-background-networking',
    '--disable-renderer-backgrounding','--disable-background-timer-throttling','--lang=ru','--window-size=1280,800',
    '--remote-debugging-port=0','--user-data-dir='+profile,...extra,'about:blank'],{stdio:'ignore',windowsHide:true});
  endpoint=await waitFor(async()=>{
    const flag=await readFile(join(profile,'DevToolsActivePort'),'utf8');
    if(/^[1-9]\d+\r?\n/.test(flag))return 'http://127.0.0.1:'+flag.split(/\r?\n/)[0];
  },'DevTools',30000);
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  await browser.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
  page=await get(t=>t.url==='about:blank','start');
  await page.send('DOM.enable');
}
async function stop() {
  if(child)await closeNativeTestBrowser(child,browser,pages);
  child=browser=page=null;pages=[];
}
async function snap(p,name) {
  await delay(240);
  await writeFile(join(out,name+'.png'),Buffer.from((await p.send('Page.captureScreenshot')).data,'base64'));
}
  async function control(selector) {
    const {root} = await page.send('DOM.getDocument', {depth: 1});
    const {nodeId} = await page.send('DOM.querySelector', {
      nodeId: root.nodeId, selector: '['+hostSelector+']',
    });
    if (!nodeId) return 0;
    const {node} = await page.send('DOM.describeNode', {nodeId, pierce: true});
    const shadow = node.shadowRoots.at(0);
    const {nodeIds} = await page.send('DOM.pushNodesByBackendIdsToFrontend', {
      backendNodeIds: [shadow.backendNodeId],
    });
    const result = await page.send('DOM.querySelector', {nodeId: nodeIds[0], selector});
    return result.nodeId;
  }

  async function controlPoint(selector) {
    const nodeId = await control(selector);
    if (!nodeId) return;
    const {quads} = await page.send('DOM.getContentQuads', {nodeId});
    if (!quads?.length) return;
    const [x0, y0, , , x1, y1] = quads[0];
    return {x: (x0 + x1) / 2, y: (y0 + y1) / 2, button: 'left', clickCount: 1};
  }

  async function click(selector) {
    const point = await waitFor(() => controlPoint(selector), 'visible control ' + selector);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.send('Input.dispatchMouseEvent', {...point, type});
    }
  }

  async function readControl(selector, functionDeclaration) {
    const nodeId = await control(selector);
    if (!nodeId) return;
    const {object} = await page.send('DOM.resolveNode', {nodeId});
    const {result} = await page.send('Runtime.callFunctionOn', {
      objectId: object.objectId, functionDeclaration, returnByValue: true,
    });
    return result.value;
  }

  function status() {
    return readControl('#download-status', 'function() { return this.textContent; }');
  }


async function trigger(seconds,button='#video-note'){
  await page.send('Page.bringToFront');
  await ready(page,'media.readyState>=1 && media.duration>=20 && media.seekable.length');
  await evaluate(page,'media.pause();media.currentTime='+seconds);
  await ready(page,'!media.seeking && Math.abs(media.currentTime-'+seconds+')<0.25');
  await page.send('Input.dispatchMouseEvent',{x:583,y:287,type:'mouseMoved'});
  await waitFor(()=>controlPoint('#toggle'),'media button');
  if(await readControl('#details','function(){return this.hidden}'))await click('#toggle');
  if(await controlPoint('#back-dub'))await click('#back-dub');
  await waitFor(()=>controlPoint('#video-note'),'notes button');
  await delay(190);
  if(seconds===5)await snap(page,'video-notes');
  if(button==='#dub-note')await click('#translate');
  await click(button);
}
const write=async(p,id,value)=>evaluate(p,'(()=>{const e=document.getElementById('+JSON.stringify(id)+');e.value='+
  JSON.stringify(value)+';e.dispatchEvent(new Event("input",{bubbles:true}));})()');
try{
  if(fixture){
    const path=join(profile,'moment-fixture');
    await cp(resolve(fixture),path,{recursive:true});
    const manifest=JSON.parse(await readFile(join(path,'manifest.json'),'utf8'));
    const key=generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({format:'der',type:'spki'});
    id=createHash('sha256').update(key).digest('hex').slice(0,32).replace(/./g,n=>String.fromCharCode(97+parseInt(n,16)));
    manifest.key=key.toString('base64');
    delete manifest.icons;delete manifest.action.default_icon;
    const script=await readFile(join(path,'content.js'),'utf8');
    hostSelector='data-moment-fixture';
    await writeFile(join(path,'content.js'),script.replaceAll('data-hrenovium-media-download',hostSelector));
    await writeFile(join(path,'manifest.json'),JSON.stringify(manifest));
    extra.push('--load-extension='+path);
  }
  server.listen(0,'127.0.0.1');await once(server,'listening');
  baseUrl='http://127.0.0.1:'+server.address().port+'/lesson';
  const address='chrome-extension://'+id+'/notebook.html';
  await start();
  await page.send('Page.navigate',{url:baseUrl+'?utm_source=ignored'});
  await ready(page,'location.pathname==="/lesson" && document.querySelector("video")?.readyState>=1');
  const group='762993c9-4071-431b-8887-aeb4c04839bc';
  const seen=new Set();
  for(const [second,expected,comment] of [[5,'Light travels','Закон прямолинейного распространения света.'],
      [13,'A prism','Отметить угол падения на схеме.'],[18,'','Подготовить вопросы к лекции.']]){
    await trigger(second,second===13?'#dub-note':'#video-note');
    const notes=await get(t=>{
      if(!t.url.startsWith(address)||seen.has(t.id))return false;
      return true;
    },'timecoded note at '+second+'s');
    for(const t of await list())if(t.url.startsWith(address))seen.add(t.id);
    await ready(notes,'!document.getElementById("editor").hidden && !location.search');
    const values=await evaluate(notes,'["quote","url","translation","title"].map(k=>document.getElementById(k).value)');
    assert.equal(values[1],baseUrl);
    assert.ok(values[0].startsWith(expected),JSON.stringify(values));
    if(second===18)assert.equal(values[0],'');
    assert.equal(values[2],'');
    assert.equal(await evaluate(notes,'document.getElementById("jump-video").innerText.trim()'),'00:'+String(second).padStart(2,'0'));
    if(second===5){
      await evaluate(notes,'chrome.storage.local.set({projectIndex:[{id:"'+group+'",name:"Оптика"}]})');
      await ready(notes,'document.getElementById("projectId").options.length===2');
      await write(notes,'projectId',group);
    }
    await write(notes,'thought',comment);
    if(second===13) {
      // Manual translation is editable even with all voice components absent.
      await evaluate(notes,'document.getElementById("toggle-source").click()');
      await write(notes,'translation','Призма разделяет цвета.');
      await evaluate(notes,'document.getElementById("toggle-source").click()');
    }
    await evaluate(notes,'document.getElementById("save").click()');
    await ready(notes,'document.getElementById("save").disabled && document.getElementById("save").textContent==="Сохранено"');
    assert.equal(await evaluate(page,'media.paused'),true);
  }
  await page.send('Page.bringToFront');
  await page.send('Page.navigate',{url:baseUrl+'?token=do-not-store'});
  await ready(page,'location.search.includes("do-not-store") && document.querySelector("video")?.readyState>=1');
  await trigger(2);
  await waitFor(async()=>/Не удалось/.test(await status()),'private link rejected');
  assert.equal((await list()).filter(t=>t.url.startsWith(address)).length,3);
  assert.deepEqual(errors,[]);
  await stop();
  await start();
  await page.send('Page.navigate',{url:address+'#project='+group});
  await ready(page,'document.getElementById("notes")?.children.length===1 && !document.getElementById("notebook").hidden');
  assert.match(await evaluate(page,'document.getElementById("thought").value'),/прямолинейного/);
  await evaluate(page,'chrome.storage.local.remove("projectIndex")');
  await ready(page,'document.getElementById("notes").children.length===3');
  await write(page,'search','призма разделяет');
  await ready(page,'document.getElementById("notes").children.length===1');
  await evaluate(page,'document.querySelector("#notes button").click()');
  await ready(page,'document.getElementById("thought").value.includes("угол")');
  await evaluate(page,'document.querySelector("#filter-video").click()');
  await ready(page,'!document.getElementById("whole-notebook").hidden');
  assert.deepEqual(await evaluate(page,'[...document.querySelectorAll("#notes time")].map(e=>e.innerText)'),['00:05','00:13','00:18']);
  await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'light'}]});
  await snap(page,'notebook');
  await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
  await snap(page,'notebook-dark');
  await evaluate(page,'document.getElementById("export-list").click()');
  const md=await waitFor(async()=>(await readdir(downloads)).find(x=>x.endsWith('.md')),'Markdown');
  const text=await readFile(join(downloads,md),'utf8');
  assert(text.includes('Призма разделяет') && text.includes('A prism') && text.includes('угол падения'));
  assert(text.includes('#t=13') && !text.includes('sig=') && !text.includes('utm_'));
  await writeFile(join(out,'notes.md'),text,'utf8');
  await evaluate(page,'document.getElementById("jump-video").click()');
  const player=await get(t=>t.url===baseUrl+'#t=13','open timecoded lesson');
  const seconds=await waitFor(async()=>{
    const pos=await evaluate(player,'document.querySelector("video")?.currentTime');
    if(Math.abs(pos-13)<2)return pos;
  },'seek to 13 seconds after real restart',25000);
  assert.deepEqual(errors,[]);
  console.log('PASS 3 notes, empty cue, private link rejected, project filter, real restart, Markdown and seek to',seconds);
} catch(error) {
  if(page){
    await page.send('Page.bringToFront').catch(()=>{});
    await snap(page,'failed').catch(()=>{});
    console.log('media status',await status().catch(()=>''),errors);
  }
  throw error;
} finally {
  await stop();
  server.closeAllConnections();server.close();
  await removeNativeTestProfile(profile);
}
