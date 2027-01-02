import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe, ...options] = process.argv.slice(2);
assert(exe, 'Usage: node verify-recording.mjs CHROME_EXE [--source=DIR] [--capture=DIR]');
const source = options.find(s => s.startsWith('--source='))?.slice(9);
const capture = options.find(s => s.startsWith('--capture='))?.slice(10);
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
  async function open(suffix = '') {
    const {targetId} = await browser.send('Target.createTarget', {url: 'about:blank'});
    const tab = await attach(target => target.id === targetId);
    await tab.send('Runtime.enable');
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
  assert(await read('!micOn.checked && !sound.checked'));
  await read("document.getElementById('start').click()");
  assert.equal(await read('fixture.displays'), 0);
  await render('setup-narrow', 320);
  await render('setup-contrast', 760, 'dark', true);
  await render('setup-dark', 1440, 'dark');
  await render('setup-light');
  await read("fixture.mode='refuse'");
  await click('start');
  await view('setup');
  assert.equal(await read('fixture.displays'), 1);
  assert.equal(await read('fixture.mics'), 0);
  assert(await read("notice.textContent.includes('не выбран')"));
  await read("fixture.mode='pending'");
  await click('start');
  await waitFor(() => read('!!fixture.accept'), 'pending display request');
  await click('cancel');
  await read('fixture.accept()');
  await view('setup');
  await stopped();
  await read("fixture.mode='deny'");
  await click('micOn');
  await click('start');
  await view('setup');
  assert.equal(await read('fixture.mics'), 1);
  await stopped();
  await read("fixture.mode='pendingMic'");
  await click('micOn');
  await click('start');
  await waitFor(() => read('!!fixture.acceptMic'), 'pending microphone request');
  await read('fixture.end()');
  assert(await read('fixture.closed()'));
  await read('fixture.acceptMic()');
  await view('setup');
  await stopped();
  assert.equal(await read('fixture.probe()'), null);
  console.log('PASS explicit click, canceled picker, permission denial, pending input races');
  await read("fixture.mode='ok'");
  await click('micOn');
  await click('sound');
  await click('start');
  await view('live');
  const prompt = await read('fixture.prompts.at(-1)');
  assert(prompt.audio && prompt.selfBrowserSurface === 'exclude' &&
      prompt.systemAudio === 'exclude' && prompt.windowAudio === 'exclude');
  assert.equal(await read('fixture.recorder.stream.getAudioTracks().length'), 1);
  await waitFor(() => read('fixture.probe().then(x=>x?.count >= 1)'), 'first durable chunk');
  await render('recording-light');
  await click('micLive');
  assert(await read("!fixture.sources.at(-1).enabled && micState.textContent==='Выключен'"));
  await click('pause');
  const paused = await read('clock.textContent');
  assert(await read("fixture.recorder.state==='paused' && fixture.sources.filter(t=>t.kind==='audio'&&t.readyState==='live').every(t=>!t.enabled)"));
  await render('paused-narrow', 320, 'dark');
  await render('paused-dark', 1440, 'dark');
  await delay(1100);
  assert.equal(await read('clock.textContent'), paused);
  await click('pause');
  assert.equal(await read('fixture.recorder.state'), 'recording');
  assert(await read('!fixture.sources.at(-1).enabled'));
  await click('micLive');
  assert(await read('fixture.sources.at(-1).enabled'));
  await delay(1250);
  await click('stop');
  await stopped();
  await view('review');
  await waitFor(() => read('player.readyState >= 2'), 'local WebM playback');
  const probe = await read(`({width:player.videoWidth,height:player.videoHeight,
      duration:player.duration, type:player.currentSrc.split(':')[0]})`);
  console.log('Recorded video', probe, await read('fixture.probe()'));
  assert.equal(probe.type, 'blob');
  assert.equal(probe.width, 960);
  assert.equal(probe.height, 540);
  assert(probe.duration > 1.8 && probe.duration < 6, 'duration reflects active time');
  await read('player.currentTime=player.duration*.68');
  await waitFor(() => read('!player.seeking && player.readyState >= 2'), 'seek in WebM');
  await read('player.muted=true; player.play()');
  await waitFor(() => read('!player.paused && player.currentTime>player.duration*.73'), 'playback advanced');
  await read('player.pause()');
  await delay(650);
  await render('review-dark', 1440, 'dark');
  await render('review-narrow', 390);
  await render('review-light');
  const other = await open();
  await waitFor(() => evaluate(other.tab, "pending.textContent.includes('уже открыта')"),
      'exclusive draft lock');
  await browser.send('Target.closeTarget', {targetId: other.targetId});
  await tab.send('Page.bringToFront');
  await click('save');
  await waitFor(() => read("notice.textContent.includes('Файл сохранён')"), 'download complete');
  const file = (await readdir(downloadPath)).find(name => name.endsWith('.webm'));
  assert.match(file,/^Запись \d{4}-\d\d-\d\d \d\d-\d\d-\d\d\.webm$/u,'preserve recording filename');
  const bytes = await readFile(join(downloadPath, file));
  assert.equal(bytes.subarray(0, 4).toString('hex'), '1a45dfa3');
  assert(bytes.includes(Buffer.from('V_VP8')) && bytes.includes(Buffer.from('A_OPUS')));
  if (capture) await copyFile(join(downloadPath, file), join(capture, 'test-recording.webm'));
  const signal = await read(`(async () => {
    const bytes = Uint8Array.fromBase64(${JSON.stringify(bytes.toString('base64'))});
    const ctx = new OfflineAudioContext(1, 16000, 16000);
    const audio = await ctx.decodeAudioData(bytes.buffer);
    const data = audio.getChannelData(0);
    const strength = (hz, position) => {
      let x = 0, y = 0;
      const length = Math.floor(audio.sampleRate * .45);
      const offset = Math.floor(data.length * position - length / 2);
      for (let i=0; i<length; i++) {
        const angle = 2 * Math.PI * hz * i / audio.sampleRate;
        x += Math.cos(angle) * data[offset+i];
        y += Math.sin(angle) * data[offset+i];
      }
      return Math.hypot(x, y) / length;
    };
    return [.25, .75].map(at => [440,880,620].map(hz => strength(hz, at)));
  })()`);
  for (const [tabLevel, micLevel, noise] of signal) {
    assert(Math.min(tabLevel, micLevel) > Math.max(.002, noise * 10), 'both generated tones in WebM');
  }
  console.log('PASS 440 and 880 Hz detected in downloaded WebM before and after pause');
  await click('save');
  await waitFor(async () => (await readdir(downloadPath)).filter(n=>n.endsWith('.webm')).length===2 &&
      await read("notice.textContent.includes('Файл сохранён')"), 'unique second download');
  assert.deepEqual(await readFile(join(downloadPath, file)), bytes, 'existing file is untouched');
  const copy=file.slice(0,-5)+' (1).webm';
  assert.deepEqual(await readFile(join(downloadPath,copy)),bytes,'unique copy keeps date and contents');
  const remaining=()=>read("chrome.storage.session.get(null).then(s=>Object.keys(s).filter(k=>k.startsWith('hrFileName:')).length)");
  await waitFor(async()=>await remaining()===0,'no saved Blob names');
  await read("chrome.storage.local.set({hrSortFiles:'ru'})");
  await click('save');
  await waitFor(() => read("notice.textContent.includes('Файл сохранён')"),'sorted recording');
  await waitFor(async()=> (await readdir(downloadPath,{recursive:true})).includes(join('Видео',file)),'recording in selected folder');
  assert.deepEqual(await readFile(join(downloadPath,'Видео',file)),bytes,'sorted name and contents');
  await waitFor(async()=>await remaining()===0,'name cleared after sorting');
  await read("chrome.storage.local.remove('hrSortFiles')");
  console.log('PASS recording name, repeated save, selected folder, no temporary names');
  await click('discard');
  await render('remove-confirm');
  await click('keep');
  assert(await read("!review.hidden && !document.querySelector('dialog').open"));
  await tab.send('Page.reload');
  await waitFor(() => read("window.fixture?.safe() && !review.hidden && player.readyState >= 2"), 'open saved draft');
  assert.equal(await read('fixture.displays'), 0);
  await remove();
  console.log('PASS mixed inputs, timer pause, WebM export, duplicate tab lock, draft reopen and deletion');
  await read("fixture.mode='monitor'");
  await click('sound');
  await click('start');
  await view('live');
  assert(await read("fixture.recorder.stream.getAudioTracks().length===0 && " +
      "fixture.sources.at(-1).readyState==='ended' && soundLive.hidden && " +
      "notice.textContent.includes('не передаётся')"));
  await delay(800);
  await read('fixture.end()');
  assert(await read('fixture.closed()'), 'display stop releases all tracks synchronously');
  await stopped();
  await view('review');
  assert(await read("summary.textContent.includes('без звука')"));
  await remove();
  await read("fixture.mode='ok'");
  await click('micOn');
  await click('start');
  await view('live');
  await delay(760);
  await click('pause');
  await read("(() => {const t=fixture.sources.at(-1); t.stop(); t.dispatchEvent(new Event('ended'))})()");
  assert(await read('fixture.closed()'), 'disconnect during pause releases display and microphone');
  await view('review');
  await stopped();
  await remove();
  await read("fixture.storage='fail'");
  await click('start');
  await view('live');
  await view('review');
  await stopped();
  const partial = await read('fixture.probe()');
  assert.equal(partial.count, 1, 'failed second write cannot invalidate the first');
  assert(!partial.done);
  assert(await read("warning.textContent.includes('места')"));
  await waitFor(() => read('player.readyState >= 2'), 'playable interrupted recording');
  await read('player.muted=true; player.play()');
  await waitFor(() => read("player.currentTime>.2"), 'recovered playback advanced');
  await read('player.pause()');
  await delay(550);
  await render('recovered-light');
  await read("fixture.storage='ok'");
  await remove();
  await click('sound');
  await click('start');
  await view('live');
  assert(await read("fixture.recorder.stream.getAudioTracks().length===1 && !soundLive.hidden && micLive.hidden"));
  await waitFor(() => read('fixture.probe().then(x=>x?.count >= 1)'), 'first chunk before simulated backlog');
  await read("fixture.recorder.dispatchEvent(new BlobEvent('dataavailable'," +
      "{data:new Blob([new Uint8Array(16*1024*1024+1)])}))");
  await view('review');
  await stopped();
  assert(await read("warning.textContent.includes('не успевало')"));
  const retained = await read('fixture.probe()');
  assert(!retained.done && retained.bytes < 16*1024*1024);
  await remove();
  await read("fixture.shift=0");
  await click('start');
  await view('live');
  await delay(650);
  await read('fixture.shift=301000');
  await view('review');
  await stopped();
  assert.equal((await read('fixture.probe()')).reason, 'duration');
  await read('fixture.shift=0');
  await remove();
  console.log('PASS source end, unplug during pause, screen audio discarded, interrupted storage, bounded writes, time limit');

  await click('micOn');
  await click('start');
  await view('live');
  await waitFor(() => read('fixture.probe().then(x=>x?.count >= 2)'), 'recorded prefix before tab loss');
  await read(`window.addEventListener('pagehide', () => {
    localStorage.testClosed = String(fixture.closed());
  })`);
  const recovery = await open();
  await browser.send('Target.closeTarget', {targetId});
  tab = recovery.tab;
  await tab.send('Page.bringToFront');
  await view('review');
  assert.equal(await read('localStorage.testClosed'), 'true');
  assert(await read("draft.textContent.includes('Восстановленная') && fixture.displays===0"));
  await waitFor(() => read('player.readyState >= 2'), 'recovered file playback');
  await remove();
  await read("fixture.storage='full'");
  await click('start');
  await waitFor(() => read("pending.textContent.includes('Недостаточно места')"), 'capacity guard');
  await stopped();
  assert.equal(await read('fixture.probe()'), null);
  assert.deepEqual(errors, [], 'no uncaught renderer exceptions');
  console.log('PASS tab close releases tracks, interrupted draft recovered, no overwrite on low quota');
  console.log('Headless test uses only generated streams. OS picker and real devices were not invoked.');
} finally {
  if (proc) await closeNativeTestBrowser(proc, browser, tabs);
  await removeNativeTestProfile(profile);
}
