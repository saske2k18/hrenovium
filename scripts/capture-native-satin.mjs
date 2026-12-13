import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {access, mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile, startUiaHelper} from './native-browser-uia.mjs';

const bundledScene = fileURLToPath(new URL('./fixtures/native-satin/', import.meta.url));
const traceMotion = process.argv.includes('--trace-motion');
const [exe, output, scene = bundledScene] = process.argv.slice(2).filter(x=>!['--liquid-glass','--trace-motion'].includes(x));
const liquid = process.argv.includes('--liquid-glass');
assert(exe && output, 'Usage: node scripts/capture-native-satin.mjs CHROME_EXE OUTPUT_DIR [ATLAS_SCENE_DIR]');
await access(exe);
const routes = new Map([
  ['/atlas/pereval', 'source.html'], ['/spravochnik/sedlovina', 'detail.html'],
  ['/map.webp', 'map.webp'], ['/section.webp', 'section.webp'],
]);
const files = new Map();
for (const [url, name] of routes) files.set(url, await readFile(join(scene, name)));
await mkdir(output, {recursive: true});
const server = createServer((request, response) => {
  const file = files.get(request.url);
  if (!file) return response.writeHead(404).end();
  response.setHeader('Content-Type', request.url.endsWith('.webp') ? 'image/webp' : 'text/html;charset=utf-8');
  response.end(file);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const origin = 'http://atlas.test:' + server.address().port;
const sourceUrl = origin + '/atlas/pereval';
const detailUrl = origin + '/spravochnik/sedlovina';
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-satin-'));
if (liquid) await writeFile(join(profile, 'Local State'), JSON.stringify({hrenovium:{glass_mode:1,glass_blur:25}}));
const profileDir = join(profile, 'Default');
await mkdir(profileDir);
await writeFile(join(profileDir, 'Preferences'), JSON.stringify({
  intl: {accept_languages: 'ru-RU,ru,en'},
  bookmark_bar: {show_on_all_tabs: true, visibility_state: 1},
  personal_browser: {top_bar_pinned: true},
}));
const folder = (id, name, children = []) => ({id, name, type: 'folder', children});
await writeFile(join(profileDir, 'Bookmarks'), JSON.stringify({version: 1, roots: {
  bookmark_bar: folder('1', 'Bookmarks bar', [
    {id: '4', type: 'url', name: 'Полевой атлас', url: sourceUrl},
    {id: '5', type: 'url', name: 'Справочник рельефа', url: detailUrl},
  ]),
  other: folder('2', 'Other bookmarks'), synced: folder('3', 'Mobile bookmarks'),
}}));
const proc = spawn(resolve(exe), [
  '--user-data-dir=' + profile, '--remote-debugging-port=0', '--force-device-scale-factor=1',
  '--window-position=16,16', '--window-size=1420,860', '--no-first-run',
  '--no-default-browser-check', '--disable-search-engine-choice-screen', '--lang=ru',
  '--no-proxy-server', '--host-resolver-rules=MAP atlas.test 127.0.0.1',
  '--disable-background-networking', '--force-renderer-accessibility', sourceUrl,
], {stdio: 'ignore'});
const uia = startUiaHelper();
const pages = [];
let browser;
async function rpc(cmd, args = {}) {
  let timeout;
  const result = await Promise.race([
    uia.send({cmd, pid: proc.pid, ...args}),
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Windows UI Automation timed out at ' + cmd)), 12000);
    }),
  ]).finally(() => clearTimeout(timeout));
  assert(result.ok, result.error || cmd);
  return result;
}
async function item(name, type) {
  return (await rpc('find', {name, ...(type && {controlType: 'ControlType.' + type}), onlyVisible: true})).items[0];
}
async function capture(name) {
  const {client} = await rpc('windowInfo');
  await rpc('moveMouse', {x: client.right - 8, y: client.bottom - 8});
  await delay(400);
  const path = resolve(output, name + '.png');
  await rpc('captureWindow', {path, visibleFrameOnly: true});
  console.log(path);
}
try {
  const port = await waitFor(async () =>
    (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
  const endpoint = 'http://127.0.0.1:' + port;
  const targets = async () => (await fetch(endpoint + '/json/list')).json();
  browser = await connect((await (await fetch(endpoint + '/json/version')).json()).webSocketDebuggerUrl);
  async function pageAt(url) {
    const target = await waitFor(async () => (await targets()).find(t => t.url === url), url);
    const page = await connect(target.webSocketDebuggerUrl);
    pages.push(page);
    await waitFor(() => evaluate(page,
        'document.readyState === "complete" && [...document.images].every(i => i.complete && i.naturalWidth)'),
        'Rendered ' + url);
    return page;
  }
  const source = await pageAt(sourceUrl);
  await source.send('Page.bringToFront');
  await waitFor(async () => (await rpc('focusWindow', {focusFixture: true})).foreground, 'Browser foreground');
  await source.send('Page.bringToFront');
  await evaluate(source, 'document.querySelector("a.path").scrollIntoView({block:"center",behavior:"instant"})');
  const point = await waitFor(() => evaluate(source, `(() => {
    const link = document.querySelector('a.path');
    const box = link.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    return document.visibilityState === 'visible' && link.contains(document.elementFromPoint(x, y)) && {x, y};
  })()`), 'Visible article link');
  for (const type of ['mousePressed', 'mouseReleased']) {
    await source.send('Input.dispatchMouseEvent', {type, ...point, button: 'right', clickCount: 1});
  }
  await waitFor(async () => (await rpc('activate', {name: 'Предпросмотр ссылки рядом',
    controlType: 'ControlType.MenuItem', includeOwnedWindows: true})).activated, 'Preview context command');
  await pageAt(detailUrl);
  await waitFor(() => item('Оставить в разделённом виде', 'Button'), 'Native preview header');
  await evaluate(source, 'scrollTo(0,0)');
  await capture('native-a');

  const kept = await rpc('activate', {name: 'Оставить в разделённом виде',
    controlType: 'ControlType.Button'});
  assert(kept.activated, 'Keep the two articles for the palette and carousel');
  await waitFor(async () => !(await item('Оставить в разделённом виде', 'Button')), 'Kept split');
  for (const [key, name, filename] of [
    ['K', 'Поиск в палитре команд', 'native-palette'], ['Y', 'Поиск по вкладкам', 'native-carousel'],
  ]) {
    console.log('Opening ' + name);
    if (liquid && key==='Y') {
      for (const url of ['chrome://downloads/','chrome://bookmarks/',sourceUrl,
          'chrome://history/','chrome://new-tab-page-third-party/?skipWelcome=1']) {
        await browser.send('Target.createTarget',{url});
        await delay(800);
      }
      await rpc('focusWindow');
    }
    await rpc('keys', {keys: ['CTRL','L']});
    await rpc('keys', {keys: ['CTRL','SHIFT',key]});
    await waitFor(() => item(name), name);
    await capture(filename);
    if (liquid && key==='Y') {
      const frames = [];
      const complete = Promise.withResolvers();
      if (traceMotion) {
        browser.on('Tracing.dataCollected', ({value}) => {
          for (const e of value) {
            if (e.name === 'Display::DrawAndSwap' && e.ph !== 'E') frames.push(e.ts);
          }
        });
        browser.on('Tracing.tracingComplete', complete.resolve);
        await browser.send('Tracing.start', {categories:'viz',transferMode:'ReportEvents'});
      }
      for (const delta of (traceMotion ? Array(6).fill([120,120,120,-120,-120,-120]).flat() :
                                         [120,120,-120,240,-120])) {
        await rpc('testWheel',{delta});
        await delay(65);
      }
      if (traceMotion) {
        await browser.send('Tracing.end');
        await Promise.race([complete.promise,delay(8000,false,{ref:false})]);
        frames.sort((a,b)=>a-b);
        const intervals = frames.slice(1).map((v,i)=>(v-frames[i])/1000);
        await writeFile(join(output,'draw-intervals.json'), JSON.stringify(intervals));
        intervals.sort((a,b)=>a-b);
        console.log('Viz draw intervals (ms)', intervals.length, 'median',
          intervals[Math.floor(intervals.length*.5)], 'p95',intervals[Math.floor(intervals.length*.95)]);
      }
      await capture('native-carousel-after-wheel');
    }
    console.log('Closing ' + name);
    await rpc('keys', {keys: ['ESC']});
    await delay(200);
  }
} catch (error) {
  console.error(error.message);
  try {
    await rpc('captureWindow', {path: resolve(output, 'capture-error.png')});
  } catch (diagnostic) {
    console.error('Could not capture the failed browser window: ' + diagnostic.message);
  }
  process.exitCode = 1;
} finally {
  await closeNativeTestBrowser(proc, browser, pages, uia);
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  await removeNativeTestProfile(profile);
}
