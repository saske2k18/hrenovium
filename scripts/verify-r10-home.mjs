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
  await waitFor(() => read("!!document.querySelector('.home-start button')"), 'clean profile');
  await read("document.querySelector('#welcome[open] #welcome-skip-btn')?.click()");
  assert(await read("document.querySelector('.collections').offsetHeight < 70"));
  await read("document.querySelector('[data-collection=home]').focus()");
  await page.send('Input.dispatchKeyEvent', {type: 'rawKeyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35});
  assert.equal(await read('document.activeElement.id'), 'personal-settings-link');
  await page.send('Input.dispatchKeyEvent', {type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35});
  await click('.home-start button');
  assert(await read("document.querySelector('#pin-dialog').open"));
  assert.equal(await read("document.querySelector('.home-start').getClientRects().length"), 0,
               'the home prompt must not remain below pinned tiles');
  await read("document.querySelector('#pin-url').value='example.org';document.querySelector('#pin-form').requestSubmit()");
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
  await click('[data-collection=pinned]');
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
  const actions = '.mini-slot-actions';
  await waitFor(() => read("!!document.querySelector('.mini-slot-actions')"), 'history on home');
  await click(actions + ' button');
  await click(actions + ' button');
  const grid = await read("JSON.parse(localStorage['personal-new-tab.shortcuts.v1'])");
  assert.equal(grid[0].size, '2x2');
  assert.equal(grid[1], null);
  assert.equal(grid[2].url, target);
  assert.equal(grid.filter(Boolean).length, 2);
  await click(actions + ' button:last-child');
  await waitFor(() => read("!document.querySelector('#home-tools').hidden && !document.querySelector('.mini-slot-actions')"), 'hidden');
  await page.send('Page.reload');
  await waitFor(() => read("document.querySelector('#home-tools')?.hidden === false"), 'restore after reload');
  await click('#restore-hidden');
  await waitFor(() => read("document.querySelector('#home-tools').hidden && !!document.querySelector('.mini-slot-actions')"), 'restored');
  console.log('PASS automatic pin skips covered cells, no duplicate, hide, reload and restore');
  const settings = await openSettings();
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
