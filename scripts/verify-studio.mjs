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
import {video as sendRangedVideo} from './desktop-fixture.mjs';
const [exe,file,arg]=process.argv.slice(2);
const capture=arg?.startsWith('--')?undefined:arg;
const saveTest = process.argv.includes('--save');
const checkNotes = process.argv.includes('--notes');
const voiceId=process.argv.find(s=>s.startsWith('--voice='))?.slice(8);
const timing=process.argv.includes('--timing');
const interrupt=process.argv.find(s=>s.startsWith('--hold-action='))?.split('=')[1];
if(interrupt)assert(timing && ['paused','stop','seek','play'].includes(interrupt));
const aheadTrial=process.argv.includes('--ahead') &&
    (process.argv.includes('--origin') || process.argv.includes('--hold') ||
     (process.argv.includes('--ad-hint') && !process.argv.includes('--late-start')));
const hold=(timing || aheadTrial) && (!!interrupt||process.argv.includes('--hold'));
const warm=timing && !hold && process.argv.includes('--warm');
const baseline=process.argv.includes('--before');
const preview=process.argv.includes('--preview');
const resumeLive=process.argv.includes('--resume-live');
const method=process.argv.includes('--ahead')?'ahead':resumeLive||process.argv.includes('--speech')?'live':null;
const cache=process.argv.includes('--cache');
const blob=process.argv.includes('--blob');
let fullFetches=0;
if(capture)await mkdir(capture,{recursive:true});
const sample='hr12-test-'+Date.now()+'.webm';
if (saveTest) console.log('fixture',sample);
const video=await readFile(file);
const server=createServer((req,res)=>{
 if(req.url.endsWith('.webm')){
   if(timing)return sendRangedVideo(req,res,video);
   if(req.headers['sec-fetch-dest']==='empty')fullFetches++;
   res.writeHead(200,{'Content-Type':'video/webm','Content-Length':video.length,
     'Cache-Control':cache?'public,max-age=600':'no-store'});res.end(video);return;
 }
 res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
 res.end('<!doctype html><body style="margin:32px"><video id="media" controls width="800" height="530" loop src="/'+sample+'" ></video>'+
 (blob?'<script>fetch("/'+sample+'").then(r=>r.blob()).then(b=>{media.src=URL.createObjectURL(b)})</script>':'')+
 (req.url==='/timing'?'<script>const tr=media.addTextTrack("subtitles","Test","en");tr.mode="hidden";tr.addCue(new VTTCue(8,10.6,"Hello, welcome to the world of science."));tr.addCue(new VTTCue(12,16,"The green chair is empty."));</script>':'')+
 (req.url==='/text'?'<script>const tr=media.addTextTrack("subtitles","Test","en");tr.mode="hidden";tr.addCue(new VTTCue(0,37,"The green chair is empty."));</script>':''));
});
const profile=await mkdtemp(join(tmpdir(),'studio-test-'));
let browser,page,child;
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const baseUrl='http://127.0.0.1:'+server.address().port;
 const extensionArgs=[];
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
  const adHint=process.argv.includes('--ad-hint');
  if(adHint){
    const {targetId}=await browser.send('Target.createTarget',{url:'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html'});
    const fixture=await connect((await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(x=>x.id===targetId),'settings')).webSocketDebuggerUrl);
    await waitFor(()=>evaluate(fixture,'!!document.querySelector("#speechAdHints")'),'local hint controls');
    await evaluate(fixture,'chrome.storage.local.set({speechAdHints:true,skipSponsors:true})');
    await browser.send('Target.closeTarget',{targetId});fixture.close();
  }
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
  for(const path of timing?['/timing']:preview?['/text']:(method||cache||process.argv.includes('--live-only')?['/live']:['/text','/live'])){
    probe.reset();
    await visit(path);
    await click(blob?'#translate-toggle':'#toggle');
    if(blob){
      assert(!await controlPoint('#formats'));
      assert(!await controlPoint('[data-kind="video"]'));
      await checkPanel('translate-stream');
    }
    await click('#translate');
    if(voiceId || timing || method || preview){
      await click('#dub-options');
      if(method){
        const selected=await readControl('#method','function(){this.value='+JSON.stringify(method)+';this.dispatchEvent(new Event("change"));return this.value}');
        assert.equal(selected,method);
      }
      if(hold){
        assert.equal(await readControl('#first-phrase','function(){this.value="wait";this.dispatchEvent(new Event("change"));return this.value}'),'wait');
      }
      if(voiceId){
        const select=JSON.stringify(voiceId);
        await waitFor(()=>readControl('#voice','function(){return [...this.options].some(o=>o.value==='+select+')}'),'voice '+voiceId,45000);
        await readControl('#voice','function(){this.value='+select+';this.dispatchEvent(new Event("change"))}');
        await checkPanel('selected-'+voiceId.replace(/[^a-z0-9_-]/gi,'_'));
      }
      if(preview){
        await probe.attach();
        await click('#voice-preview');
        await waitFor(async()=>(await probe.timing()).starts.length,'sample playback');
        assert.equal(await readControl('#voice-preview','function(){return this.title}'),'Остановить пример');
        await checkPanel('playing-'+voiceId);
        await probe.verify(capture?join(capture,'preview-'+voiceId+'.pcm'):undefined);
        await waitFor(async()=>await readControl('#voice-preview','function(){return this.title}')==='Прослушать голос','sample complete');
        await click('#voice-preview');
        await waitFor(async()=>(await probe.timing()).starts.length>=2,'second preview');
        await click('#voice-preview');
        await waitFor(async()=>await readControl('#voice-preview','function(){return this.title}')==='Прослушать голос','sample stopped');
        console.log('PASS voice preview, replay and stop',voiceId);
        continue;
      }
      await click('#back-config');
    }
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
    if(timing || aheadTrial){
      // Opening the UI can take longer than the first cue on a loaded
      // machine. Measure cue timing from a controlled playback origin.
      await evaluate(page,'media.pause();media.currentTime=0');
      await waitFor(()=>evaluate(page,'!media.seeking && media.currentTime===0 && media.readyState>=2'),'timing origin');
      await evaluate(page,'media.play()');
      const startTime=await evaluate(page,'media.currentTime');
      console.log('Enable at',startTime);
      assert(startTime<.5,'playback advanced before starting the alignment check');
    }
    if(warm){
      // A separate real cue measures cold-start cost before the 1.25x
      // alignment trial in the same session. Never count it in the cold run.
      await evaluate(page,`(()=>{
        const tr=media.textTracks[0];
        globalThis.primer=new VTTCue(0,7.5,"It is a wonderful day.");
        tr.addCue(primer);
        media.playbackRate=.25;
      })()`);
    }
    if(interrupt==='paused')await evaluate(page,'media.pause()');
    if(adHint) {
      await evaluate(page,`(()=>{
        window.hrHintSeeks = [];
        media.addEventListener('seeking', () => hrHintSeeks.push(media.currentTime));
        return true;
      })()`);
      console.log('Ad playback before translation',await evaluate(page,'media.currentTime'));
    }
    const started=Date.now();
    await click('#start-dub');
    if(interrupt){
      await waitFor(()=>evaluate(page,'media.paused'),'held source',3500);
      if(interrupt==='seek'){
        await evaluate(page,'media.currentTime=2.2');
        await waitFor(()=>evaluate(page,'!media.seeking && media.currentTime>2'),'owner seek');
      }else if(interrupt==='play'){
        await evaluate(page,'media.play()');await delay(200);await evaluate(page,'media.pause()');
      }
      const initial=await evaluate(page,'media.currentTime');
      if(interrupt!=='stop'){
        await waitFor(async()=>!(await readControl('#export','function(){return this.hidden}')),'ready while paused',55000);
        await delay(460);
        assert.equal(await evaluate(page,'media.paused'),true);
        assert(Math.abs(await evaluate(page,'media.currentTime')-initial)<.05);
      }
      await click('#start-dub');
      await waitFor(()=>readControl('#start-dub','function(){return this.textContent==="Начать перевод"}'),'session ended');
      if(interrupt==='stop')await waitFor(()=>evaluate(page,'!media.paused && media.currentTime>.2'),'resume held source');
      await delay(450);
      const after=await evaluate(page,'({paused:media.paused,position:media.currentTime})');
      assert.equal(after.paused,interrupt!=='stop');
      await click('#dub-options');
      assert.equal(await readControl('#first-phrase','function(){return this.disabled}'),false);
      assert.equal((await probe.timing()).starts.length,0);
      const result={action:interrupt,initial,after,configEnabled:true,staleStarts:0};
      if(capture)await writeFile(join(capture,'interruption.json'),JSON.stringify(result,null,2)+'\n');
      console.log('PASS preparation ownership',result);continue;
    }
    let primer;
    if(warm){
      await waitFor(async()=>(await probe.timing()).starts.length,'opening phrase',29000);
      primer={elapsedMs:Date.now()-started,...await probe.timing()};
      console.log('Initial speech before rate trial',JSON.stringify(primer));
      assert(primer.starts[0].time<7.5 && primer.starts.length===1,'opening phrase');
      await evaluate(page,'media.pause();media.textTracks[0].removeCue(primer);media.currentTime=0;media.playbackRate=1');
      await waitFor(()=>evaluate(page,'!media.seeking && media.currentTime===0 && media.readyState>=2 && media.volume===1'),'warm origin');
      await evaluate(page,'media.play()');
    }
    let prebuffer;
    if(hold){
      await waitFor(()=>evaluate(page,'media.paused'),'preparing voice',3500);
      prebuffer={time:await evaluate(page,'media.currentTime')};
      assert(prebuffer.time<1,'video must wait before the first phrase');
      await waitFor(()=>evaluate(page,'!media.paused'),'first prepared voice',75000);
      prebuffer.elapsedMs=Date.now()-started;
      console.log('Prepared before playing',JSON.stringify(prebuffer));
      assert.equal((await probe.timing()).starts.length,0);
    }
    const measured=async()=>{
      const record=await probe.timing();
      if(primer)record.starts=record.starts.slice(1);
      return record;
    };
    if(timing){
      await delay(350);
      await evaluate(page,'media.playbackRate=1.25');
      async function waitForStarts(count,label){
        try {
          await waitFor(async()=>(await measured()).starts.length>=count,label,15000);
        } catch(error) {
          console.error('Playback on timeout',JSON.stringify({probe:await probe.timing(),
            media:await evaluate(page,'({time:media.currentTime,paused:media.paused,ready:media.readyState,tracks:media.textTracks.length})'),
            status:await status(),transcript:await readControl('#transcript','function(){return this.textContent}')}));
          throw error;
        }
      }
      await waitForStarts(1,'first aligned phrase');
      const first=await measured();
      await delay(410);
      await evaluate(page,'media.pause()');
      await waitFor(()=>evaluate(page,'media.volume===1'),'pause restores original volume');
      const paused=await evaluate(page,'media.currentTime');
      await delay(200);
      await evaluate(page,'media.play()');
      await waitForStarts(2,'resume voice');
      await waitForStarts(3,'next cue');
      const event=await measured();
      console.log('Timing',JSON.stringify({paused,primer,prebuffer,...event}));
      if(capture)await writeFile(join(capture,'timing.json'),JSON.stringify({paused,primer,prebuffer,...event},null,2)+'\n');
      if(!baseline){
        assert(Math.abs(first.starts[0].time-8)<.16,'first cue');
        assert(event.starts[1].offset>.18,'resume must not restart the entire line');
        assert(Math.abs(event.starts[2].time-12)<.16,'next cue');
        assert(event.starts.every(item=>Math.abs(item.rate-1)<.01),'preserve pitch');
      }
      await evaluate(page,'media.currentTime=26');
      await waitFor(()=>evaluate(page,'!media.seeking && media.currentTime>=25.9'),'actual media seek');
      await waitFor(()=>evaluate(page,'media.volume===1'),'seek restores original volume');
      await delay(450);
      assert.equal((await measured()).starts.length,3,'no stale playback after seek');
      console.log('PASS pause, seek and stale voice cancellation');
      continue;
    }
    let result='';
    try{
      result=await waitFor(async()=>await readControl('#transcript','function(){return this.textContent}'),'translated phrase',90000);
      console.log('PASS',path,result);
      assert.match(result,/[а-яё]/i);
      assert.equal(await readControl('#captions','function(){return this.hidden}'),false);
      await waitFor(()=>evaluate(page,'document.querySelector("#media").volume<0.5'), 'voice ducking');
      if(adHint){
        const prompt=async()=>{
          const {root}=await page.send('DOM.getDocument',{depth:-1,pierce:true});
          const tree=JSON.stringify(root);
          return tree.includes('Возможная интеграция') && (tree.includes('Вперёд на 15 с')||tree.includes('Пропустить'));
        };
        await waitFor(prompt,'ASR hint visible',4000);
        const t=await evaluate(page,'media.currentTime');
        const seeks=await evaluate(page,'window.hrHintSeeks');
        console.log('Hint on media timeline',t,'seeks',JSON.stringify(seeks));
        assert.deepEqual(seeks,[],'prompt must not auto-skip');
        assert(t<22,'label did not appear during the sponsored phrase');
        console.log('PASS locally recognized speech, explicit hint without automatic seek',t);
      }
      if(resumeLive){
        await delay(500);
        await evaluate(page,'media.pause()');
        await waitFor(()=>evaluate(page,'media.volume===1'),'volume after pause');
        const paused=await evaluate(page,'media.currentTime');
        await delay(400);
        await evaluate(page,'media.play()');
        await delay(400);
        const played=await probe.timing();
        const resumed=played.starts.length===2 && played.starts[1].offset>.25 &&
          played.starts[1].offset<1.6 && Math.abs(played.starts[1].time-paused)<.3;
        if(capture)await writeFile(join(capture,'pause-live.json'),JSON.stringify({paused,resumed,...played},null,2)+'\n');
        console.log('Resume live',JSON.stringify({paused,resumed,...played}));
        if(!baseline)assert(resumed,'speech lost or restarted on pause');
        await evaluate(page,'media.pause();media.currentTime=32');
        await waitFor(()=>evaluate(page,'!media.seeking'),'seek complete');
        await evaluate(page,'media.play()');
        await delay(650);
        assert.equal((await probe.timing()).starts.length,played.starts.length,'old live phrase after seeking');
        assert.equal(await evaluate(page,'media.volume'),1);
        continue;
      }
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
      const observed=await probe.timing();
      if(capture)await writeFile(join(capture,'rendered-'+path.slice(1)+'.json'),JSON.stringify({result,fullFetches,...observed},null,2)+'\n');
      if(path==='/live'){
        const start=observed.starts[0]?.time;
        if(method==='ahead'){
          assert(Math.abs(start-16.33)<.28,'ahead did not align with known speech onset '+start);
          assert.equal(fullFetches,1,'one bounded same-origin fetch');
        }else assert.equal(fullFetches,blob?1:0,'no duplicate download in auto or live mode');
        if(method==='live')assert(start>18.3 && start<26,'unexpected live translation delay '+start);
      }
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
