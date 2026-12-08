import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const [exe, captureDirectory] = process.argv.slice(2);
assert(exe, 'Usage: node verify-standard-window-layout.mjs CHROME_EXE [CAPTURE_DIR]');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-standard-layout-'));
const child = spawn(resolve(exe), [
  '--headless=new', '--no-first-run', '--disable-background-networking',
  '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], {stdio: 'ignore', windowsHide: true});
const exited = once(child, 'exit');
let page;
let browser;
const surfaces = [
  ['settings', 'chrome://settings/privacy', 'settings-ui', '#left', '#contentColumn', '#toolbar'],
  ['history', 'chrome://history/', 'history-app', '#contentSideBar', '#content', '#toolbar'],
  ['downloads', 'chrome://downloads/', 'downloads-manager', '#toolbar', '#mainContainer', '#toolbar'],
  ['bookmarks', 'chrome://bookmarks/', 'bookmarks-app', '#sidebar', 'bookmarks-list', 'bookmarks-toolbar'],
  ['extensions', 'chrome://extensions/', 'extensions-manager', '#left', '#viewManager', '#toolbar'],
  ['password-manager', 'chrome://password-manager/passwords', 'password-manager-app', '#sidebar', '#content', '#toolbar'],
  ['certificates', 'chrome://certificate-manager/', 'certificate-manager', '#sidebar', '#main', '#toolbar'],
];

try {
  const endpoint = await waitFor(async () => {
    const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
    return 'http://127.0.0.1:' + portFile.trim().split(/\r?\n/)[0];
  }, 'isolated DevTools port');
  const version = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(version.webSocketDebuggerUrl);
  const pages = await (await fetch(endpoint + '/json/list')).json();
  page = await connect(pages.find(item => item.type === 'page').webSocketDebuggerUrl);

  const read = expression => evaluate(page, expression);
  const viewport = width => page.send('Emulation.setDeviceMetricsOverride',
      {width, height: 900, deviceScaleFactor: 1, mobile: false});
  const media = (scheme, forced = 'none', transparency = 'no-preference') =>
    page.send('Emulation.setEmulatedMedia', {features: [
      {name: 'prefers-color-scheme', value: scheme},
      {name: 'forced-colors', value: forced},
      {name: 'prefers-reduced-transparency', value: transparency},
    ]});
  async function capture(name) {
    if (!captureDirectory) return;
    await mkdir(captureDirectory, {recursive: true});
    const screenshot = await page.send('Page.captureScreenshot');
    await writeFile(join(captureDirectory, name + '.png'), Buffer.from(screenshot.data, 'base64'));
  }

  await viewport(1440);
  await media('dark');
  await page.send('Page.navigate', {url: 'chrome://personal-settings/'});
  await waitFor(() => read('!!document.querySelector(".theme-swatch[aria-selected=true]")'), 'personal settings');
  const reference = await read(`(() => {
    const rail = document.querySelector('.settings-nav').getBoundingClientRect();
    const main = document.querySelector('main').getBoundingClientRect();
    return {left: rail.left, top: rail.top,
      gap: main.left - rail.right};
  })()`);
  await capture('personal-settings-reference');

  for (const [label, url, host, rail, body, toolbar] of surfaces) {
    await viewport(1440);
    await media('dark');
    await page.send('Page.navigate', {url});
    const measure = () => read(`(() => {
      const shadow = document.querySelector(${JSON.stringify(host)})?.shadowRoot;
      if (!shadow?.querySelector(${JSON.stringify(body)})) return null;
      const coords = key => {
        const {left, top, width, height, right} =
            shadow.querySelector(key).getBoundingClientRect();
        return {left, top, width, height, right};
      };
      const style = getComputedStyle(document.documentElement);
      return {rail: coords(${JSON.stringify(rail)}), body: coords(${JSON.stringify(body)}),
        toolbar: coords(${JSON.stringify(toolbar)}), viewport: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        canvas: style.backgroundColor, token: style.getPropertyValue('--hrenovium-rail').trim()};
    })()`);
    const dark = await waitFor(async () => {
      const layout = await measure();
      return layout?.body.width && layout;
    }, label + ' layout');
    if (label === 'settings') {
      await waitFor(() => read(`document.querySelector('settings-ui')?.shadowRoot
          ?.querySelector('#main')?.shadowRoot
          ?.querySelector('settings-privacy-page-index')?.shadowRoot
          ?.querySelector('settings-privacy-page')?.offsetHeight > 0`),
      'direct privacy link displays its settings card');
    }
    const sharedRailWidth = Number.parseFloat(dark.token);
    assert(dark.token.endsWith('px') && Math.abs(dark.rail.width - sharedRailWidth) < 3,
           label + ' uses the shared library rail width');
    assert(Math.abs(dark.rail.left - reference.left) < 18, label + ' aligns its left edge');
    assert(Math.abs(dark.rail.top - reference.top) < 3, label + ' aligns its top edge');
    assert(Math.abs(dark.body.left - dark.rail.right - reference.gap) < 3, label + ' uses the same gutter');
    assert(dark.body.width > 750, label + ' uses the available right column');
    assert(dark.toolbar.left >= dark.rail.left - 1 &&
           dark.toolbar.right <= dark.rail.right + 1, label + ' title and search are in the left rail');
    await capture(label + '-dark');

    await media('light');
    assert.notEqual((await measure()).canvas, dark.canvas, label + ' applies the light palette');
    await capture(label + '-light');
    await viewport(1140);
    await waitFor(async () => {
      const medium = await measure();
      return Math.abs(medium.rail.width - sharedRailWidth) < 3 &&
          medium.scrollWidth <= medium.viewport && medium.body.width > 700;
    }, label + ' uses the same desktop layout at 1140px');
    await viewport(760);
    await waitFor(async () => {
      const narrow = await measure();
      return narrow.scrollWidth <= narrow.viewport && narrow.body.width > 420;
    }, label + ' leaves room for content in a 760px window');
    await media('dark', 'active');
    assert.equal((await measure()).token, '', label + ' defers to the Windows high contrast palette');
    console.log('PASS matching layout, light/dark, narrow and high contrast:', label);
  }

  await viewport(1440);
  await media('dark');
  await page.send('Page.navigate', {url: 'chrome://settings/clearBrowserData'});
  const dialog = await waitFor(() => read(`(() => {
    const roots = [document];
    for (const root of roots) {
      const dialog = root.querySelector('cr-dialog')?.shadowRoot?.querySelector('dialog[open]');
      if (dialog) {
        const style = getComputedStyle(dialog);
        return {radius: style.borderTopLeftRadius, border: style.borderTopWidth};
      }
      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot) roots.push(element.shadowRoot);
      }
    }
    return null;
  })()`), 'clear browsing data dialog');
  assert.deepEqual(dialog, {radius: '16px', border: '1px'});
  await capture('clear-browsing-data-dialog-dark');
  console.log('PASS shared dialog card');
} finally {
  if (browser) void browser.send('Browser.close').catch(() => {});
  if (child.exitCode === null) {
    const timeout = setTimeout(() => child.kill(), 3500);
    await exited;
    clearTimeout(timeout);
  }
  page?.close();
  browser?.close();
  await rm(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 180});
}
