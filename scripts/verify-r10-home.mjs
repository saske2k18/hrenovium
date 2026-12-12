import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe] = process.argv.slice(2);
assert(exe, 'Usage: node verify-r10-home.mjs CHROME_EXE');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-home-'));
const child = spawn(resolve(exe), [
  '--headless=new', '--disable-renderer-backgrounding', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--remote-debugging-port=0',
  '--user-data-dir=' + profile, 'about:blank',
], {stdio: 'ignore', windowsHide: true});
const connections = [];
let browser;
let endpoint;
const site = createServer((_request, response) => {
  response.writeHead(200, {'Content-Type': 'text/html'});
  response.end('<title>Sample</title>');
});

async function open(url) {
  const {targetId} = await browser.send('Target.createTarget', {url});
  const target = await waitFor(async () => {
    const list = await (await fetch(endpoint + '/json/list')).json();
    return list.find(item => item.id === targetId && item.webSocketDebuggerUrl);
  }, url);
  const page = await connect(target.webSocketDebuggerUrl);
  connections.push(page);
  return page;
}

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
      document.querySelectorAll('#grid > li').length ===
          (document.querySelector('#grid').classList.contains('compact-grid') ? 18 : 12) &&
      !document.querySelector('#home-three-cols').getClientRects().length`),
  'visible bookmark editor at the selected density');
}

const openSettings = async () => {
  const page = await open('chrome://personal-settings/');
  await waitFor(() => evaluate(page,
      'document.querySelector("#sc-carousel")?.value'), 'personal settings');
  return page;
};

try {
  endpoint = await waitFor(async () => {
    const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
    return 'http://127.0.0.1:' + portFile.trim().split(/\r?\n/)[0];
  }, 'isolated DevTools port');
  browser = await connect((await (await fetch(endpoint + '/json/version')).json())
                              .webSocketDebuggerUrl);

  const page = await open('chrome://newtab/');
  const read = expression => evaluate(page, expression);
  const click = selector => read("document.querySelector(" + JSON.stringify(selector) + ").click()");
  const size = width => page.send('Emulation.setDeviceMetricsOverride',
      {width, height: 740, deviceScaleFactor: 1, mobile: false});
  await size(390);
  await waitFor(() => read("!!document.querySelector('.home-quiet button')"), 'clean profile');
  await read("document.querySelector('#welcome[open] #welcome-skip-btn')?.click()");
  assert(await read("document.querySelector('.collections').offsetHeight < 70"));
  await read("document.querySelector('[data-collection=home]').focus()");
  await page.send('Input.dispatchKeyEvent', {type: 'rawKeyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35});
  assert.equal(await read('document.activeElement.id'), 'personal-settings-link');
  await page.send('Input.dispatchKeyEvent', {type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35});
  await click('.home-quiet button');
  assert(await read("document.querySelector('#pin-dialog').open"));
  assert(await read("document.activeElement.closest('#pin-dialog') !== null"),
         'modal captures focus');
  await read("document.querySelector('#pin-url').value='example.org';document.querySelector('#pin-form').requestSubmit()");
  await waitFor(() => read(`!!document.querySelector('[aria-labelledby="home-bookmarks"] .home-sites li > a') &&
      !document.querySelector('[aria-labelledby="home-bookmarks"] .home-quiet')`),
  'the saved site replaces the home prompt');
  await openSiteEditor(page);
  await click('#customize-tiles-btn');
  await click('.tile-size-bar button:last-child');
  assert(await read("document.querySelector('[data-cell=\"0\"]').dataset.tileSize === '2x2'"));
  await click('[data-cell="0"] .move-tile');
  await click('[data-cell="11"] .add');
  assert(await read("document.querySelector('[data-cell=\"0\"]').dataset.tileSize === '2x2'"));
  assert(await read("document.querySelector('#grid-status').textContent.length > 0"));
  await click('#customize-tiles-btn');
  await click('#grid-density');
  await click('[data-collection=overview]');
  assert.equal(await read("document.querySelector('#home-three-cols').getClientRects().length"), 0,
               'the home panel must not occupy space in overview');
  await openSiteEditor(page);
  await click('#customize-tiles-btn');
  for (const width of [320,390,680,768,1280]) {
    await size(width);
    assert(await read(`[...document.querySelectorAll('.tile-size-bar button')].every(b =>
       b.clientWidth >= b.scrollWidth && b.getBoundingClientRect().right <= innerWidth) &&
       document.documentElement.scrollWidth <= innerWidth`), 'compact grid at ' + width);
  }
  await click('#customize-tiles-btn');
  await click('#grid-density');
  console.log('PASS empty home, keyboard navigation, 2x2 edge protection and compact controls');
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const target = 'http://127.0.0.1:' + site.address().port + '/sample';
  const visit = await open(target);
  await waitFor(() => evaluate(visit, 'document.readyState === "complete" && location.pathname === "/sample"'), 'local visit');
  await delay(500);
  await click('[data-collection=home]');
  await page.send('Page.bringToFront');
  const recent = '[aria-labelledby="home-recent"] .home-sites li > a';
  const saved = '[aria-labelledby="home-bookmarks"] .home-sites li > a';
  const includes = selector => read(`[...document.querySelectorAll(${JSON.stringify(selector)})]
      .some(link => link.href === ${JSON.stringify(target)})`);
  await waitFor(() => includes(recent), 'real history on home');
  // The retired mini pin action moved into Bookmarks. Use the first available
  // cell exactly as displayed, verifying the 2x2 reservation and the merge.
  await openSiteEditor(page);
  await click('#grid > li.empty:not([hidden]) .add');
  assert(await read("document.querySelector('#pin-dialog').open"));
  await read(`document.querySelector('#pin-url').value=${JSON.stringify(target)};
      document.querySelector('#pin-form').requestSubmit()`);
  const grid = await read("JSON.parse(localStorage['personal-new-tab.shortcuts.v1'])");
  assert.equal(grid[0].size, '2x2');
  assert.equal(grid[1], null);
  assert.equal(grid[2].url, target);
  assert.equal(grid.filter(Boolean).length, 2);
  const library = await open('chrome://bookmarks/');
  await waitFor(() => evaluate(library, '!!chrome.bookmarks?.create'), 'bookmarks');
  await evaluate(library, `chrome.bookmarks.create({parentId:'1', title:'Sample',
      url:${JSON.stringify(target)}})`);
  await page.send('Page.bringToFront');
  await click('#manage-shortcuts');
  await waitFor(() => includes('#collection-list a.site-card-link'), 'collection return');
  await click('nav [data-collection=home]');
  await waitFor(() => includes(saved), 'merged sites');
  assert.equal(await read(`[...document.querySelectorAll(${JSON.stringify(saved)})]
      .filter(a=>a.href===${JSON.stringify(target)}).length`),1);
  await click(recent + ' + .home-remove');
  await waitFor(async () => !(await includes(recent)), 'hidden');
  assert.equal(await includes(saved), false);
  assert(await read("!document.querySelector('#home-tools,#restore-hidden')"));
  await page.send('Page.reload');
  await waitFor(() => read("document.readyState==='complete'&&!!document.querySelector('.home-column,.home-quiet,.home-sites')"), 'home reloaded');
  assert.equal(await includes(saved), false);
  const settings = await openSettings();
  await waitFor(()=>evaluate(settings, "document.querySelector('#restore-hidden')?.hidden===false"),'restore offered in settings');
  await evaluate(settings, "document.querySelector('#restore-hidden').click()");
  await waitFor(()=>evaluate(settings, "document.querySelector('#restore-hidden').hidden"),'restore complete');
  await page.send('Page.bringToFront');
  await waitFor(() => includes(recent), 'restored');
  assert(await includes(saved));
  assert(await read("!document.querySelector('#home-tools,#restore-hidden')"));
  assert.deepEqual(await read("JSON.parse(localStorage['personal-new-tab.shortcuts.v1'])"),grid);
  console.log('PASS first free cell, bookmark merge, hide, reload and restore across tabs');
  await settings.send('Page.bringToFront');
  await settings.send('Emulation.setDeviceMetricsOverride',
      {width: 320, height: 740, deviceScaleFactor: 1, mobile: false});
  assert(await evaluate(settings, "[...document.querySelectorAll('.shortcut-item input')].every(x=>x.scrollWidth<=x.clientWidth)"));
  await evaluate(settings, `const q=document.querySelector('#settings-search-input');
    q.value='zz-no-result-fixture';q.dispatchEvent(new Event('input'))`);
  assert(await evaluate(settings, "!!document.querySelector('main > p.hint[role=status]:not([hidden])')"));
  await evaluate(settings, "document.querySelector('a[href=\"#shortcuts-title\"]').click()");
  assert(await evaluate(settings, "document.querySelector('#sc-carousel').offsetWidth>0 && !document.querySelector('#settings-search-input').value"));
  console.log('PASS narrow shortcut fields, no-results status and direct section navigation');
} finally {
  await closeNativeTestBrowser(child, browser, connections);
  if (site.listening) {
    const closed = new Promise(resolve => site.close(resolve));
    site.closeAllConnections();
    await closed;
  }
  await removeNativeTestProfile(profile);
}
