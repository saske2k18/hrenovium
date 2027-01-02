import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {randomUUID, createHash, generateKeyPairSync} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe, ...options] = process.argv.slice(2);
assert(exe, 'Usage: node verify-recording-tab.mjs CHROME_EXE [--source=DIR] [--capture=DIR]');
const source = options.find(s => s.startsWith('--source='))?.slice(9);
const capture = options.find(s => s.startsWith('--capture='))?.slice(10);
// Only the freshly created fixture tab can match the capture selector.
// This test never selects a desktop, window or microphone.
const profile = await mkdtemp(join(tmpdir(), 'hr-recording-test-'));
const downloadPath = join(profile, 'fixture-files');
const tabs = [];
const title = 'HrenOvium-Recording-Fixture-' + randomUUID();
const tone = options.includes('--tone');
const server = createServer((req, res) => {
  if(req.url !== '/') return res.writeHead(404).end();
  res.writeHead(200, {'Content-Type':'text/html;charset=UTF-8'}).end(`<!doctype html>
  <title>${title}</title><style>
  body {margin:0; background:#174047; color:#f4ffd8; font:600 36px/1.5 system-ui}
  div {position:fixed;left:8%;top:18%}i{display:block;width:40px;height:40px;border-radius:20px;
  background:#eacb4a;animation:run 1.8s alternate infinite linear}
  @keyframes run {to {transform:translateX(58vw)}}
  </style><div><h1>Проверка записи</h1><i></i><p>Движение во вкладке</p></div>
  <script>document.addEventListener('click',async()=>{
    const audio=new AudioContext(), osc=audio.createOscillator(), gain=audio.createGain();
    gain.gain.value=.05;osc.frequency.value=510;osc.connect(gain);gain.connect(audio.destination);
    osc.start();window.tone=audio;await audio.resume();
  },{once:true})</script>`);
});
await new Promise(resolve=>server.listen(0,'127.0.0.1', resolve));
let proc;
let browser;
try {
  const args = ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-renderer-backgrounding', '--use-fake-device-for-media-stream', '--disable-audio-output', '--disable-audio-input',
    '--deny-permission-prompts', '--disable-background-networking',
    '--auto-select-tab-capture-source-by-title=' + title,
    '--window-size=1120,760', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--lang=ru', '--remote-debugging-port=0', '--user-data-dir=' + profile];
  let id = 'ndhjhjmpgogamhnpmmbofookpjppfdln';
  if (source) {
    // Opt-in source mode uses the three production assets in a throwaway
    // extension with no host or tab-capture grants. No build tree is edited.
    const ext = join(profile, 'fixture-extension');
    await mkdir(ext);
    for (const file of ['record.js', 'record.css', 'record.html']) {
      await copyFile(join(resolve(source), file), join(ext, file));
    }
    const key = generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey
        .export({format: 'der', type: 'spki'});
    id = [...createHash('sha256').update(key).digest('hex').slice(0, 32)]
        .map(n => String.fromCharCode(97 + parseInt(n, 16))).join('');
    await writeFile(join(ext, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Recording fixture', version: '1.0',
      key: key.toString('base64'), permissions: ['tabs', 'downloads'],
    }));
    args.push('--load-extension=' + ext);
  }
  const url = 'chrome-extension://' + id + '/record.html';
  await mkdir(downloadPath);
  // Keep the browser's real download delegate so filename conflicts are
  // handled by 'uniquify'. A CDP path override bypasses conflict resolution.
  await mkdir(join(profile, 'Default'));
  await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
    download: {default_directory: downloadPath, prompt_for_download: false},
  }));
  proc = spawn(resolve(exe), [...args, 'about:blank'], {windowsHide: true, stdio: 'ignore'});
  const endpoint = await waitFor(async () => 'http://127.0.0.1:' +
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
  browser = await connect((await (await fetch(endpoint + '/json/version')).json()).webSocketDebuggerUrl);
  const targets = async () => (await fetch(endpoint + '/json/list')).json();

  async function open(url) {
    const {targetId} = await browser.send('Target.createTarget',{url});
    const target = await waitFor(async () => (await targets()).find(t=>t.id===targetId),'fixture target');
    const page=await connect(target.webSocketDebuggerUrl);
    tabs.push(page);
    await waitFor(()=>evaluate(page,'document.readyState==="complete" && location.href==='+JSON.stringify(url)),url);
    await page.send('Page.bringToFront');
    return page;
  }
  async function clickAt(p,x,y) {
    for(const type of ['mousePressed','mouseReleased']){
      await p.send('Input.dispatchMouseEvent',{type,x,y,button:'left',buttons:type==='mousePressed'?1:0,clickCount:1});
    }
  }
  const fixture = await open('http://127.0.0.1:'+server.address().port+'/');
  assert.equal(await evaluate(fixture,'document.title'),title);
  if(tone){
    await clickAt(fixture,188,183);
    await waitFor(()=>evaluate(fixture,'window.tone?.state==="running"'),'local generated tone');
  }
  const page=await open(url);
  const read=s=>evaluate(page,s);
  const click=async id=>{
    await page.send('Page.bringToFront');
    await waitFor(()=>read('!document.hidden && document.hasFocus()'),'focus recording controls');
    const point=await read(`(()=>{
      const e=document.getElementById(${JSON.stringify(id)});
      if(!e?.offsetWidth||e.disabled||micOn.checked)throw Error('Control unavailable or microphone not off');
      e.scrollIntoView({block:'center'});
      const r=e.getBoundingClientRect();
      return [r.left+r.width/2,r.top+r.height/2];
    })()`);
    await clickAt(page,...point);
  };
  await waitFor(()=>read('!setup.hidden'),'setup');
  assert(await read('!micOn.checked && !sound.checked && /native code/.test(navigator.mediaDevices.getDisplayMedia.toString())'));
  if(tone) await click('sound');
  assert.equal(await read('sound.checked'),tone);
  assert.equal(await evaluate(fixture,'document.title'),title);
  await click('start');
  try {
    await waitFor(()=>read('!live.hidden'),'real tab capture',22000);
    const origin=await read("document.getElementById('source').textContent");
    console.log('Capture source',origin);
    assert.match(origin,/вкладк/i);
    await delay(3050);
    await click('stop');
    await waitFor(()=>read('!review.hidden && player.readyState>=2 && player.duration>0'),'review');
    const result=await read(`(async()=>{
      player.muted=true;
      const frame=async ratio=>{
        player.currentTime=player.duration*ratio;
        await new Promise(resolve=>player.addEventListener('seeked',resolve,{once:true}));
        const canvas=document.createElement('canvas');
        canvas.width=240;canvas.height=132;
        const ctx=canvas.getContext('2d');
        // A paused decoder can complete its seek before the frame is available
        // to canvas. Keep the requested timestamp and wait for an opaque frame.
        // An actual black frame is opaque and still fails both colour checks.
        let pixels;
        const deadline=performance.now()+1500;
        do {
          await new Promise(resolve=>requestAnimationFrame(resolve));
          ctx.drawImage(player,0,0,canvas.width,canvas.height);
          pixels=ctx.getImageData(0,0,240,132).data;
        } while(pixels[3]===0 && performance.now()<deadline);
        if(!pixels[3])throw Error('No decoded frame at '+ratio);
        let x=0,n=0;
        for(let i=0;i<pixels.length;i+=4){
          if(pixels[i]>165 && pixels[i+1]>147 && pixels[i+2]<135){x+=i/4%240;n++}
        }
        // Check the uniform part of the fixture, away from the boundary
        // pixels and the moving dot. Use a small area for lossy WebM.
        const background=[0,0,0];
        for(let row=111;row<119;row++)for(let col=208;col<216;col++){
          for(let c=0;c<3;c++)background[c]+=pixels[(row*240+col)*4+c]/64;
        }
        return {x:x/n,count:n,background:background.map(Math.round)};
      };
      return {duration:player.duration,width:player.videoWidth,height:player.videoHeight,
          summary:summary.textContent,frames:await (async()=>{
            const frames=[];
            for(const fraction of [.08,.24,.39,.55,.72]) frames.push(await frame(fraction));
            return frames;
          })()};
    })()`);
    console.log(JSON.stringify(result));
    for(const f of result.frames){
      assert(f.count>5,'Moving yellow dot reached recording');
      assert(f.background.every((v,i)=>Math.abs(v-[23,64,71][i])<12),'Fixture background');
    }
    const xs=result.frames.map(frame=>frame.x);
    assert(Math.max(...xs)-Math.min(...xs)>12,'Recorded motion');
    assert(result.duration>2.2 && result.duration<7);
    assert(result.summary.includes(result.width+' × '+result.height),'Review shows encoded frame size');
    if(tone)assert.match(result.summary,/звук вкладки/i);else assert.match(result.summary,/без звука/i);
    if(tone){
      result.frequency=await read(`(async()=>{
        const context=new OfflineAudioContext(1,1,24000);
        const media=await (await fetch(player.currentSrc)).arrayBuffer();
        const pcm=(await context.decodeAudioData(media)).getChannelData(0).subarray(12000,60000);
        let edges=0;
        for(let i=1;i<pcm.length;i++) if(pcm[i-1]<0&&pcm[i]>=0) edges++;
        return edges*24000/pcm.length;
      })()`);
      console.log('Recorded tone',result.frequency,'Hz');
      assert(Math.abs(result.frequency-510)<4,'Generated tab audio reached the decoder');
    }
    await click('save');
    await waitFor(()=>read("notice.textContent.includes('Файл сохранён')"),'WebM download');
    const file = (await readdir(downloadPath)).find(name=>name.endsWith('.webm'));
    assert.match(file,/^Запись \d{4}-\d\d-\d\d \d\d-\d\d-\d\d\.webm$/u,'preserve tab recording filename');
    const bytes=await readFile(join(downloadPath,file));
    assert.equal(bytes.subarray(0,4).toString('hex'),'1a45dfa3');
    assert.equal(bytes.includes(Buffer.from('A_OPUS')),tone);
    if(capture){
      await mkdir(capture,{recursive:true});
      const label='real-tab'+(tone?'-audio':'');
      await writeFile(join(capture,label+'.webm'),bytes);
      await writeFile(join(capture,label+'.json'),JSON.stringify(result,null,2));
      await writeFile(join(capture,label+'.png'),Buffer.from((await page.send('Page.captureScreenshot')).data,'base64'));
    }
    console.log('PASS browser picker selected the unique test tab. Decoded motion and saved WebM.');
  } catch(e) {
    console.error(await read("document.body.innerText.slice(0,530)"));
    throw e;
  }
} finally {
  if (proc) await closeNativeTestBrowser(proc,browser,tabs);
  server.closeAllConnections();
  server.close();
  await removeNativeTestProfile(profile);
}
