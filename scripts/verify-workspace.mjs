import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const exe = resolve(process.argv[2]);
const root = await mkdtemp(join(tmpdir(), 'hrenovium-workspace-'));
const profile = join(root, 'user-data');
const downloads = join(root, 'downloads');
await mkdir(join(profile, 'Default'), {recursive: true});
await mkdir(downloads);
await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({download: {default_directory: downloads}}));
const server = createServer((req, res) => {
  if (req.url.startsWith('/file/')) {
    res.writeHead(200, {'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="' + req.url.split('/').pop() + '"'});
    res.end('local test file');
    return;
  }
  res.writeHead(200, {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'});
  res.end('<title>Local workspace fixture</title><div id="onetrust-banner-sdk"><button id="onetrust-reject-all-handler" onclick="document.title=\'declined\'">Reject</button></div><video width="320" height="180"></video><input id="edit"><a href="/file/check.ZIP" download>archive</a><a href="/file/check.unknown" download>other</a>');
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const origin = 'http://127.0.0.1:' + server.address().port;
const ext = 'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html';
const testExtension = process.argv.find(a => a.startsWith('--load-for-test='))?.slice('--load-for-test='.length);
const proc = spawn(exe, ['--headless=new', '--user-data-dir=' + profile, '--remote-debugging-port=0',
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  ...(testExtension ? ['--load-extension=' + testExtension] : []), 'chrome://newtab/'],
  {windowsHide: true, stdio: 'ignore'});
const exited = once(proc, 'exit');
let browser, page;
try {
  const port = await waitFor(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0], 'test browser');
  const endpoint = 'http://127.0.0.1:' + port.trim();
  const info = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(info.webSocketDebuggerUrl);
  const tabs = await (await fetch(endpoint + '/json/list')).json();
  page = await connect(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  const go = async url => {
    await page.send('Page.navigate', {url});
    await waitFor(() => evaluate(page, 'location.href === ' + JSON.stringify(url) + ' && document.readyState === "complete"'), url);
  };
  const key = async code => {
    for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent',
      {type, code: 'Key' + code, key: code.toLowerCase(), windowsVirtualKeyCode: code.charCodeAt(0)});
  };
  if (!testExtension) {
    await waitFor(() => evaluate(page,
        'document.readyState === "complete" && !!document.querySelector("link[rel=stylesheet]")'),
        'new tab stylesheet');
    const wall = await evaluate(page, "(async()=>{const i=new Image();i.src=document.querySelector('link[rel=stylesheet]').href.replace(/[^/]+$/,'dusk.webp');await i.decode();return [i.naturalWidth,i.naturalHeight]})()");
    assert.deepEqual(wall, [1672, 941]);
    const cells = await evaluate(page, "Array.from(document.querySelectorAll('.slot .add'),el=>({text:el.textContent,align:getComputedStyle(el).placeItems,ink:getComputedStyle(el,'::before').backgroundImage}))");
    assert.equal(cells.length, 12);
    assert(cells.every(c => c.text === '' && c.align === 'center' && c.ink.includes('linear-gradient')));
    console.log('PASS packaged wallpaper and twelve centered empty controls', wall);
    await go('chrome://personal-settings/');
    await waitFor(() => evaluate(page, "document.getElementById('pref-discard-minutes')?.value === '15'"), 'default 15 minutes');
    await evaluate(page, "document.getElementById('pref-discard-minutes').value='22';document.getElementById('save-btn').click()");
    await go(origin + '/');
    await go('chrome://personal-settings/');
    await waitFor(() => evaluate(page, "document.getElementById('pref-discard-minutes')?.value === '22'"), 'saved timeout');
    console.log('PASS settings read and save discard interval');
  }
  await go(ext);
  assert(await evaluate(page, "!!chrome.storage?.local && !!document.getElementById('rejectConsent')"));
  await waitFor(() => evaluate(page, "chrome.declarativeNetRequest.getDynamicRules().then(r=>r.some(x=>x.condition.requestDomains.includes('doubleclick.net')))"), 'default third-party block rules');
  await go(origin + '/');
  await waitFor(() => evaluate(page, 'document.title === "declined"'), 'recognized consent refusal');
  await key('D');
  assert.equal(await evaluate(page, "document.querySelector('video').playbackRate"), 1.05);
  await key('S');
  assert.equal(await evaluate(page, "document.querySelector('video').playbackRate"), 1);
  await evaluate(page, "document.querySelector('#edit').focus()");
  await key('D');
  assert.equal(await evaluate(page, "document.querySelector('video').playbackRate"), 1);
  console.log('PASS video speed, editable focus, recognized consent widget');
  await go(ext);
  await evaluate(page, "document.getElementById('blockAds').checked=false;document.getElementById('exceptSites').value='127.0.0.1';document.getElementById('faster').value='KeyF';document.querySelector('form').requestSubmit()");
  await waitFor(() => evaluate(page, `chrome.declarativeNetRequest.getDynamicRules()
      .then(rules => !rules.some(rule => rule.action.type === 'block') &&
          rules.some(rule => rule.action.type === 'redirect' &&
              rule.action.redirect?.transform?.queryTransform?.removeParams?.includes('utm_source')))`),
  'disable ad blocking while keeping tracking-parameter cleanup');
  await go(origin + '/');
  await delay(300);
  assert.equal(await evaluate(page, 'document.title'), 'Local workspace fixture');
  await key('F');
  assert.equal(await evaluate(page, "document.querySelector('video').playbackRate"), 1.05);
  console.log('PASS independent ad blocking and link cleanup, site exception and reassigned video key');
  if (!testExtension) {
    assert.equal(await evaluate(page, 'Notification.permission'), 'denied');
    for (const [i, file] of [[0,'Archives/check.ZIP'],[1,'check.unknown']]) {
      await evaluate(page, 'document.links[' + i + '].click()');
      await waitFor(async () => (await readFile(join(downloads, file), 'utf8')) === 'local test file', file);
      if (!i) await go(origin + '/?second');
    }
    console.log('PASS quiet notifications, routed archive and unrecognized extension');
  }
} finally {
  if (browser) await browser.send('Browser.close').catch(() => {});
  if (proc.exitCode === null) {
    await Promise.race([exited, delay(4000, false, {ref:false})]);
    if (proc.exitCode === null) { proc.kill(); await exited; }
  }
  page?.close(); browser?.close(); server.close();
  await rm(root, {recursive: true, force: true, maxRetries: 6});
}
