import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe, ...options] = process.argv.slice(2);
assert(exe, 'Usage: node verify-snapshot.mjs CHROME_EXE [--source=DIR] [--capture=DIR]');
const source = options.find(s => s.startsWith('--source='))?.slice(9);
const capture = options.find(s => s.startsWith('--capture='))?.slice(10);
const profile = await mkdtemp(join(tmpdir(), 'hr-shot-test-'));
const downloadPath = join(profile, 'fixture-files');
const tabs = [];
let proc;
let browser;
try {
  const args = ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-renderer-backgrounding', '--disable-background-networking',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--lang=ru', '--remote-debugging-port=0', '--user-data-dir=' + profile];
  let id = 'ndhjhjmpgogamhnpmmbofookpjppfdln';
  if (source) {
    // Opt-in source mode uses the four production assets in a throwaway
    // extension with no host or tab-capture grants. No build tree is edited.
    const ext = join(profile, 'fixture-extension');
    await mkdir(ext);
    for (const file of ['shot-start.js', 'shot.js', 'shot.css', 'shot.html']) {
      await copyFile(join(resolve(source), file), join(ext, file));
    }
    const key = generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey
        .export({format: 'der', type: 'spki'});
    id = [...createHash('sha256').update(key).digest('hex').slice(0, 32)]
        .map(n => String.fromCharCode(97 + parseInt(n, 16))).join('');
    await writeFile(join(ext, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Snapshot fixture', version: '1.0',
      key: key.toString('base64'), permissions: ['tabs'],
    }));
    args.push('--load-extension=' + ext);
  }
  const url = 'chrome-extension://' + id + '/shot.html';
  await mkdir(downloadPath);
  proc = spawn(resolve(exe), [...args, 'about:blank'], {windowsHide: true, stdio: 'ignore'});
  const endpoint = await waitFor(async () => 'http://127.0.0.1:' +
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
  browser = await connect((await (await fetch(endpoint + '/json/version')).json()).webSocketDebuggerUrl);
  const targets = async () => (await fetch(endpoint + '/json/list')).json();
  async function attach(predicate) {
    const target = await waitFor(async () => (await targets()).find(predicate), 'extension target');
    const page = await connect(target.webSocketDebuggerUrl);
    tabs.push(page);
    return page;
  }
  const input = async (page, type, x, y) => page.send('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
  });
  async function click(page, selector) {
    const [x, y] = await evaluate(page, `(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    })()`);
    await input(page, 'mousePressed', x, y);
    await input(page, 'mouseReleased', x, y);
  }
  const {targetId} = await browser.send('Target.createTarget', {url});
  const fixture = await attach(target => target.id === targetId);
  const run = script => evaluate(fixture, script);
  await waitFor(() => run("document.getElementById('reason')?.textContent.includes('щит')"),
      'an editor opened directly must not acquire an image');
  // Exercise the real popup module and editor messaging against controlled
  // inputs. A headless window cannot grant a toolbar user invocation.
  const refused = await run(`(async () => {
    await import('./shot-start.js');
    const here = await chrome.tabs.getCurrent();
    const current = {id: here.id, windowId: here.windowId, active: true,
      url: 'https://example.invalid/article', incognito: false, status: 'complete'};
    chrome.windows.getCurrent = async () => ({id: here.windowId, focused: true, type: 'normal'});
    chrome.tabs.query = async () => [current];
    window.captures = 0;
    window.reset = () => { window.race = false; current.url = 'https://example.invalid/article'; };
    chrome.tabs.captureVisibleTab = async (windowId, options) => {
      if (windowId !== here.windowId || options.format !== 'png') throw new Error('Bad capture');
      window.captures++;
      if (window.race) current.url += '?changed';
      const source = document.createElement('canvas');
      source.width = 1200;
      source.height = 720;
      const c = source.getContext('2d');
      c.fillStyle = '#f9fbfe';
      c.fillRect(0, 0, 1200, 720);
      c.fillStyle = '#164369';
      c.fillRect(0, 0, 1200, 96);
      c.font = '600 27px Segoe UI';
      c.fillStyle = '#fff';
      c.fillText('Дневник экспедиции', 54, 59);
      c.fillStyle = '#23405c';
      c.font = '600 38px Segoe UI';
      c.fillText('Маршрут через перевал', 120, 194);
      c.font = '24px Segoe UI';
      c.fillText('День 3    ·    12 км    ·    2 450 м', 120, 244);
      c.fillStyle = '#d5e8e4';
      c.fillRect(120, 300, 960, 304);
      c.fillStyle = '#1c574e';
      c.fillText('Место встречи', 160, 370);
      c.fillText('Станция «Северная»', 160, 418);
      c.fillStyle = '#fd0c60';
      c.fillRect(610, 348, 360, 88);
      return source.toDataURL('image/png');
    };
    const status = document.createElement('output');
    const button = document.createElement('button');
    button.id = 'trigger';
    button.textContent = 'Снимок';
    status.id = 'status';
    document.body.prepend(button, status);
    const start = () => window.bindPageSnapshot(button, status, {tabId: here.id, tabUrl: current.url});
    const states = [];
    for (const internal of ['file:///private', 'chrome://history/', location.href, 'about:blank']) {
      current.url = internal;
      await start();
      states.push(button.disabled);
    }
    current.url = 'https://example.invalid/article';
    current.incognito = true;
    await start();
    states.push(button.disabled);
    current.incognito = false;
    await start();
    button.click();
    return {states, enabled: !button.disabled, count: window.captures};
  })()`);
  assert(refused.enabled && refused.states.every(Boolean));
  assert.equal(refused.count, 0, 'Untrusted script click must be ignored');
  await run('window.race = true');
  await click(fixture, '#trigger');
  await waitFor(() => run("document.querySelector('#status').value.includes('изменилась')"), 'navigation race');
  assert.equal((await targets()).filter(t => t.url === url).length, 1);
  console.log('PASS restricted schemes, private mode, untrusted click and navigation race (synthetic inputs)');
  await run('window.reset()');

  await click(fixture, '#trigger');
  const page = await attach(target => target.url === url && target.id !== targetId);
  const read = script => evaluate(page, script);
  await waitFor(() => read("!document.querySelector('#editor').hidden && document.querySelector('canvas').width === 1200"),
      'received image in a distinct editor tab');
  await page.send('Page.bringToFront');
  async function size(width, height, theme) {
    await page.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
    await page.send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: theme}]});
    await read('document.fonts.ready.then(() => new Promise(ok => requestAnimationFrame(() => ok(true))))');
    const layout = await read(`(() => {
      const canvas = document.querySelector('canvas').getBoundingClientRect();
      return {overflow: document.documentElement.scrollWidth - innerWidth,
        visible: [...document.querySelectorAll('button:not([hidden])')].every(b => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight;
        }), ratio: canvas.width / canvas.height};
    })()`);
    assert(layout.overflow <= 1 && layout.visible, 'All controls fit at ' + width + ': ' + JSON.stringify(layout));
    assert(Math.abs(layout.ratio - 1200 / 720) < .01);
  }
  async function shot(name) {
    if (!capture) return;
    await mkdir(capture, {recursive: true});
    const result = await page.send('Page.captureScreenshot');
    await writeFile(join(capture, name + '.png'), Buffer.from(result.data, 'base64'));
  }
  async function drag(from, to) {
    const rect = await read("document.querySelector('canvas').getBoundingClientRect().toJSON()");
    const p = ([x, y]) => [rect.left + x * rect.width, rect.top + y * rect.height];
    await input(page, 'mousePressed', ...p(from));
    await input(page, 'mouseMoved', ...p(to));
    await input(page, 'mouseReleased', ...p(to));
  }
  await size(320, 680, 'dark');
  await size(390, 740, 'dark');
  const key = async (value, code = value) => {
    await page.send('Input.dispatchKeyEvent', {type: 'keyDown', key: value, code});
    await page.send('Input.dispatchKeyEvent', {type: 'keyUp', key: value, code});
  };
  await read("document.querySelector('canvas').focus()");
  await key('Enter');
  await key('ArrowDown');
  await key('ArrowRight');
  assert(await read("document.querySelector('#save').disabled"));
  await key('Escape');
  assert(await read("!document.querySelector('#save').disabled && document.querySelector('#undo').disabled"));
  await click(page, '#zoom');
  await waitFor(() => read("document.querySelector('canvas').offsetWidth === 1200"), 'actual pixels');
  await click(page, '#zoom');
  await waitFor(() => read("document.querySelector('canvas').offsetWidth <= innerWidth"), 'fit view');
  console.log('PASS keyboard cancellation and actual pixel zoom');
  await click(page, '[data-tool=hide]');
  await drag([.84, .64], [.48, .44]);
  await shot('snapshot-390-dark');
  await size(760, 600, 'light');
  await size(1280, 800, 'light');
  await click(page, '[data-tool=arrow]');
  await drag([.76, .25], [.48, .31]);
  await shot('snapshot-1280-light');
  await click(page, '#undo');
  await click(page, '#redo');
  await click(page, '[data-tool=crop]');
  await drag([.875, .875], [.125, .125]);
  const dimensions = () => read("['width','height'].map(k => document.querySelector('canvas')[k])");
  assert.deepEqual(await dimensions(), [900, 540]);
  await click(page, '#undo');
  assert.deepEqual(await dimensions(), [1200, 720]);
  await click(page, '#redo');
  assert.deepEqual(await dimensions(), [900, 540]);
  // No OS clipboard access. Test the PNG produced for the ClipboardItem.
  assert(await read(`(() => {
    const fake = {write: async ([item]) => {
      const png = await item.getType('image/png');
      window.fixtureCopy = new Uint8Array(await png.arrayBuffer()).toBase64();
    }};
    Object.defineProperty(navigator, 'clipboard', {value: fake});
    return navigator.clipboard === fake;
  })()`));
  await click(page, '#copy');
  const copied = await waitFor(() => read('window.fixtureCopy'), 'mock clipboard item');
  await browser.send('Browser.setDownloadBehavior', {behavior: 'allow', downloadPath});
  await click(page, '#save');
  const filename = await waitFor(async () => (await readdir(downloadPath)).find(name => name.endsWith('.png')),
      'exported PNG in isolated directory');
  const png = await readFile(join(downloadPath, filename));
  assert.equal(png.toString('base64') === copied, true, 'copy and save produce the same PNG');
  const checked = await read(`(async () => {
    const bytes = Uint8Array.fromBase64('${png.toString('base64')}');
    const bitmap = await createImageBitmap(new Blob([bytes], {type:'image/png'}));
    const c = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = c.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const redaction = ctx.getImageData(610 - 150, 348 - 90, 360, 88).data;
    const exact = redaction.every((value, i) => value === [21, 24, 29, 255][i % 4]);
    const line = ctx.getImageData(450, 88, 300, 58).data;
    const arrow = line.some((v,i) => !(i % 4) && v === 214 && line[i+1] === 38 && line[i+2] === 49);
    return {width: bitmap.width, height: bitmap.height, exact, arrow};
  })()`);
  assert.deepEqual(checked, {width: 900, height: 540, exact: true, arrow: true});
  await page.send('Page.reload');
  await waitFor(() => read("document.getElementById('reason')?.textContent.includes('щит')"),
      'refresh cannot replay the snapshot');
  console.log('PASS editor at 320/390/760/1280, reverse crop, undo/redo, flattened PNG, opaque redaction, arrow, reload');
  console.log('Headless fixture uses synthetic pixels. Native toolbar grant and OS clipboard are outside this test.');
} finally {
  if (proc) await closeNativeTestBrowser(proc, browser, tabs);
  await removeNativeTestProfile(profile);
}
