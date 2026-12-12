import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const [exe, expected, manifestFile] = process.argv.slice(2);
assert(exe && ['available', 'current'].includes(expected),
       'Usage: node verify-public-update.mjs CHROME_EXE available|current [SIGNED_MANIFEST]');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-public-update-'));
const switches = [];
let server;
if (manifestFile) {
  const contents = await readFile(manifestFile);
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
  '--headless=new', '--lang=ru', ...switches, '--user-data-dir=' + profile, '--remote-debugging-port=0',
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
        'document.querySelector("#update-notice")?.hidden === false'),
    'automatic notice from the public update channel', 42000).catch(() => false);
  }

  await page.send('Page.navigate', {url: 'chrome://personal-settings/'});
  await waitFor(() => evaluate(page, `
      document.readyState === 'complete' &&
      document.querySelector('#update-summary')?.textContent.startsWith('Текущая:') &&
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
      summary: document.querySelector('#update-summary').textContent,
      confirmationEnabled: !document.querySelector('#confirm-local-update').disabled,
    };
  })()`), 'result from the public update channel', 42000);
  console.log('Update result:', result.summary);
  if (expected === 'available') assert(automatic, 'No automatic notice');
  assert.equal(result.confirmationEnabled, expected === 'available', result.summary);
  if (expected === 'current') {
    assert.match(result.summary, /актуальн|новых сборок нет|обновлений нет|уже установлен/i);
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
