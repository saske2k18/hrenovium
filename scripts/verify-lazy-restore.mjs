import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, waitFor, evaluate} from './chromium-test-cdp.mjs';

const exe = resolve(process.argv[2]);
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-session-'));
const hits = [];
const server = createServer((request, response) => {
  hits.push(request.url);
  response.writeHead(200, {'Content-Type':'text/html','Cache-Control':'no-store'});
  response.end('<title>' + (request.url === '/active' ? 'active' : 'background') + '</title>local');
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const root = 'http://127.0.0.1:' + server.address().port;
let proc, browser, endpoint, exited;
async function start(...urls) {
  const portFile = join(profile, 'DevToolsActivePort');
  await rm(portFile, {force: true});
  proc = spawn(exe, ['--user-data-dir=' + profile, '--remote-debugging-port=0', '--headless=new',
    '--no-first-run','--no-default-browser-check','--disable-background-networking', ...urls],
    {windowsHide: true, stdio:'ignore'});
  exited = once(proc, 'exit');
  await waitFor(async () => {
    const [port, path] = (await readFile(portFile, 'utf8')).trim().split(/\r?\n/);
    if (!path) return false;
    endpoint = 'http://127.0.0.1:' + port;
    browser = await connect('ws://127.0.0.1:' + port + path);
    return true;
  }, 'local session');
}
async function stop() {
  if (!proc) return;
  const start = Date.now();
  await browser?.send('Browser.close').catch(() => {});
  // Allow the isolated profile to finish flushing on a busy disk. An
  // unclean exit would invalidate the subsequent restore measurement.
  await Promise.race([exited, delay(20000, false, {ref:false})]);
  console.log('Shutdown after Browser.close, ms', Date.now() - start);
  if (proc.exitCode === null) { proc.kill(); await exited; throw Error('Ungraceful browser shutdown'); }
  browser?.close();
  browser = null;
  proc = null;
}
async function targets() { return (await (await fetch(endpoint + '/json/list')).json()).filter(x=>x.type==='page'); }
try {
  await start(root + '/background');
  await waitFor(() => hits.includes('/background'), 'initial background page');
  const active = await browser.send('Target.createTarget', {url: root + '/active'});
  await browser.send('Target.activateTarget', active);
  await waitFor(() => hits.includes('/active'), 'initial active page');
  await delay(1500);
  await stop();
  hits.length = 0;
  await start();
  await waitFor(() => hits.includes('/active'), 'restored active page reaches server');
  await delay(2000);
  assert(!hits.includes('/background'), 'restored background page loaded before selection');
  const background = await waitFor(async () => (await targets()).find(x=>x.url === root + '/background'), 'restored background tab');
  await browser.send('Target.activateTarget', {targetId:background.id});
  await waitFor(() => hits.includes('/background'), 'background loaded on selection');
  const page = await connect(background.webSocketDebuggerUrl);
  // A request reaching the server precedes the renderer committing the page.
  await waitFor(() => evaluate(page,
    'location.pathname === "/background" && document.readyState === "complete"'),
    'restored page finished loading');
  assert.equal(await evaluate(page, 'document.title'), 'background');
  page.close();
  console.log('PASS clean restart restored active page, deferred background HTTP request until selection');
} finally {
  try { await stop(); } finally { server.close(); await rm(profile,{recursive:true,force:true,maxRetries:6}); }
}
