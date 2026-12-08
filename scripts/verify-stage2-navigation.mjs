import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {closeNativeTestBrowser, removeNativeTestProfile, startUiaHelper} from './native-browser-uia.mjs';
import {setTimeout as delay} from 'node:timers/promises';

const chrome = process.argv[2];
const windowed = process.argv.includes('--windowed');
assert(chrome, 'Usage: node verify-stage2-navigation.mjs PATH_TO_CHROME_EXE [--windowed]');

const workDir = await mkdtemp(join(tmpdir(), 'stage2-nav-'));
const profile = join(workDir, 'profile');
const extDir = join(workDir, 'ext');
await mkdir(profile, {recursive: true});
await mkdir(extDir, {recursive: true});

await writeFile(join(extDir, 'manifest.json'), JSON.stringify({
  manifest_version: 3,
  name: 'Stage2 Nav Test Helper',
  version: '1.0',
  permissions: ['tabs', 'tabGroups', 'bookmarks', 'history'],
  action: {default_title: 'Stage2Helper'},
  background: {service_worker: 'bg.js'},
}));
await writeFile(
    join(extDir, 'bg.js'),
    "chrome.tabs.create({url: chrome.runtime.getURL('control.html'), active: false});\n");
await writeFile(
    join(extDir, 'control.html'),
    '<!doctype html><meta charset="utf-8"><title>Stage2Helper</title>');

const suggestRequests = [];
const searchRequests = [];
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/suggest') {
    suggestRequests.push({
      path: req.url,
      params: Object.fromEntries(url.searchParams.entries()),
      paramKeys: Array.from(url.searchParams.keys()),
      headers: {...req.headers},
    });
    const q = url.searchParams.get('q') || '';
    res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
    res.end(JSON.stringify([q, [q + ' alpha', q + ' beta']]));
    return;
  }
  if (url.pathname === '/search') {
    searchRequests.push(req.url);
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end('<!doctype html><title>Search ' + url.searchParams.get('q') +
            '</title><p>' + req.url + '</p>');
    return;
  }
  const titleMatch = url.searchParams.get('title');
  const title = titleMatch || ('Stage2 ' + url.pathname);
  res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
  res.end(`<!doctype html>
<meta charset="utf-8">
<title>${title}</title>
<style>html,body{margin:0;padding:0;height:100%;background:#12a353}</style>
<div id="probe" style="padding:12px">
  <span id="path">${url.pathname}</span>
  <input id="page-input" type="text" value="">
</div>
<script>
window.__metrics = () => ({
  w: window.innerWidth,
  h: window.innerHeight,
  top: document.querySelector('#probe').getBoundingClientRect().top,
  path: location.pathname,
});
</script>`);
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const baseUrl = 'http://127.0.0.1:' + server.address().port;
const sessions = new Set();

async function waitFor(operation, label, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < end) {
    try {
      const result = await operation();
      if (result) return result;
    } catch (err) {
      lastError = err;
    }
    await delay(100);
  }
  throw new Error('Timed out: ' + label, {cause: lastError});
}

async function connectCdp(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 0;
  const opened = Promise.withResolvers();
  socket.addEventListener('open', opened.resolve, {once: true});
  socket.addEventListener('error', opened.reject, {once: true});
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (!message.id) return;
    const task = pending.get(message.id);
    if (task) {
      pending.delete(message.id);
      message.error ? task.reject(new Error(message.error.message)) :
                      task.resolve(message.result);
    }
  });
  socket.addEventListener('close', () => {
    for (const task of pending.values()) task.reject(new Error('CDP connection closed'));
    pending.clear();
  });
  socket.addEventListener('close', () => {
    for (const task of pending.values()) task.reject(new Error('CDP socket closed'));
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
    close() { socket.close(); },
  };
}

