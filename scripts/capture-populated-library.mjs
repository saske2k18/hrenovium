import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const pairs = process.argv.slice(2);
assert(pairs.length >= 2 && pairs.length % 2 === 0,
       'Usage: node capture-populated-library.mjs CHROME_EXE OUTPUT_DIR [CHROME_EXE OUTPUT_DIR ...]');
const visits = new Map([
  ['/atlas', 'Через седловину — описание маршрута'],
  ['/relief', 'Словарь рельефа — седловина'],
  ['/notes', 'Полевые заметки — список снаряжения'],
]);
const files = [
  ['Маршрут через седловину.csv', 'Точка;Высота, м\r\nПеревал;2450\r\n'],
  ['Список снаряжения.txt', 'Карта\r\nКомпас\r\nБлокнот\r\n'],
];
const workspace = await mkdtemp(join(tmpdir(), 'hrenovium-library-'));
const downloadDir = join(workspace, 'files');
await mkdir(downloadDir);
const fixture = createServer((request, response) => {
  const title = visits.get(request.url);
  if (title) {
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    response.end('<!doctype html><meta charset=utf-8><title>' + title + '</title><h1>' +
        title + '</h1>' + files.map(([name], i) =>
          '<a href="/download/' + i + '" download>' + name + '</a>').join(' '));
    return;
  }
  const index = /^\/download\/(\d+)$/.exec(request.url)?.[1];
  const file = index === undefined ? undefined : files[Number(index)];
  if (!file) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(file[0]),
    'Content-Length': Buffer.byteLength(file[1]),
  });
  response.end(file[1]);
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');
const origin = 'http://127.0.0.1:' + fixture.address().port;

async function run(exe, profile, work) {
  const child = spawn(resolve(exe), [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--no-proxy-server', '--lang=ru',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    '--user-data-dir=' + profile, '--remote-debugging-port=0', 'about:blank',
  ], {windowsHide: true, stdio: 'ignore'});
  const exit = once(child, 'exit');
  let browser;
  const pages = [];
  try {
    const port = await waitFor(async () =>
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
    const endpoint = 'http://127.0.0.1:' + port;
    browser = await connect((await (await fetch(endpoint + '/json/version')).json()).webSocketDebuggerUrl);
    async function open(url) {
      const {targetId} = await browser.send('Target.createTarget', {url});
      const tab = await waitFor(async () => (await (await fetch(endpoint + '/json/list')).json())
          .find(t => t.id === targetId), url);
      const page = await connect(tab.webSocketDebuggerUrl);
      pages.push(page);
      return page;
    }
    await work(browser, open);
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    if (browser) void browser.send('Browser.close').catch(() => {});
    for (const page of pages) page.close();
    await Promise.race([exit, delay(5500, undefined, {ref: false})]);
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32') {
        try {
          execFileSync('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)],
                       {windowsHide: true, stdio: 'ignore'});
        } catch {
          // The process may just have completed its normal shutdown.
          child.kill();
        }
      } else {
        child.kill();
      }
      await Promise.race([exit, delay(2500, undefined, {ref: false})]);
    }
    child.unref();
    browser?.close();
  }
}

async function populate(browser, open) {
  console.log('Recording three visits and two downloads on', origin);
  const page = await open('about:blank');
  for (const [pathname, title] of visits) {
    await page.send('Page.navigate', {url: origin + pathname});
    await waitFor(() => evaluate(page, 'document.readyState === "complete" && document.title === ' +
        JSON.stringify(title)), title);
  }
  await browser.send('Browser.setDownloadBehavior', {behavior: 'allow', downloadPath: downloadDir,
                                                     eventsEnabled: true});
  const completed = new Set();
  browser.on('Browser.downloadProgress', event => {
    if (event.state === 'completed') completed.add(event.guid);
  });
  for (const [index, [name, content]] of files.entries()) {
    await page.send('Runtime.evaluate', {expression:
      'document.querySelectorAll("a[download]")[' + index + '].click()', userGesture: true});
    await waitFor(() => completed.size > index, 'completed ' + name);
    assert.equal(await readFile(join(downloadDir, name), 'utf8'), content);
  }
  console.log('Verified both downloaded files');
}

