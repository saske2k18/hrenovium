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

const [exe, out, file] = process.argv.slice(2);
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
const report = {checks:{}, before:{}, after:{}};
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
try {
  await new Promise((ok,fail) => server.once('error',fail).listen(0,'127.0.0.1',ok));
  const base = 'http://127.0.0.1:' + server.address().port;
  urls = {settings:'chrome://personal-settings/#tabs-title', plain:base+'/plain',
    pinned:base+'/pinned', selected:base+'/selected', edited:base+'/edited',
    notebook:extension+'notebook.html', video:base+'/video'};
  child = spawn(resolve(exe), ['--headless=new','--no-default-browser-check','--no-first-run',
    '--disable-background-networking','--no-proxy-server','--disable-sync',
    '--disable-audio-input','--disable-audio-output','--mute-audio','--disable-features=MediaRouter',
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
  for (const key of Object.keys(urls).slice(1)) {
    stage = 'load '+key;
    const opened = await api('chrome.tabs.create('+JSON.stringify({windowId,url:urls[key],active:true,pinned:key==='pinned'})+')');
    if (key==='video') await api('chrome.tabs.update('+opened.id+',{muted:true})');
    const p = await page(key);
    await ready(p,'document.readyState==="complete" && !document.hidden', stage);
    origins[key] = await read(p,'performance.timeOrigin');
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
  const previous = await read(settings,'$("save-status").textContent');
  stage = 'manual sleep button';
  report.hiddenPlaybackProgress = events.slice(-2).map(e=>Number(e.time.toFixed(3)));
  const clickAt = Date.now();
  await mouse(settings,'#sleep-tabs-btn');
  const confirmation = await waitFor(async () => {
    const status = await read(settings,'$("save-status").textContent');
    return status!==previous && status.match(/\d+/)?.[0];
  },'manual sleep response');
  report.uiCount = Number(confirmation);
  stage = 'tab states';
  await delay(900);
  const after = await waitFor(tabs,'post-discard tab identities');
  report.after = state(after);
  report.backgroundTicksAfter = events.filter(t=>t.at>clickAt+75).length;
  const count = Object.values(after).filter(t=>t.discarded).length;
  check('UI count agrees with chrome.tabs.query', count===report.uiCount);
  check('ordinary tab discarded',after.plain.discarded);
  check('one tab discarded',count===1);
  for (const key of Object.keys(urls).filter(k=>k!=='plain')) {
    const t = after[key];
    check(key+' remained loaded', t.discarded===false && t.status==='complete' &&
      t.highlighted===before[key].highlighted && t.active===before[key].active && t.pinned===before[key].pinned);
    if (t.discarded) continue; // Do not wake a failed guard to inspect its DOM.
    const p = key==='settings' ? settings : await page(key);
    check(key+' document retained',await read(p,'performance.timeOrigin')===origins[key]);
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
  console.error('ERROR '+stage+' ('+e.name+')');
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
