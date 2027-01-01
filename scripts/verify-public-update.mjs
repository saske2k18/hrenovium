import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const [exe, expected, ...args] = process.argv.slice(2);
const lang = args.includes('--lang=en') ? 'en' : 'ru';
const repeat = args.includes('--repeat');
const stable = args.includes('--stable-candidate');
const positional = args.filter(arg => arg !== '--lang=en' && arg !== '--stable-candidate' && arg !== '--repeat');
const [manifestFile] = positional;
assert(positional.length <= 1 && (!stable || (expected === 'current' && manifestFile)));
assert(!repeat || (expected === 'current' && manifestFile));
assert(exe && ['available', 'current'].includes(expected),
       'Usage: node verify-public-update.mjs CHROME_EXE available|current [SIGNED_MANIFEST] [--stable-candidate] [--lang=en] [--repeat]');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-public-update-'));
const switches = [];
let server, revision;
if (manifestFile) {
  const contents = await readFile(manifestFile);
  revision = JSON.parse(contents.toString('utf8').replace(/^\uFEFF/, '')).build_revision;
  assert(Number.isSafeInteger(revision) && revision > 0);
  switches.push('--disable-background-networking', '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
  server = createServer((req, res) => {
    if (req.url !== '/release-manifest.json') return res.writeHead(404).end();
    res.writeHead(200, {'Content-Type':'application/json', 'Cache-Control':'no-store'});
    res.end(contents);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  switches.push('--personal-update-feed=http://127.0.0.1:' + server.address().port + '/release-manifest.json');
  server.unref();
}
const child = spawn(resolve(exe), [
  '--headless=new', '--lang=' + lang, ...switches, '--user-data-dir=' + profile, '--remote-debugging-port=0',
  '--no-first-run', '--no-default-browser-check', 'chrome://newtab/',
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
  const tabs = await (await fetch(endpoint + '/json/list')).json();
  page = await connect(tabs.find(tab => tab.type === 'page').webSocketDebuggerUrl);

  let automatic;
  if (expected === 'available') {
    automatic = await waitFor(() => evaluate(page,
        'document.querySelector("#update-notice")?.hidden === false && ({release:document.querySelector("#update-release")?.innerText.trim()})'),
    'automatic notice from the public update channel', 42000).catch(() => false);
  }

  const prefix = lang === 'ru' ? 'Текущая: ' : 'Current version: ';
  await page.send('Page.navigate', {url: 'chrome://personal-settings/'});
  await waitFor(() => evaluate(page, `
      document.readyState === 'complete' &&
      document.querySelector('#update-summary')?.textContent.startsWith(${JSON.stringify(prefix)}) &&
      document.querySelector('#check-update-btn')?.disabled === false`),
  'manual update check', 42000);
  await evaluate(page, 'document.querySelector("#check-update-btn").click()');
  const result = await waitFor(() => evaluate(page, `(() => {
    const button = document.querySelector('#check-update-btn');
    const status = document.querySelector('#update-status');
    if (!button || button.disabled || !status?.textContent.trim()) {
      return null;
    }
    return {
      build: document.querySelector('#build-link')?.textContent.trim(),
      summary: document.querySelector('#update-summary').textContent,
      confirmationEnabled: !document.querySelector('#confirm-local-update').disabled,
    };
  })()`), 'result from the public update channel', 42000);
  console.log('Update result:', result.summary);
  // A second tab broadcasts its own automatic and manual checks to
  // the first one. Identical replies must preserve the completion time.
  if (repeat) {
    const status = () => evaluate(page,
        'document.querySelector("#update-status").textContent.trim()');
    const before = await status();
    assert(before);
    const {targetId} = await browser.send('Target.createTarget', {url:'chrome://personal-settings/'});
    const ws = await waitFor(async () =>
        (await (await fetch(endpoint + '/json/list')).json()).find(p => p.id === targetId)?.webSocketDebuggerUrl,
        'second settings tab');
    const other = await connect(ws);
    try {
      await waitFor(() => evaluate(other, `
          document.readyState === 'complete' &&
          document.querySelector('#update-summary')?.textContent.startsWith(${JSON.stringify(prefix)}) &&
          document.querySelector('#check-update-btn')?.disabled === false`),
          'automatic check in another tab');
      await evaluate(other, 'document.querySelector("#check-update-btn").click()');
      await waitFor(() => evaluate(other, `
          !document.querySelector('#check-update-btn').disabled &&
          !!document.querySelector('#update-status').textContent.trim()`), 'manual check in another tab');
      await delay(350);
      assert.equal(await status(), before);
      console.log('PASS unchanged result across two settings tabs');
    } finally {
      other.close();
      await browser.send('Target.closeTarget', {targetId});
    }
  }
  if (expected === 'available') assert(automatic, 'No automatic notice');
  assert.equal(result.confirmationEnabled, expected === 'available', result.summary);
  if (expected === 'current') {
    assert.match(result.summary, lang === 'ru' ?
        /актуальн|новых сборок нет|обновлений нет|уже установлен/i : /up to date|already installed|no updates/i);
  }
  if (expected === 'current' && revision >= 15) {
    const allowed = ['HrenOvium Stable 1.' + revision];
    if (!stable) allowed.push('HrenOvium Preview 1.' + revision);
    assert(allowed.includes(result.build), 'Candidate channel or revision mismatch: ' + result.build);
  }
  // Old browsers intentionally retain the engine tag and their original notification.
  if (/^HrenOvium (Stable|Preview) 1\.\d+$/.test(result.build)) {
    const offered = revision ? 'HrenOvium Stable 1.' + revision : automatic?.release;
    if (expected === 'available') {
      assert.match(automatic.release, /^HrenOvium Stable 1\.\d+$/);
      assert.equal(automatic.release, offered);
    }
    const message = expected === 'available' ?
        (lang === 'ru' ? 'Доступно обновление до ' : 'Update available to ') + offered + '.' :
        (lang === 'ru' ? 'Установлена актуальная версия HrenOvium.' : 'HrenOvium is up to date.');
    assert.equal(result.summary, prefix + result.build + '. ' + message);
    await page.send('Page.navigate', {url: 'chrome://version/'});
    const modifier = await waitFor(() => evaluate(page,
        'document.querySelector("#version #copy-content > span:nth-of-type(3)")?.textContent.trim()'),
    'version modifier');
    assert.equal(modifier.split(' · ').at(-1), result.build);
  }
  console.log('PASS', manifestFile ? 'signed package fixture' : 'public channel', expected);
} finally {
  server?.close();
  if (browser) void browser.send('Browser.close').catch(() => {});
  if (child.exitCode === null) {
    await Promise.race([exited, delay(5500, false, {ref: false})]);
    if (child.exitCode === null) {
      child.kill();
      await exited;
    }
  }
  page?.close();
  browser?.close();
  await rm(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 180});
}