async function launch(url) {
  const portFile = join(profile, 'DevToolsActivePort');
  await rm(portFile, {force: true});
  const proc = spawn(resolve(chrome), [
    '--user-data-dir=' + profile,
    '--remote-debugging-port=0',
    // The test reads the settings page and its background control tab.
    ...(windowed ? [] : ['--headless=new', '--disable-renderer-backgrounding']),
    '--load-extension=' + extDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-search-engine-choice-screen',
    '--disable-features=SearchSettingsUpdate,SearchSettingsUpdateV2',
    '--window-size=1280,900',
    ...(url ? [url] : []),
  ], {stdio: 'ignore', windowsHide: !windowed});
  const session = {proc};
  sessions.add(session);
  session.cdpEndpoint = await waitFor(async () => {
    const [port, browserPath] = (await readFile(portFile, 'utf8')).trim().split(/\r?\n/);
    return browserPath && 'http://127.0.0.1:' + port;
  }, 'DevTools port');
  const version = await (await fetch(session.cdpEndpoint + '/json/version')).json();
  session.browser = await connectCdp(version.webSocketDebuggerUrl);
  const target = await waitFor(async () => {
    const list = await (await fetch(session.cdpEndpoint + '/json/list')).json();
    return list.find(t => t.type === 'page' && t.webSocketDebuggerUrl &&
                          !t.url.startsWith('chrome-extension://'));
  }, 'first page tab');
  session.page = await connectCdp(target.webSocketDebuggerUrl);
  const extTarget = await waitFor(async () => {
    const list = await (await fetch(session.cdpEndpoint + '/json/list')).json();
    return list.find(t => t.url.endsWith('/control.html') && t.webSocketDebuggerUrl);
  }, 'extension helper');
  session.helper = await connectCdp(extTarget.webSocketDebuggerUrl);
  return session;
}

