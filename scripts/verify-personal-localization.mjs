import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {access, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const [exe, captureDir] = process.argv.slice(2);
assert(exe, 'Usage: node verify-personal-localization.mjs EXTRACTED_CHROME_EXE [CAPTURE_DIR]');
await access(exe);
if (captureDir) await mkdir(captureDir, {recursive: true});

const cases = [
  {locale: 'ru', welcome: 'Добро пожаловать в HrenOvium', done: 'Готово',
   home: 'Главная', personal: 'Личные настройки', layout: 'Панели и интерфейс',
   search: 'автоусыпление неактивных вкладок', jump: 'Перейти к настройке',
   invalid: 'Неверный формат. Используйте модификатор (Ctrl, Alt, Shift) и клавишу или F1–F12.'},
  {locale: 'en-US', welcome: 'Welcome to HrenOvium', done: 'Done',
   home: 'Home', personal: 'Personal settings', layout: 'Panels and interface',
   search: 'automatically put inactive tabs to sleep', jump: 'Go to setting',
   invalid: 'Invalid shortcut. Use Ctrl, Alt or Shift with a key, or use F1–F12.'},
];

async function verify(c) {
  const profile = await mkdtemp(join(tmpdir(), 'hrenovium-locale-'));
  await writeFile(join(profile, 'Local State'), JSON.stringify({intl: {app_locale: c.locale}}));
  const importRoot = join(profile, 'import-fixtures');
  const importProfile = join(importRoot, 'Chrome', 'User Data', 'Default');
  await mkdir(importProfile, {recursive: true});
  await writeFile(join(importProfile, 'Preferences'), JSON.stringify({
    profile: {name: c.locale === 'ru' ? 'Тестовый профиль' : 'Test profile'},
  }));
  await mkdir(join(profile, 'Default'));
  await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
    personal_browser: {import: {test_root: importRoot}},
  }));
  const child = spawn(resolve(exe), [
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=0', '--window-size=1280,900',
    '--user-data-dir=' + profile, '--lang=' + c.locale, 'about:blank',
  ], {stdio: 'ignore', windowsHide: true});
  const closed = new Promise(resolveClose => child.once('close', resolveClose));
  const started = new Promise((ok, fail) => {
    child.once('spawn', ok);
    child.once('error', fail);
  });
  const connections = [];
  let browser;
  try {
    await started;
    const port = await waitFor(async () =>
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
    const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json();
    browser = await connect(version.webSocketDebuggerUrl);
    async function attach(id) {
      const ws = new URL(version.webSocketDebuggerUrl);
      ws.pathname = '/devtools/page/' + id;
      const page = await connect(ws.href);
      connections.push(page);
      return page;
    }
    async function open(url) {
      return attach((await browser.send('Target.createTarget', {url})).targetId);
    }
    async function capture(page, label) {
      if (!captureDir) return;
      const {data} = await page.send('Page.captureScreenshot');
      await writeFile(join(captureDir, c.locale + '-' + label + '.png'), Buffer.from(data, 'base64'));
    }
    async function checkLang(page, expected = c.locale) {
      const lang = await evaluate(page, 'document.documentElement.lang');
      assert.equal(lang.toLowerCase(), expected.toLowerCase(), 'HTML language');
    }
    const ntp = await open('chrome://newtab/');
    await waitFor(() => evaluate(ntp, "document.querySelector('#welcome')?.matches(':modal')"), 'fresh NTP welcome');
    await checkLang(ntp);
    assert.deepEqual(await evaluate(ntp, `['#welcome-title', '#welcome-skip-btn'].map(
        s => document.querySelector(s).innerText)`), [c.welcome, c.done]);
    await capture(ntp, 'first-run');
    await evaluate(ntp, "document.querySelector('#welcome-skip-btn').click()");
    await waitFor(() => evaluate(ntp, "document.querySelector('#welcome')?.open === false"), 'dismiss welcome');
    assert.equal(await evaluate(ntp, "document.querySelector('[data-collection=home]').innerText"), c.home);

    const shell = await open('chrome://settings/');
    const root = "document.querySelector('settings-ui')?.shadowRoot";
    await waitFor(() => evaluate(shell, root + ".querySelector('#personalSettings')?.offsetHeight > 500"),
                  'embedded personal settings rendered');
    await checkLang(shell, c.locale.split('-')[0]);
    assert.equal(await evaluate(shell, root + ".querySelector('#personalSettings').title"), c.personal);
    const frameId = await waitFor(async () => (await browser.send('Target.getTargets')).targetInfos
        .find(t => t.type === 'iframe' && t.url.startsWith('chrome://personal-settings/?embedded'))?.targetId,
    'personal settings iframe target');
    const frame = await attach(frameId);
    await checkLang(frame);
    assert.equal(await evaluate(frame, "document.querySelector('#layout-title').innerText"), c.layout);
    await evaluate(shell, root + ".querySelector('#toolbar').getSearchField().setValue(" + JSON.stringify(c.search) + ')');
    await waitFor(() => evaluate(frame, `document.querySelector('#tabs-title').closest('section')
        .querySelector('.settings-search-jump')?.innerText === ${JSON.stringify(c.jump)} &&
        document.querySelector('#layout-title').closest('section').hidden`), 'translated search result');
    await capture(shell, 'embedded-search');

    const settings = await open('chrome://personal-settings/');
    await waitFor(() => evaluate(settings, "!!document.querySelector('#sc-carousel')?.value"), 'standalone settings');
    await checkLang(settings);
    assert.equal(await evaluate(settings, "document.querySelector('#layout-title').innerText"), c.layout);
    await evaluate(settings, `(() => {
      const input = document.querySelector('#sc-carousel');
      input.scrollIntoView({block: 'center'});
      input.value = 'not-a-shortcut';
      input.dispatchEvent(new Event('change', {bubbles: true}));
    })()`);
    const error = await waitFor(() => evaluate(settings,
        "document.querySelector('#sc-carousel-msg.err')?.innerText"), 'native shortcut validation');
    assert.equal(error, c.invalid);
    await capture(settings, 'native-validation');
    console.log('PASS', c.locale, 'first run, NTP, both settings views, search and native validation');
  } finally {
    if (browser) void browser.send('Browser.close').catch(() => {});
    const killTimer = setTimeout(() => child.kill(), 3500);
    try { await closed; } finally {
      clearTimeout(killTimer);
      for (const connection of connections) connection.close();
      browser?.close();
      await rm(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 180});
    }
  }
}

for (const c of cases) await verify(c);
