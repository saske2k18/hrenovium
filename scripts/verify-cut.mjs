import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe, ...options] = process.argv.slice(2);
assert(exe, 'Usage: node verify-cut.mjs CHROME_EXE --source=DIR --capture=OUT --sample=TWELVE_SECOND_MP4 PYTHON MEDIA_DIR');
const source = options.find(s => s.startsWith('--source='))?.slice(9);
const capture = options.find(s => s.startsWith('--capture='))?.slice(10);
const [py,media]=options.slice(-2);
const sample = options.find(s=>s.startsWith('--sample='))?.slice(9);
const portScript = fileURLToPath(new URL('./verify-clip-port.py',import.meta.url));
assert(source && capture && sample && py && media);
const processes=new Map();
const profile = await mkdtemp(join(tmpdir(), 'hr-recording-test-'));
const downloadPath = join(profile, 'fixture-files');
const tabs = [];
let proc;
let browser;
try {
  const args = ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-renderer-backgrounding', '--use-fake-device-for-media-stream', '--mute-audio',
    '--deny-permission-prompts', '--disable-gpu', '--disable-background-networking',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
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
      key: key.toString('base64'), permissions: ['tabs', 'downloads','storage'],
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
  async function attach(predicate) {
    const target = await waitFor(async () => (await targets()).find(predicate), 'extension target');
    const page = await connect(target.webSocketDebuggerUrl);
    tabs.push(page);
    return page;
  }

  // Every click is gated on both input APIs being replaced. The test only
  // produces local drawings and generated sine waves; it never invokes a picker.
  function syntheticSources() {
    if (location.search === '?private') {
      chrome.tabs.getCurrent = async () => ({incognito: true});
    }
    const devices = navigator.mediaDevices;
    if (!devices) return;
    const test = window.fixture = {
      displays: 0, mics: 0, tracks: [], sources: [], timers: [], mode: 'ok',
      shift: 0, storage: 'ok', prompts: [], contexts: [], paused: false,
      cleanup() {
        for (const id of this.timers) clearInterval(id);
        for (const context of this.contexts) void context.close();
        this.contexts = [];
        this.timers = [];
      },
    };
    const nativeEstimate = navigator.storage.estimate.bind(navigator.storage);
    const estimate = () => test.storage === 'full' ? Promise.resolve({quota: 1000, usage: 0}) : nativeEstimate();
    Object.defineProperty(navigator.storage, 'estimate', {value: estimate});
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function(value, key) {
      if (test.storage === 'fail' && this.name === 'recording' && key === 2) {
        throw new DOMException('Simulated disk limit', 'QuotaExceededError');
      }
      return add.call(this, value, key);
    };
    const now = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', {value: () => now() + test.shift});
    function tone(hz) {
      const ctx = new AudioContext();
      test.contexts.push(ctx);
      const osc = ctx.createOscillator();
      const receiver = ctx.createMediaStreamDestination();
      const gain = ctx.createGain();
      gain.gain.value = .15;
      osc.frequency.value = hz;
      osc.connect(gain).connect(receiver);
      osc.start();
      void ctx.resume();
      return receiver.stream.getAudioTracks()[0];
    }
    function video() {
      const canvas = document.createElement('canvas');
      canvas.width = 960;
      canvas.height = 540;
      const c = canvas.getContext('2d');
      let n = 0;
      const draw = () => {
        n++;
        c.fillStyle = '#e2e8ee';
        c.fillRect(0, 0, 960, 540);
        c.fillStyle = '#fff';
        c.beginPath();
        c.roundRect(122, 80, 716, 380, 18);
        c.fill();
        c.fillStyle = '#152635';
        c.font = '600 30px Segoe UI';
        c.fillText('Календарь команды', 166, 157);
        c.font = '23px Segoe UI';
        c.fillText('Среда, 18 марта', 168, 205);
        c.fillStyle = '#def0e9';
        c.fillRect(166, 251, 628, 58);
        c.fillStyle = '#1b5b42';
        c.fillText('10:30    Встреча по проекту', 185, 288);
        c.fillStyle = '#29599b';
        c.fillText('14:00    Тестирование прототипа', 185, 375);
        c.fillRect(166, 408, 30 + (n * 6) % 596, 6);
      };
      draw();
      test.timers.push(setInterval(draw, 40));
      const [track] = canvas.captureStream(25).getVideoTracks();
      const settings = track.getSettings.bind(track);
      track.getSettings = () => ({...settings(), displaySurface: test.mode === 'monitor' ? 'monitor' : 'browser'});
      test.video = track;
      return track;
    }
    async function display(options) {
      test.displays++;
      test.prompts.push(options);
      if (test.mode === 'refuse') throw new DOMException('Canceled', 'NotAllowedError');
      if (test.mode === 'pending') await new Promise(resolve => { test.accept = resolve; });
      const tracks = [video()];
      if (options.audio && test.mode !== 'noaudio') tracks.push(tone(440));
      test.tracks.push(...tracks);
      test.sources.push(...tracks);
      return new MediaStream(tracks);
    }
    async function voice() {
      test.mics++;
      if (test.mode === 'deny') throw new DOMException('Denied', 'NotAllowedError');
      if (test.mode === 'pendingMic') await new Promise(resolve => { test.acceptMic = resolve; });
      const mic = tone(880);
      test.sources.push(mic);
      test.tracks.push(mic);
      return new MediaStream([mic]);
    }
    Object.defineProperties(devices, {
      getDisplayMedia: {value: display}, getUserMedia: {value: voice},
    });
    test.safe = () => navigator.mediaDevices.getDisplayMedia === display &&
        navigator.mediaDevices.getUserMedia === voice;
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function(interval) {
      test.tracks.push(...this.stream.getTracks());
      test.recorder = this;
      return start.call(this, interval);
    };
    test.closed = () => test.tracks.every(t => t.readyState === 'ended');
    test.end = () => {
      test.video.stop();
      test.video.dispatchEvent(new Event('ended'));
    };
    test.probe = () => new Promise((resolve, reject) => {
      const request = indexedDB.open('hrenovium-screen-recording');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const read = db.transaction('recording').objectStore('recording').get(0);
        read.onsuccess = () => { resolve(read.result || null); db.close(); };
        read.onerror = () => reject(read.error);
      };
    });
  }

  const errors = [];
  function transport() {
    // This disposable extension does not request nativeMessaging. No production
    // service or profile is reachable. The test binding accepts clip actions only.
    const listeners = new Map();
    window.stubReply = ({key,body}) => {
      const conn=listeners.get(key);
      if(!conn)return;
      if(body===null){listeners.delete(key);conn.disconnect?.();}
      else conn.message?.(body);
    };
    Object.defineProperty(chrome.runtime,'connectNative',{value:name=>{
      if(name!=='org.hrenovium.studio')throw Error('wrong service');
      const key=crypto.randomUUID(), channel={};
      listeners.set(key,channel);
      window.portOpens=(window.portOpens||0)+1;
      return {
        onMessage:{addListener(fn){channel.message=fn;}},
        onDisconnect:{addListener(fn){channel.disconnect=fn;}},
        postMessage(body){
          if(!listeners.has(key))throw Error('closed');
          window._clipTestPort(JSON.stringify({key,body,mode:window.fixtureMode}));
        },
        disconnect(){
          listeners.delete(key);
          window._clipTestPort(JSON.stringify({key,body:null}));
        },
      };
    }});
  }
  async function bind(page){
    await page.send('Runtime.addBinding',{name:'_clipTestPort'});
    await page.send('Page.addScriptToEvaluateOnNewDocument',{source:'('+transport.toString()+')()'});
    page.on('Runtime.bindingCalled',({payload})=>{
      const {key,body,mode} = JSON.parse(payload);
      const deliver=msg=>evaluate(page,'stubReply('+JSON.stringify({key,body:msg})+')').catch(()=>{});
      if(!body){
        processes.get(key)?.stdin.end();
        return;
      }
      assert(/^clip\.(begin|chunk|finish|pull|save)$|^cancel$/.test(body.action));
      assert(!('path' in body || 'file' in body || 'name' in body || 'url' in body));
      if(mode==='drop')return void deliver(null);
      if(mode==='old')return void deliver({id:body.id,error:'Команда не поддерживается.'});
      let child=processes.get(key);
      if(!child){
        assert.equal(body.action,'clip.begin');
        child=spawn(py,['-I','-B',portScript,mode==='missing'?join(profile,'no-media'):media,profile],
                    {stdio:['pipe','pipe','inherit'],windowsHide:true});
        processes.set(key,child);
        let buffered=Buffer.alloc(0);
        child.stdout.on('data',data=>{
          buffered=Buffer.concat([buffered,data]);
          while(buffered.length>=4){
            const n=buffered.readUInt32LE(0);assert(n<1_000_000);
            if(buffered.length<4+n)break;
            void deliver(JSON.parse(buffered.subarray(4,n+4)));
            buffered=buffered.subarray(n+4);
          }
        });
        child.once('exit',code=>{
          if(code!==0)errors.push('port exit '+code);
          processes.delete(key);
          void deliver(null);
        });
      }
      const raw=Buffer.from(JSON.stringify(body));
      assert(raw.byteLength<300_000);
      const size=Buffer.alloc(4);
      size.writeUInt32LE(raw.length);
      child.stdin.write(Buffer.concat([size,raw]));
    });
  }

  async function open(suffix = '') {
    const {targetId} = await browser.send('Target.createTarget', {url: 'about:blank'});
    const tab = await attach(target => target.id === targetId);
    await tab.send('Runtime.enable');
    await bind(tab);
    tab.on('Runtime.exceptionThrown', ({exceptionDetails}) =>
      errors.push(exceptionDetails.exception?.description || exceptionDetails.text));
    await tab.send('Page.enable');
    await tab.send('Page.addScriptToEvaluateOnNewDocument', {source: '(' + syntheticSources.toString() + ')()'});
    await tab.send('Page.navigate', {url: url + suffix});
    await waitFor(() => evaluate(tab, "!!document.querySelector('#start') && window.fixture?.safe()"),
        'synthetic input guards');
    return {tab, targetId};
  }
  const privateTab = await open('?private');
  await waitFor(() => evaluate(privateTab.tab, "pending.textContent.includes('недоступна')"), 'private mode blocked');
  assert(await evaluate(privateTab.tab, "setup.hidden && fixture.displays === 0"));
  await browser.send('Target.closeTarget', {targetId: privateTab.targetId});
  let {tab, targetId} = await open();
  const read = expression => evaluate(tab, expression);
  const view = id => waitFor(() => read("!document.getElementById('" + id + "').hidden"), id);
  const input = (type, x, y) => tab.send('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
  });
  async function click(id) {
    const [x, y] = await read(`(() => {
      if (!window.fixture?.safe()) throw Error('Synthetic devices are required');
      const el = document.getElementById(${JSON.stringify(id)});
      if (el.disabled || !el.offsetWidth) throw Error('Hidden or disabled: ' + el.id);
      el.scrollIntoView({block:'nearest'});
      const r = el.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    })()`);
    await input('mousePressed', x, y);
    await input('mouseReleased', x, y);
  }
  async function render(name, width = 1280, scheme = 'light', forced = false) {
    await tab.send('Emulation.setDeviceMetricsOverride', {
      width, height: 820, deviceScaleFactor: 1, mobile: false,
    });
    await tab.send('Emulation.setEmulatedMedia',{features: [
      {name:'prefers-color-scheme', value:scheme},
      {name:'forced-colors', value:forced ? 'active' : 'none'},
    ]});
    await delay(110);
    const layout = await read(`(() => {
      const visible = [...document.querySelectorAll('button, input, video')].filter(e => e.offsetWidth);
      return {scroll:document.documentElement.scrollWidth, clips:visible.filter(e => {
        const r = e.getBoundingClientRect();
        return r.left < 0 || r.right > innerWidth || e.clientWidth + 2 < e.scrollWidth;
      }).map(e => e.id)};
    })()`);
    assert(layout.scroll <= width && !layout.clips.length, name + ' layout ' + JSON.stringify(layout));
    if (capture) {
      await mkdir(capture, {recursive: true});
      const shot = await tab.send('Page.captureScreenshot');
      await writeFile(join(capture, name + '.png'), Buffer.from(shot.data, 'base64'));
    }
  }
  async function stopped() {
    await waitFor(() => read('fixture.closed()'), 'all input and output tracks stopped');
    await read('fixture.cleanup()');
  }
  async function remove() {
    await click('discard');
    await click('confirm');
    await view('setup');
    assert.equal(await read('fixture.probe()'), null);
    assert(await read('!micOn.checked && !sound.checked'));
  }
  await view('setup');
  await render('before-setup',1280);
  await click('sound');
  await click('micOn');
  await click('start');
  await view('live');
  await delay(3100);
  await click('stop');
  await view('review');
  await waitFor(()=>read('player.readyState>=2'),'recording preview');
  const draft=await read('fixture.probe()');
  await render('before-review',1280);
  await click('editDraft');
  await view('editor');
  const ready=async()=>{
    await waitFor(()=>read('!editFields.disabled || editInfo.hasAttribute("data-error")'),'duration');
    console.log('metadata',await read('[fileInfo.textContent,editInfo.textContent]'));
    assert.equal(await read('editFields.disabled'),false);
    await delay(1200);
  };
  const set=async(id,value)=>{
    await read('(()=>{const e=document.getElementById('+JSON.stringify(id)+');e.value='+
      JSON.stringify(String(value))+';e.dispatchEvent(new Event("input",{bubbles:true}));'+
      'e.dispatchEvent(new Event("change",{bubbles:true}));})()');
  };
  const finish=async()=>{
    await waitFor(()=>read('work.hidden && editInfo.textContent && !exportClip.disabled'),
        'finished or failed',90000);
    const text=await read('editInfo.textContent');
    console.log(text);
    return text;
  };
  let selected = false;
  await tab.send('Page.setInterceptFileChooserDialog',{enabled:true});
  tab.on('Page.fileChooserOpened',({mode})=>{selected=mode==='selectSingle';});
  const choose=async()=>{
    selected=false;
    await click('pickVideo');
    await waitFor(()=>selected,'file button opened single-file chooser');
    const doc=await tab.send('DOM.getDocument');
    const {nodeId}=await tab.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'#localVideo'});
    await tab.send('DOM.setFileInputFiles',{nodeId,files:[resolve(sample)]});
    await view('editor');
    await ready();
  };
  await ready();
  await set('clipFrom',0.325);
  await set('clipTo',1.875);
  await render('draft',1280);
  await click('watch');
  await waitFor(()=>read('monitor.paused && monitor.currentTime>=1.8'),'range playback');
  await read('exportClip.click()');
  assert.equal(await read('window.portOpens||0'),0);
  await click('exportClip');
  const saved=await finish();
  if(!saved.includes('Сохранено'))await render('draft-failure',1280);
  assert(saved.includes('Сохранено'));
  await render('draft-export',1280);
  await click('backEdit');
  await view('review');
  assert.deepEqual(await read('fixture.probe()'),draft);
  console.log('PASS synthetic recording, playback, explicit save, preserved draft');
  await choose();
  const drag = await read('(()=>{const r=document.getElementById("strip").getBoundingClientRect();return [r.left,r.top+r.height/2,r.width]})()');
  await input('mousePressed',drag[0],drag[1]);
  await input('mouseMoved',drag[0]+drag[2]/4,drag[1]);
  await input('mouseReleased',drag[0]+drag[2]/4,drag[1]);
  await waitFor(()=>read('Math.abs(clipFrom.valueAsNumber-3)<0.2'),'dragged range start');
  const moved = await read('clipFrom.valueAsNumber');
  await read('fromHandle.focus()');
  for(const type of ['keyDown','keyUp']){
    await tab.send('Input.dispatchKeyEvent',{type,key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
  }
  assert(Math.abs(await read('clipFrom.valueAsNumber') - moved - .1) < .001);
  await read('monitor.currentTime=5');
  await waitFor(()=>read('!monitor.seeking'),'mark current frame');
  await click('setTo');
  assert.equal(await read('clipTo.valueAsNumber'),5);
  await click('resetRange');
  assert.equal(await read('clipTo.valueAsNumber'),12);
  await set('clipFrom',4.3);
  await set('clipTo',2.4);
  assert(await read('exportClip.disabled && trial.disabled'));
  await set('clipFrom',1.325);
  await set('clipTo',11.15);
  await set('clipLimit','other');
  await set('limitMb',0);
  assert(await read('exportClip.disabled && trial.disabled'));
  await set('limitMb',1);
  await read('monitor.currentTime=3.5');
  await delay(400);
  await set('sampleSeconds',2);
  await render('movie',1280);
  await render('movie-dark',1280,'dark');
  await render('movie-tablet',790);
  await render('movie-contrast',960,'light',true);
  await render('movie-mobile',390);
  await render('movie-small',320,'dark');
  await render('movie-mid',800);
  await render('movie-back',1280);
  await click('trial');
  await waitFor(()=>read('trialDialog.open || work.hidden && editInfo.hasAttribute("data-error")'),'quality sample',60000);
  assert(await read('trialDialog.open'),await read('editInfo.textContent'));
  await waitFor(()=>read('trialPlayer.readyState>=2 && trialPlayer.duration>1.9 && trialPlayer.duration<2.1'),'quality playback');
  await render('sample',1280);
  await click('closeTrial');
  console.log('PASS UI bounds, quality sample, themes, forced colors and narrow layouts');
  await click('exportClip');
  await waitFor(()=>read('!work.hidden && editInfo.textContent.includes("Кодируем")'),'encoding',45000);
  await render('encoding',1280);
  await click('cancelClip');
  assert((await finish()).includes('отменена'));
  await click('exportClip');
  assert((await finish()).includes('Сохранено'));
  await render('saved',1280);
  await click('backEdit');
  await view('review');
  await choose();
  assert(await read('clipLimit.value==="other" && limitMb.value==="1" && sampleSeconds.value==="2"'));
  for(const mode of ['missing','old','drop']){
    await read('window.fixtureMode='+JSON.stringify(mode));
    await click('exportClip');
    await finish();
    assert(await read('!components.hidden && !backEdit.disabled && !exportClip.disabled'));
    await render(mode,1280);
  }
  assert.deepEqual(await read('fixture.probe()'),draft);
  await click('backEdit');
  await view('review');
  await remove();
  assert(await read('!pickVideo.disabled && !pickVideo.hidden'));
  await choose();
  assert.equal(await read('fixture.probe()'),null);
  await waitFor(()=>processes.size===0,'ports closed',10000);
  assert.deepEqual(errors,[]);
  console.log('PASS size cap, cancellation, retained preference, missing/old/disconnected services');
} finally {
  for(const child of processes.values())child.stdin.end();
  if (proc) await closeNativeTestBrowser(proc, browser, tabs);
  await removeNativeTestProfile(profile);
}
