import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const [exe] = process.argv.slice(2);
const firstRunUrl = 'chrome://new-tab-page-third-party/?firstRun=1';
const capturePath = process.argv.slice(3).find(argument => argument.endsWith('.png'));
const checkPasswordImport = process.argv.includes('--password-import');
const checkAutofill = process.argv.includes('--autofill');
assert(exe, 'Usage: node verify-first-run-import.mjs CHROME_EXE [SCREENSHOT] [--password-import] [--autofill]');
const work = await mkdtemp(join(tmpdir(), 'hrenovium-first-run-'));
const profile = join(work, 'profile');
const importRoot = join(work, 'sources');
async function writeJson(path, data) {
  await mkdir(dirname(path), {recursive: true});
  await writeFile(path, JSON.stringify(data));
}
for (const [directory, name, url] of [
  ['Default', 'Основной', 'https://example.test/primary'],
  ['Profile 1', 'Дополнительный', 'https://example.test/secondary'],
]) {
  const source = join(importRoot, 'Chrome', 'User Data', directory);
  await writeJson(join(source, 'Preferences'), {profile: {name}});
  await writeJson(join(source, 'Bookmarks'), {
    version: 1,
    roots: {bookmark_bar: {
      type: 'folder', name: 'Bookmarks',
      children: [{type: 'url', name, url}],
    }},
  });
}
const firefox = join(importRoot, 'Firefox', 'Profiles', 'test.default');
await mkdir(firefox, {recursive: true});
const db = new DatabaseSync(join(firefox, 'places.sqlite'));
db.exec(`
  CREATE TABLE moz_places (id INTEGER, url TEXT, title TEXT);
  CREATE TABLE moz_bookmarks
      (id INTEGER, type INTEGER, parent INTEGER, position INTEGER,
       title TEXT, fk INTEGER, guid TEXT);
  INSERT INTO moz_places VALUES (1, 'https://example.test/firefox', 'Firefox');
  INSERT INTO moz_bookmarks VALUES (1, 2, 0, 0, 'Toolbar', NULL, 'toolbar_____');
  INSERT INTO moz_bookmarks VALUES (2, 1, 1, 0, 'Firefox', 1, 'testitem____');
`);
db.close();
await writeJson(join(profile, 'Default', 'Preferences'), {
  personal_browser: {import: {test_root: importRoot}},
});

const child = spawn(resolve(exe), [
  '--headless=new', '--remote-debugging-port=0', '--no-first-run',
  '--disable-background-networking', '--user-data-dir=' + profile,
  firstRunUrl,
], {stdio: 'ignore', windowsHide: true});
const exited = once(child, 'exit');
let browser, page;

