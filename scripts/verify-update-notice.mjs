import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const exe = resolve(process.argv[2]);
const lang = process.argv.includes('--lang=en') ? 'en' : 'ru';
const checkVisibleTimers = process.argv.includes('--visible-timers');
const checkDownloadProgress = process.argv.includes('--download-progress');
const {privateKey, publicKey} = generateKeyPairSync('ed25519');
const publicHex = publicKey.export({format: 'der', type: 'spki'}).subarray(-32).toString('hex');
const installer = checkDownloadProgress ?
    Buffer.alloc(4 * 1024 * 1024, 97) : Buffer.from('local dry run fixture');
const digest = createHash('sha256').update(installer).digest('hex');
let manifest, checks = 0, downloads = 0, finishDownload;
const server = createServer((request, response) => {
  if (request.url === '/manifest') {
    checks++;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(manifest));
  } else if (request.url === '/fixture.exe') {
    downloads++;
    if (checkDownloadProgress) {
      response.setHeader('content-length', installer.length);
      response.write(installer.subarray(0, 1024 * 1024));
      finishDownload = () => response.end(installer.subarray(1024 * 1024));
    } else {
      response.end(installer);
    }
  } else {
    response.writeHead(404).end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const tag = '158.0.8127.88-1.1';
const revision = 999;
const url = origin + '/fixture.exe';
manifest = {
  product: 'hrenovium', tag, build_revision: revision,
  verified: true, launch_test_passed: true, installed: false,
  artifacts: {installer_exe: {file: 'fixture.exe', sha256: digest, url}},
  signature_ed25519: sign(null, Buffer.from([
    'hrenovium', tag, revision, 'fixture.exe', digest, url,
  ].join('\n')), privateKey).toString('hex'),
};
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-update-notice-'));
const proc = spawn(exe, [
  '--headless=new', '--lang=' + lang, '--user-data-dir=' + profile, '--remote-debugging-port=0',
  '--no-first-run', '--no-default-browser-check', '--personal-update-dry-run',
  '--personal-update-feed=' + origin + '/manifest',
  '--personal-update-test-pubkey=' + publicHex, 'chrome://newtab/',
], {stdio: 'ignore', windowsHide: true});
const exited = once(proc, 'exit');
let browser, page;
try {
  const port = await waitFor(async () =>
    (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0],
  'browser debug port');
  const endpoint = 'http://127.0.0.1:' + port.trim();
  const version = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(version.webSocketDebuggerUrl);
  const tab = await waitFor(async () => {
    const tabs = await (await fetch(endpoint + '/json/list')).json();
    return tabs.find(target => target.type === 'page' && target.webSocketDebuggerUrl);
  }, 'new tab DevTools target');
  page = await connect(tab.webSocketDebuggerUrl);
  if (checkVisibleTimers) {
    await waitFor(() => evaluate(page,
        '!document.hidden && document.readyState === "complete" && !!document.querySelector("#update-notice")'),
    'visible new tab document');
    await evaluate(page, `(() => {
      globalThis.noticeTimers = new Set();
      const start = window.setInterval.bind(window);
      const clear = window.clearInterval.bind(window);
      window.setInterval = (callback, delay, ...args) => {
        const id = start(callback, delay, ...args);
        if (delay === 60_000) noticeTimers.add(id);
        return id;
      };
      window.clearInterval = id => { noticeTimers.delete(id); clear(id); };
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);
    await waitFor(() => evaluate(page, 'globalThis.noticeTimers?.size === 1'),
                  'visible new tab has one update timer');
    const {targetId} = await browser.send('Target.createTarget', {url: 'about:blank'});
    await browser.send('Target.activateTarget', {targetId});
    await waitFor(() => evaluate(page, 'document.hidden && noticeTimers.size === 0'),
                  'hidden new tab stops its update timer');
    await browser.send('Target.activateTarget', {targetId: tab.id});
    await waitFor(() => evaluate(page, '!document.hidden && noticeTimers.size === 1'),
                  'visible new tab restarts one timer');
    await browser.send('Target.closeTarget', {targetId});
    console.log('PASS new tab stops its update timer while hidden and resumes on activation');
  }
  await waitFor(() => evaluate(page, 'document.querySelector("#update-notice")?.hidden === false'),
    'automatic notice from signed manifest');
  const notice = await evaluate(page, `(() => {
    const button = document.querySelector('#update-notice-install');
    return {
      modern: !!localStorage.getItem('personal-new-tab.update-session'),
      release: document.querySelector('#update-release')?.innerText.trim(),
      button: button.innerText.trim(),
      action: button.getAttribute('aria-label'),
    };
  })()`);
  if (notice.modern) {
    assert.equal(notice.release, 'HrenOvium Stable 1.' + revision);
    assert.equal(notice.button, lang === 'ru' ? 'Обновить' : 'Update');
    assert.equal(notice.action, lang === 'ru' ? 'Обновить и перезапустить' : 'Update and restart');
  }
  const initialChecks = checks;
  assert(initialChecks >= 1);
  assert.equal(downloads, 0);
  await evaluate(page, 'document.querySelector("#update-notice-later").click()');
  assert(await evaluate(page, 'document.querySelector("#update-notice").hidden'));
  await page.send('Page.reload');
  await waitFor(() => evaluate(page, '!!document.querySelector("#update-notice-later") && document.readyState === "complete"'),
    'reloaded new tab');
  assert(await evaluate(page, 'document.querySelector("#update-notice").hidden'));
  assert.equal(checks, initialChecks);
  await evaluate(page, 'localStorage.removeItem("personal-new-tab.update-snooze")');
  await page.send('Page.reload');
  await waitFor(() => evaluate(page, 'document.querySelector("#update-notice")?.hidden === false'),
    'notice when snooze expires');
  await evaluate(page, 'document.querySelector("#update-notice-install").click(); true');
  await waitFor(() => downloads === 1, 'download after explicit confirmation');
  if (checkDownloadProgress) {
    await waitFor(() => evaluate(page, `(() => {
      const bar = document.querySelector('#update-notice-progress');
      return bar && !bar.hidden && bar.value > 0 && bar.value < 100 &&
          document.querySelector('#update-notice-message').textContent.includes(${JSON.stringify(lang === 'ru' ? 'из 4 МиБ' : 'of 4 MiB')});
    })()`), 'determinate installer-download progress');
    console.log('PASS installer download shows received bytes and an intermediate percentage');
    finishDownload();
  }
  assert.equal(checks, initialChecks + 1);
  console.log('PASS automatic signed-update notice, persistent snooze and download after confirmation');
} finally {
  if (browser) void browser.send('Browser.close').catch(() => {});
  if (proc.exitCode === null) {
    await Promise.race([exited, delay(4000, false, {ref: false})]);
    if (proc.exitCode === null) {
      proc.kill();
      await exited;
    }
  }
  page?.close();
  browser?.close();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  await rm(profile, {recursive: true, force: true, maxRetries: 6});
}
