import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const exe = resolve(process.argv[2]);
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-wallpapers-'));
const proc = spawn(exe, [
  '--headless=new', '--user-data-dir=' + profile, '--remote-debugging-port=0',
  '--no-first-run', '--no-default-browser-check', '--window-size=1600,1000',
  'chrome://newtab/',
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
  await waitFor(() => evaluate(page, '!!document.querySelector("#wallpaper-backdrop")'), 'new tab');
  const inspectWallpapers = async () => {
    const root = document.documentElement;
    const backdrop = document.querySelector('#wallpaper-backdrop');
    const sheets = [...document.styleSheets];
    const themeSheet = sheets.find(sheet => sheet.href?.endsWith('/personal_theme_art.css'));
    const themes = Array.from(themeSheet.cssRules).flatMap(rule =>
      rule.selectorText?.match(/\[data-theme="([a-z]+)"\]/)?.[1] ?? []).filter(theme =>
        theme !== 'wallpaper');
    const result = [];
    for (const theme of themes) {
      root.dataset.personalTheme = theme;
      const background = getComputedStyle(backdrop).backgroundImage;
      const match = background.match(/url\("([^"]+)"\)/);
      if (!match) throw new Error('Missing wallpaper for ' + theme);
      const image = new Image();
      image.src = match[1];
      await image.decode();
      result.push([theme, new URL(image.src).pathname, image.width, image.height]);
    }
    return result;
  };
  const walls = await evaluate(page, '(' + inspectWallpapers.toString() + ')()');
  assert.equal(walls.length, 24);
  assert.equal(new Set(walls.map(([, path]) => path)).size, 24);
  for (const [theme, path, width, height] of walls) {
    assert.equal(path, '/wallpaper-' + theme + '.webp');
    assert.deepEqual([width, height], [6144, 3456]);
  }

  await page.send('Page.navigate', {url: 'chrome://personal-settings/'});
  await waitFor(() => evaluate(page, 'document.querySelectorAll(".theme-swatch-preview").length === 25'),
    'theme gallery');
  const inspectPreviews = async () => {
    const previews = Array.from(document.querySelectorAll('.theme-swatch:not([data-theme=wallpaper]) .theme-swatch-preview'));
    return Promise.all(previews.map(async element => {
      const match = getComputedStyle(element).backgroundImage.match(/url\("([^"]+)"\)/);
      const image = new Image();
      image.src = match[1];
      await image.decode();
      return [image.width, image.height];
    }));
  };
  const previews = await evaluate(page, '(' + inspectPreviews.toString() + ')()');
  assert.equal(previews.length, 24);
  assert(previews.every(([width, height]) => width <= 360 && height <= 203));
  await evaluate(page, 'document.querySelector(".theme-swatch[data-theme=neuro]").click()');
  await waitFor(() => evaluate(page,
    'document.querySelector("#save-status")?.textContent.includes("сохранены")'),
    'science theme saved');
  await page.send('Page.navigate', {url: 'chrome://newtab/'});
  await waitFor(() => evaluate(page, '!!document.querySelector("#wallpaper-backdrop") && ' +
    'getComputedStyle(document.querySelector("#wallpaper-backdrop")).backgroundImage.includes("wallpaper-neuro.webp")'),
    'selected science wallpaper on new tab');
  if (process.argv[3]) {
    await evaluate(page, 'document.querySelector("#welcome[open] #welcome-skip-btn")?.click()');
    await evaluate(page, '(async () => { const image = new Image(); image.src = "wallpaper-neuro.webp"; await image.decode(); })()');
    const screenshot = await page.send('Page.captureScreenshot', {format: 'png'});
    await writeFile(process.argv[3], Buffer.from(screenshot.data, 'base64'));
  }
  console.log('PASS 24 distinct 6144×3456 wallpapers, compact previews and selection saved');
} finally {
  if (browser) await browser.send('Browser.close').catch(() => {});
  if (proc.exitCode === null) {
    await Promise.race([exited, delay(4000, false, {ref: false})]);
    if (proc.exitCode === null) {
      proc.kill();
      await exited;
    }
  }
  page?.close();
  browser?.close();
  await rm(profile, {recursive: true, force: true, maxRetries: 6});
}
