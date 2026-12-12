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
assert(exe, 'Usage: node verify-audit-webui.mjs CHROME_EXE');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-audit-ui-'));
// The test edits multiple open forms while only one headless tab is selected.
const child = spawn(resolve(exe), [
  '--headless=new', '--disable-renderer-backgrounding', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--remote-debugging-port=0',
  '--user-data-dir=' + profile, 'about:blank',
], {stdio: 'ignore', windowsHide: true});
const connections = [];
let browser;
let endpoint;
let requests = 0;
const site = createServer((_request, response) => {
  ++requests;
  response.writeHead(404);
  response.end();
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

  const cookiePage = await open('chrome://settings/cookies');
  await waitFor(() => evaluate(cookiePage, '!!chrome.settingsPrivate?.getPref'),
                'Chromium cookies settings API');
  const cookieMode = () => evaluate(cookiePage, `new Promise(resolve =>
    chrome.settingsPrivate.getPref('profile.cookie_controls_mode', pref => resolve(pref?.value)))`);
  const setCookieMode = mode => evaluate(cookiePage, `new Promise(resolve =>
    chrome.settingsPrivate.setPref('profile.cookie_controls_mode', ${mode}, '', resolve))`);
  assert.equal(await setCookieMode(2), true, 'set incognito-only cookie blocking');
  assert.equal(await cookieMode(), 2);

  const first = await openSettings();
  const second = await openSettings();
  await evaluate(first, 'document.querySelector("[data-theme=forest]").click()');
  await waitFor(() => evaluate(first,
      'document.querySelector("#save-status").textContent.includes("сохранены")'),
      'save Forest');
  assert.equal(await cookieMode(), 2, 'changing the theme preserves Chromium cookie policy');
  await evaluate(second, `(() => {
    document.querySelector('#pref-discard-minutes').value = '32';
    document.querySelector('#pref-confirm-window-close').click();
  })()`);
  await waitFor(() => evaluate(second,
      'document.querySelector("#save-status").textContent.includes("сохранены")'),
      'save window preference');
  const reopened = await openSettings();
  assert.equal(await evaluate(reopened, 'document.querySelector("#pref-theme").value'), 'forest',
               'saving another tab preserves the active theme');
  assert.equal(await evaluate(second, 'document.querySelector("#pref-discard-minutes").value'),
               '32', 'the open form preserves the unapplied draft');

  await reopened.send('Page.bringToFront');
  const shortcut = '#sc-carousel';
  const original = await evaluate(reopened,
      `document.querySelector('${shortcut}').value`);
  for (const modifiers of [0, 8]) {
    await evaluate(reopened, `document.querySelector('${shortcut}').focus()`);
    const key = {key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers};
    await reopened.send('Input.dispatchKeyEvent', {...key, type: 'rawKeyDown'});
    await reopened.send('Input.dispatchKeyEvent', {...key, type: 'keyUp'});
    const current = await evaluate(reopened, `({
      focused: document.activeElement?.id,
      value: document.querySelector('${shortcut}').value
    })`);
    assert.notEqual(current.focused, 'sc-carousel', 'Tab must move keyboard focus');
    assert.equal(current.value, original, 'Tab cannot overwrite shortcut');
  }
  console.log('PASS isolated settings, cross-tab draft and native keyboard order');

  await evaluate(reopened, `(() => {
    const input = document.querySelector('#wallpaper-file-input');
    const transfer = new DataTransfer();
    transfer.items.add(new File(['broken image'], 'bad-wallpaper.png', {type: 'image/png'}));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
  })()`);
  await waitFor(() => evaluate(reopened,
      'document.querySelector("#wallpaper-status").classList.contains("err")'),
      'show invalid wallpaper error');
  const accepted = await evaluate(reopened, `(async () => {
    const {browserProxyFactory} = await import('./new_tab_page_third_party.mojom-webui.js');
    const {ok} = await browserProxyFactory.getInstance().handler.setPersonalWallpaper(
        'YmFkLWltYWdl', '#222222', '#777777', 28, 0, false);
    return ok;
  })()`);
  assert.equal(accepted, false, 'backend rejects malformed wallpaper as well');
  assert.equal(await evaluate(reopened, 'document.querySelector("#pref-theme").value'), 'forest');
  console.log('PASS invalid wallpaper keeps the active theme');

  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const url = 'http://127.0.0.1:' + site.address().port + '/new-tile';
  const ntp = await open('chrome://newtab/?skipWelcome=1');
  await ntp.send('Emulation.setDeviceMetricsOverride',
      {width: 390, height: 740, deviceScaleFactor: 1, mobile: false});
  await waitFor(() => evaluate(ntp, 'document.querySelectorAll("#grid > li").length === 12'),
                'new-tab grid');
  await evaluate(ntp, `(() => {
    document.querySelector('#welcome[open]')?.close();
    document.querySelector('nav [data-collection=bookmarks]').click();
    const manage = document.querySelector('#manage-shortcuts');
    if (!manage.offsetWidth) throw new Error('Missing shortcut editor entry');
    manage.click();
    if (!document.querySelector('#grid').offsetWidth ||
        manage.getAttribute('aria-pressed') !== 'true') throw new Error('Editor unavailable');
    for (const index of [3, 4]) {
      document.querySelector('[data-cell="' + index + '"] .add').click();
      document.querySelector('#pin-url').value = ${JSON.stringify(url)} + '/' + index;
      document.querySelector('#pin-name').value = 'Test tile ' + index;
      document.querySelector('#pin-form').requestSubmit();
    }
    document.querySelector('#customize-tiles-btn').click();
  })()`);
  const measure = () => evaluate(ntp, `(() => {
    const rect = index => document.querySelector('[data-cell="' + index + '"]').getBoundingClientRect();
    return {edge: rect(3).x, neighbor: rect(4).x, hidden: document.querySelector('[data-cell="7"]').hidden,
            toolbarFits: document.querySelector('[data-cell="4"] .tile-size-bar').getBoundingClientRect().right <= rect(4).right};
  })()`);
  const before = await measure();
  assert(before.toolbarFits);
  await evaluate(ntp, 'document.querySelector(\'[data-cell="3"] .tile-size-bar button:last-child\').click()');
  assert.deepEqual(await measure(), before, 'out-of-bounds sizing keeps tile coordinates');
  await ntp.send('Emulation.setEmulatedMedia', {features: [
    {name: 'prefers-reduced-transparency', value: 'reduce'},
    {name: 'forced-colors', value: 'none'},
  ]});
  const glass = await evaluate(ntp, `['#search', '.collections', '#grid .slot']
      .map(selector => getComputedStyle(document.querySelector(selector)).backdropFilter)`);
  assert.deepEqual(glass, ['none', 'none', 'none']);
  await delay(500);
  assert.equal(requests, 0, 'displaying a new tile must not contact the site for favicons');
  assert(await evaluate(ntp, `(() => {
    const manage = document.querySelector('#manage-shortcuts');
    manage.click();
    return manage.getAttribute('aria-pressed') === 'false' &&
        document.querySelector('#grid').hidden && !document.querySelector('#collection-list').hidden;
  })()`));
  await waitFor(() => evaluate(ntp, 'document.querySelectorAll("#collection-list a.site-card-link").length === 2'),
                'both shortcuts are in Bookmarks');
  assert.equal(requests, 0, 'return to Bookmarks is local only');
  console.log('PASS bookmark editor, reduced transparency and local-only icons');
} finally {
  await closeNativeTestBrowser(child, browser, connections);
  if (site.listening) {
    const closed = new Promise(resolve => site.close(resolve));
    site.closeAllConnections();
    await closed;
  }
  await removeNativeTestProfile(profile);
}
