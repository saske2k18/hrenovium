import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const chrome = process.argv[2];
const windowed = process.argv.includes('--windowed');
assert(chrome, 'Usage: node verify-stage1-saved-groups.mjs PATH_TO_CHROME_EXE [--windowed]');

const workDir = await mkdtemp(join(tmpdir(), 'stage1-saved-groups-'));
const profile = join(workDir, 'profile');
const extDir = join(workDir, 'ext');
await mkdir(profile, {recursive: true});
await mkdir(extDir, {recursive: true});

await writeFile(join(extDir, 'manifest.json'), JSON.stringify({
  manifest_version: 3,
  name: 'Stage1 Group Test Helper',
  version: '1.0',
  permissions: ['tabs', 'tabGroups'],
  background: {service_worker: 'bg.js'},
}));
await writeFile(join(extDir, 'bg.js'), "chrome.tabs.create({url: chrome.runtime.getURL('control.html'), active: false});\n");
await writeFile(join(extDir, 'control.html'), '<!doctype html><meta charset="utf-8"><title>Stage1Helper</title>');

const ntp = 'chrome://newtab/';
const searchTerm = 'проверка группы + &';
const engineName = 'Personal Stage1 Local Test';
const requests = [];
const server = createServer((request, response) => {
  requests.push(request.url);
  response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
  response.end('<!doctype html><title>Page ' + request.url + '</title><p>' + request.url + '</p>');
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const searchBase = 'http://127.0.0.1:' + server.address().port;
const sessions = new Set();

async function waitFor(operation, label, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < end) {
    try {
      const result = await operation();
      if (result) {
        return result;
      }
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error('Timed out: ' + label, {cause: lastError});
}

async function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  const listeners = new Map();
  let nextId = 0;
  const opened = Promise.withResolvers();
  socket.addEventListener('open', opened.resolve, {once: true});
  socket.addEventListener('error', opened.reject, {once: true});
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (!message.id) {
      listeners.get(message.method)?.(message.params);
      return;
    }
    const task = pending.get(message.id);
    if (task) {
      pending.delete(message.id);
      message.error ? task.reject(new Error(message.error.message)) :
                      task.resolve(message.result);
    }
  });
  socket.addEventListener('close', () => {
    for (const task of pending.values()) {
      task.reject(new Error('CDP socket closed'));
    }
  });
  await opened.promise;
  return {
    send(method, params = {}) {
      const id = ++nextId;
      const task = Promise.withResolvers();
      pending.set(id, task);
      socket.send(JSON.stringify({id, method, params}));
      return task.promise;
    },
    on(method, listener) { listeners.set(method, listener); },
    close() { socket.close(); },
  };
}

async function launch(url) {
  const portFile = join(profile, 'DevToolsActivePort');
  await rm(portFile, {force: true});
  const processHandle = spawn(resolve(chrome), [
    '--user-data-dir=' + profile,
    '--remote-debugging-port=0',
    ...(windowed ? [] : ['--headless=new']),
    '--load-extension=' + extDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-search-engine-choice-screen',
    '--disable-features=SearchSettingsUpdate,SearchSettingsUpdateV2',
    '--window-size=1200,900',
    ...(url ? [url] : []),
  ], {stdio: 'ignore', windowsHide: true});

  const session = {processHandle};
  sessions.add(session);
  session.cdpEndpoint = await waitFor(async () => {
    const [port, browserPath] = (await readFile(portFile, 'utf8')).trim().split(/\r?\n/);
    return browserPath && 'http://127.0.0.1:' + port;
  }, 'DevTools port');
  const version = await (await fetch(session.cdpEndpoint + '/json/version')).json();
  session.browser = await connect(version.webSocketDebuggerUrl);
  const target = await waitFor(async () => {
    const targets = await (await fetch(session.cdpEndpoint + '/json/list')).json();
    return targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl && !t.url.startsWith('chrome-extension://'));
  }, 'first page tab');
  session.page = await connect(target.webSocketDebuggerUrl);
  return session;
}

