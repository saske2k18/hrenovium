import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

assert(process.argv[2], 'Usage: node verify-tab-research.mjs chrome.exe [--unpacked=EXTENSION_ROOT]');
const executable = resolve(process.argv[2]);
const unpacked = process.argv.find(arg => arg.startsWith('--unpacked='))?.slice(11);
const phrase = 'Cobalt research fragment';
const extension = 'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/';
const server = createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url === '/frame') {
    response.end('<title>Frame</title><p>Unusual <b>inline</b> phrase</p>');
    return;
  }
  response.end('<title>Document</title><p id="first">Cobalt research fragment</p>' +
      '<iframe src="/frame"></iframe><p style="margin-top:230vh" id="second">' +
      'Chosen passage Cobalt research fragment</p><p id="tail">Second line of quotation</p>' +
      '<div style="height:120vh"></div>');
});
await new Promise(ready => server.listen(0, '127.0.0.1', ready));
const origin = 'http://127.0.0.1:' + server.address().port;
const profile = await mkdtemp(join(tmpdir(), 'hr7-research-'));
// A headless window has no foreground HWND. Keep the hidden fixture renderer
// scheduled while the extension reads its text without activating the tab.
const proc = spawn(executable, ['--headless=new', '--disable-renderer-backgrounding',
  '--no-first-run', '--disable-background-networking',
  '--user-data-dir=' + profile, '--remote-debugging-port=0',
  ...(unpacked ? ['--load-extension=' + resolve(unpacked)] : []), origin], {stdio: 'ignore'});
