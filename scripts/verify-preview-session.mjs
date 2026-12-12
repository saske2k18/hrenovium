import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {removeNativeTestProfile, startUiaHelper} from './native-browser-uia.mjs';

const executable = process.argv[2];
const closeLastWindow = process.argv.includes('--close-window');
assert(executable && process.platform === 'win32',
       'Usage on Windows: node verify-preview-session.mjs EXTRACTED_CHROME_EXE [--close-window]');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-preview-session-'));
let uia;
const sourcePath = '/source';
const keepText = 'Оставить в разделённом виде';
const hits = [];
const server = createServer((req, res) => {
  if (req.method === 'GET') hits.push(req.url);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const links = ['temporary', 'kept', 'over-split'].map(kind =>
    `<p><a href="/${kind}">Preview ${kind}</a></p>`).join('');
  res.end(`<!doctype html><title>Fixture ${req.url}</title>
    <body style="padding:12vh 5vw"><h1>Fixture ${req.url}</h1>
    ${req.url === sourcePath ? links : ''}</body>`);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
const sourceUrl = origin + sourcePath;
let session;

async function start(url) {
  uia = startUiaHelper();
  const portFile = join(profile, 'DevToolsActivePort');
  await rm(portFile, {force: true});
  const proc = spawn(resolve(executable), [
    '--user-data-dir=' + profile, '--remote-debugging-port=0', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--lang=ru',
    '--force-renderer-accessibility', '--window-size=1150,760',
    ...(url ? [url] : []),
  ], {stdio: 'ignore'});
  session = {proc};
  const [port, path] = await waitFor(async () => {
    const parts = (await readFile(portFile, 'utf8')).trim().split(/\r?\n/);
    return parts.length === 2 && parts;
  }, 'isolated debugging port');
  session.endpoint = 'http://127.0.0.1:' + port;
  session.browser = await connect('ws://127.0.0.1:' + port + path);
  // Use Chromium's tabs API, which reports splitViewId even for unloaded tabs.
  // The bundled site controls extension already has the tabs permission.
  session.worker = await waitFor(async () => {
    const targets = await targetList();
    const target = targets.find(t => t.type === 'service_worker' &&
      t.url.startsWith('chrome-extension://') && t.url.endsWith('/worker.js'));
    if (!target) return false;
    const worker = await connect(target.webSocketDebuggerUrl);
    if (await evaluate(worker, "chrome.runtime.getManifest().permissions.includes('tabs')")) {
      return worker;
    }
    worker.close();
    return false;
  }, 'bundled extension with tabs access');
}

async function stop(viaWindow = false) {
  if (!session) return;
  const {proc, browser, worker} = session;
  const script = fileURLToPath(new URL('./watch-browser-exit.ps1', import.meta.url));
  const observer = spawn('pwsh.exe', ['-NoProfile', '-File', script, String(proc.pid)],
      {windowsHide: true, stdio: ['ignore', 'pipe', 'inherit']});
  const lines = createInterface({input: observer.stdout});
  const ready = once(lines, 'line').then(([line]) => line);
  const observed = once(observer, 'close');
  let cleanExit = false;
  try {
    assert(browser, 'browser startup completed');
    assert.equal(await Promise.race([ready, observed]), 'ready', 'Windows process handle acquired');
    lines.on('line', line => console.log(line));
    // Detach the inspection client so it cannot keep the extension worker alive at shutdown.
    worker?.close();
    if (viaWindow) {
      // The helper verifies the foreground HWND belongs to this process.
      await rpc('keys', {keys: ['ALT', 'F4']});
    }
    // Release the native UI Automation references before waiting for this
    // chrome.exe. Otherwise Windows can keep its accessibility provider alive.
    await uia.close();
    uia = undefined;
    if (!viaWindow) {
      await Promise.race([browser.send('Browser.close').catch(() => {}), delay(1000)]);
    }
    browser.close();
    const result = await observed;
    assert.deepEqual(result, [0, null], 'Windows must confirm a clean browser exit before restart');
    cleanExit = true;
    console.log('Clean exit of chrome.exe PID', proc.pid, viaWindow ? 'Alt+F4' : 'Browser.close');
  } finally {
    if (observer.exitCode === null && observer.signalCode === null) observer.kill();
    if (!cleanExit && proc.exitCode === null && proc.signalCode === null) {
      proc.kill();
    }
    proc.unref();
    worker?.close();
    browser?.close();
    session = undefined;
  }
}

async function targetList() {
  return (await fetch(session.endpoint + '/json/list')).json();
}

async function tabs() {
  return evaluate(session.worker, `chrome.tabs.query({}).then(tabs => tabs.map(t => ({
    id: t.id, window: t.windowId, split: t.splitViewId, index: t.index,
    url: t.pendingUrl || t.url || '', active: t.active,
  })))`);
}

async function rpc(cmd, args = {}) {
  const result = await uia.send({pid: session.proc.pid, cmd, ...args});
  assert(result.ok, result.error);
  return result;
}

const visible = async (controlType, name) =>
  (await rpc('find', {controlType: 'ControlType.' + controlType, name, onlyVisible: true})).items[0];

async function preview(kind) {
  const source = await waitFor(async () => (await targetList()).find(t => t.url === sourceUrl), 'source target');
  await session.browser.send('Target.activateTarget', {targetId: source.id});
  const page = await connect(source.webSocketDebuggerUrl);
  try {
    await page.send('Page.bringToFront');
  } finally {
    page.close();
  }
  await waitFor(async () => (await rpc('focusWindow', {focusFixture: true})).foreground, 'foreground source window');
  const link = await waitFor(() => visible('Hyperlink', 'Preview ' + kind), 'fixture link');
  const {left, top, width, height} = link.rect;
  await rpc('clickPoint', {
    x: Math.round(left + width / 2), y: Math.round(top + height / 2), rightButton: true,
  });
  await waitFor(async () => (await rpc('activate', {
    name: 'Предпросмотр ссылки рядом', controlType: 'ControlType.MenuItem', includeOwnedWindows: true,
  })).activated, 'preview menu command');
  const opened = await waitFor(async () => {
    const state = await tabs();
    const sourceTab = state.find(t => t.url === sourceUrl);
    const child = state.find(t => t.url === origin + '/' + kind);
    if (!sourceTab || !child || !Number.isInteger(sourceTab.split) ||
        sourceTab.split < 0 || child.split !== sourceTab.split) return false;
    if (kind === 'over-split') {
      const kept = state.find(t => t.url === origin + '/kept');
      if (!kept || kept.split !== sourceTab.split) return false;
    }
    return state;
  }, 'new preview shares a split with its source');
  await waitFor(() => visible('Button', keepText), 'preview keep button');
  if (kind === 'kept') {
    assert((await rpc('activate', {controlType: 'ControlType.Button', name: keepText})).activated);
    await waitFor(async () => !await visible('Button', keepText), 'keep action consumed');
  }
  console.log(kind, 'before exit', JSON.stringify(opened));
}

async function restoredState(kind) {
  await waitFor(async () => (await tabs()).find(t => t.url === sourceUrl), 'source restored without a startup URL');
  let previous;
  let unchangedSince = 0;
  return waitFor(async () => {
    const state = await tabs();
    const fingerprint = JSON.stringify(state);
    if (fingerprint !== previous) {
      previous = fingerprint;
      unchangedSince = Date.now();
    }
    if (Date.now() - unchangedSince < 1200) return false;
    console.log(kind, 'after restart', 'PID', session.proc.pid, fingerprint,
                'fixture requests', JSON.stringify(hits));
    return state;
  }, 'settled restored tab strip');
}

try {
  await mkdir(join(profile, 'Default'));
  await writeFile(join(profile, 'Local State'), JSON.stringify({intl: {app_locale: 'ru'}}));
  await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
    session: {restore_on_startup: 1}, personal_browser: {top_bar_pinned: true},
  }));
  await start(sourceUrl);
  const errors = [];
  for (const kind of ['temporary', 'kept', 'over-split']) {
    await preview(kind);
    await stop(closeLastWindow);
    hits.length = 0;
    await start();
    const state = await restoredState(kind);
    const sources = state.filter(t => t.url === sourceUrl);
    const children = state.filter(t => t.url === origin + '/' + kind);
    try {
      assert.equal(sources.length, 1, 'source restored exactly once');
      if (kind !== 'kept') {
        assert.equal(children.length, 0, 'unkept preview unexpectedly survived restart');
        assert(!hits.includes('/' + kind), 'restoration must not issue a GET for an unkept preview');
        assert(sources[0].active, 'the source of the dismissed preview should be active');
      }
      if (kind === 'temporary') {
        assert.equal(state.length, 1, 'only the source tab should remain');
        assert.equal(sources[0].split, -1, 'the source should be a standalone tab');
      } else {
        assert.equal(state.length, 2, 'only the two kept panes should remain');
        const kept = state.filter(t => t.url === origin + '/kept');
        assert.equal(kept.length, 1, 'kept page restored exactly once');
        assert.equal(kept[0].window, sources[0].window);
        assert(Number.isInteger(sources[0].split) && sources[0].split >= 0, 'source has a real splitViewId');
        assert.equal(kept[0].split, sources[0].split, 'restored tabs share the same splitViewId');
        assert.equal(kept[0].index, sources[0].index + 1, 'source remains the first pane');
        assert.equal(state.filter(t => t.window === sources[0].window && t.split === sources[0].split).length, 2);
      }
      console.log('PASS', kind, 'preview session restore');
    } catch (error) {
      console.error('FAIL', kind, error.message);
      errors.push(error);
    }
    // A buggy baseline may have kept this tab. Remove only that fixture after
    // recording the failure so the positive control can use the same profile.
    if (kind === 'temporary' && children.length) {
      await evaluate(session.worker, 'chrome.tabs.remove(' + JSON.stringify(children.map(t => t.id)) + ')');
      await waitFor(async () => !(await tabs()).some(t => t.url === origin + '/temporary'), 'clear previous fixture');
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Preview session restore regression');
} finally {
  try {
    await stop();
  } finally {
    await uia?.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await removeNativeTestProfile(profile);
  }
}
