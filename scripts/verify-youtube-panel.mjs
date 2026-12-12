// Exercise a local watch-page fixture with the built-in HrenOvium extension.
// Network requests are intercepted before DNS. No media or account is required.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,waitFor,evaluate} from './chromium-test-cdp.mjs';

const [exe,out,mode] = process.argv.slice(2);
const html = `<!doctype html><meta charset="utf-8"><title>Тест панели видео</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#161317;color:white;--yt-spec-menu-background:#302b30;
--yt-spec-text-primary:white;--yt-spec-badge-chip-background:#ffffff18;font:14px "Segoe UI",sans-serif}
main{width:min(94vw,800px);margin:16px auto}video{display:block;width:100%;height:min(53vh,420px);
border-radius:16px;background:linear-gradient(145deg,#17263e,#352638 63%,#672336)}
#movie_player{position:relative}#time{position:absolute;bottom:15px;left:20px;right:20px;border-top:3px solid #ffffff40;padding:10px 0}
#time:before{content:"";position:absolute;top:-3px;left:0;width:38%;height:3px;background:#ff304c}
#actions{overflow:auto;contain:paint;transform:translateZ(0);width:min(100%,405px);margin-left:auto;scrollbar-width:thin}
#top-level-buttons-computed,#flexible-item-buttons{display:flex;align-items:center;gap:8px;flex:none}
button{color:white;display:flex;align-items:center;justify-content:center;min-width:36px;height:36px;
border-radius:20px;background:#ffffff18;font:600 14px "Segoe UI";border:none;white-space:nowrap;padding:0 12px}
h1{font-size:20px;font-weight:600;margin:12px 0}#next{height:60vh}
</style><main><div id="movie_player"><video muted></video><div id="time">▶　 04:32 / 12:00</div></div>
<ytd-watch-metadata><h1>Цвет и свет · Практикум</h1><div id="actions"><div id="top-level-buttons-computed">
<button>3,7 тыс.</button><button>Поделиться</button><div id="flexible-item-buttons">
<ytd-download-button-renderer><button aria-label="Скачать">⇩</button></ytd-download-button-renderer>
<button id="save">Сохранить</button></div><button>•••</button></div></div></ytd-watch-metadata>
<div id="next"></div></main>`;
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'hr-watch-'));
const child=spawn(resolve(exe),['--headless=new','--remote-debugging-port=0','--user-data-dir='+profile,
 '--disable-background-networking','--no-default-browser-check','--no-first-run','--mute-audio',
 '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND','--lang=ru','about:blank'],
 {stdio:'ignore',windowsHide:true});