async function openExtensionHelper(session) {
  const extTarget = await waitFor(async () => {
    const list = await (await fetch(session.cdpEndpoint + '/json/list')).json();
    return list.find(t => t.url.endsWith('/control.html') && t.webSocketDebuggerUrl);
  }, 'extension background control.html');
  return connect(extTarget.webSocketDebuggerUrl);
}

async function shutdown(session) {
  const {processHandle, page, helper, browser} = session;
  if (processHandle.exitCode === null && processHandle.signalCode === null) {
    const exited = once(processHandle, 'exit');
    if (browser) {
      void browser.send('Browser.close').catch(() => {});
    }
    const graceful = await Promise.race([exited.then(() => true), delay(8000, false, {ref: false})]);
    if (!graceful) {
      processHandle.kill();
      await exited;
    }
    assert(graceful, 'Chromium did not close gracefully');
  }
  helper?.close();
  page?.close();
  browser?.close();
  sessions.delete(session);
}

async function evaluate(page, expression) {
  const result = await page.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ||
                    result.exceptionDetails.text);
  }
  return result.result.value;
}

async function point(page, selector) {
  const coordinates = await evaluate(page, `(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    target.scrollIntoView({block: 'nearest', inline: 'nearest', behavior: 'instant'});
    const rect = target.getBoundingClientRect();
    return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
  })()`);
  assert(coordinates.x >= 0 && coordinates.y >= 0, selector);
  return coordinates;
}

async function click(page, selector) {
  const coordinates = await point(page, selector);
  await page.send('Input.dispatchMouseEvent', {
    ...coordinates, type: 'mouseMoved',
  });
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', {
      ...coordinates, type, button: 'left', clickCount: 1,
    });
  }
}

function cell(index) {
  return `[data-cell="${index}"]`;
}

async function pinSite(page, index, address, name) {
  await click(page, cell(index) + ' .add');
  await click(page, '#pin-url');
  await page.send('Input.insertText', {text: address});
  await click(page, '#pin-name');
  await page.send('Input.insertText', {text: name});
  await click(page, '#pin-form button[type=submit]');
  assert.equal(await evaluate(page, 'document.querySelector("#pin-dialog").open'), false);
}

async function pinGroup(page, index, expectedTitlePrefix) {
  await click(page, cell(index) + ' .add');
  await click(page, '#pin-group-mode');
  const targetVal = await waitFor(() => evaluate(page, `(() => {
    const opts = Array.from(document.querySelectorAll('#pin-group option'));
    const match = opts.find(o => o.textContent.startsWith(${JSON.stringify(expectedTitlePrefix)}));
    return match ? match.value : null;
  })()`), 'group option ' + expectedTitlePrefix);
  await evaluate(page, `(() => {
    const sel = document.querySelector('#pin-group');
    sel.value = ${JSON.stringify(targetVal)};
    sel.dispatchEvent(new Event('change', {bubbles: true}));
  })()`);
  await click(page, '#pin-group-submit');
  assert.equal(await evaluate(page, 'document.querySelector("#pin-dialog").open'), false);
}

async function drag(page, from, to) {
  const start = await point(page, cell(from) + ' .site-mark');
  const end = await point(page, cell(to));
  let payload;
  page.on('Input.dragIntercepted', ({data}) => { payload = data; });
  await page.send('Input.setInterceptDrags', {enabled: true});
  try {
    await page.send('Input.dispatchMouseEvent', {
      ...start, type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1,
    });
    await page.send('Input.dispatchMouseEvent', {
      x: start.x + 14, y: start.y + 3, type: 'mouseMoved', button: 'left', buttons: 1,
    });
    const data = await waitFor(() => payload, 'Chromium HTML drag');
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await page.send('Input.dispatchDragEvent', {...end, type, data});
    }
  } finally {
    await page.send('Input.dispatchMouseEvent', {
      ...end, type: 'mouseReleased', button: 'left', clickCount: 1,
    });
    await page.send('Input.setInterceptDrags', {enabled: false});
  }
}

