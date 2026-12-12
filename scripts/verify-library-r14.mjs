import {once} from 'node:events';
import {createServer} from 'node:http';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe, captureDirectory] = process.argv.slice(2);
assert(exe, 'Usage: node verify-library-r14.mjs CHROME_EXE [CAPTURE_DIR]');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-library-r14-'));
const child = spawn(resolve(exe), [
  '--headless=new', '--lang=ru', '--no-proxy-server',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1', '--no-first-run', '--disable-background-networking',
  '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], {stdio: 'ignore', windowsHide: true});
let page;
let browser;
let fixture;
try {
  const endpoint = await waitFor(async () => {
    const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
    return 'http://127.0.0.1:' + portFile.trim().split(/\r?\n/)[0];
  }, 'isolated DevTools port');
  const version = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(version.webSocketDebuggerUrl);
  const pages = await (await fetch(endpoint + '/json/list')).json();
  page = await connect(pages.find(item => item.type === 'page').webSocketDebuggerUrl);

  const read = expression => evaluate(page, expression);
  const media = (scheme, forced = 'none', transparency = 'no-preference') =>
    page.send('Emulation.setEmulatedMedia', {features: [
      {name: 'prefers-color-scheme', value: scheme},
      {name: 'forced-colors', value: forced},
      {name: 'prefers-reduced-transparency', value: transparency},
    ]});
  async function capture(name) {
    if (!captureDirectory) return;
    await mkdir(captureDirectory, {recursive: true});
    const screenshot = await page.send('Page.captureScreenshot');
    await writeFile(join(captureDirectory, name + '.png'), Buffer.from(screenshot.data, 'base64'));
  }

  const resize = async width => {
    await page.send('Emulation.setDeviceMetricsOverride',
        {width, height: 740, deviceScaleFactor: 1, mobile: false});
    await read('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
  };
  async function visit(url, selector) {
    await page.send('Page.navigate', {url});
    await waitFor(() => read(`location.href === ${JSON.stringify(url)} &&
        document.readyState === 'complete'`), url);
    await read(`(() => {
      window.all = (selector, root = document) => {
        const elements = [...root.querySelectorAll(selector)];
        for (const host of root.querySelectorAll('*')) {
          if (host.shadowRoot) elements.push(...all(selector, host.shadowRoot));
        }
        return elements.filter(el => el.offsetHeight > 0);
      };
      window.first = selector => all(selector)[0];
      window.fits = el => {
        const r = el.getBoundingClientRect();
        return r.left >= -1 && r.right <= innerWidth + 1 && r.width > 0;
      };
    })()`);
    await waitFor(() => read('!!first(' + JSON.stringify(selector) + ')'), selector);
    await read('document.fonts.ready.then(() => true)');
  }
  await resize(390);
  await media('dark');
  await visit('chrome://bookmarks/', '.menu-label');
  await read(`(async () => {
    const {BookmarksApiProxyImpl} = await import('./bookmarks.js');
    const api = BookmarksApiProxyImpl.getInstance();
    const parent = (await api.getTree())['0'].children[0];
    await api.create(parent, null, 'Описание маршрута через перевал', 'https://example.invalid/path');
  })()`);
  await waitFor(() => read("!!first('bookmarks-item')"), 'created bookmark');
  await read("first('bookmarks-item').click()");
  await waitFor(() => read("!!first('bookmarks-item[aria-selected=true]')"), 'selected bookmark');
  for (const width of [390, 320, 680, 760, 1280]) {
    await resize(width);
    const state = await read(`(() => {
      const rail = first('#sidebar').getBoundingClientRect();
      const list = first('bookmarks-list').getBoundingClientRect();
      const title = first('#website-title').getBoundingClientRect();
      const url = first('#website-url').getBoundingClientRect();
      return {labels: all('.menu-label').every(el => el.scrollWidth <= el.clientWidth + 1),
        stacked: list.top >= rail.bottom - 1,
        labelAboveUrl: title.width > 145 && title.bottom <= url.top + 1,
        fits: all('bookmarks-item').every(fits)};
    })()`);
    console.log('Bookmarks', width, state);
    assert(state.fits);
    if (width <= 680) assert(state.stacked && state.labels && state.labelAboveUrl);
    if (width >= 760) assert(!state.stacked);
    if (width === 390) await capture('bookmarks-selected');
  }
  await resize(390);
  await media('light');
  const file = 'Описание маршрута через седловину и список снаряжения.txt';
  const downloadPath = join(profile, 'fixture-files');
  await mkdir(downloadPath);
  fixture = createServer((req, res) => {
    if (req.url === '/fixture') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file),
      });
      res.end('local fixture');
      return;
    }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end('<title>Список снаряжения и описание маршрута</title><p><a download href="/fixture">Скачать</a></p>');
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  await visit('http://127.0.0.1:' + fixture.address().port + '/', 'p');
  await browser.send('Browser.setDownloadBehavior', {behavior: 'allow', downloadPath});
  await page.send('Runtime.evaluate', {expression: "first('a').click()", userGesture: true});
  await waitFor(async () => await readFile(join(downloadPath, file), 'utf8') === 'local fixture',
      'download to isolated profile');
  await visit('chrome://downloads/', '#fileLink');
  const download = await read(`(() => {
    const name = first('#fileLink');
    const actions = all('#action-icon-buttons cr-icon-button');
    return {readable: name.scrollWidth <= name.clientWidth + 1, title: name.title,
      visibleActions: actions.length > 0 && actions.every(fits)};
  })()`);
  assert.equal(download.title, file);
  assert(download.readable && download.visibleActions);
  await capture('downloads-long-name');
  console.log('PASS full download name and visible actions');
  await visit('chrome://history/', 'history-item');
  await read("first('history-item').shadowRoot.querySelector('#checkbox').click()");
  await waitFor(() => read("!!first('cr-toolbar-selection-overlay[show]')"), 'history selection');
  for (const width of [390, 320, 680, 990, 1140, 1280]) {
    await resize(width);
    const state = await read(`(() => {
      const row = first('history-item');
      const list = first('#tabsScrollContainer');
      const selection = first('cr-toolbar-selection-overlay[show]');
      return {overflow: list.scrollWidth - list.clientWidth,
        actions: fits(row.shadowRoot.querySelector('#menuButton')) && fits(selection) &&
            [...selection.querySelectorAll('cr-button')].every(fits),
        selected: row.hasAttribute('selected')};
    })()`);
    console.log('History', width, state);
    assert(state.overflow <= 1 && state.actions && state.selected);
    if (width === 390) await capture('history-selected');
  }
  await resize(390);
  await media('dark');
  await visit('chrome://extensions/shortcuts', 'extensions-keyboard-shortcuts');
  await waitFor(() => read("!!first('#noShortcuts,.shortcut-card')"), 'shortcuts or visible hint');
  await capture('shortcuts');
  await visit('chrome://read-later.top-chrome/', 'sp-empty-state');
  assert(await read(`!first('sp-empty-state').shadowRoot.querySelector('picture').offsetHeight &&
      first('#currentPageActionButton').getBoundingClientRect().top < 300`));
  await capture('read-later');
  await visit('chrome://tab-search.top-chrome/', '#searchInput');
  await read(`(() => {
    const input = first('#searchInput');
    input.value = 'unmatched-9af7be2';
    input.dispatchEvent(new Event('input', {bubbles: true}));
  })()`);
  await waitFor(() => read("!!first('#no-results')"), 'visible empty tab search');
  await capture('tab-search-empty');
  console.log('PASS library actions, responsive layout and empty states');
} finally {
  fixture?.close();
  fixture?.closeAllConnections();
  await closeNativeTestBrowser(child, browser, page ? [page] : []);
  await removeNativeTestProfile(profile);
}
