import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {startUiaHelper} from './native-browser-uia.mjs';

const bundledScene = fileURLToPath(new URL('./fixtures/native-satin/', import.meta.url));
const [exe, output, scene = bundledScene] = process.argv.slice(2);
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
const exited = once(proc, 'exit');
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
  await rpc('captureWindow', {path});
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
  const anchor = await evaluate(source,
      'document.querySelector("a.path").scrollIntoView({block:"center"}); document.querySelector("a.path").textContent');
  const {rect} = await waitFor(() => item(anchor, 'Hyperlink'), 'Native article link');
  await rpc('clickPoint', {
    x: Math.round((rect.left + rect.right) / 2), y: Math.round((rect.top + rect.bottom) / 2), rightButton: true,
  });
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
    await rpc('keys', {keys: ['CTRL','L']});
    await rpc('keys', {keys: ['CTRL','SHIFT',key]});
    await waitFor(() => item(name), name);
    await capture(filename);
    console.log('Closing ' + name);
    await rpc('keys', {keys: ['ESC']});
    await delay(200);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await uia.close();
  if (browser) void browser.send('Browser.close').catch(() => {});
  await Promise.race([exited, delay(3000)]);
  if (proc.exitCode === null && proc.signalCode === null) {
    const kill = spawn('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'],
      {windowsHide: true, stdio: 'ignore'});
    kill.unref();
    await Promise.race([exited, delay(8000)]);
  }
  for (const page of pages) page.close();
  browser?.close();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.unref();
    console.error('Browser shutdown exceeded the timeout. Temporary profile: ' + profile);
    process.exitCode = 1;
  } else {
    await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  }
}