async function addBookmarks(bookmarks) {
  await waitFor(() => evaluate(bookmarks, '!!document.querySelector("bookmarks-app")'), 'bookmarks');
  const nodes = [...visits].map(([pathname, title]) => ({title, url: origin + pathname}));
  const created = await evaluate(bookmarks, `(async () => {
    const {BookmarksApiProxyImpl} = await import('./bookmarks.js');
    const api = BookmarksApiProxyImpl.getInstance();
    const tree = await api.getTree();
    const parent = tree['0'].children[0];
    const ids = [];
    for (const {title, url} of ${JSON.stringify(nodes)}) {
      ids.push((await api.create(parent, null, title, url)).id);
    }
    return ids;
  })()`);
  assert.equal(new Set(created).size, nodes.length);
  console.log('Created three bookmarks');
}

async function capture(open, output) {
  await mkdir(output, {recursive: true});
  const bookmarks = await open('chrome://bookmarks/');
  await addBookmarks(bookmarks);
  for (const [name, tag, titles] of [
    ['history', 'history-item', [...visits.values()]],
    ['bookmarks', 'bookmarks-item', [...visits.values()]],
    ['downloads', 'downloads-item', files.map(([file]) => file)],
  ]) {
    const page = name === 'bookmarks' ? bookmarks : await open('chrome://' + name + '/');
    await page.send('Page.bringToFront');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 900, deviceScaleFactor: 1, mobile: false,
    });
    const rows = `(() => {
      const result = [];
      function find(root) {
        for (const node of root.querySelectorAll('*')) {
          if (node.localName === ${JSON.stringify(tag)} && node.offsetHeight) {
            const label = node.shadowRoot.querySelector('#website-title, #link, #fileLink');
            result.push(label?.title);
          } else if (node.shadowRoot) {
            find(node.shadowRoot);
          }
        }
      }
      find(document);
      return result;
    })()`;
    for (const scheme of ['light', 'dark']) {
      await page.send('Emulation.setEmulatedMedia', {
        features: [{name: 'prefers-color-scheme', value: scheme}],
      });
      await waitFor(async () => {
        const visible = await evaluate(page, rows);
        return titles.every(title => visible.includes(title));
      }, name + ' shows all fixture rows');
      await evaluate(page, 'document.fonts.ready.then(() => true)');
      await delay(300);
      const shot = await page.send('Page.captureScreenshot', {format: 'png'});
      await writeFile(join(output, name + '-' + scheme + '.png'), Buffer.from(shot.data, 'base64'));
      console.log(name, scheme, titles.length, resolve(output));
    }
    if (name === 'history') {
      await evaluate(page, `(() => {
        function find(root, tag) {
          for (const el of root.querySelectorAll('*')) {
            if (el.localName === tag && el.offsetHeight) return el;
            if (el.shadowRoot) {
              const found = find(el.shadowRoot,tag);
              if (found) return found;
            }
          }
        }
        window.findFixtureElement = find;
        find(document, 'history-item').shadowRoot.querySelector('#checkbox').click();
      })()`);
      await waitFor(() => evaluate(page,
          "window.findFixtureElement(document,'cr-toolbar-selection-overlay')?.hasAttribute('show')"), 'selection toolbar');
      await delay(350);
      const state = await evaluate(page, `(() => {
        const el = window.findFixtureElement(document, 'cr-toolbar-selection-overlay');
        const r = el.getBoundingClientRect();
        return {width:r.width, visible:r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth,
          overflow:el.scrollWidth - el.clientWidth};
      })()`);
      console.log('Selection', state);
      const shot = await page.send('Page.captureScreenshot', {format:'png'});
      await writeFile(join(output,'history-selected.png'),Buffer.from(shot.data,'base64'));
    }
  }
}

try {
  const seed = join(workspace, 'seed');
  await run(pairs[0], seed, populate);
  for (let i = 0; i < pairs.length; i += 2) {
    const profile = join(workspace, 'capture-' + i);
    await mkdir(join(profile, 'Default'), {recursive: true});
    // Both releases see exactly the same URLs, names and visit/download timestamps.
    await copyFile(join(seed, 'Default', 'History'), join(profile, 'Default', 'History'));
    console.log('Capturing from the shared seed in', resolve(pairs[i + 1]));
    await run(pairs[i], profile, (_browser, open) => capture(open, pairs[i + 1]));
  }
} catch (error) {
  console.error(error);
  throw error;
} finally {
  fixture.close();
  fixture.closeAllConnections();
  await rm(workspace, {recursive: true, force: true, maxRetries: 2, retryDelay: 150})
      .catch(error => console.warn('Temporary profile cleanup:', error.message));
}