const readGridState = page => evaluate(page, `Array.from(document.querySelectorAll('#grid > li'), slot => ({
  name: slot.querySelector('.site-name')?.textContent || null,
  isGroup: !!slot.querySelector('.group-link'),
  isReserved: slot.classList.contains('reserved'),
  hasAdd: !!slot.querySelector('.add'),
  color: slot.querySelector('.group-mark')?.style.getPropertyValue('--group-color') || null,
}))`);

async function openSiteEditor(page) {
  await evaluate(page, `(() => {
    document.querySelector('nav [data-collection="bookmarks"]').click();
    const manage = document.querySelector('#manage-shortcuts');
    if (!manage?.getClientRects().length || manage.getAttribute('aria-pressed') !== 'false') {
      throw new Error('Missing shortcut editor entry');
    }
    manage.click();
  })()`);
  await waitFor(() => evaluate(page, `!!document.querySelector(
      'nav [data-collection="bookmarks"][aria-pressed="true"]') &&
      document.querySelector('#manage-shortcuts').getAttribute('aria-pressed') === 'true' &&
      document.querySelector('#grid').offsetWidth > 0 &&
      document.querySelectorAll('#grid > li').length === 12 &&
      !document.querySelector('#home-three-cols').getClientRects().length`),
  'visible 12-cell bookmark editor');
}

async function waitForGrid(page) {
  await waitFor(async () => (await readGridState(page)).length === 12, '12-cell new tab');
  if (await evaluate(page, 'document.querySelector("#welcome")?.open')) {
    await click(page, '#welcome-skip-btn');
  }
  await openSiteEditor(page);
}

async function settingsCall(page, message, args = []) {
  return evaluate(page, `chrome.send(${JSON.stringify(message)}, ${JSON.stringify(args)})`);
}

async function engines(page) {
  return (await evaluate(page, `Promise.race([
    import('chrome://resources/js/cr.js').then(({sendWithPromise}) =>
      sendWithPromise('getSearchEnginesList')).then(data => Object.values(data).flat()),
    new Promise(resolve => setTimeout(() => resolve([]), 1500))
  ])`)).filter(engine => engine && engine.id);
}

