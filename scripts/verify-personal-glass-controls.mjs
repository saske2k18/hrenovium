import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const [exe, captureDirectory] = process.argv.slice(2);
assert(exe, 'Usage: node verify-personal-glass-controls.mjs CHROME_EXE [CAPTURE_DIR]');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-glass-controls-'));
const child = spawn(resolve(exe), [
  '--headless=new', '--no-first-run', '--disable-background-networking',
  '--remote-debugging-port=0', '--user-data-dir=' + profile,
  'about:blank',
], {stdio: 'ignore', windowsHide: true});
const exited = once(child, 'exit');
let page;
let browser;

try {
  const endpoint = await waitFor(async () => {
    const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
    return 'http://127.0.0.1:' + portFile.trim().split(/\r?\n/)[0];
  }, 'isolated DevTools port');
  const version = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(version.webSocketDebuggerUrl);
  const {targetId} = await browser.send('Target.createTarget', {
    url: 'chrome://personal-settings/',
  });
  const target = await waitFor(async () => {
    const pages = await (await fetch(endpoint + '/json/list')).json();
    return pages.find(item => item.id === targetId && item.webSocketDebuggerUrl);
  }, 'personal settings');
  page = await connect(target.webSocketDebuggerUrl);
  const read = expression => evaluate(page, expression);
  const media = (transparency = 'no-preference', forced = 'none') =>
    page.send('Emulation.setEmulatedMedia', {features: [
      {name: 'prefers-color-scheme', value: 'dark'},
      {name: 'prefers-reduced-transparency', value: transparency},
      {name: 'forced-colors', value: forced},
    ]});
  const viewport = (width, height) => page.send('Emulation.setDeviceMetricsOverride',
      {width, height, deviceScaleFactor: 1, mobile: false});
  const ready = () => waitFor(() => read(
      'document.querySelector(".theme-swatch[aria-selected=true]") && ' +
      'Boolean(document.querySelector("#pref-tab-normal-width").value)'),
  'saved settings loaded');
  await media();
  await viewport(1140, 900);
  await ready();
  const pairs = [
    ['pref-discard-minutes', 25, 31],
    ['pref-tab-normal-width', 248, 244],
    ['pref-tab-min-width', 108, 112],
  ];

  for (const [id, rangeValue, typedValue] of pairs) {
    assert.deepEqual(await read(`(() => {
      const number = document.getElementById(${JSON.stringify(id)});
      const slider = document.getElementById(number.id + '-slider');
      const initial = slider.value === number.value &&
          slider.min === number.min && slider.max === number.max &&
          (slider.step || '1') === (number.step || '1');
      slider.value = ${rangeValue};
      slider.dispatchEvent(new Event('input'));
      const rangeSynced = number.valueAsNumber === ${rangeValue};
      number.value = ${typedValue};
      number.dispatchEvent(new Event('input'));
      return [initial, rangeSynced, slider.valueAsNumber === ${typedValue}];
    })()`), [true, true, true], id);
  }
  await read('document.querySelector("#save-btn").click()');
  await waitFor(() => read('document.querySelector("#save-status").textContent.includes("сохранены")'), 'controls saved');

  await read(`(() => {
    const range = document.querySelector('#pref-wallpaper-dim');
    range.value = '46';
    range.dispatchEvent(new Event('input'));
    range.dispatchEvent(new Event('change'));
  })()`);
  assert.equal(await read('document.querySelector("[data-range-value=pref-wallpaper-dim]").value'), '46%');
  await waitFor(async () => {
    const raw = await readFile(join(profile, 'Default', 'Preferences'), 'utf8');
    return JSON.parse(raw).personal_browser?.wallpaper?.dim === 46;
  }, 'wallpaper settings written to profile');
  const originalDocument = await read('performance.timeOrigin');
  await page.send('Page.reload');
  await waitFor(() => read(`performance.timeOrigin !== ${originalDocument}`), 'settings reloaded');
  await ready();
  for (const [id, , saved] of pairs) {
    assert.equal(await read(`document.getElementById("${id}-slider").valueAsNumber`), saved, id);
  }
  await waitFor(() => read('document.querySelector("[data-range-value=pref-wallpaper-dim]").value === "46%"'),
                'wallpaper slider value restored');

  async function checkLayout(width) {
    await viewport(width, 900);
    const layout = await read(`(() => {
      const panel = document.querySelector('.wallpaper-controls');
      const edge = panel.getBoundingClientRect();
      const controls = panel.querySelectorAll('label, input[type=range], button, .file-picker-name');
      const contained = [...controls].every(item => {
        const rect = item.getBoundingClientRect();
        return rect.left >= edge.left && rect.right <= edge.right;
      });
      const picker = panel.querySelector('.file-picker-btn').getBoundingClientRect();
      const file = panel.querySelector('.file-picker-name').getBoundingClientRect();
      const center = rect => (rect.top + rect.bottom) / 2;
      const aligned = file.top >= picker.bottom || Math.abs(center(file) - center(picker)) <= 1;
      const noOverflow = document.documentElement.scrollWidth <= innerWidth;
      const overflow = noOverflow ? [] : [...document.querySelectorAll('body *')]
          .filter(item => item.getBoundingClientRect().right > innerWidth)
          .slice(0, 10).map(item => item.id || item.className || item.localName);
      return {contained, aligned, noOverflow, overflow};
    })()`);
    assert.deepEqual(layout, {contained: true, aligned: true, noOverflow: true, overflow: []},
                     'wallpaper layout at ' + width);
  }
  await checkLayout(1140);
  await checkLayout(390);
  // Flat controls must retain a visible fill, hit area and selection feedback.
  await viewport(1140, 900);
  for (const [selector,width,height] of [['#save-btn',90,30], ['#pref-memory-saver',32,18], ['#btn-back',16,16]]) {
    const state=()=>read(`(()=>{const e=document.querySelector("${selector}");
      const {backgroundColor,backgroundImage,borderRadius}=getComputedStyle(e);
      return {backgroundColor,backgroundImage,radius:parseFloat(borderRadius),
              width:e.offsetWidth,height:e.offsetHeight,checked:e.checked,disabled:e.disabled};
    })()`);
    const before=await state();
    assert(!before.disabled && before.width>=width && before.height>=height,selector+' bounds');
    assert.equal(before.backgroundImage,'none',selector+' flat surface');
    assert(before.backgroundColor!=='rgba(0, 0, 0, 0)' && before.radius>=4,selector+' visible rounded fill');
    if(selector!=='#save-btn'){
      const toggle=()=>read(`document.querySelector("${selector}").click()`);
      await toggle();
      await waitFor(async()=>{const changed=await state();return changed.checked!==before.checked &&
          changed.backgroundColor!==before.backgroundColor;},selector+' feedback');
      await toggle();
      await waitFor(async()=>(await state()).checked===before.checked,selector+' restored');
    }
  }
  await media('reduce');
  assert.equal(await read('getComputedStyle(document.querySelector(".settings-nav")).backdropFilter'), 'none');
  await media('no-preference', 'active');
  assert.notEqual(await read('getComputedStyle(document.querySelector("#pref-memory-saver")).appearance'), 'none');

  if (captureDirectory) {
    await mkdir(captureDirectory, {recursive: true});
    await media();
    await viewport(1140, 900);
    await read('document.querySelector("[data-theme=midnight]").click()');
    await waitFor(() => read('document.querySelector("[data-theme=midnight]").ariaSelected === "true"'), 'Midnight theme selected');
    for (const [selector, name] of [
      ['#tabs-title', 'personal-tabs-memory.png'],
      ['.wallpaper-controls', 'personal-wallpaper-controls.png'],
    ]) {
      await read(`document.querySelector("${selector}").scrollIntoView({block:"start"})`);
      const screenshot = await page.send('Page.captureScreenshot');
      await writeFile(join(captureDirectory, name), Buffer.from(screenshot.data, 'base64'));
    }
  }
  console.log('PASS slider synchronization, save/reload, wallpaper layout at 1140 and 390 px, accessibility');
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
