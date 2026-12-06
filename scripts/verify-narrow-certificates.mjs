import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const [exe, captureDirectory] = process.argv.slice(2);
assert(exe, 'Usage: node verify-narrow-certificates.mjs CHROME_EXE [CAPTURE_DIR]');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-certificate-layout-'));
const child = spawn(resolve(exe), [
  '--headless=new', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--remote-debugging-port=0',
  '--user-data-dir=' + profile, 'about:blank',
], {windowsHide: true, stdio: 'ignore'});
const exited = once(child, 'exit');
let browser, page;

try {
  const port = await waitFor(async () =>
    (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
  const get = async path => (await fetch('http://127.0.0.1:' + port + path)).json();
  browser = await connect((await get('/json/version')).webSocketDebuggerUrl);
  const target = await waitFor(async () => (await get('/json/list'))
      .find(entry => entry.type === 'page' && entry.webSocketDebuggerUrl), 'page');
  page = await connect(target.webSocketDebuggerUrl);
  await page.send('Emulation.setEmulatedMedia', {features: [
    {name: 'prefers-color-scheme', value: 'dark'}, {name: 'forced-colors', value: 'none'},
  ]});
  await page.send('Page.navigate', {url: 'chrome://certificate-manager/'});
  const read = () => evaluate(page, `(() => {
    const root = document.querySelector('certificate-manager')?.shadowRoot;
    const selected = root?.querySelector('#localMenuItem[selected]');
    const container = root?.querySelector('#container');
    const main = root?.querySelector('#main');
    if (!selected || !container || !main) return null;
    const canvas = document.createElement('canvas').getContext('2d');
    canvas.fillStyle = getComputedStyle(document.documentElement)
        .getPropertyValue('--hrenovium-accent').trim();
    const marker = document.createElement('span');
    marker.style.color = canvas.fillStyle;
    document.body.append(marker);
    const accent = getComputedStyle(marker).color;
    marker.remove();
    return {
      width: innerWidth, visible: container.clientWidth, content: container.scrollWidth,
      mainVisible: main.clientWidth, mainContent: main.scrollWidth,
      selected: getComputedStyle(selected).backgroundColor, accent,
    };
  })()`);
  if (captureDirectory) await mkdir(captureDirectory, {recursive: true});
  for (const width of [1440, 760, 390]) {
    await page.send('Emulation.setDeviceMetricsOverride',
                    {width, height: 850, deviceScaleFactor: 1, mobile: false});
    const result = await waitFor(async () => {
      const state = await read();
      return state?.width === width && state.visible > 0 && state;
    }, 'certificates at ' + width);
    console.log(result);
    assert(result.content <= result.visible + 1, 'horizontal overflow at ' + width);
    assert.equal(result.selected, result.accent, 'selected navigation colour at ' + width);
    if (captureDirectory) {
      const screenshot = await page.send('Page.captureScreenshot');
      await writeFile(join(captureDirectory, 'certificates-final-' + width + '.png'),
                      Buffer.from(screenshot.data, 'base64'));
    }
  }
  console.log('PASS certificate manager fits 1440, 760 and 390 CSS pixels with themed selection');
} finally {
  if (browser && child.exitCode === null) void browser.send('Browser.close').catch(() => {});
  if (child.exitCode === null) {
    await Promise.race([exited, delay(5500, false, {ref: false})]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await exited;
    }
  }
  page?.close();
  browser?.close();
  await rm(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 180});
}