try {
  const endpoint = await waitFor(async () => {
    const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
    return 'http://127.0.0.1:' + portFile.trim().split(/\r?\n/)[0];
  }, 'isolated browser');
  const version = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(version.webSocketDebuggerUrl);
  const firstPage = await waitFor(async () => {
    const targets = await (await fetch(endpoint + '/json/list')).json();
    return targets.find(target => target.type === 'page' && target.webSocketDebuggerUrl);
  }, 'first-run tab');
  page = await connect(firstPage.webSocketDebuggerUrl);
  const read = expression => evaluate(page, expression);
  const ready = () => read(`document.querySelector('#welcome')?.open &&
      document.querySelector('#welcome-enable-import')?.disabled === false`);
  const submit = () => read('document.querySelector("#welcome-skip-btn").click()');
  const closed = () => read('document.querySelector("#welcome")?.open === false');

  await waitFor(ready, 'profile detection on first run');
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 430, deviceScaleFactor: 1, mobile: false,
  });
  assert(await read(`(() => {
    const dialog = document.querySelector('#welcome').getBoundingClientRect();
    const title = document.querySelector('#welcome-title').getBoundingClientRect();
    const content = document.querySelector('.welcome-content');
    const button = document.querySelector('#welcome-skip-btn').getBoundingClientRect();
    const checkbox = document.querySelector('#welcome-enable-import').getBoundingClientRect();
    return title.top >= dialog.top && button.bottom <= dialog.bottom &&
        dialog.bottom <= innerHeight && content.scrollTop === 0 &&
        checkbox.width === 16;
  })()`), 'the heading and Done button are visible together at 390 × 430');
  assert(await read('document.querySelector("#welcome-import-options").disabled'));
  assert(await read('!document.querySelector("#welcome-import-btn")'));
  if (checkPasswordImport) {
    assert(await read(`(() => {
      const option = document.querySelector('#w-opt-passwords');
      return !option.checked && option.matches(':disabled');
    })()`), 'password import starts unchecked and disabled');
  }
  await submit();
  await waitFor(closed, 'finish with import unchecked');
  await read('document.querySelector("[data-collection=imported]").click()');
  await waitFor(() => read('document.querySelector("#collection-status")?.textContent === "Здесь пока ничего нет"'),
                'finishing unchecked creates no import');

  // Startup can resolve the command-line NTP to its canonical URL without the query.
  await page.send('Page.navigate', {url: firstRunUrl});
  await waitFor(ready, 'first-run wizard test route reopens');
  await read('document.querySelector("#welcome-enable-import").click()');
  assert(await read(`(() => {
    const source = document.querySelector('#welcome-browser-select');
    const profile = document.querySelector('#welcome-profile-select');
    return [...source.options].some(option => option.value === 'Firefox') &&
        profile.options.length === 2;
  })()`));
  assert(await read(`(() => {
    const source = document.querySelector('#welcome-browser-select');
    source.value = 'Firefox';
    source.dispatchEvent(new Event('change'));
    return !document.querySelector('#w-opt-bookmarks').disabled &&
        document.querySelector('#w-opt-history').disabled;
  })()`));
  await read(`(() => {
    const source = document.querySelector('#welcome-browser-select');
    source.value = 'Chrome';
    source.dispatchEvent(new Event('change'));
    const profile = document.querySelector('#welcome-profile-select');
    profile.selectedIndex = [...profile.options].findIndex(
        option => option.text.includes('Дополнительный'));
    profile.dispatchEvent(new Event('change'));
  })()`);
  if (capturePath) {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 860, height: 570, deviceScaleFactor: 1, mobile: false,
    });
    await mkdir(dirname(capturePath), {recursive: true});
    const screenshot = await page.send('Page.captureScreenshot');
    await writeFile(capturePath, Buffer.from(screenshot.data, 'base64'));
  }
  await submit();
  await waitFor(closed, 'finish imports the selected profile before closing');
  await read('document.querySelector("[data-collection=imported]").click()');
  await waitFor(() => read(`[...document.querySelectorAll('#collection-list a')].some(
      link => link.href === 'https://example.test/secondary')`), 'selected profile imported');
  assert.equal(await read(`[...document.querySelectorAll('#collection-list a')].some(
      link => link.href === 'https://example.test/primary')`), false);
  assert.equal(await read(`document.querySelector('#query').placeholder`),
               await read(`document.querySelector('#query').getAttribute('aria-label')`));
  console.log('PASS skip, browser filter, Firefox options, selected-profile-only import');

  const resetDismissal = () => read("localStorage.removeItem('personal-new-tab.welcome.v1')");
  await page.send('Page.navigate', {url: firstRunUrl});
  await waitFor(ready, 'wizard available for Escape');
  await resetDismissal();
  await read(`document.querySelector('#welcome').addEventListener('cancel', event => {
    event.currentTarget.dataset.savedOnCancel = localStorage.getItem('personal-new-tab.welcome.v1') || '';
  }, {once: true})`);
  for (const type of ['rawKeyDown', 'keyUp']) {
    await page.send('Input.dispatchKeyEvent', {
      type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
    });
  }
  await waitFor(closed, 'Escape dismisses the first-run wizard');
  assert.equal(await read("document.querySelector('#welcome').dataset.savedOnCancel"), 'true');

  await page.send('Page.navigate', {url: firstRunUrl});
  await waitFor(ready, 'wizard available for advanced settings');
  await resetDismissal();
  assert.equal(await read(`(() => {
    document.querySelector('#welcome a').click();
    return localStorage.getItem('personal-new-tab.welcome.v1');
  })()`), 'true', 'settings link saves dismissal in the click handler');
  await waitFor(() => read("location.hostname === 'settings' && location.hash === '#import-title'"),
                'advanced import settings opened');
  console.log('PASS Escape and advanced settings save onboarding completion before leaving the page');

  if (checkPasswordImport) {
    await page.send('Page.navigate', {url: firstRunUrl});
    await waitFor(ready, 'wizard reopens for password-only transfer');
    await read(`(() => {
      document.querySelector('#welcome-enable-import').click();
      const option = document.querySelector('#w-opt-passwords');
      for (const other of document.querySelectorAll('#welcome-import-options input')) {
        if (other !== option) other.checked = false;
      }
      option.click();
    })()`);
    await resetDismissal();
    assert.equal(await read(`(() => {
      document.querySelector('#welcome-skip-btn').click();
      return localStorage.getItem('personal-new-tab.welcome.v1');
    })()`), 'true', 'CSV transfer saves dismissal before navigating');
    await waitFor(() => read(`location.hostname === 'password-manager' &&
        location.pathname === '/settings' &&
        !!document.querySelector('password-manager-app')`),
                  'Done opens the native password import settings');
    console.log('PASS opt-in password-only transfer opens the password manager');
  }

  await page.send('Page.navigate', {url: 'chrome://settings/appearance'});
  const readPref = key => read(`new Promise(resolve =>
      chrome.settingsPrivate.getPref(${JSON.stringify(key)}, resolve))`);
  const bookmarks = await waitFor(() => readPref('bookmark_bar.visibility_state'),
                                  'bookmark bar visibility preference');
  assert.equal(bookmarks.value, 0, 'fresh profiles default to showing bookmarks on every page');
  assert.equal((await readPref('bookmark_bar.show_on_all_tabs')).value, true);
  console.log('PASS bookmark bar defaults to all pages');

  if (checkAutofill) {
    assert.equal((await readPref('autofill.payment_methods_mandatory_reauth')).value, true);
    assert.equal((await readPref('autofill.payment_cvc_storage')).value, false);
    await read(`new Promise(resolve =>
      chrome.settingsPrivate.setPref('autofill.profile_enabled', true, '', resolve))`);
    await page.send('Page.navigate', {url: 'chrome://settings/contactInfo'});
    const addresses = () => read(`new Promise(resolve =>
      chrome.autofillPrivate.getAddressList(resolve))`);
    await waitFor(async () => Array.isArray(await addresses()), 'native address manager');
    await read(`chrome.autofillPrivate.saveAddress({
      profileLabel: '  Тестовый дом  ',
      fields: [
        {type: 'NAME_FULL', value: 'Demo Fixture'},
        {type: 'EMAIL_ADDRESS', value: 'person@example.test'},
        {type: 'ADDRESS_HOME_COUNTRY', value: 'US'},
      ],
    })`);
    const named = async () => (await addresses()).find(address =>
      address.profileLabel === 'Тестовый дом');
    const saved = await waitFor(named, 'saved contact profile nickname');
    await page.send('Page.reload');
    const reopened = await waitFor(named, 'named contact after reopening settings');
    assert.equal(reopened.guid, saved.guid);
    console.log('PASS payment defaults and named contact profile');
  }
} finally {
  if (browser) void browser.send('Browser.close').catch(() => {});
  if (child.exitCode === null) {
    const timeout = setTimeout(() => child.kill(), 4500);
    await exited;
    clearTimeout(timeout);
  }
  page?.close();
  browser?.close();
  await rm(work, {recursive: true, force: true, maxRetries: 8, retryDelay: 180});
}
