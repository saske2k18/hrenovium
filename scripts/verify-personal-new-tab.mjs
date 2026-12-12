import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const chrome = process.argv[2];
const windowed = process.argv.includes('--windowed');
const verifyRelease = process.argv.includes('--hrenovium');
const useSearchFixture = process.argv.includes('--search-fixture');
const downloadFixturePath = process.argv.find(arg => arg.startsWith('--download-fixture='))
    ?.slice('--download-fixture='.length);
assert(chrome, 'Usage: node verify-personal-new-tab.mjs PATH_TO_CHROME_EXE [--windowed] [--download-fixture=PATH_TO_PDF]');
const downloadFixture = downloadFixturePath ? await readFile(downloadFixturePath) : null;
const downloadName = 'ntp-download-fixture.pdf';
const profile = await mkdtemp(join(tmpdir(), 'personal-ntp-'));
const ntp = 'chrome://newtab/';
const searchTerm = 'проверка поля + &';
const engineName = 'Personal NTP Local Test';
const downloadDir = join(profile, 'download-fixture');
const requests = [];
const server = createServer((request, response) => {
  requests.push(request.url);
  if (downloadFixture && request.url === '/' + downloadName) {
    response.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="' + downloadName + '"',
    });
    response.end(downloadFixture);
    return;
  }
  response.writeHead(200, {'Content-Type': 'text/plain; charset=utf-8'});
  response.end('Local search test');
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const searchBase = 'http://127.0.0.1:' + server.address().port;
const sessions = new Set();

async function launch(url) {
  // Chrome rewrites this file with an ephemeral port for each process.
  const portFile = join(profile, 'DevToolsActivePort');
  await rm(portFile, {force: true});
  const processHandle = spawn(resolve(chrome), [
    '--user-data-dir=' + profile,
    '--remote-debugging-port=0',
    ...(windowed ? [] : ['--headless=new']),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-search-engine-choice-screen',
    '--disable-features=SearchSettingsUpdate,SearchSettingsUpdateV2',
    '--window-size=1100,850',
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
    return targets.find(target => target.type === 'page' && target.webSocketDebuggerUrl);
  }, 'first tab');
  session.page = await connect(target.webSocketDebuggerUrl);
  return session;
}