const exited=once(child,'exit');
let browser,page;
try {
  const port=await waitFor(async()=>(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  const endpoint='http://127.0.0.1:'+port+'/json/';
  browser=await connect((await (await fetch(endpoint+'version')).json()).webSocketDebuggerUrl);
  const target=(await (await fetch(endpoint+'list')).json()).find(x=>x.type==='page');
  page=await connect(target.webSocketDebuggerUrl);
  const read=expr=>evaluate(page,expr);
  const snap=async name=>writeFile(join(out,name+'.png'),Buffer.from((await page.send('Page.captureScreenshot',{format:'png'})).data,'base64'));
  await page.send("Fetch.enable",{patterns:[{urlPattern:'https://*/*',requestStage:'Request'}]});
  page.on('Fetch.requestPaused',e=>{
    const doc=e.resourceType==='Document';
    void page.send('Fetch.fulfillRequest',{requestId:e.requestId,responseCode:doc?200:404,
      responseHeaders:[{name:'Content-Type',value:'text/html; charset=utf-8'}],
      body:Buffer.from(doc?html:'').toString('base64')}).catch(()=>{});
  });
  const resize=async(width,height,deviceScaleFactor=1)=>{
    await page.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor});
    await delay(240);
  };
  await resize(780,600);
  await page.send('Page.navigate',{url:'https://www.youtube.com/watch?v=QATest00001'});
  const host='[data-hrenovium-media-download][data-docked]:not([hidden])';
  const inspect=async(selector,fn)=>{
    const {root}=await page.send('DOM.getDocument',{depth:1});
    const {nodeId}=await page.send('DOM.querySelector',{nodeId:root.nodeId,selector:host});
    if(!nodeId)return null;
    const {node}=await page.send('DOM.describeNode',{nodeId,pierce:true});
    const {nodeIds}=await page.send('DOM.pushNodesByBackendIdsToFrontend',{backendNodeIds:[node.shadowRoots[0].backendNodeId]});
    const el=await page.send('DOM.querySelector',{nodeId:nodeIds[0],selector});
    if(!el.nodeId)return null;
    const {object}=await page.send('DOM.resolveNode',{nodeId:el.nodeId});
    return (await page.send('Runtime.callFunctionOn',{objectId:object.objectId,functionDeclaration:fn.toString(),returnByValue:true})).result.value;
  };
  const rect=sel=>inspect(sel,function(){
    const r=this.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
    return {x,y,w:r.width,h:r.height,hit:document.elementFromPoint(x,y)===this.getRootNode().host,
      focused:this.getRootNode().activeElement===this};
  });
  const click=async sel=>{
    const {x,y,hit}=await rect(sel);
    if(mode!=='before')assert(hit,sel+' is clipped');
    for(const type of ['mousePressed','mouseReleased']){
      await page.send('Input.dispatchMouseEvent',{x,y,type,button:'left',clickCount:1});
    }
    await delay(200);
  };
  const key=async(key,code)=>{
    for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code,text:code===13&&type==="keyDown"?"\r":""});
    await delay(120);
  };
  const ready=async()=>waitFor(()=>read('document.querySelectorAll("'+host+'").length===1'),'one docked control');
  await ready();
  await delay(250);
  if(mode==='before')await read('document.querySelector("#actions").scrollLeft=450');
  await delay(100);
  await click('#toggle');
  const report=async()=>({
    native:await read('[...document.querySelectorAll("#actions button[aria-label]")].filter(b=>b.checkVisibility()&&b.offsetWidth).length'),
    toggle:await rect('#toggle'),panel:await rect('#details'),formats:await rect('#formats'),
    overflow:await read('document.querySelector("#actions").scrollWidth-document.querySelector("#actions").clientWidth')
  });
  const first=await report();
  console.log(first);
  await snap('youtube');
  if(mode==='before'){
    assert(first.native&&first.panel.h&&!first.panel.hit);
    console.log('Reproduced duplicate download and clipped panel');
  }else{
    assert.equal(first.native,0);
    assert(first.panel.hit && first.formats.hit);
    await click('#formats');
    await snap('quality');
    assert((await rect('#back-files')).hit);
    await click('#back-files');
    await key('Escape',27);
    assert(!(await rect('#details')).h&&(await rect('#toggle')).focused);
    console.log('PASS single control, menu, quality, back, Escape and focus');
    const set=async code=>{await read(code);await delay(240);};
    for (const [w,h,dpr] of [[390,740,1.25],[1280,720,1.5],[1920,1080,1],[440,310,1]]) {
      await resize(w,h,dpr);
      await inspect('#toggle',function(){this.focus({preventScroll:true});});
      await key('Enter',13);
      const data=await report();
      assert.equal(data.native,0);
      assert(data.panel.hit && data.panel.x-data.panel.w/2>=0 &&
          data.panel.y-data.panel.h/2>=0 && data.panel.x+data.panel.w/2<=w &&
          data.panel.y+data.panel.h/2<=h,JSON.stringify(data));
      await snap('watch-'+w);
      await key('Escape',27);
    }
    console.log('PASS narrow, short and wide windows, keyboard open, 125% and 150%');
    await resize(780,600);
    const slot='document.querySelector("ytd-download-button-renderer")';
    await set('document.querySelector("#movie_player").classList.add("ad-showing")');
    assert(await read(slot+'.offsetWidth>0&&!document.querySelector("'+host+'")'));
    await set('document.querySelector("#movie_player").classList.remove("ad-showing")');
    await ready();
    assert.equal((await report()).native,0);
    await set(slot+'.remove()');
    await ready();
    await click('#toggle');
    assert((await rect('#formats')).hit);
    await click('#translate');
    assert((await rect('#back-dub')).hit);
    await snap('translation');
    await click('#back-dub');
    for(const type of ['mousePressed','mouseReleased']){
      await page.send('Input.dispatchMouseEvent',{x:40,y:40,type,button:'left',clickCount:1});
    }
    await delay(120);
    assert.equal((await rect('#details')).h,0);
    console.log('PASS restore native action, absent action, translation, outside click');
    const flexible='document.querySelector("#flexible-item-buttons")';
    await set(flexible+'.insertAdjacentHTML("afterbegin",\'<yt-button-view-model><button title="Download">Download</button></yt-button-view-model>\')');
    await ready();
    assert(await read('!document.querySelector("[title=Download]").offsetWidth&&document.querySelector("#save").offsetWidth>0'));
    await click('#toggle');
    await set('history.pushState(null,"","/watch?v=QATest00002");window.dispatchEvent(new Event("yt-navigate-finish"))');
    assert.equal((await rect('#details')).h,0);
    await set(flexible+'.innerHTML=\'<ytd-download-button-renderer is-hidden style="display:none"><button>Скачать</button></ytd-download-button-renderer><button id="save">Сохранить</button>\'');
    await ready();
    await set(slot+'.removeAttribute("is-hidden");'+slot+'.style.display="inline-flex"');
    assert.equal(await read(slot+'.offsetWidth'),0);
    assert(await read('document.querySelector("'+host+'").nextElementSibling==='+slot));
    await click('#toggle');
    assert((await rect('#formats')).hit);
    await set('document.querySelector("video").dispatchEvent(new Event("encrypted"))');
    assert(await read(slot+'.offsetWidth>0&&!document.querySelector("'+host+'")'));
    console.log('PASS late slot, alternate labels, SPA change, hidden action, protected video');
  }
} finally {
  page?.close();
  if(browser){void browser.send('Browser.close').catch(()=>{});}else child.kill();
  if(child.exitCode===null)await Promise.race([exited,delay(8000,false,{ref:false})]);
  if(child.exitCode===null){child.kill();await exited;}
  browser?.close();
  await rm(profile,{recursive:true,force:true,maxRetries:10});
}
