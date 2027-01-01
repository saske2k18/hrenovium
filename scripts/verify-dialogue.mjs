import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createHash,X509Certificate} from 'node:crypto';
import {createServer as createTLS} from 'node:https';
import {once} from 'node:events';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';
import {voiceProbe} from './studio-voice-probe.mjs';
const [exe,file,arg]=process.argv.slice(2);
const capture=arg?.startsWith('--')?undefined:arg;
const saveTest = process.argv.includes('--save');
const checkNotes = process.argv.includes('--notes');
const voiceId=process.argv.find(s=>s.startsWith('--voice='))?.slice(8);
const timing=false;
const baseline=process.argv.includes('--before');
const withLegacyModule=process.argv.includes('--legacy');
const preview=process.argv.includes('--preview');
const resumeLive=process.argv.includes('--resume-live');
const method='ahead';
const cache=process.argv.includes('--cache');
const blob=process.argv.includes('--blob');
let fullFetches=0;
if(capture)await mkdir(capture,{recursive:true});
const sample='hr12-test-'+Date.now()+'.webm';
if (saveTest) console.log('fixture',sample);
const video=await readFile(file);
const nonSeekable=process.argv.includes('--no-range');
const {video:serveMedia}=await import('./desktop-fixture.mjs');
const serve=(req,res)=>{
 if(req.url.endsWith('.webm')){
   if(req.headers['sec-fetch-dest']==='empty')fullFetches++;
   if(!nonSeekable)return serveMedia(req,res,video);
   res.writeHead(200,{'Content-Type':'video/webm','Content-Length':video.length,
     'Cache-Control':cache?'public,max-age=600':'no-store'});res.end(video);return;
 }
 res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
 res.end('<!doctype html><body style="margin:32px"><video id="media" controls width="800" height="530" loop src="/'+sample+'" ></video>'+
 (blob?'<script>fetch("/'+sample+'").then(r=>r.blob()).then(b=>{media.src=URL.createObjectURL(b)})</script>':'')+
 (req.url==='/timing'?'<script>const tr=media.addTextTrack("subtitles","Test","en");tr.mode="hidden";tr.addCue(new VTTCue(8,10.6,"Hello, welcome to the world of science."));tr.addCue(new VTTCue(12,16,"The green chair is empty."));</script>':'')+
 (req.url==='/text'?'<script>const tr=media.addTextTrack("subtitles","Test","en");tr.mode="hidden";tr.addCue(new VTTCue(0,37,"The green chair is empty."));</script>':''));
};
const profile=await mkdtemp(join(tmpdir(),'studio-test-'));
const library=process.argv.includes('--library');
let browser,page,child,server;
try{
 const extensionArgs=[];
 if(library) {
   const cert=join(profile,'offline.crt'),key=join(profile,'offline.key');
   execFileSync(process.env.OPENSSL || 'C:/Program Files/Git/usr/bin/openssl.exe',
     ['req','-x509','-newkey','rsa:2048','-keyout',key,'-out',cert,'-days','1','-nodes',
      '-subj','/CN=offline.test','-addext','subjectAltName=DNS:offline.test'],{stdio:'pipe',windowsHide:true});
   const crt=await readFile(cert);
   const pin=createHash('sha256').update(new X509Certificate(crt).publicKey.export({type:'spki',format:'der'})).digest('base64');
   server=createTLS({cert:crt,key:await readFile(key)},serve);
   extensionArgs.push('--ignore-certificate-errors-spki-list='+pin,'--no-proxy-server','--disable-quic');
 } else server=createServer(serve);
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const baseUrl=library?'https://offline.test':'http://127.0.0.1:'+server.address().port;
 if(library)extensionArgs.push('--host-resolver-rules=MAP * 127.0.0.1:'+server.address().port+', EXCLUDE 127.0.0.1');
  const testExtension=process.argv.indexOf('--test-extension');
  if(testExtension>=0){
    const extension=resolve(process.argv[testExtension+1]);
    if(!extension.startsWith(resolve(tmpdir())+'\\') || !extension.endsWith('\\sites') || extension.includes(','))throw Error('Use an isolated fixture directory');
    extensionArgs.push('--disable-component-extensions-with-background-pages','--load-extension='+extension);
  }
  child = spawn(resolve(exe), [
    '--headless=new', '--mute-audio', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=0',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1024,768', '--user-data-dir=' + profile,
    ...extensionArgs, 'about:blank',
  ], {stdio: 'ignore', windowsHide: true});
  const endpoint = await waitFor(async () => 'http://127.0.0.1:' +
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
  const version = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(version.webSocketDebuggerUrl);
  const adHint=true;
  if(adHint){
    const {targetId}=await browser.send('Target.createTarget',{url:'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html'});
    const fixture=await connect((await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(x=>x.id===targetId),'settings')).webSocketDebuggerUrl);
    await waitFor(()=>evaluate(fixture,'!!document.querySelector("#speechAdHints")'),'local hint controls');
    await evaluate(fixture,'chrome.storage.local.set({studioConfig:{mode:"local",device:"cpu",cache:false}})');
    await browser.send('Target.closeTarget',{targetId});fixture.close();
  }
  const target = await waitFor(async () =>
    (await (await fetch(endpoint + '/json/list')).json()).find(tab =>
      tab.type === 'page' && tab.url === 'about:blank'), 'initial tab');
  page = await connect(target.webSocketDebuggerUrl);
  await page.send('DOM.enable');
  const probe=await voiceProbe(page,36);
  if(saveTest){
    await mkdir(join(profile,'artifacts'));
    await browser.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:join(profile,'artifacts')});
  }

  async function visit(path) {
    await page.send('Page.navigate', {url: baseUrl + path});
    await waitFor(() => evaluate(page,
        `location.pathname === ${JSON.stringify(path)} &&
          document.querySelector('#media')?.readyState >= HTMLMediaElement.HAVE_METADATA &&
          (!${blob} || media.currentSrc.startsWith('blob:'))`),
        'media decodes at ' + path);
    await evaluate(page, 'document.querySelector("#media").play()');
    const point = await evaluate(page, `(() => {
      const {x, y, width, height} = document.querySelector('#media').getBoundingClientRect();
      return {x: x + width / 2, y: y + height / 2};
    })()`);
    await page.send('Input.dispatchMouseEvent', {...point, type: 'mouseMoved'});
  }

  async function control(selector) {
    const {root} = await page.send('DOM.getDocument', {depth: 1});
    const {nodeId} = await page.send('DOM.querySelector', {
      nodeId: root.nodeId, selector: '[data-hrenovium-media-download]',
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
    await page.send('DOM.scrollIntoViewIfNeeded',{nodeId}).catch(()=>{});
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


  async function checkPanel(name) {
    await delay(120);
    const r=await readControl('#details','function(){const b=this.getBoundingClientRect();return [this.scrollWidth-this.clientWidth,Math.round(b.width),Math.round(b.height),this.scrollHeight-this.clientHeight]}');
    assert.ok(r[0]<=1 && r[1]>200 && r[1]<=260 && r[2]>85 && r[2]<=270 && r[3]<=1, name+' geometry '+r);
    if (capture) {
      const {data}=await page.send('Page.captureScreenshot');
      await writeFile(join(capture,name+'.png'),Buffer.from(data,'base64'));
      const clip=await readControl('#details','function(){const b=this.getBoundingClientRect();return {x:Math.max(0,Math.floor(b.left)-6),y:Math.max(0,Math.floor(b.top)-6),width:Math.ceil(b.width)+12,height:Math.ceil(b.height)+12,scale:1}}');
      const panel=await page.send('Page.captureScreenshot',{clip});
      await writeFile(join(capture,'panel-'+name+'.png'),Buffer.from(panel.data,'base64'));
    }
    console.log('PASS',name,r);
  }
  async function checkDialogue(){
  await visit('/dialogue');
  if(!baseline && !withLegacyModule)await probe.tagBuffers();
  await evaluate(page,'media.pause();media.currentTime=0');
  await click('#toggle');
  await click('#translate');
  await click('#dub-options');
  await waitFor(()=>readControl('#voice','function(){return [...this.options].some(o=>o.value==="ru-voca-m")}'),'male voice',20000);
  for(const [id,value] of [['voice','multi'],['from','en'],['method','ahead']]){
    assert.equal(await readControl('#'+id,'function(){this.value='+JSON.stringify(value)+';this.dispatchEvent(new Event("change"));return this.value}'),value);
  }
  await checkPanel('config');
  await click('#back-config');
  await checkPanel('dialogue');
  assert.equal(!!await control('#open-timeline'),!baseline);
  await probe.attach();
  await click('#start-dub');
  const screenshot=async name=>{
    await delay(240);
    const clip=await readControl('#details','function(){const b=this.getBoundingClientRect();return {x:Math.max(0,Math.floor(b.left)-6),y:Math.max(0,Math.floor(b.top)-6),width:Math.ceil(b.width)+12,height:Math.ceil(b.height)+12,scale:1}}');
    assert(clip.width>210 && clip.height>85 && clip.x>=0&&clip.y>=0&&clip.x+clip.width<=1024&&clip.y+clip.height<=768,'panel viewport');
    assert.equal(await readControl('#details','function(){return this.scrollWidth-this.clientWidth}'),0);
    await writeFile(join(capture,name+'.png'),Buffer.from((await page.send('Page.captureScreenshot',{clip})).data,'base64'));
  };
  const delayRead=()=>readControl('#sync-zero','function(){return this.textContent}');
  const list=()=>readControl('#phrase-list','function(){return [...this.children].map(c=>[c.dataset.stamp,c.innerText])}');
  const search=async term=>{
    await click('#phrase-search');
    await readControl('#phrase-search','function(){this.select()}');
    if(term)await page.send('Input.insertText',{text:term});
    else for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
    assert.equal(await readControl('#phrase-search','function(){return this.value}'),term);
    await delay(100);return list();
  };
  if(!baseline){
    await click('#open-timeline');
    await screenshot('timeline-empty');
    await click('#sync-minus');
    assert.equal(await delayRead(),'-50 мс');
    await click('#sync-zero');assert.equal(await delayRead(),'0 мс');
    for(let i=0;i<5;i++)await click('#sync-plus');
    assert.equal(await delayRead(),'+250 мс');
    await waitFor(async()=> (await list())?.length>=2,'two ready while paused',55000);
    assert.equal((await probe.timing()).starts.length,0);
    console.log('PASS paused preparation',await list());
    await screenshot('prepared');
    if(nonSeekable){
      await click('#phrase-list button');
      await waitFor(async()=>/не поддерживает/.test(await status()),'unseekable feedback');
      assert.equal(await evaluate(page,'media.currentTime'),0);
      console.log('PASS unavailable seek was explained');
      await click('#back-timeline');await click('#start-dub');
      return;
    }
    await evaluate(page,'media.currentTime=5');
    await waitFor(()=>evaluate(page,'!media.seeking'),'seek');
  } else {
    await delay(2500);
  }
  await evaluate(page,'media.play()');
  try{
    await waitFor(async()=>(await evaluate(page,'media.currentTime>31.5')) && (await probe.timing()).ended>=4,'all turns complete',55000);
  }catch(e){console.error('speech diagnostic',await status(),JSON.stringify(await probe.timing()),baseline?null:await list());throw e;}
  await delay(130);
  const trace=await probe.timing();
  await probe.verify(join(capture,'rendered.pcm'));
  await evaluate(page,'media.pause()');
  const report={trace,fullFetches};
  if(!baseline){
    report.transcript=await list();
    console.log('Lines',report.transcript);
    // Four turns. Pauses between sentences split the turns into seven phrases.
    assert.equal(report.transcript.length,7);
    assert.equal(trace.starts.length,7);
    if(!withLegacyModule){
      console.log('presets',trace.starts.map(t=>t.preset).join(','));
      assert.deepEqual(trace.starts.map(t=>t.preset),
        ['m','m','f','m','m','f','f'].map(s=>'ru-voca-'+s));
      assert.deepEqual(trace.starts.map(t=>t.role),[1,1,2,1,1,2,2]);
      await screenshot('cast');
    }
    assert(trace.starts.every(start=>start.offset<.05),'no clipped openings');
    for(const [i,t] of report.transcript.entries()){
      const delta=trace.starts[i].time-Number(t[0]);
      assert(Math.abs(delta-.25)<.12,'skew for '+i+'='+delta);
      if(!withLegacyModule)assert(t[1].includes('Голос '+[1,1,2,1,1,2,2][i]),t[1]);
    }
    const match=await search('СИНИЙ');
    assert.equal(match.length,1);assert(match[0][1].includes('notebook'));
    const end=await search('work');
    assert.equal(end.length,1);
    await screenshot('query');
    await click('#phrase-list button');
    await delay(400);
    console.log('seek after click',await evaluate(page,'[media.currentTime,media.paused,media.seeking,...[media.seekable,media.buffered].map(r=>Array.from({length:r.length},(_,i)=>[r.start(i),r.end(i)]))]'),await status());
    await waitFor(()=>evaluate(page,'media.currentTime>21 && media.currentTime<22.5 && !media.seeking'),'jump',6500);
    assert(await evaluate(page,'media.paused'));
    assert.equal((await search('нет такого фрагмента')).length,0);
    await screenshot('no-match');
    await search('');
    await click('#sync-zero');
    for(let n=0;n<4;n++)await click('#sync-minus');
    await evaluate(page,'media.currentTime=12');
    await waitFor(()=>evaluate(page,'!media.seeking'),'backward');
    await evaluate(page,'media.play()');
    await waitFor(async()=>(await probe.timing()).starts.length>7,'advanced speech');
    const final=await probe.timing();
    report.negative=final.starts[7].time-Number(report.transcript[2][0]);
    assert(Math.abs(report.negative+.2)<.12,'negative delay '+report.negative);
    await evaluate(page,'media.pause()');
    await click('#back-timeline');await click('#start-dub');
    if(library) {
      // Save what the player actually heard. Use only a synthetic HTTPS site.
      await click('#open-timeline');
      await click('#keep-phrases');
      await waitFor(async()=>/В локальном индексе фраз: 7/.test(await status()),'real saved phrases',7500);
      const seen=await readControl('#keep-phrases','function(){const r=this.getBoundingClientRect();return {width:r.width,expanded:!this.closest("#details").hidden,focus:this.getRootNode().activeElement===this}}');
      console.log('Post-save panel',seen);
      assert(seen.expanded&&seen.focus&&seen.width>0,'panel stays open after saving');
      await screenshot('kept');
      const {targetId}=await browser.send('Target.createTarget',{url:'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/research.html'});
      const searchTab=await connect((await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(x=>x.id===targetId),'search tab')).webSocketDebuggerUrl);
      try {
        await waitFor(()=>evaluate(searchTab,'document.querySelector("#places [data-group=video]")&&!document.getElementById("capacity").disabled'),'search ready');
        await evaluate(searchTab,"document.querySelector('#places [data-group=video]').click();get('query').value='Синий';get('search').requestSubmit()");
        await waitFor(()=>evaluate(searchTab,"document.querySelectorAll('#results [data-type=video] button').length===1"),'indexed dialog');
        assert.equal(await evaluate(searchTab,"document.querySelector('#results').innerText.toLowerCase().includes('notebook')"),true);
        await evaluate(searchTab,"document.querySelector('#results [data-type=video] button').click()");
        const time=Number(match[0][0]);
        await waitFor(()=>evaluate(page,'!media.seeking&&Math.abs(media.currentTime-'+time+')<0.24'),'return from index',8000);
        const reached=await evaluate(page,'[document.visibilityState,media.currentTime,media.paused]');
        assert.equal(reached[0],'visible');assert.equal(reached[2],true);
        report.index={saved:7,match:'Синий',time,reached:reached[1],paused:reached[2]};
        console.log('PASS saved lookup',report.index);
      } finally {searchTab.close();await browser.send('Target.closeTarget',{targetId});}
    }
  }
  await writeFile(join(capture,'dialogue.json'),JSON.stringify(report,null,2)+'\n');
  console.log('PASS dialogue',JSON.stringify(report));
  }
  await checkDialogue();
}finally{
  await closeNativeTestBrowser(child,browser,page?[page]:[]);
  server?.closeAllConnections();
  server?.close();
  await removeNativeTestProfile(profile);
}