async function shutdown(session) {
  const {processHandle, page, browser} = session;
  if (processHandle.exitCode === null && processHandle.signalCode === null) {
    const exited = once(processHandle, 'exit');
    if (browser) {
      void browser.send('Browser.close').catch(() => {});
    }
    const graceful = await Promise.race([exited.then(() => true), delay(20000, false, {ref: false})]);
    if (!graceful) {
      processHandle.kill();
      await exited;
    }
    assert(graceful, 'Chromium did not close gracefully');
  }
  page?.close();
  browser?.close();
  sessions.delete(session);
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

async function pin(page, index, address, name) {
  await click(page, cell(index) + ' .add');
  await click(page, '#pin-url');
  await page.send('Input.insertText', {text: address});
  await click(page, '#pin-name');
  await page.send('Input.insertText', {text: name});
  await click(page, '#pin-form button[type=submit]');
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

const readCells = page => evaluate(page, `Array.from(document.querySelectorAll('#grid > li'),
    slot => slot.querySelector('.site-name')?.textContent || null)`);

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
  await waitFor(async () => (await readCells(page)).length === 12, '12-cell new tab');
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

async function verifyDownloadOpening(session) {
  const {page} = session;
  const downloadedFile = join(downloadDir, downloadName);
  const sourceUrl = searchBase + '/' + downloadName;
  const localUrl = pathToFileURL(downloadedFile).href;
  let downloadGuid;
  let completed = false;
  session.browser.on('Browser.downloadWillBegin', ({guid, url}) => {
    if (url === sourceUrl) downloadGuid = guid;
  });
  session.browser.on('Browser.downloadProgress', ({guid, state}) => {
    if (guid === downloadGuid && state === 'completed') completed = true;
  });
  await session.browser.send('Browser.setDownloadBehavior', {
    behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true,
  });
  await page.send('Page.navigate', {url: sourceUrl});
  await waitFor(async () => completed && (await readFile(downloadedFile)).equals(downloadFixture),
                'completed PDF in the isolated download directory');

  // Restart to restore Chrome's download delegate before testing OpenDownload.
  await shutdown(session);
  const reopened = await launch(ntp);
  const {browser, page: collection} = reopened;
  try {
    await collection.send('Page.navigate', {url: ntp});
    await waitFor(() => evaluate(collection,
        'document.querySelectorAll("#grid > li").length === 12'), 'new-tab grid');
    await evaluate(collection, 'document.querySelector("#welcome[open]")?.close()');
    await waitFor(() => evaluate(collection, `(async () => {
      const {browserProxyFactory, PersonalSiteSource} =
          await import('./new_tab_page_third_party.mojom-webui.js');
      const handler = browserProxyFactory.getInstance().handler;
      const {sites} = await handler.getPersonalSites(PersonalSiteSource.kDownloads);
      return sites.some(site => site.downloadGuid === ${JSON.stringify(downloadGuid)});
    })()`), 'completed PDF restored from download history');
    await evaluate(collection, 'document.querySelector("[data-collection=downloads]").click()');
    const openButton = '#collection-list button.site-card-link';
    await waitFor(() => evaluate(collection, `!!document.querySelector('${openButton}')`),
                  'completed download has an Open file button');
    assert.equal(await evaluate(collection, 'document.querySelector(".download-source-link").href'),
                 sourceUrl);
    const attemptOpen = guid => evaluate(collection, `(async () => {
      const {browserProxyFactory} = await import('./new_tab_page_third_party.mojom-webui.js');
      const handler = browserProxyFactory.getInstance().handler;
      const {accepted} = await handler.openPersonalDownloadRequiringGesture(${JSON.stringify(guid)});
      return accepted;
    })()`);
    assert.equal(await attemptOpen(downloadGuid), false, 'opening without browser input is rejected');
    await collection.send('Page.bringToFront');
    await click(collection, '[data-collection=downloads]');
    assert.equal(await attemptOpen('00000000-0000-4000-8000-000000000000'), false,
                 'an unknown download GUID is rejected even after input');
    await waitFor(() => evaluate(collection, `!!document.querySelector('${openButton}')`),
                  'download collection finishes refreshing');
    await click(collection, openButton);
    await waitFor(async () => {
      const {targetInfos} = await browser.send('Target.getTargets');
      return targetInfos.some(target => target.url === localUrl);
    }, 'PDF opened from the isolated download directory');
    assert.equal(requests.filter(path => path === '/' + downloadName).length, 1,
                 'opening a completed download only accesses the downloaded copy');
    console.log('PASS: new-tab download opens the local PDF after a real click');
  } finally {
    await shutdown(reopened);
  }
}

try {
  if (downloadFixture) {
    const defaultProfile = join(profile, 'Default');
    await mkdir(defaultProfile);
    await writeFile(join(defaultProfile, 'Preferences'), JSON.stringify({
      download: {open_pdf_in_system_reader: false},
    }));
  }
  const first = await launch(windowed ? undefined : ntp);
  const page = first.page;
  // Inspect the wizard before interacting with the page behind it.
  await waitFor(async () => (await readCells(page)).length === 12, 'initial new tab');
  const welcome = await evaluate(page, `(() => {
    const dialog = document.querySelector('#welcome');
    return dialog && {
      open: dialog.open,
      links: [...dialog.querySelectorAll('a')].map(a => a.href),
      hasDefaultBtn: !!dialog.querySelector('#welcome-default-btn'),
      hasImportOption: !!dialog.querySelector('#welcome-enable-import'),
    };
  })()`);
  if (welcome) {
    assert(welcome.open);
    assert(welcome.links.includes('chrome://settings/#import-title'));
    assert(welcome.hasDefaultBtn && welcome.hasImportOption);
    if (verifyRelease) {
      // Observe the same dispatch as Done. The document may navigate before
      // the browser delivers the queued dialog close event.
      await evaluate(page, `document.querySelector('#welcome-form').addEventListener('submit', () => {
        document.querySelector('#welcome').dataset.savedOnSubmit =
            localStorage.getItem('personal-new-tab.welcome.v1') || '';
      }, {once: true})`);
    }
    await click(page, '#welcome-skip-btn');
    assert.equal(await evaluate(page, 'document.querySelector("#welcome").open'), false);
    if (verifyRelease) {
      assert.equal(await evaluate(page, 'document.querySelector("#welcome").dataset.savedOnSubmit'),
                   'true', 'Done persists first-run completion during submit');
    }
    console.log('PASS: optional first-launch import and default browser controls');
  }
  await openSiteEditor(page);
  const expected = Array(12).fill(null);
  assert.deepEqual(await readCells(page), expected);
  if (verifyRelease) {
    for (const [width, height] of [[390, 740], [1280, 720], [1920, 1080]]) {
      await page.send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 1, mobile: false,
      });
      const layout = await evaluate(page, `(() => {
        const grid = document.querySelector('#grid').getBoundingClientRect();
        const cells = [...document.querySelectorAll('#grid > li')].map(el => el.getBoundingClientRect());
        return {left: grid.left, right: innerWidth - grid.right, width: grid.width,
          cardHeight: cells[0]?.height,
          bottom: innerHeight - grid.bottom, rows: new Set(cells.map(r => r.y)).size,
          columns: new Set(cells.map(r => r.x)).size, overflow: document.body.scrollWidth > innerWidth};
      })()`);
      assert.equal(layout.rows, 3);
      assert.equal(layout.columns, 4);
      assert.equal(layout.overflow, false);
      if (welcome) {
        assert(layout.width <= 662);
        assert(Math.abs(layout.left - layout.right) <= 2);
        const expectedHeight = width <= 450 ? 80 : 94;
        assert(Math.abs(layout.cardHeight - expectedHeight) <= 1);
      } else {
        for (const gap of [layout.left, layout.right, layout.bottom]) assert(gap >= 0 && gap <= 32);
      }
      console.log('PASS: grid geometry', width, height, layout);
    }
    await page.send('Emulation.clearDeviceMetricsOverride');
    await page.send('Page.navigate', {url: 'chrome://settings/searchEngines'});
    const provider = await waitFor(async () => (await engines(page)).find(e => e.default), 'fresh default engine');
    assert.equal(provider.keyword, 'search.brave.com');
    await page.send('Page.navigate', {url: ntp});
    await waitForGrid(page);
    await waitFor(() => evaluate(page,
        `document.querySelector('#query').placeholder.includes(${JSON.stringify(provider.name)})`),
    'the new tab identifies the default provider');
    let fixtureRequest;
    const fixtureText = 'Local search-results fixture';
    if (useSearchFixture) {
      page.on('Fetch.requestPaused', event => {
        fixtureRequest = event.request;
        void page.send('Fetch.fulfillRequest', {
          requestId: event.requestId,
          responseCode: 200,
          responseHeaders: [{name: 'Content-Type', value: 'text/html; charset=utf-8'}],
          body: Buffer.from('<p>' + fixtureText + '</p>').toString('base64'),
        }).catch(() => {});
      });
      await page.send('Fetch.enable', {patterns: [
        {urlPattern: 'https://search.brave.com/*', resourceType: 'Document'},
      ]});
    }
    const term = 'погода Казань & прогноз';
    await click(page, '#query');
    await page.send('Input.insertText', {text: term});
    await click(page, '#search button');
    const result = await waitFor(() => evaluate(page, `(() => {
      const url = new URL(location.href);
      return url.hostname === 'search.brave.com' && url.searchParams.get('q') === ${JSON.stringify(term)} &&
          document.body && document.body.innerText.length > 0 &&
          {url: url.href, fixtureRendered: document.body.innerText.trim() === ${JSON.stringify(fixtureText)}};
    })()`), 'default provider results for the exact query');
    if (useSearchFixture) {
      assert.equal(fixtureRequest?.method, 'GET', 'browser issued a document request');
      assert.equal(fixtureRequest.url, result.url, 'intercepted request matches the rendered document');
      assert(result.fixtureRendered, 'the tab rendered the local search response');
    } else {
      const live = await waitFor(() => evaluate(page, `(() => {
        const links = [...document.querySelectorAll('#results a[href], .snippet a[href]')]
            .filter(a => a.protocol.startsWith('http') && a.hostname !== location.hostname);
        const challenge = /captcha/i.test(document.title);
        return (links.length || challenge) && {title: document.title, links: links.length};
      })()`), 'Brave search result links or a provider challenge');
      assert(live.links > 0, 'provider returned ' + live.title + ' without result links');
    }
    console.log('PASS: default provider ' + (useSearchFixture ? 'GET with fixture response' : 'live results'),
                provider.name, result.url);
    if (useSearchFixture) await page.send('Fetch.disable');
    await page.send('Page.navigate', {url: ntp});
    await waitForGrid(page);
  }
  await pin(page, 0, 'example.org', 'Первый');
  await pin(page, 2, 'https://example.net/', 'Второй');
  expected[0] = 'Первый';
  expected[2] = 'Второй';
  assert.deepEqual(await readCells(page), expected);
  assert.equal(await evaluate(page, 'document.querySelector("[data-cell=\\"0\\"] a").href'),
               'https://example.org/');
  console.log('PASS: two shortcuts, with empty cells kept in place');

  if (await evaluate(page, '!!document.querySelector("#customize-tiles-btn")')) {
    const neighborPosition = () => evaluate(page, `(() => {
      // Measure layout coordinates independently of the 1px hover animation.
      const tile = document.querySelector('${cell(2)}');
      return {x: tile.offsetLeft, y: tile.offsetTop};
    })()`);
    const originalPosition = await neighborPosition();
    await click(page, '#customize-tiles-btn');
    const sizeButton = index => cell(0) + ' .tile-size-bar button:nth-child(' + index + ')';
    await click(page, sizeButton(2));
    assert.equal(await evaluate(page,
        `document.querySelector(${JSON.stringify(cell(0))}).dataset.tileSize`), '2x1');
    assert.deepEqual(await neighborPosition(), originalPosition);
    assert.deepEqual(await readCells(page), expected);
    await click(page, sizeButton(1));
    await click(page, '#customize-tiles-btn');
    console.log('PASS: resizing a pinned tile preserves neighboring coordinates');
  }

  await drag(page, 0, 10);
  expected[0] = null;
  expected[10] = 'Первый';
  assert.deepEqual(await readCells(page), expected);
  await drag(page, 10, 2);
  [expected[10], expected[2]] = [expected[2], expected[10]];
  assert.deepEqual(await readCells(page), expected);
  console.log('PASS: native drag to an empty cell and swap with an occupied cell');

  await shutdown(first);
  const second = await launch(ntp);
  const reopened = second.page;
  await waitForGrid(reopened);
  assert.deepEqual(await readCells(reopened), expected);
  await click(reopened, cell(10) + ' .tile-actions button:last-child');
  expected[10] = null;
  assert.deepEqual(await readCells(reopened), expected);
  console.log('PASS: coordinates persist after a graceful restart and removal leaves a hole');

  await reopened.send('Page.navigate', {url: 'chrome://settings/searchEngines'});
  await waitFor(() => evaluate(reopened, 'location.pathname === "/searchEngines" && !!window.chrome?.send'),
                'search engine settings');
  await waitFor(async () => (await engines(reopened)).length > 0, 'search engines loaded');
  await settingsCall(reopened, 'searchEngineEditStarted', [null]);
  await settingsCall(reopened, 'searchEngineEditCompleted',
                     [engineName, 'ntp-test', searchBase + '/search?q=%s', '']);
  const engine = await waitFor(async () => (await engines(reopened)).find(entry => entry.name === engineName),
                               'new local search provider');
  await settingsCall(reopened, 'setDefaultSearchEngine', [engine.id, 2, null]);
  await waitFor(async () => (await engines(reopened)).some(entry => entry.id === engine.id && entry.default),
                'local search provider set as default');

  await reopened.send('Page.navigate', {url: ntp});
  await waitForGrid(reopened);
  assert.deepEqual(await readCells(reopened), expected);
  if (verifyRelease) {
    await waitFor(() => evaluate(reopened,
        `document.querySelector('#query').placeholder.includes(${JSON.stringify(engineName)})`),
    'the new tab identifies the newly selected provider');
  }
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
  }), 'query arrived at the default local search engine');
  await waitFor(() => evaluate(reopened, 'location.origin === ' + JSON.stringify(searchBase)),
                'search results opened in the same tab');
  console.log('PASS: search via Enter uses the selected engine and preserves special characters');
  if (downloadFixture) {
    await verifyDownloadOpening(second);
  }
} finally {
  try {
    for (const session of sessions) {
      await shutdown(session);
    }
  } finally {
    server.close();
    // This directory was created by mkdtemp for this run.
    await rm(profile, {recursive: true, force: true, maxRetries: 5});
  }
}
