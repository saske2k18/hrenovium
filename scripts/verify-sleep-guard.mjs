// Manual sleep in one disposable window. The fixture must be a synthetic local
// WebM containing digital silence. Recreate it offline, e.g. with:
// ffmpeg -f lavfi -i testsrc2=size=480x270:rate=15 -f lavfi -i anullsrc=r=48000:cl=mono -t 12 -c:v libvpx -c:a libopus film.webm
// No CDP page session stays attached to a background tab during the click.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe, out, file, mode='manual'] = process.argv.slice(2);
assert(['manual','guard','groups','game','timer','settings'].includes(mode));
const extended=mode!=='manual';
const automatic=['groups','game','timer'].includes(mode);
assert(exe && out && file, 'Usage: node scripts/verify-sleep-guard.mjs CHROME_EXE OUT_DIR SYNTHETIC_WEBM');
const film = await readFile(file);
assert.equal(film.readUInt32BE(), 0x1a45dfa3, 'Expected a WebM fixture');
assert(film.includes(Buffer.from("A_OPUS")) || film.includes(Buffer.from("A_VORBIS")),
  "Attach a silent Opus/Vorbis track (see header). Chromium pauses video-only files in hidden tabs.");
await mkdir(out, {recursive:true});
const profile = await mkdtemp(join(tmpdir(), 'hr-sleep-'));
const events = [];
const hits = {};
const formText = 'Пробный ввод в форму';
const noteText = 'Черновик для проверки сна';
const fixture = {
  plain: '<p>Ordinary background tab</p>',
  pinned: '<p>Pinned</p>',
  selected: '<p>Background selection</p>',
  edited: '<form><textarea id="entry" rows="8" cols="44"></textarea></form>',
  video: '<video id="film" controls loop playsinline width="480" src="/film.webm"></video>' +
    '<script>const v=document.querySelector("video");' +
    'for(const type of ["timeupdate","pause","playing"])v.addEventListener(type,()=>{' +
    'if(document.hidden && v.muted && !v.paused && !v.ended && v.readyState>=2)' +
    'fetch("/tick?time="+v.currentTime,{cache:"no-store"}).catch(()=>{});' +
    '});</script>',
};
if (extended) {
  fixture.locked='<script>navigator.locks.request("test-lock",()=>new Promise(()=>document.title="Held"))</script>';
  fixture.audio='<audio id="audio" controls loop src="/film.webm"></audio>';
  fixture.rtc='<script>const local=new RTCPeerConnection({iceServers:[]}), remote=new RTCPeerConnection({iceServers:[]});'+
    'const channel=local.createDataChannel("fixture");remote.ondatachannel=e=>window.receiver=e.channel;'+
    'async function desc(pc){await pc.setLocalDescription();'+
      'for(let i=0;i<100 && pc.iceGatheringState!=="complete";i++)await new Promise(r=>setTimeout(r,40));'+
      'const sdp=pc.localDescription.sdp.split("\\r\\n").map(line=>line.startsWith("c=IN IP")?"c=IN IP4 0.0.0.0":line).filter(line=>'+
      '!line.startsWith("a=candidate:") || /^a=candidate:\\S+ \\d+ udp \\d+ 127\\.0\\.0\\.1 \\d+ typ host\\b/i.test(line));'+
      'if(!sdp.some(line=>line.startsWith("a=candidate:")))throw Error("No local candidate");'+
      'return {type:pc.localDescription.type,sdp:sdp.join("\\r\\n")}}'+
    '(async()=>{await remote.setRemoteDescription(await desc(local));await local.setRemoteDescription(await desc(remote))})()'+
      '.catch(e=>document.title=e.name+" "+(e.message==="No local candidate"?"loopback":"handshake"));</script>';
  if(mode==='groups')fixture.unfolded='<p>Outside the group</p>';
}
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const key = url.pathname.slice(1);
  res.setHeader('Cache-Control', 'no-store');
  if (key === 'tick') {
    events.push({at:Date.now(), time:Number(url.searchParams.get('time'))});
    return res.writeHead(204).end();
  }
  if (key === 'film.webm') {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    const from = Number(range?.[1] || 0);
    const to = Math.min(Number(range?.[2] || film.length - 1), film.length - 1);
    if (from > to) return res.writeHead(416, {'Content-Range':'bytes */'+film.length}).end();
    res.writeHead(range ? 206 : 200, {
      'Content-Type':'video/webm', 'Accept-Ranges':'bytes', 'Content-Length':to-from+1,
      ...(range ? {'Content-Range':'bytes '+from+'-'+to+'/'+film.length} : {}),
    });
    return res.end(film.subarray(from, to+1));
  }
  if (!Object.hasOwn(fixture,key)) return res.writeHead(404).end();
  hits[key] = (hits[key] || 0) + 1;
  res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
  res.end('<!doctype html><title>'+key+'</title>'+fixture[key]);
});
const report = {mode, checks:{}, before:{}, after:{}};
const sessions = new Set();
const origins = {};
const extension = 'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/';
let endpoint, browser, child, worker, settings, urls, windowId;
let stage = 'startup';
function check(name, value) {
  report.checks[name] = Boolean(value);
  console.log((value ? 'PASS ' : 'FAIL ') + name);
  if (!value) process.exitCode = 1;
}
const list = async () => (await fetch(endpoint+'/json/list')).json();
async function session(filter, label) {
  const info = await waitFor(async () => (await list()).find(filter), label);
  const c = await connect(info.webSocketDebuggerUrl);
  sessions.add(c);
  return c;
}
async function page(key) {
  return session(t => t.type === 'page' && t.url === urls[key], key);
}
function detach(c) {
  c.close();
  sessions.delete(c);
}
const read = (c, exp) => evaluate(c, '(()=>{const $=id=>document.getElementById(id);return ('+exp+')})()');
const ready = (c, exp, label) => waitFor(() => read(c, exp), label);
const api = exp => evaluate(worker, exp);
async function tabs() {
  // Match by fixture URL on every query. A discard may replace the WebContents.
  const items = await api('chrome.tabs.query({windowId:'+windowId+'})');
  const map = {};
  for (const [key,url] of Object.entries(urls)) {
    const matches = items.filter(t => t.url === url);
    if (matches.length !== 1) return null;
    map[key] = matches[0];
  }
  return map;
}
function state(map) {
  return Object.fromEntries(Object.entries(map).map(([k,t]) => [
    k, {active:t.active, highlighted:t.highlighted, pinned:t.pinned, discarded:t.discarded,
      autoDiscardable:t.autoDiscardable, audible:t.audible, muted:t.mutedInfo?.muted, status:t.status},
  ]));
}
async function mouse(c, selector) {
  const point = await read(c, '(()=>{const el=document.querySelector('+JSON.stringify(selector)+');'+
    'el.scrollIntoView({block:"center",behavior:"instant"});const b=el.getBoundingClientRect();'+
    'const x=b.x+b.width/2,y=b.y+b.height/2;return el.contains(document.elementFromPoint(x,y))?{x,y}:null})()');
  assert(point, 'Control is offscreen or covered');
  for (const type of ['mousePressed','mouseReleased']) {
    await c.send('Input.dispatchMouseEvent',{...point,type,button:'left',clickCount:1});
  }
}
async function chooseGame(value) {
  await read(settings,'$("pref-gaming").focus()');
  for(const key of ['Home',...Array(value).fill('ArrowDown')]) {
    const code=key==='Home'?36:40;
    for(const type of ['rawKeyDown','keyUp'])await settings.send('Input.dispatchKeyEvent',
        {type,key,code:key,windowsVirtualKeyCode:code,nativeVirtualKeyCode:code});
  }
  await ready(settings,'$("pref-gaming").value==="'+value+'"','game setting '+value);
  await delay(350);
}
async function exerciseAutomatic() {
  stage='automatic '+mode;
  if(mode==='game') await chooseGame(2);
  if(mode==='groups'){
    await mouse(settings,'#pref-sleep-groups');
    await ready(settings,'$("pref-sleep-groups").checked','group sleep enabled');
  }
  const start=Date.now();
  await delay(23000);
  const early=await tabs();
  check('grace period',early && Object.values(early).every(t=>!t.discarded));
  await waitFor(async()=> (await tabs())?.plain.discarded,stage,mode==='groups'?150000:100000);
  report.waitSeconds=Math.round((Date.now()-start)/100)/10;
  console.log('Automatic sleep after',report.waitSeconds,'seconds');
}
async function exerciseSettings() {
  stage='resource view';
  await chooseGame(1);
  await mouse(settings,'#game-apps');
  await settings.send('Input.insertText',{text:'folder/broken.exe'});
  const pressEnter=async()=>{
    for(const type of ['rawKeyDown','keyUp']) await settings.send('Input.dispatchKeyEvent',
      {type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
  };
  await pressEnter();
  await ready(settings,'!$("game-error").hidden && $("game-apps").getAttribute("aria-invalid")==="true"','path rejection');
  await read(settings,'$("game-apps").select()');
  await settings.send('Input.insertText',{text:'sample-game.exe, practice.exe'});
  await pressEnter();
  await ready(settings,'$("game-error").hidden','valid EXE list');
  await delay(350);
  await mouse(settings,'#pref-sleep-groups');
  await delay(350);
  const old=await read(settings,'performance.timeOrigin');
  await settings.send('Page.reload');
  await ready(settings,'performance.timeOrigin!=='+old+' && $("pref-sleep-groups")?.checked && $("pref-gaming").value==="1" && '+
     '$("game-apps").value==="sample-game.exe, practice.exe"','reload');
  origins.settings=await read(settings,'performance.timeOrigin');
  check('game applications and group switch persisted',true);
  await mouse(settings,'#pref-sleep-groups');
  await chooseGame(0);
  await mouse(settings,'#usage-panel > summary');
  await ready(settings,'$("usage-rows").children.length==='+Object.keys(urls).length,'tab counters');
  const snapshot='[...$("usage-rows").rows].map(r=>[...r.cells].map(c=>c.textContent))';
  await ready(settings,snapshot+'.some(row=>/\\d/.test(row[1])&&/\\d/.test(row[2]))','CPU sample');
  report.rows=await read(settings,snapshot);
  check('protected edited tab',report.rows.some(([s])=>s.includes('edited')&&s.includes('Защищена')));
  check('protected local call',report.rows.some(([s])=>s.includes('rtc')&&s.includes('Защищена')));
  for (const [width,height,theme,scale=1,forced=false] of [
        [1280,720,'light'],[1440,1080,'light'],[1920,1080,'dark'],[390,740,'light'],[390,740,'dark'],
        [1024,650,'dark',1.25],[853,480,'light',1.5],[620,740,'light',1,true]]){
    const tag=width+'-'+theme;
    await settings.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:scale});
    await settings.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme},
        {name:'forced-colors',value:forced?'active':'none'},
        {name:'prefers-reduced-motion',value:'reduce'},
        {name:'prefers-reduced-transparency',value:'reduce'}]});
    await read(settings,width===1440?'$("tabs-title").scrollIntoView({block:"start",behavior:"instant"})':
      '$("usage-panel").scrollIntoView({block:"center",behavior:"instant"})');
    await delay(300);
    const geometry=await read(settings,'[document.documentElement,$("usage-panel"),$("usage-scroll")].map(e=>[e.scrollWidth,e.clientWidth])');
    check(tag+' no overflow',geometry.every(([s,w])=>s<=w+1 && w>0));
    (report.geometry??={})[tag]=geometry;
    const {data}=await settings.send('Page.captureScreenshot',{format:'png'});
    await writeFile(join(out,'resources-'+tag+'.png'),Buffer.from(data,'base64'));
  }
  await settings.send('Emulation.clearDeviceMetricsOverride');
  await settings.send('Emulation.setEmulatedMedia',{features:[]});
  await mouse(settings,'#usage-panel > summary');
  await ready(settings,'!$("usage-panel").open && !$("usage-rows").childElementCount','release');
  check('counters released on close',true);
  await chooseGame(1);
  await mouse(settings,'#game-apps');
  await read(settings,'$("game-apps").select()');
  await settings.send('Input.insertText',{text:'example.exe'});
  await pressEnter();
  await ready(settings,'$("game-error").hidden && $("game-apps").value==="example.exe"','one application');
  await read(settings,'$("tabs-title").scrollIntoView({block:"start",behavior:"instant"})');
  await delay(400);
  await writeFile(join(out,'game.png'),Buffer.from((await settings.send('Page.captureScreenshot')).data,'base64'));
  await chooseGame(0);
}
try {
  await new Promise((ok,fail) => server.once('error',fail).listen(0,'127.0.0.1',ok));
  const base = 'http://127.0.0.1:' + server.address().port;
  urls = {settings:'chrome://personal-settings/#tabs-title', plain:base+'/plain',
    pinned:base+'/pinned', selected:base+'/selected', edited:base+'/edited',
    notebook:extension+'notebook.html', video:base+'/video'};
  for(const key of Object.keys(fixture))urls[key]??=base+'/'+key;
  child = spawn(resolve(exe), ['--headless=new','--no-default-browser-check','--no-first-run',
    '--disable-background-networking','--no-proxy-server','--disable-sync',
    ...(extended?['--use-fake-device-for-media-stream','--allow-loopback-in-peer-connection','--webrtc-ip-handling-policy=default',
      '--disable-features=MediaRouter,WebRtcHideLocalIpsWithMdns']:['--disable-features=MediaRouter']),
    '--disable-audio-input','--disable-audio-output','--mute-audio',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--personal-update-dry-run','--personal-update-feed='+base+'/no-feed','--lang=ru',
    '--window-size=1280,800','--remote-debugging-port=0','--user-data-dir='+profile,
    'about:blank'], {windowsHide:true,stdio:'ignore'});
  child.on('error', () => { report.launchError = true; });
  endpoint = await waitFor(async () => {
    const port = (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0];
    if (/^\d+$/.test(port)) return 'http://127.0.0.1:'+port;
  }, 'DevTools',30000);
  browser = await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  if (extended) await browser.send('Browser.grantPermissions',{origin:base,permissions:['audioCapture']});
  settings = await session(t=>t.type==='page' && t.url==='about:blank','initial tab');
  await settings.send('Page.navigate',{url:urls.settings});
  await ready(settings,'$("sleep-tabs-btn") && $("memory-stats").textContent.length > 0','settings loaded');
  urls.settings = await read(settings,'location.href');
  stage = 'extension observer';
  worker = await session(t => t.type==='service_worker' && t.url===extension+'worker.js',stage);
  const initial = await api('chrome.tabs.query({})');
  const host = initial.find(t=>t.url===urls.settings);
  assert(host && !host.incognito && initial.length===1, 'Expected a single disposable settings tab');
  windowId = host.windowId;
  assert.equal(await api('chrome.windows.get('+windowId+').then(w=>w.type)'), 'normal');
  origins.settings = await read(settings,'performance.timeOrigin');
  if (extended && mode!=='timer' && mode!=='guard') {
    await ready(settings, '$("usage-panel") && $("pref-gaming").value==="0"', 'performance controls');
    if (await read(settings,'$("pref-memory-saver").checked')) {
      await mouse(settings,'#pref-memory-saver');
      await delay(380);
    }
    check('isolated from standard timer',!await read(settings,'$("pref-memory-saver").checked'));
  }
  if(mode==='timer'){
    if(!await read(settings,'$("pref-memory-saver").checked')) await mouse(settings,'#pref-memory-saver');
    await delay(200);
    await read(settings,'(()=>{const e=$("pref-discard-minutes");e.focus();e.value="1";e.dispatchEvent(new Event("input",{bubbles:true}));return true})()');
    await mouse(settings,'#save-btn');
    await delay(300);
  }
  for (const key of Object.keys(urls).slice(1)) {
    stage = 'load '+key;
    const opened = await api('chrome.tabs.create('+JSON.stringify({windowId,url:urls[key],active:true,pinned:key==='pinned'})+')');
    if (key==='video' || key==='audio') await api('chrome.tabs.update('+opened.id+',{muted:true})');
    const p = await page(key);
    // The target may expose the destination before its initial empty document
    // has committed. Record the time origin only for the actual fixture.
    await ready(p,'location.href==='+JSON.stringify(urls[key])+
        ' && document.readyState==="complete" && !document.hidden', stage);
    origins[key] = await read(p,'performance.timeOrigin');
    if(key==='locked') await ready(p,'document.title==="Held"','Web Lock acquired');
    if(key==='rtc'){
      try{await ready(p,'channel.readyState==="open" && receiver.readyState==="open"','local WebRTC pair')}
      catch(e){console.error(await read(p,'[document.title,local.connectionState,local.iceGatheringState,remote.connectionState,channel.readyState,local.localDescription?.sdp.includes("127.0.0.1")]'));throw e;}
    }
    if(key==='audio'){
      const playing=await p.send('Runtime.evaluate',{expression:'document.getElementById("audio").play()',awaitPromise:true,userGesture:true});
      assert(!playing.exceptionDetails);
      await ready(p,'!$("audio").paused && $("audio").currentTime>0.15','muted audio');
    }
    if (key==='edited' || key==='notebook') {
      if (key==='notebook') {
        await ready(p,'$("notebook")?.hidden === false', 'notebook loaded');
        await mouse(p,'#create');
        await ready(p,'$("thought") && !$("editor").hidden && !$("thought").readOnly','new note');
      }
      const field = key==='edited' ? 'entry' : 'thought';
      const text = key==='edited' ? formText : noteText;
      await mouse(p,'#'+field);
      assert(await read(p,'document.activeElement.id==="'+field+'"'), 'Editor focus');
      await p.send('Input.insertText',{text});
      assert.equal(await read(p,'$("'+field+'").value'),text);
    }
    if (key==='video') {
      // Chromium pauses a video-only or always-muted player in the background
      // (WebMediaPlayerImpl::ShouldPausePlaybackWhenHidden). Start with digital
      // silence under tab mute, then also mute the element before hiding.
      await p.send('Runtime.evaluate',{expression:'document.getElementById("film").play()',
        awaitPromise:true,userGesture:true});
      await ready(p,'!$("film").paused && $("film").currentTime>0.3 && '+
        '$("film").getVideoPlaybackQuality().totalVideoFrames>1','decoded video frames');
      await read(p,'$("film").muted = true');
    }
    detach(p);
  }
  stage = 'multi-selection';
  if(mode==='groups'){
    const rows=await waitFor(tabs,'before grouping');
    await api('chrome.tabs.update('+rows.settings.id+',{active:true})');
    const ids=['plain','edited','video','audio','locked','rtc'].map(key=>rows[key].id);
    const group=await api('chrome.tabs.group('+JSON.stringify({tabIds:ids})+')');
    await api('chrome.tabGroups.update('+group+',{title:"Свернуть",collapsed:true})');
  }
  const all = await waitFor(tabs,'all fixtures');
  await api('chrome.tabs.highlight('+JSON.stringify({windowId,tabs:[all.settings.index,all.selected.index]})+')');
  const before = await waitFor(async () => {
    const m = await tabs();
    if (m?.settings.active && m.settings.highlighted && m.selected.highlighted && !m.selected.active &&
        m.pinned.pinned && Object.values(m).every(t=>!t.discarded && t.status==='complete')) return m;
  },stage);
  report.before = state(before);
  assert(before.video.mutedInfo?.muted && !before.video.audible, 'Silent playback only');
  assert(Object.values(before).filter(t=>t.highlighted).length===2 &&
    Object.values(before).filter(t=>t.pinned).length===1, 'Selection or pinning leaked');
  assert(Object.values(before).every(t=>t.autoDiscardable), 'No tab may opt out via tabs.update');
  stage = 'detached candidates';
  const detached = async () => {
    const infos = (await browser.send('Target.getTargets')).targetInfos;
    return Object.entries(urls).slice(1).every(([,url]) =>
      infos.some(t=>t.type==='page' && t.url===url && !t.attached));
  };
  await waitFor(detached,stage);
  stage = 'muted playback in background';
  await waitFor(() => events.length>=2 && events.at(-1).time>events.at(-2).time &&
    Date.now()-events.at(-1).at<450,stage,5500);
  assert(await detached(), 'Unexpected debugger connection');
  report.detachedBackgroundTabs = Object.keys(before).length-1;
  report.backgroundTicksBefore = events.length;
  let previous = await read(settings,'$("save-status").textContent');
  stage = 'manual sleep button';
  report.hiddenPlaybackProgress = events.slice(-2).map(e=>Number(e.time.toFixed(3)));
  const clickAt = Date.now();
  if (mode==='settings') {
    await exerciseSettings();
    previous=await read(settings,'$("save-status").textContent');
  }
  if (automatic) {
    await exerciseAutomatic();
  } else {
  await mouse(settings,'#sleep-tabs-btn');
  const confirmation = await waitFor(async () => {
    const status = await read(settings,'$("save-status").textContent');
    return status!==previous && status.match(/\d+/)?.[0];
  },'manual sleep response');
  report.uiCount = Number(confirmation);
  }
  stage = 'tab states';
  // The standard timer is per tab. Let the last opened page also reach
  // its deadline before inspecting documents, or it may unload mid-read.
  await delay(automatic ? 12500 : 900);
  const after = await waitFor(tabs,'post-discard tab identities');
  report.after = state(after);
  report.backgroundTicksAfter = events.filter(t=>t.at>clickAt+75).length;
  const count = Object.values(after).filter(t=>t.discarded).length;
  if(!automatic)check('UI count agrees with chrome.tabs.query', count===report.uiCount);
  check('ordinary tab discarded',after.plain.discarded);
  check('one tab discarded',count===1);
  for (const key of Object.keys(urls).filter(k=>k!=='plain')) {
    const t = after[key];
    check(key+' remained loaded', t.discarded===false && t.status==='complete' &&
      t.highlighted===before[key].highlighted && t.active===before[key].active && t.pinned===before[key].pinned);
    if (t.discarded) continue; // Do not wake a failed guard to inspect its DOM.
    if ((await tabs())?.[key]?.discarded) {
      check(key+' remained live until inspection',false);
      continue;
    }
    const p = key==='settings' ? settings : await page(key);
    check(key+' document retained',await read(p,'performance.timeOrigin')===origins[key]);
    if(key==='audio') {
      const now=await read(p,'$("audio").currentTime');
      const start=Date.now();
      const moving=await waitFor(async()=>{
        const a=await read(p,'[$("audio").paused,$("audio").currentTime,$("audio").readyState]');
        if(a[0])return {paused:true,currentTime:a[1],ready:a[2]};
        if(Math.abs(a[1]-now)>.12)return {paused:false,currentTime:a[1],ready:a[2]};
      },'silent audio progress',3000).catch(()=>null);
      report.audioProgress={from:now,after:moving,elapsedMs:Date.now()-start};
      check('silent audio continues',moving && !moving.paused);
    }
    if(key==='rtc') check('WebRTC channel connected',await read(p,'channel.readyState==="open"'));
    if (key==='edited') check('form text intact',await read(p,'$("entry")?.value')===formText);
    if (key==='notebook') check('notebook text intact',await read(p,'$("thought")?.value')===noteText);
    if (key==='video') {
      const now = await read(p,'$("film").currentTime');
      await delay(450);
      check('muted playback continued',report.backgroundTicksAfter>0 &&
        await read(p,'document.hidden && $("film").muted && !$("film").paused && $("film").currentTime!=='+now));
    }
    if (key!=='settings') detach(p);
  }
  stage = 'wake discarded ordinary tab';
  if (after.plain.discarded) {
    await api('chrome.tabs.update('+after.plain.id+',{active:true})');
    await waitFor(async () => {
      const m = await tabs();
      return m?.plain.active && !m.plain.discarded && m.plain.status==='complete' && hits.plain>=2;
    },stage);
    const p = await page('plain');
    check('ordinary tab reloaded after explicit activation',await read(p,
      'document.wasDiscarded && performance.timeOrigin!=='+origins.plain));
  }
  report.completed = true;
} catch (e) {
  process.exitCode = 1;
  report.failedStage = stage;
  console.error('ERROR '+stage+' ('+e.name+')',e.message);
} finally {
  try {
    await writeFile(join(out,'sleep-guard.json'),JSON.stringify(report,null,2)+'\n');
  } finally {
    server.close();
    server.closeAllConnections();
    if (child?.pid) await closeNativeTestBrowser(child,browser,[...sessions]);
    await removeNativeTestProfile(profile);
  }
}
