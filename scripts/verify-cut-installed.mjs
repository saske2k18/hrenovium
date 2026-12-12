// Run only with an installed Preview and an empty evidence directory.
// Uses the bundled component extension and registered StudioHost.
// The sole permanent effect is one generated MP4 in Downloads/HrenOvium.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,capture] = process.argv.slice(2);
assert(exe && capture, 'Usage: node verify-cut-installed.mjs PREVIEW_CHROME_EXE NEW_OUTPUT_DIRECTORY');
assert(/[\\/]HrenOvium[\\/]Preview[\\/]builds[\\/][0-9a-f]{32}[\\/].*chrome\.exe$/i.test(resolve(exe)),
       'Use the installed Preview executable');
await mkdir(capture,{recursive:true});
assert.equal((await readdir(capture)).length,0,'Choose an empty evidence directory');
const profile = await mkdtemp(join(tmpdir(), 'hr-recording-test-'));
const tabs = [];
let proc;
let browser;
try {
  const args = ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-renderer-backgrounding', '--use-fake-device-for-media-stream', '--mute-audio',
    '--deny-permission-prompts', '--disable-gpu', '--disable-background-networking',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--lang=ru', '--remote-debugging-port=0', '--user-data-dir=' + profile];
  const id = 'ndhjhjmpgogamhnpmmbofookpjppfdln';
  const url = 'chrome-extension://' + id + '/record.html';
  args.push('--hrenovium-preview','--personal-update-feed=http://127.0.0.1:1/disabled');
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
    const makeURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      if (blob?.type?.startsWith('video/webm') && blob.size <= 2*1024*1024) test.webm=blob;
      return makeURL(blob);
    };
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
  const {tab} = await open();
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
  await view('setup');
  assert(await read('location.href===' + JSON.stringify(url) +
      ' && chrome.runtime.id===' + JSON.stringify(id) +
      ' && !chrome.extension.inIncognitoContext && typeof chrome.runtime.connectNative==="function"'));
  assert(await read('!pickVideo.hidden && pickVideo.offsetWidth>0'));
  await render('setup',1280);
  await click('sound');
  await click('micOn');
  await click('start');
  await view('live');
  await delay(3300);
  await click('stop');
  await view('review');
  await stopped();
  await waitFor(()=>read('player.readyState>=2 && fixture.webm?.size > 1024'),'synthetic WebM');
  const draft=await read('fixture.probe()');
  assert(draft.done && draft.sound && draft.mic && draft.ms>2600);
  assert(await read('!pickVideo.hidden && pickVideo.offsetWidth>0 && editDraft.offsetWidth>0'));
  await render('recorded',1280);
  // Copy only the WebM blob just generated by the fixture. The input file is
  // under the unique temporary profile and never involves the user's files.
  const data=await read('fixture.webm.arrayBuffer().then(a=>new Uint8Array(a).toBase64())');
  const localFile=join(profile,'generated.webm');
  await writeFile(localFile,Buffer.from(data,'base64'),{flag:'wx'});
  const doc=await tab.send('DOM.getDocument');
  const {nodeId}=await tab.send('DOM.querySelector',{nodeId:doc.root.nodeId,selector:'#localVideo'});
  await tab.send('DOM.setFileInputFiles',{nodeId,files:[localFile]});
  await view('editor');
  const ready=()=>waitFor(()=>read('!editFields.disabled && monitor.readyState>=2'),'video metadata');
  const set=async(id,value)=>{
    await read('(()=>{const e=document.getElementById('+JSON.stringify(id)+');e.value='+
      JSON.stringify(String(value))+';e.dispatchEvent(new Event("input",{bubbles:true}));'+
      'e.dispatchEvent(new Event("change",{bubbles:true}));})()');
  };
  await ready();
  await set('clipLimit','other');
  await set('limitMb',1);
  await set('sampleSeconds',1);
  await set('clipFrom',0.25);
  await set('clipTo',2.45);
  await read('monitor.currentTime=0.4');
  await delay(300);
  await click('trial');
  await waitFor(()=>read('trialDialog.open || work.hidden && editInfo.hasAttribute("data-error")'),
      'native sample',90000);
  assert(await read('trialDialog.open'),await read('editInfo.textContent'));
  await waitFor(()=>read('trialPlayer.readyState>=2 && Math.abs(trialPlayer.duration-1)<0.12'),
      'native sample playback');
  await render('sample',1280);
  await click('closeTrial');
  await click('backEdit');
  await view('review');
  assert.deepEqual(await read('fixture.probe()'),draft);
  console.log('PASS built-in page, generated file, real native preview, no draft changes');
  await click('editDraft');
  await view('editor');
  await ready();
  assert(await read('clipLimit.value==="other" && limitMb.value==="1"'));
  await set('clipFrom',0.35);
  await set('clipTo',2.35);
  await delay(500);
  await render('range',1280,'dark');
  // One explicit real save. Never enumerate, open, relocate or delete downloads.
  await click('exportClip');
  await waitFor(()=>read('work.hidden && editInfo.textContent && !exportClip.disabled'),
      'native save',90000);
  const message=await read('editInfo.textContent');
  console.log(message);
  const found=message.match(/^Сохранено · (Отрывок [\d -]+(?: \(\d+\))?\.mp4) · (\d+):(\d+)\.(\d+) · (\d+) × (\d+) · ([\d\s]+) байт · (со звуком|без звука)$/u);
  assert(found,message);
  const result={folder:'Downloads/HrenOvium',file:found[1],ms:(+found[2]*60 + +found[3])*1000 + +found[4],
      width:+found[5],height:+found[6],bytes:Number(found[7].replace(/\s/g,'')),audio:found[8]==='со звуком'};
  await writeFile(join(capture,'clip-output.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  assert(result.bytes>0 && result.bytes<=1000000 && result.width===960 && result.height===540 &&
         Math.abs(result.ms-2000)<120 && result.audio);
  await render('saved',1280);
  await click('backEdit');
  await view('review');
  assert.deepEqual(await read('fixture.probe()'),draft);
  assert.deepEqual(errors,[]);
  console.log('PASS real native MP4 save. One generated copy in Downloads/HrenOvium, see clip-output.json.');
} finally {
  if (proc) await closeNativeTestBrowser(proc, browser, tabs);
  await removeNativeTestProfile(profile);
}
