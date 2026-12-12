import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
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
const sample='hr12-test-'+Date.now()+'.webm';
if (saveTest) console.log('fixture',sample);
const video=await readFile(file);
const server=createServer((req,res)=>{
 if(req.url.endsWith('.webm')){
   res.writeHead(200,{'Content-Type':'video/webm','Content-Length':video.length});res.end(video);return;
 }
 res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
 res.end('<!doctype html><body style="margin:32px"><video id="media" controls width="800" height="530" loop src="/'+sample+'" ></video>'+
 (req.url==='/text'?'<script>const tr=media.addTextTrack("subtitles","Test","en");tr.mode="hidden";tr.addCue(new VTTCue(0,37,"The green chair is empty."));</script>':''));
});
const profile=await mkdtemp(join(tmpdir(),'studio-test-'));
let browser,page,child;
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const baseUrl='http://127.0.0.1:'+server.address().port;
 const extensionArgs=[];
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
  const target = await waitFor(async () =>
    (await (await fetch(endpoint + '/json/list')).json()).find(tab =>
      tab.type === 'page' && tab.url === 'about:blank'), 'initial tab');
  page = await connect(target.webSocketDebuggerUrl);
  await page.send('DOM.enable');
  const probe=await voiceProbe(page);
  if(saveTest){
    await mkdir(join(profile,'artifacts'));
    await browser.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:join(profile,'artifacts')});
  }

  async function visit(path) {
    await page.send('Page.navigate', {url: baseUrl + path});
    await waitFor(() => evaluate(page,
        `location.pathname === ${JSON.stringify(path)} &&
          document.querySelector('#media')?.readyState >= HTMLMediaElement.HAVE_METADATA`),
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
    }
    console.log('PASS',name,r);
  }
  for(const path of ['/text','/live']){
    probe.reset();
    await visit(path);
    await click('#toggle');
    await click('#translate');
    if (path==='/text'){
      await checkPanel('translate-ready');
      assert.equal(await readControl('#export','function(){return this.hidden}'),true);
      await click('#dub-options');
      await checkPanel('translate-options');
      await click('#back-config');
      assert.equal(await readControl('#dub-options','function(){return this.matches(":focus")}'),true);
    }
    await delay(1500);
    await readControl('#start-dub','function(){this.scrollIntoView({block:"center"});}');
    await probe.attach();
    await click('#start-dub');
    let result='';
    try{
      result=await waitFor(async()=>await readControl('#transcript','function(){return this.textContent}'),'translated phrase',90000);
      console.log('PASS',path,result);
      assert.match(result,/[а-яё]/i);
      assert.equal(await readControl('#captions','function(){return this.hidden}'),false);
      await waitFor(()=>evaluate(page,'document.querySelector("#media").volume<0.5'), 'voice ducking');
      if(capture && capture!=='--save'){
        await readControl('#back-dub','function(){this.scrollIntoView({block:"start"});}');
        await delay(120);
        if(process.argv.includes('--check-width')){
          const overflow=await readControl('#details','function(){return this.scrollWidth-this.clientWidth;}');
          assert.ok(overflow<=1,'panel overflow: '+overflow);
          console.log('PASS no panel overflow');
        }
        const {data}=await page.send('Page.captureScreenshot');
        await writeFile(join(capture,'translate-'+path.slice(1)+'.png'),Buffer.from(data,'base64'));
      }
      await probe.verify(capture?join(capture,'rendered-'+path.slice(1)+'.pcm'):undefined);
      await evaluate(page,'document.querySelector("#media").pause()');
      await waitFor(()=>evaluate(page,'document.querySelector("#media").volume===1'), 'pause restores volume');
      await waitFor(()=>readControl('#captions','function(){return this.hidden}'),'pause clears captions');
      await readControl('#start-dub','function(){this.scrollIntoView({block:"center"});}');
      await click('#start-dub');
      await delay(300);
      assert.equal(await evaluate(page,'document.querySelector("#media").volume'),1);
      if(path==='/text' && saveTest){
        const press=async selector=>{
          await readControl(selector,'function(){this.scrollIntoView({block:"center"});}');
          await click(selector);
        };
        await press('#export');
        await checkPanel('translate-export');
        await press('#save-srt');
        const srt=await waitFor(()=>readFile(join(profile,'artifacts','HrenOvium.srt'),'utf8'),'SRT export');
        assert.match(srt,/00:00:00,000 --> 00:00:37,000/);
        assert.match(srt,/The green chair is empty/);
        assert.match(srt,/[а-яё]/i);
        console.log('PASS bilingual SRT with timestamps');
        await press('#render');
        await waitFor(async()=>/^Сохранено.*\.mkv$/i.test(await status()),'native render',60000);
        console.log('PASS',await status());
        await press('#back-exports');
        await readControl('#back-dub','function(){this.scrollIntoView({block:"start"});}');
        await click('#back-dub');
        await click('#formats');
        await readControl('#save-file','function(){this.scrollIntoView({block:"center"});}');
        await click('#save-file');
        await waitFor(async()=>/^Сохранено.*\.webm$/i.test(await status()),'native download',45000);
        console.log('PASS',await status());
      }
      if(path==='/text' && checkNotes) {
        if (await controlPoint('#back-files')) await click('#back-files');
        if (await controlPoint('#back-dub')) await click('#back-dub');
        if (await readControl('#details','function(){return this.hidden}'))await click('#toggle');
        await readControl('#video-note','function(){this.scrollIntoView({block:"center"});}');
        await click('#video-note');
        const target = await waitFor(async () =>
          (await (await fetch(endpoint + '/json/list')).json()).find(tab =>
              tab.type === 'page' && tab.url.startsWith(
                  'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/notebook.html')), 'notebook');
        const note=await connect(target.webSocketDebuggerUrl);
        try {
          await waitFor(()=>evaluate(note,'!location.search && document.querySelector("#editor")?.hidden === false'),
              'video note persisted');
          const [original,translated,time]=await evaluate(note,
              '[document.querySelector("#quote").value,document.querySelector("#translation").value,document.querySelector("#jump-video").innerText]');
          assert.match(original,/The green chair is empty/);
          assert.equal(translated,result);
          assert.match(time,/\d+:\d\d/);
          if(capture){
            const {data}=await note.send('Page.captureScreenshot');
            await writeFile(join(capture,'translated-notebook.png'), Buffer.from(data,'base64'));
          }
          console.log('PASS translated notebook, original and timestamp',time,translated);
          await browser.send('Target.closeTarget',{targetId:target.id});
        } finally { note.close(); }
        await page.send('Page.bringToFront');
      }
    }finally{
      console.log('Last status',path,await status());
    }
  }
}finally{
  await closeNativeTestBrowser(child,browser,page?[page]:[]);
  server.closeAllConnections();
  server.close();
  await removeNativeTestProfile(profile);
}