const exited = once(proc, 'exit');
const connections = [];
let browser;
try {
  const endpoint = await waitFor(async () => 'http://127.0.0.1:' +
    (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'port');
  browser = await connect((await (await fetch(endpoint + '/json/version')).json()).webSocketDebuggerUrl);
  const targets = async () => (await fetch(endpoint + '/json/list')).json();
  const connectTarget = async predicate => {
    const target = await waitFor(async () => (await targets()).find(predicate), 'target');
    const page = await connect(target.webSocketDebuggerUrl);
    connections.push(page);
    return page;
  };
  const page = await connectTarget(target => target.url === origin + '/');
  await waitFor(() => evaluate(page,
      'document.readyState === "complete" && frames[0]?.document.readyState === "complete"'),
      'source page and its inline frame loaded');
  const {targetId} = await browser.send('Target.createTarget', {url: extension + 'research.html'});
  const research = await connectTarget(target => target.id === targetId);
  const read = expression => evaluate(research, expression);
  await waitFor(() => read('!!document.querySelector("#search")'), 'bundled research page');
  await read(`chrome.storage.session.set({'query:test-id': ${JSON.stringify(phrase)}})`);
  await research.send('Page.navigate', {url: extension + 'research.html?entry#search=test-id'});
  const result = () => read('document.querySelector("#results li button")?.innerText');
  await waitFor(async () => (await result())?.includes(phrase), 'search snippet');
  assert.ok((await result()).includes(new URL(origin).host),
      'text search identifies the source domain beside the excerpt');
  assert.equal(await read('location.href'), extension + 'research.html');
  assert.equal(await read("chrome.storage.session.get('query:test-id').then(x=>Object.keys(x).length)"), 0);
  await read('document.querySelector("#results button").click()');
  await waitFor(() => evaluate(page, `getSelection().toString() === ${JSON.stringify(phrase)}`),
    'selected original text');
  const search = text => read(`document.querySelector('#query').value = ${JSON.stringify(text)};
      document.querySelector('#search').requestSubmit()`);
  await search('unusual  inline Phrase');
  await waitFor(async () => (await result())?.includes('Unusual inline phrase'), 'child frame snippet');
  await read('document.querySelector("#results button").click()');
  await waitFor(() => evaluate(page, 'frames[0].getSelection().toString() === "Unusual inline phrase"'),
    'selected child-frame text across inline elements');
  await evaluate(page, 'frames[0].document.querySelector("p").textContent="Revised"');
  await browser.send('Target.activateTarget', {targetId});
  await read('document.querySelector("#results button").click()');
  await waitFor(() => read('document.querySelector("#status").textContent.includes("Вкладка изменилась")'),
    'stale match feedback');
  assert(await read('chrome.tabs.getCurrent().then(tab=>tab.active)'), 'Stale match stole focus');
  console.log('PASS cross-tab search, in-memory query, exact frame, selection and stale results');

  await read("chrome.contextMenus.update('save-text-fragment', {enabled:true})");
  await read("chrome.runtime.sendMessage({type:'wake-test'}).catch(()=>{})");
  const worker = await connectTarget(target => target.type === 'service_worker' && target.url === extension + 'worker.js');
  const quote = await evaluate(page, `const second = document.getElementById('second').firstChild;
    const tail = document.getElementById('tail').firstChild;
    getSelection().setBaseAndExtent(second, second.data.indexOf('Cobalt'), tail, tail.length);
    getSelection().toString()`);
  assert(quote.includes('\n') && quote.includes('Second line'));
  const openEditor = async () => {
    await evaluate(worker, `(async () => {
      const [tab] = await chrome.tabs.query({url:${JSON.stringify(origin + '/')}});
      await editFragment({selectionText:${JSON.stringify(quote)},pageUrl:tab.url,frameId:0}, tab);
    })()`);
    const editor = await connectTarget(target => target.url === extension + 'research.html?draft');
    await waitFor(() => evaluate(editor, `document.getElementById('quote').textContent === ${JSON.stringify(quote)}`),
      'editor opened with selected original quotation');
    return [editor, await evaluate(editor, 'chrome.tabs.getCurrent().then(tab=>tab.id)')];
  };
  const draftGone = id => waitFor(() => read(`chrome.storage.session.get('fragment-tab:${id}')
      .then(x=>Object.keys(x).length===0)`), 'quote draft cleanup');
  const [, abandoned] = await openEditor();
  await read(`chrome.tabs.remove(${abandoned})`);
  await draftGone(abandoned);
  const [, navigated] = await openEditor();
  await read(`chrome.tabs.update(${navigated}, {url:'about:blank'})`);
  await draftGone(navigated);
  const [editor, kept] = await openEditor();
  await editor.send('Page.reload');
  await waitFor(() => evaluate(editor, `document.getElementById('quote')?.textContent === ${JSON.stringify(quote)}`),
    'draft survived reload of its own tab');
  await evaluate(editor, "document.getElementById('label').value='Citation'; document.getElementById('save').requestSubmit()");
  const bookmark = await waitFor(() => read(`chrome.bookmarks.search({query:'Citation'}).then(items =>
    items.find(item => item.url?.includes(':~:text=')))`), 'saved fragment');
  assert(bookmark.title.includes('Citation') && bookmark.title.includes('Second line'));
  assert(new URL(bookmark.url).hash.includes(','));
  await draftGone(kept);
  const originalCount = (await targets()).length;
  const opened = await browser.send('Target.createTarget', {url: bookmark.url});
  const highlighted = await connectTarget(target => target.id === opened.targetId);
  await waitFor(() => evaluate(highlighted, `(() => { const r=document.getElementById('second')?.getBoundingClientRect();
      return r && r.top >= 0 && r.top < innerHeight && window.scrollY > innerHeight; })()`), 'scroll to the second occurrence');
  assert((await targets()).length >= originalCount);
  console.log('PASS registered selection menu, worker draft flow, close/navigation/save cleanup and multi-block quote reopening');
} finally {
  if (browser) void browser.send('Browser.close').catch(() => {});
  if (proc.exitCode === null) {
    const timer = setTimeout(() => proc.kill(), 3000);
    await exited;
    clearTimeout(timer);
  }
  for (const connection of connections) connection.close();
  browser?.close();
  await new Promise(done => server.close(done));
  await rm(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 200});
}
