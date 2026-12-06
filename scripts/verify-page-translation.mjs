import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {startUiaHelper} from './native-browser-uia.mjs';

const exe = process.argv[2];
assert(exe && process.platform === 'win32',
       'Usage on Windows: node verify-page-translation.mjs CHROME_EXE');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-page-translation-'));
await mkdir(join(profile, 'Default'));
await writeFile(join(profile, 'Local State'), JSON.stringify({intl: {app_locale: 'ru'}}));
await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
  intl: {accept_languages: 'de,en'}, translate: {enabled: false},
  personal_browser: {top_bar_pinned: true},
}));
const source = 'The green chair is empty.';
const server = createServer((request, response) => {
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Language': 'en',
  });
  response.end('<!doctype html><html lang="en"><title>Reading room</title><p>' +
      source + '</p><article>The library opens in the morning. Visitors ' +
      'can read books, look through the newspapers and ask for help at ' +
      'the front desk. The reading room closes before the main entrance.</article>');
});
await new Promise(ready => server.listen(0, '127.0.0.1', ready));
const url = 'http://127.0.0.1:' + server.address().port + '/';
const child = spawn(resolve(exe), [
  '--lang=ru', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-extensions', '--remote-debugging-port=0',
  '--disable-backgrounding-occluded-windows',
  '--force-renderer-accessibility', '--user-data-dir=' + profile,
  '--window-position=12,12', '--window-size=1080,760', 'about:blank',
], {stdio: 'ignore'});
const exited = once(child, 'exit');
const helper = startUiaHelper();
let browser, page;
async function native(cmd, options = {}) {
  const result = await helper.send({cmd, pid: child.pid, ...options});
  assert(result.ok, result.error || cmd);
  return result;
}
async function control(pattern, kind) {
  const items = (await native('find', {onlyVisible: true, controlType: 'ControlType.' + kind})).items;
  return items.find(item => pattern.test(item.name));
}
async function activate(item) {
  const {activated} = await native('activate', {
    name: item.name, controlType: item.controlType,
  });
  if (activated) return;
  assert((await native('focusWindow')).foreground, 'test browser must own the foreground');
  const {left, top, width, height} = item.rect;
  await native('clickPoint', {x: Math.round(left + width / 2), y: Math.round(top + height / 2)});
}
try {
  const endpoint = await waitFor(async () => 'http://127.0.0.1:' +
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
  const version = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(version.webSocketDebuggerUrl);
  const target = await waitFor(async () =>
      (await (await fetch(endpoint + '/json/list')).json()).find(
          tab => tab.type === 'page' && tab.url === 'about:blank'), 'initial tab');
  page = await connect(target.webSocketDebuggerUrl);
  const text = () => evaluate(page, 'document.querySelector("p").innerText');
  await page.send('Page.bringToFront');
  await page.send('Page.navigate', {url});
  await waitFor(async () => await text() === source, 'original fixture after navigation');
  const button = await waitFor(() => control(/перевести|перевод|translate/i, 'Button'),
                               'visible native translate button', 30000);
  assert.equal(await text(), source);
  await activate(button);
  const russian = await waitFor(() => control(/^русский$|^Russian$/i, 'TabItem'),
                                'target language matches the Russian UI');
  await activate(russian);
  const translated = await waitFor(async () => {
    const value = await text();
    return /стул/i.test(value) && value;
  }, 'synthetic sentence translated to Russian', 45000);
  await waitFor(async () => {
    if (await text() === source) return true;
    const english = await control(/^английский$|^English$/i, 'TabItem');
    if (english) await activate(english);
    return false;
  }, 'original sentence restored');
  console.log('PASS native translate button, UI language default, live translation and revert:', translated);
} finally {
  if (browser) void browser.send('Browser.close').catch(() => {});
  if (child.exitCode === null) {
    const timer = setTimeout(() => child.kill(), 4000);
    await exited;
    clearTimeout(timer);
  }
  page?.close();
  browser?.close();
  await helper.close();
  server.close();
  await rm(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 180});
}