try {
  const first = await launch(windowed ? undefined : ntp);
  const page = first.page;
  await waitForGrid(page);
  first.helper = await openExtensionHelper(first);

  // 1. Site shortcut pinning + keeping empty cells
  await pinSite(page, 2, searchBase + '/site-2', 'Сайт Два');
  let state = await readGridState(page);
  assert.equal(state[2].name, 'Сайт Два');
  assert.equal(state[2].isGroup, false);
  assert.equal(state[0].hasAdd, true);
  console.log('PASS: site pinned in free coordinate while empty cells remain');

  // 2. Create two native Chrome tab groups (Alpha blue + Beta green), test collapse/uncollapse
  const groupInfo = await evaluate(first.helper, `(async () => {
    const tA1 = await chrome.tabs.create({url: ${JSON.stringify(searchBase + '/alpha-1')}, active: false});
    const tA2 = await chrome.tabs.create({url: ${JSON.stringify(searchBase + '/alpha-2')}, active: false});
    const gA = await chrome.tabs.group({tabIds: [tA1.id, tA2.id]});
    await chrome.tabGroups.update(gA, {title: 'Alpha Group', color: 'blue'});
    await chrome.tabGroups.update(gA, {collapsed: true});
    const collapsedState = await chrome.tabGroups.get(gA);
    await chrome.tabGroups.update(gA, {collapsed: false});

    const tB1 = await chrome.tabs.create({url: ${JSON.stringify(searchBase + '/beta-1')}, active: false});
    const tB2 = await chrome.tabs.create({url: ${JSON.stringify(searchBase + '/beta-2')}, active: false});
    const gB = await chrome.tabs.group({tabIds: [tB1.id, tB2.id]});
    await chrome.tabGroups.update(gB, {title: 'Beta Work', color: 'green'});

    return {collapsedWorked: collapsedState.collapsed === true, gA, gB};
  })()`);
  assert.equal(groupInfo.collapsedWorked, true);

  // Allow TabGroupSyncService listener to persist both groups cleanly.
  await delay(500);
  console.log('PASS: two distinct colored groups created, collapsed and expanded cleanly');

  // 3. Pin Alpha Group at cell 4 and Beta Work at cell 9 on NTP
  await page.send('Page.bringToFront');
  await pinGroup(page, 4, 'Alpha Group (2 вкладки)');
  await pinGroup(page, 9, 'Beta Work (2 вкладки)');
  state = await readGridState(page);
  assert.equal(state[4].name, 'Alpha Group');
  assert.equal(state[4].isGroup, true);
  assert.equal(state[4].color, '#4285f4');
  assert.equal(state[9].name, 'Beta Work');
  assert.equal(state[9].isGroup, true);
  assert.equal(state[9].color, '#34a853');
  console.log('PASS: saved groups pinned at arbitrary coordinates with group colors');

  // 4. Live observer check: rename & recolor Beta Work while NTP remains open (no focus change)
  await evaluate(first.helper, `chrome.tabGroups.update(${groupInfo.gB}, {title: 'Beta Renamed', color: 'red'})`);
  await waitFor(async () => {
    const s = await readGridState(page);
    return s[9].name === 'Beta Renamed' && s[9].color === '#ea4335';
  }, 'live NTP update via OnSavedGroupsChanged');
  console.log('PASS: NTP updated group title and color live via TabGroupSyncService observer');

  // 5. Close Alpha Group via NTP close-group button (keeps group saved, closes tabs from tab strip)
  assert.equal(await evaluate(page, 'document.querySelector("[data-cell=\\"4\\"] .close-group").hidden'), false);
  await click(page, cell(4) + ' .close-group');
  await waitFor(() => evaluate(first.helper, `(async () => {
    const gs = await chrome.tabGroups.query({title: 'Alpha Group'});
    return gs.length === 0;
  })()`), 'Alpha Group closed from tab strip');
  await waitFor(() => evaluate(page, 'document.querySelector("[data-cell=\\"4\\"] .close-group").hidden === true'),
                'close-group button hidden once Alpha Group is closed');
  console.log('PASS: saved group closed from NTP while preserving saved state');

  // 6. Drag Alpha Group from cell 4 to cell 7
  await drag(page, 4, 7);
  state = await readGridState(page);
  assert.equal(state[4].name, null);
  assert.equal(state[4].hasAdd, true);
  assert.equal(state[7].name, 'Alpha Group');
  assert.equal(state[7].isGroup, true);
  console.log('PASS: group tile dragged to new cell coordinate');

  // 7. Toggle group visibility off -> stays hidden across restart -> toggle back on restores coordinates
  await click(page, '#show-groups');
  state = await readGridState(page);
  assert.equal(state[7].isReserved, true);
  assert.equal(state[7].isGroup, false);
  assert.equal(state[7].hasAdd, false);
  assert.equal(state[9].isReserved, true);
  assert.equal(state[2].name, 'Сайт Два');
  console.log('PASS: all group tiles hidden while reserving exact coordinates');

  await shutdown(first);
  const second = await launch(ntp);
  const reopened = second.page;
  await waitForGrid(reopened);
  second.helper = await openExtensionHelper(second);
  await reopened.send('Page.bringToFront');

  state = await readGridState(reopened);
  assert.equal(state[7].isReserved, true);
  assert.equal(state[9].isReserved, true);
  assert.equal(state[2].name, 'Сайт Два');

  await click(reopened, '#show-groups');
  await waitFor(async () => {
    const s = await readGridState(reopened);
    return s[7].name === 'Alpha Group' && s[9].name === 'Beta Renamed';
  }, 'restore hidden group tiles at previous coordinates');
  state = await readGridState(reopened);
  assert.equal(state[7].color, '#4285f4');
  assert.equal(state[9].color, '#ea4335');
  console.log('PASS: persisted hidden state across restart and restored groups on original cells');

  // 8. Click closed saved group Alpha Group on NTP -> restores whole group cleanly
  await click(reopened, cell(7) + ' .group-link');
  const restored = await waitFor(() => evaluate(second.helper, `(async () => {
    const gs = await chrome.tabGroups.query({title: 'Alpha Group'});
    if (!gs.length) return null;
    const tabs = await chrome.tabs.query({groupId: gs[0].id});
    const urls = tabs.map(t => t.url || t.pendingUrl || '');
    if (tabs.length === 2 && urls.some(u => u.endsWith('/alpha-1')) && urls.some(u => u.endsWith('/alpha-2'))) {
      return {color: gs[0].color, urls};
    }
    return null;
  })()`), 'Alpha Group restored with all saved tabs');
  assert.equal(restored.color, 'blue');
  assert(restored.urls.some(u => u.endsWith('/alpha-1')));
  assert(restored.urls.some(u => u.endsWith('/alpha-2')));
  console.log('PASS: closed saved group restored completely with title, color, and tabs');

  // 9. Remove pinned group tile from grid cell 9 -> cell returns to '+' without breaking grid
  await reopened.send('Page.bringToFront');
  await click(reopened, cell(9) + ' .remove-tile');
  state = await readGridState(reopened);
  assert.equal(state[9].name, null);
  assert.equal(state[9].hasAdd, true);
  assert.equal(state[7].name, 'Alpha Group');
  console.log('PASS: removed group tile cleanly without disturbing other cells');

  // 10. Search engine selection + NTP search query preserves special chars
  await reopened.send('Page.navigate', {url: 'chrome://settings/searchEngines'});
  await waitFor(() => evaluate(reopened, 'location.pathname === "/searchEngines" && !!window.chrome?.send'),
                'search engine settings');
  await waitFor(async () => (await engines(reopened)).length > 0, 'search engines loaded');
  await settingsCall(reopened, 'searchEngineEditStarted', [null]);
  await settingsCall(reopened, 'searchEngineEditCompleted',
                     [engineName, 'stage1-test', searchBase + '/search?q=%s', '']);
  const engine = await waitFor(async () => (await engines(reopened)).find(entry => entry.name === engineName),
                               'new local search provider');
  await settingsCall(reopened, 'setDefaultSearchEngine', [engine.id, 2, null]);
  await waitFor(async () => (await engines(reopened)).some(entry => entry.id === engine.id && entry.default),
                'local search provider set as default');

  await reopened.send('Page.navigate', {url: ntp});
  await waitForGrid(reopened);
  await click(reopened, '#query');
  await reopened.send('Input.insertText', {text: searchTerm});
  for (const type of ['keyDown', 'keyUp']) {
    await reopened.send('Input.dispatchKeyEvent', {
      type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
      ...(type === 'keyDown' ? {text: '\r'} : {}),
    });
  }
  await waitFor(() => requests.some(path => {
    const url = new URL(path, searchBase);
    return url.pathname === '/search' && url.searchParams.get('q') === searchTerm;
  }), 'query arrived at selected default search engine');
  console.log('PASS: search uses selected default search engine with special characters');
} finally {
  try {
    for (const session of sessions) {
      await shutdown(session);
    }
  } finally {
    server.close();
    await rm(workDir, {recursive: true, force: true, maxRetries: 5});
  }
}