async function shutdown(session) {
  const {proc, page, helper, browser} = session;
  sessions.delete(session);
  let observer;
  try {
    let exitCode;
    if (process.platform === 'win32') {
      // Hold the original process handle before requesting shutdown. This
      // observes the OS exit status even if libuv delivers its event later.
      observer = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference='Stop'; $p=[Diagnostics.Process]::GetProcessById(${proc.pid}); ` +
        '$null=$p.Handle; [Console]::WriteLine("ready"); ' +
        '$end=[DateTime]::UtcNow.AddSeconds(120); ' +
        'while (!$p.HasExited -and [DateTime]::UtcNow -lt $end) { Start-Sleep -Milliseconds 150; $p.Refresh() }; ' +
        'if ($p.HasExited) { [Console]::WriteLine($p.ExitCode) }'],
      {windowsHide: true, stdio: ['ignore', 'pipe', 'inherit']});
      const lines = createInterface({input: observer.stdout})[Symbol.asyncIterator]();
      assert.equal((await lines.next()).value, 'ready', 'Windows opened the browser process handle');
      exitCode = lines.next().then(line => line.done ? null : Number(line.value));
    } else {
      exitCode = once(proc, 'exit').then(([code]) => code);
    }
    helper?.close();
    page?.close();
    if (browser) {
      await Promise.race([browser.send('Browser.close').catch(() => {}), delay(1500)]);
      browser.close();
    }
    const code = await Promise.race([exitCode, delay(121000, null, {ref: false})]);
    assert.equal(code, 0, 'Chromium must exit normally after Browser.close');
    proc.unref();
    console.log('PASS: Browser.close completed with exit code 0, PID', proc.pid);
  } catch (error) {
    // Forced cleanup can only run on the failure path.
    await closeNativeTestBrowser(proc, browser, [page, helper].filter(Boolean));
    throw error;
  } finally {
    if (observer && observer.exitCode === null) observer.kill();
  }
}

async function evaluate(client, expression) {
  const res = await client.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  }
  return res.result.value;
}

const uia = windowed ? startUiaHelper() : null;
if (uia) {
  const ping = await uia.send({cmd: 'ping'});
  assert.equal(ping.ok, true);
}

try {
  // === Phase A: WebUI, Preferences, Shortcut Validation & Search Engine Setup ===
  const s1 = await launch('chrome://newtab/');
  await waitFor(() => evaluate(s1.page, `(() => {
    const a = document.querySelector('#personal-settings-link');
    return a && a.getAttribute('href') === 'chrome://settings/#layout-title';
  })()`), 'personal settings link on NTP');

  await evaluate(s1.page, 'document.querySelector("#personal-settings-link").click()');
  await waitFor(() => evaluate(s1.page,
      'location.host === "settings" && location.hash === "#layout-title"'),
  'NTP opens the unified Settings page');
  await s1.page.send('Page.navigate', {url: 'chrome://personal-settings/'});
  await waitFor(() => evaluate(s1.page, `
    location.href.startsWith('chrome://personal-settings') &&
    document.querySelector('#pref-tab-normal-width')?.value === '232'
  `), 'chrome://personal-settings initial state');

  const initialState = await evaluate(s1.page, `({
    pinned: document.querySelector('#pref-top-bar-pinned').checked,
    overlay: document.querySelector('#pref-side-panel-overlay').checked,
    tabNormal: document.querySelector('#pref-tab-normal-width').value,
    tabMin: document.querySelector('#pref-tab-min-width').value,
    carousel: document.querySelector('#sc-carousel').value,
    sidePanel: document.querySelector('#sc-side-panel').value,
    splitView: document.querySelector('#sc-split-view').value,
  })`);
  assert.deepEqual(initialState, {
    pinned: false,
    overlay: true,
    tabNormal: '232',
    tabMin: '72',
    carousel: 'Ctrl+Shift+Y',
    sidePanel: 'Ctrl+Shift+S',
    splitView: 'Alt+Shift+N',
  });
  console.log('PASS: NTP opens unified Settings and the legacy URL retains Stage 2 preferences');

  // Shortcut validation & conflict warnings
  await evaluate(s1.page, `(() => {
    const el = document.querySelector('#sc-carousel');
    el.value = 'Z';
    el.dispatchEvent(new Event('change', {bubbles: true}));
  })()`);
  await waitFor(() => evaluate(s1.page,
    'document.querySelector("#sc-carousel-msg").classList.contains("err")'),
    'invalid single key rejection');

  await evaluate(s1.page, `(() => {
    const el = document.querySelector('#sc-carousel');
    el.value = 'Ctrl+T';
    el.dispatchEvent(new Event('change', {bubbles: true}));
  })()`);
  await waitFor(() => evaluate(s1.page, `(() => {
    const m = document.querySelector('#sc-carousel-msg');
    return m.classList.contains('warn') && m.textContent.length > 0;
  })()`), 'built-in shortcut conflict detection');

  await evaluate(s1.page, `(() => {
    const el = document.querySelector('#sc-carousel');
    el.value = 'Ctrl+Shift+S';
    el.dispatchEvent(new Event('change', {bubbles: true}));
  })()`);
  await waitFor(() => evaluate(s1.page, `
    document.querySelector('#sc-carousel-msg').classList.contains('warn') &&
    document.querySelector('#sc-carousel-msg').textContent.includes('совпадает с другим личным действием')
  `), 'sibling shortcut duplicate detection');

  await evaluate(s1.page, 'document.querySelector("button[data-reset=\\"carousel\\"]").click()');
  await waitFor(() => evaluate(s1.page,
    'document.querySelector("#sc-carousel").value === "Ctrl+Shift+Y" && document.querySelector("#sc-carousel-msg").classList.contains("ok")'),
    'shortcut reset');

  // Configure Stage 2 test preferences + rebound shortcuts and save
  await evaluate(s1.page, `(() => {
    document.querySelector('#pref-tab-normal-width').value = '216';
    document.querySelector('#pref-tab-min-width').value = '64';
    document.querySelector('#sc-side-panel').value = 'Ctrl+Shift+U';
    document.querySelector('#sc-split-view').value = 'Alt+Shift+M';
    document.querySelector('#save-btn').click();
  })()`);
  await waitFor(() => evaluate(s1.page,
    'document.querySelector("#save-status").textContent.includes("сохранены")'),
    'settings saved confirmation');
  console.log('PASS: shortcut validation, conflict warnings, and personal settings save work');

  // Restart & verify persistence + install local search engine with /suggest
  await shutdown(s1);
  const s2 = await launch('chrome://personal-settings');
  await waitFor(() => evaluate(s2.page,
    'document.querySelector("#pref-tab-normal-width")?.value === "216"'),
    'persisted personal settings after restart');
  const persisted = await evaluate(s2.page, `({
    tabNormal: document.querySelector('#pref-tab-normal-width').value,
    tabMin: document.querySelector('#pref-tab-min-width').value,
    sidePanel: document.querySelector('#sc-side-panel').value,
    splitView: document.querySelector('#sc-split-view').value,
  })`);
  assert.deepEqual(persisted, {
    tabNormal: '216',
    tabMin: '64',
    sidePanel: 'Ctrl+Shift+U',
    splitView: 'Alt+Shift+M',
  });
  console.log('PASS: Stage 2 settings & rebound shortcuts persist across restart');

  // Configure local default search engine with /suggest endpoint
  await s2.page.send('Page.navigate', {url: 'chrome://settings/searchEngines'});
  await waitFor(() => evaluate(s2.page, 'location.pathname === "/searchEngines" && !!window.chrome?.send'),
                'searchEngines WebUI');
  const listEngines = () => evaluate(s2.page, `Promise.race([
    import('chrome://resources/js/cr.js').then(({sendWithPromise}) =>
      sendWithPromise('getSearchEnginesList')).then(d => Object.values(d).flat()),
    new Promise(r => setTimeout(() => r([]), 1500))
  ])`).then(arr => arr.filter(e => e && e.id));
  await waitFor(async () => (await listEngines()).length > 0, 'search engines list');
  await evaluate(s2.page, `chrome.send('searchEngineEditStarted', [null])`);
  await evaluate(s2.page, `chrome.send('searchEngineEditCompleted', [
    'Stage2 Local Search', 's2local', ${JSON.stringify(baseUrl + '/search?q=%s')},
    ${JSON.stringify(baseUrl + '/suggest?q=%s')}
  ])`);
  const addedEngine = await waitFor(async () => (await listEngines()).find(e => e.name === 'Stage2 Local Search'),
                                    'custom local suggest search engine');
  await evaluate(s2.page, `chrome.send('setDefaultSearchEngine', [${JSON.stringify(addedEngine.id)}, 2, null])`);
  await waitFor(async () => (await listEngines()).some(e => e.id === addedEngine.id && e.default),
                'custom search engine set default');

  // Seed bookmark, history & zero-suggest negative check on ordinary navigation
  await evaluate(s2.helper, `(async () => {
    await chrome.bookmarks.create({title: 'Stage2 Bookmark Target', url: ${JSON.stringify(baseUrl + '/bm-target')}});
  })()`);
  suggestRequests.length = 0;
  await s2.page.send('Page.navigate', {url: baseUrl + '/probe-1?secret=keep-me-private&title=ProbeOne'});
  await waitFor(() => evaluate(s2.page, 'document.readyState === "complete" && !!window.__metrics'),
                'probe-1 loaded');
  await delay(600);
  assert.equal(suggestRequests.length, 0,
               'No unsolicited ZeroSuggest or background suggest requests on page load');
  console.log('PASS: zero unsolicited suggest telemetry on navigation; local search + bookmark seeded');

  if (!windowed) {
    console.log('PASS: headless Stage 2 verification passed (native UIA checks run in --windowed)');
  } else {
    const pid = s2.proc.pid;
    const winInfo = await waitFor(async () => {
      const r = await uia.send({cmd: 'focusWindow', pid});
      return r.ok && r.foreground ? r : null;
    }, 'main browser HWND');
    const winRect = winInfo.client;
    const centerX = Math.round((winRect.left + winRect.right) / 2);

    const findEl = async (opts) => {
      const r = await uia.send({cmd: 'find', pid, ...opts});
      assert.equal(r.ok, true, r.error || 'find failed');
      return r.items;
    };
    const pageMetrics = async (client = s2.page) => evaluate(client, 'window.__metrics()');
    const clickElCenter = async (el) => {
      const x = Math.round((el.rect.left + el.rect.right) / 2);
      const y = Math.round((el.rect.top + el.rect.bottom) / 2);
      await uia.send({cmd: 'clickPoint', x, y});
    };

    // --- 1. Animated top bar reflow, pointer reveal, Ctrl+L, pin ---
    // Focus the page to let the initial toolbar settle out of the viewport.
    const topBarCoversPage = async () => {
      const sample = await uia.send({cmd: 'screenColor', x: centerX, y: winRect.top + 57});
      assert(sample.ok, sample.error);
      return sample.color !== 0x53a312;
    };
    await uia.send({cmd: 'clickPoint', x: centerX, y: winRect.top + 380});
    await waitFor(async () => !(await topBarCoversPage()),
                  'unpinned top bar auto-hidden after focusing the page');
    const baseMetrics = await pageMetrics();

    // Native accessibility can retain a clipped omnibox. Check on-screen pixels too.
    for (const offset of [1, 3, 7, 11]) {
      await uia.send({cmd: 'moveMouse', x: centerX, y: winRect.top + offset});
      await delay(100);
      if (await topBarCoversPage()) break;
    }
    await waitFor(topBarCoversPage, 'top bar reveals when pointer moves to top edge');
    await delay(560);
    const revealedEdits = await findEl({className: 'OmniboxViewViews', onlyVisible: true});
    assert(revealedEdits.length >= 1, 'Omnibox Edit should be visible when top bar revealed');
    const metricsWhileRevealed = await pageMetrics();
    assert(metricsWhileRevealed.h < baseMetrics.h - 40,
           'Revealing the toolbar must shrink the page by both chrome rows');
    assert.equal(metricsWhileRevealed.w, baseMetrics.w);

    // Move away and wait for the full page height to return.
    await uia.send({cmd: 'moveMouse', x: centerX, y: winRect.top + 380});
    await waitFor(async () => !(await topBarCoversPage()), 'top bar hides after leaving top edge');
    await waitFor(async () => (await pageMetrics()).h === baseMetrics.h,
                  'Page returns to its former height after auto-hide');

    // Ctrl+L reveals the same rows and focuses the native address field.
    await uia.send({cmd: 'keys', keys: ['CTRL', 'L']});
    await waitFor(async () => {
      const edits = await findEl({className: 'OmniboxViewViews', onlyVisible: true});
      const focus = await uia.send({cmd: 'focusedInfo'});
      return edits.length >= 1 && focus.item?.className === 'OmniboxViewViews';
    }, 'Ctrl+L reveals top bar and focuses Omnibox');
    await waitFor(async () => (await pageMetrics()).h === metricsWhileRevealed.h,
                  'Ctrl+L reserves the same height as pointer reveal');

    // Pin top bar via UI button -> stays visible when cursor moves down & reserves layout height
    const pinBtn2 = (await findEl({name: 'Закрепить верхнюю панель', onlyVisible: true}))[0];
    assert(pinBtn2, 'Pin top bar button must be visible');
    await clickElCenter(pinBtn2);
    await waitFor(async () => (await findEl({name: 'Открепить верхнюю панель', onlyVisible: true})).length === 1,
                  'top bar pin button switched to unpin label');
    await uia.send({cmd: 'moveMouse', x: centerX, y: winRect.top + 380});
    await delay(400);
    assert.equal((await findEl({name: 'Открепить верхнюю панель', onlyVisible: true})).length, 1,
                 'Pinned top bar stays visible when cursor leaves top edge');
    const pinnedMetrics = await pageMetrics();
    assert(pinnedMetrics.h < baseMetrics.h - 40,
           `Pinned top bar should reserve space cleanly (unpinned=${baseMetrics.h}, pinned=${pinnedMetrics.h})`);
    console.log('PASS: auto-hide top bar (animated reflow, edge hover, Ctrl+L focus, pin toggle)');

    // --- 2. Fixed Toolbar Button Order & Per-Button Visibility Toggles ---
    const toolbarOrder1 = (await uia.send({cmd: 'toolbarChildren', pid})).items;
    const downloadsItem = toolbarOrder1.find(i => i.name === 'Загрузки');
    const sidePanelItem = toolbarOrder1.find(i => i.name === 'Боковая панель');
    const unpinItem = toolbarOrder1.find(i => i.name === 'Открепить верхнюю панель');
    assert(downloadsItem && sidePanelItem && unpinItem, 'Personal toolbar buttons present');
    assert(downloadsItem.rect.left < sidePanelItem.rect.left &&
           sidePanelItem.rect.left < unpinItem.rect.left,
           'Fixed right-side button order: downloads < side_panel < pin_top_bar');

    // Open chrome://personal-settings in helper tab to toggle button visibility live
    const settingsTabTarget = await evaluate(s2.helper, `(async () => {
      const t = await chrome.tabs.create({url: 'chrome://personal-settings', active: true});
      return t.id;
    })()`);
    const settingsConn = await waitFor(async () => {
      const list = await (await fetch(s2.cdpEndpoint + '/json/list')).json();
      const t = list.find(x => x.url.startsWith('chrome://personal-settings') && x.webSocketDebuggerUrl);
      return t ? connectCdp(t.webSocketDebuggerUrl) : null;
    }, 'settings tab CDP');
    await waitFor(() => evaluate(settingsConn, '!!document.querySelector("#btn-downloads")'),
                  'settings checkboxes ready');
    await evaluate(settingsConn, `(() => {
      document.querySelector('#btn-downloads').click();
      document.querySelector('#btn-back').click();
    })()`);
    await waitFor(async () => {
      const items = (await uia.send({cmd: 'toolbarChildren', pid})).items;
      return !items.some(i => i.name === 'Загрузки') && items.length < toolbarOrder1.length - 1;
    }, 'hidden toolbar buttons disappear cleanly');
    await evaluate(settingsConn, `(() => {
      document.querySelector('#btn-downloads').click();
      document.querySelector('#btn-back').click();
    })()`);
    await waitFor(async () => {
      const items = (await uia.send({cmd: 'toolbarChildren', pid})).items;
      const dl = items.find(i => i.name === 'Загрузки');
      const sp = items.find(i => i.name === 'Боковая панель');
      return dl && sp && dl.rect.left < sp.rect.left;
    }, 're-enabled buttons reappear in exact fixed slot');
    settingsConn.close();
    await evaluate(s2.helper, `chrome.tabs.remove(${settingsTabTarget})`);
    console.log('PASS: fixed toolbar button order and live visibility toggles verified');

    // --- 3. Horizontal Tab Widths (min_width), Scroll & Active Tab Visibility + Group Color ---
    const bulkInfo = await evaluate(s2.helper, `(async () => {
      const ids = [];
      for (let i = 0; i < 20; i++) {
        const t = await chrome.tabs.create({
          url: ${JSON.stringify(baseUrl)} + '/bulk-' + i + '?title=BulkTab' + i,
          active: false,
        });
        ids.push(t.id);
      }
      const gid = await chrome.tabs.group({tabIds: [ids[0], ids[1]]});
      await chrome.tabGroups.update(gid, {title: 'GroupStage2', color: 'green'});
      return {ids, gid};
    })()`);
    await delay(500);
    const tabEls = await findEl({controlType: 'ControlType.TabItem', onlyVisible: true});
    assert(tabEls.length >= 5, 'Tabs visible in tabstrip');
    for (const tb of tabEls) {
      assert(tb.rect.width >= 54,
             `Tab width (${tb.rect.width}) must respect configured minWidth ~64 (not squished below threshold)`);
    }
    await evaluate(s2.helper, `chrome.tabs.update(${bulkInfo.ids[19]}, {active: true})`);
    await waitFor(async () => {
      const tabsNow = await findEl({controlType: 'ControlType.TabItem', nameContains: 'BulkTab19', onlyVisible: true});
      return tabsNow.some(t => t.rect.left >= winRect.left && t.rect.right <= winRect.right + 10);
    }, 'active overflow tab remains visible within horizontal scrolled tabstrip');
    await evaluate(s2.helper, `chrome.tabs.remove(${JSON.stringify(bulkInfo.ids.slice(2))})`);
    console.log('PASS: horizontal tab minWidth, overflow scrolling, and active tab visibility work');

    // --- 4. Split View Toggle (Alt+Shift+M) & Draggable Divider Resize ---
    const splitA = await evaluate(s2.helper, `chrome.tabs.create({url: ${JSON.stringify(baseUrl + '/split-a?title=SplitA')}, active: true}).then(t => t.id)`);
    const connA = await waitFor(async () => {
      const list = await (await fetch(s2.cdpEndpoint + '/json/list')).json();
      const t = list.find(x => x.url.includes('/split-a') && x.webSocketDebuggerUrl);
      return t ? connectCdp(t.webSocketDebuggerUrl) : null;
    }, 'split-a page');
    await waitFor(() => evaluate(connA, '!!window.__metrics'), 'split-a metrics');
    const preSplitMetrics = await pageMetrics(connA);

    await uia.send({cmd: 'focusWindow', pid});
    await uia.send({cmd: 'keys', keys: ['ALT', 'SHIFT', 'M']});
    const splitNewTab = await waitFor(async () => {
      const list = await (await fetch(s2.cdpEndpoint + '/json/list')).json();
      const ntpTarget = list.find(x => x.type === 'page' && x.url.startsWith('chrome://newtab') && x.webSocketDebuggerUrl);
      if (!ntpTarget) return null;
      const m = await pageMetrics(connA);
      return m.w < preSplitMetrics.w * 0.65 ? ntpTarget : null;
    }, 'Split View activated side-by-side');

    const connB = await connectCdp(splitNewTab.webSocketDebuggerUrl);
    await connB.send('Page.navigate', {url: baseUrl + '/split-b?title=SplitB'});
    await waitFor(() => evaluate(connB, 'location.pathname === "/split-b" && !!window.__metrics'), 'split-b metrics');
    const wBeforeDrag = (await pageMetrics(connA)).w;
    // Drag splitter right by 100px (located near winRect.left + wBeforeDrag + ~14px margin/divider)
    const splitterX = winRect.left + wBeforeDrag + 14;
    const splitterY = winRect.top + Math.round(winRect.height / 2);
    await uia.send({cmd: 'drag', x1: splitterX, y1: splitterY, x2: splitterX + 95, y2: splitterY, steps: 14});
    const wAfterDrag = await waitFor(async () => {
      const w = (await pageMetrics(connA)).w;
      return Math.abs(w - wBeforeDrag) > 35 ? w : null;
    }, 'Split View draggable divider resizes panes', 8000);
    assert(wAfterDrag > wBeforeDrag + 35, `Pane A grew on divider drag (${wBeforeDrag} -> ${wAfterDrag})`);

    // Toggle Split View back OFF with Alt+Shift+M
    await uia.send({cmd: 'keys', keys: ['ALT', 'SHIFT', 'M']});
    await waitFor(async () => (await pageMetrics(connA)).w > preSplitMetrics.w - 40,
                  'Split View toggles back off');
    connB.close();
    connA.close();
    console.log('PASS: Split View shortcut toggle and draggable divider resize verified');

    // --- 5. Overlay Side Panel (0px reflow), Ctrl+Shift+U, 4 Switcher Tabs & Saved Groups ---
    const probeTab = await evaluate(s2.helper, `chrome.tabs.query({url: ${JSON.stringify(baseUrl + '/probe-1*')}})`)
        .then(ts => ts[0]);
    await evaluate(s2.helper, `chrome.tabs.update(${probeTab.id}, {active: true})`);
    await delay(250);
    const widthBeforeSidePanel = (await pageMetrics(s2.page)).w;

    await uia.send({cmd: 'keys', keys: ['CTRL', 'SHIFT', 'U']});
    const switcher = await waitFor(async () => {
      const b = await findEl({name: 'Группы', onlyVisible: true});
      return b[0] || null;
    }, 'Side Panel opens on rebound shortcut Ctrl+Shift+U');
    for (const label of ['Закладки', 'История', 'Загрузки', 'Группы']) {
      assert((await findEl({name: label, onlyVisible: true})).length >= 1,
             `Side panel tab "${label}" visible`);
    }
    assert.equal((await pageMetrics(s2.page)).w, widthBeforeSidePanel,
                 'Overlay side panel MUST cause 0px page viewport width reflow');

    // Switch through all 4 header tabs (История, Загрузки, Группы, Закладки)
    await clickElCenter((await findEl({name: 'История', onlyVisible: true}))[0]);
    await waitFor(async () => (await findEl({name: 'Закладки', onlyVisible: true})).length >= 1,
                  'Switcher bar stays present on History tab');

    await clickElCenter((await findEl({name: 'Загрузки', onlyVisible: true}))[0]);
    await waitFor(async () => {
      const list = await (await fetch(s2.cdpEndpoint + '/json/list')).json();
      return list.some(t => t.url.startsWith('chrome://downloads'));
    }, 'Downloads WebUI loaded inside Side Panel');

    // Switch to Saved Groups -> close group keeping saved -> re-open -> close keeping saved for Omnibox test
    await clickElCenter((await findEl({name: 'Группы', onlyVisible: true}))[0]);
    const closeGrpBtn = await waitFor(async () => {
      const bs = await findEl({name: 'Закрыть (сохранить)', onlyVisible: true});
      return bs[0] || null;
    }, 'SavedGroups side panel shows close-keep-saved button');
    await clickElCenter(closeGrpBtn);
    await waitFor(async () => {
      const gs = await evaluate(s2.helper, `chrome.tabGroups.query({title: 'GroupStage2'})`);
      const openBtns = await findEl({name: 'Открыть группу', onlyVisible: true});
      return gs.length === 0 && openBtns.length >= 1 ? openBtns[0] : null;
    }, 'Group closed from tab strip while preserved in Saved Groups panel');

    const reopenBtn = (await findEl({name: 'Открыть группу', onlyVisible: true}))[0];
    await clickElCenter(reopenBtn);
    await waitFor(() => evaluate(s2.helper, `chrome.tabGroups.query({title: 'GroupStage2'}).then(g => g.length === 1)`),
                  'Saved group re-opened from Side Panel');

    // Close once more keeping saved so 6c verifies opening a closed saved group from Omnibox
    const closeGrpBtn2 = await waitFor(async () => {
      const bs = await findEl({name: 'Закрыть (сохранить)', onlyVisible: true});
      return bs[0] || null;
    }, 'Close button reappears after group reopen');
    await clickElCenter(closeGrpBtn2);
    await waitFor(() => evaluate(s2.helper, `chrome.tabGroups.query({title: 'GroupStage2'}).then(g => g.length === 0)`),
                  'Group closed cleanly keeping saved copy');

    // Toggle Side Panel closed with Ctrl+Shift+U
    await uia.send({cmd: 'keys', keys: ['CTRL', 'SHIFT', 'U']});
    await waitFor(async () => (await findEl({name: 'Закладки', onlyVisible: true})).length === 0,
                  'Side panel closed via Ctrl+Shift+U');
    console.log('PASS: overlay Side Panel (0px reflow), 4 switcher tabs, Downloads & Saved Groups verified');

    // --- 6. Unified Omnibox: Privacy-Preserving Suggest + Open Tab Switch + Saved Group Open ---
    // Create background target tab while keeping closed saved GroupStage2 available in TabGroupSyncService.
    const switchTargetTab = await evaluate(s2.helper, `chrome.tabs.create({
      url: ${JSON.stringify(baseUrl + '/omnibox-alpha?title=UniqueOmniboxSwitchTarget99')},
      active: false,
    }).then(t => t.id)`);
    await delay(400);

    // 6a. Search suggest privacy check via real Omnibox typing
    suggestRequests.length = 0;
    await uia.send({cmd: 'keys', keys: ['CTRL', 'L']});
    await delay(150);
    await uia.send({cmd: 'typeText', text: 'suggestprobe42'});
    const capturedSuggest = await waitFor(() => {
      const match = suggestRequests.find(r => r.params.q === 'suggestprobe42');
      return match || null;
    }, 'local suggest HTTP request triggered by Omnibox typing');
    assert.deepEqual(capturedSuggest.paramKeys, ['q'],
                     'Search suggest MUST send ONLY q param, got: ' + JSON.stringify(capturedSuggest.paramKeys));
    assert.equal('x-client-data' in capturedSuggest.headers, false,
                 'Search suggest MUST NOT send X-Client-Data header');
    console.log('PASS: Omnibox search suggest sends ONLY typed query with zero telemetry/variations');

    // 6b. OpenTabProvider direct tab switch without @tabs prefix
    await uia.send({cmd: 'keys', keys: ['CTRL', 'A']});
    await uia.send({cmd: 'keys', keys: ['BACKSPACE']});
    await uia.send({cmd: 'typeText', text: 'UniqueOmniboxSwitchTarget99'});
    const switchSuggestion = await waitFor(async () => {
      const list = await findEl({controlType: 'ControlType.ListItem', onlyVisible: true});
      return list.find(i => (i.name || '').includes('UniqueOmniboxSwitchTarget99')) || null;
    }, 'Omnibox shows open tab match');
    const tabsBeforeSwitch = await evaluate(s2.helper, 'chrome.tabs.query({}).then(t => t.length)');
    await clickElCenter(switchSuggestion);
    await waitFor(async () => {
      const active = await evaluate(s2.helper, 'chrome.tabs.query({active: true, currentWindow: true}).then(t => t[0])');
      return active && active.id === switchTargetTab;
    }, 'Omnibox open tab selection switched directly to existing tab');
    const tabsAfterSwitch = await evaluate(s2.helper, 'chrome.tabs.query({}).then(t => t.length)');
    assert.equal(tabsAfterSwitch, tabsBeforeSwitch, 'Switching to open tab did not open a duplicate tab');

    // 6c. TabGroupProvider opens closed saved group from Omnibox
    await uia.send({cmd: 'keys', keys: ['CTRL', 'L']});
    await delay(150);
    await uia.send({cmd: 'typeText', text: 'GroupStage2'});
    const groupSuggestion = await waitFor(async () => {
      const list = await findEl({controlType: 'ControlType.ListItem', onlyVisible: true});
      return list.find(i => (i.name || '').includes('GroupStage2')) || null;
    }, 'Omnibox shows saved tab group match');
    await clickElCenter(groupSuggestion);
    await waitFor(() => evaluate(s2.helper, `chrome.tabGroups.query({title: 'GroupStage2'}).then(g => g.length === 1)`),
                  'Selecting group match in Omnibox opened saved tab group');
    console.log('PASS: Unified Omnibox open-tab switching & saved group opening verified');
  }

  await shutdown(s2);
} finally {
  try {
    for (const session of sessions) {
      await shutdown(session);
    }
  } finally {
    await uia?.close();
    server.close();
    await removeNativeTestProfile(workDir);
  }
}
