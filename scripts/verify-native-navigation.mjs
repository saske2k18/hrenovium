import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {startUiaHelper} from './native-browser-uia.mjs';

const executable = process.argv[2];
assert(executable, 'Usage: node verify-native-navigation.mjs PATH_TO_CHROME_EXE');
assert.equal(process.platform, 'win32', 'This test needs the Windows desktop');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-native-nav-'));
await mkdir(join(profile, 'Default'));
await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
  personal_browser: {
    top_bar_pinned: false,
    side_panel: {overlay: true},
    toolbar: {show_side_panel: true, show_pin_top_bar: true},
    shortcuts: {side_panel: 'Ctrl+Shift+U', split_view: 'Alt+Shift+N'},
  },
}));
const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><meta charset="utf-8"><title>Navigation fixture ' +
               path + '</title><style>html{background:#12a353}</style><p>Navigation fixture</p>' +
               '<input aria-label="Fixture editor" id="fixture-input">');
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const origin = 'http://127.0.0.1:' + server.address().port;
const proc = spawn(resolve(executable), [
  '--user-data-dir=' + profile,
  '--remote-debugging-port=0',
  '--window-position=12,12',
  '--window-size=1150,760',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-search-engine-choice-screen',
  '--disable-background-networking',
  '--force-renderer-accessibility',
  origin + '/left',
], {stdio: 'ignore'});
const exited = once(proc, 'exit');
const uia = startUiaHelper();
const connections = [];
const captureOption = process.argv.find(arg => arg.startsWith('--capture-dir='));
const captureDir = captureOption && resolve(captureOption.slice('--capture-dir='.length));
if (captureDir) await mkdir(captureDir, {recursive: true});
async function capture(name) {
  if (captureDir) await rpc('captureWindow', {path: join(captureDir, name + '.png')});
}

async function rpc(cmd, args = {}) {
  const result = await uia.send({cmd, pid: proc.pid, ...args});
  assert(result.ok, result.error || cmd);
  return result;
}

async function poll(operation, label, timeoutMs = 6000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const result = await operation();
    if (result) return result;
    await delay(110);
  }
  throw new Error(label);
}

async function nativeElements(query) {
  return (await rpc('find', {onlyVisible: true, ...query})).items;
}

const omnibox = {className: 'OmniboxViewViews'};
const keys = (...keyNames) => rpc('keys', {keys: keyNames});
const nativeButton = name => nativeElements({name, controlType: 'ControlType.Button'});
const center = bounds => ({
  x: Math.round((bounds.left + bounds.right) / 2),
  y: Math.round((bounds.top + bounds.bottom) / 2),
});
const click = bounds => rpc('clickPoint', center(bounds));
const move = bounds => rpc('moveMouse', center(bounds));
const navigate = (page, path) => page.send('Page.navigate', {url: origin + path});
const urlOf = page => evaluate(page, 'location.href');
const size = page => evaluate(page, '({width: innerWidth, height: innerHeight})');
const failures = [];

async function startViewportRecording(page) {
  await evaluate(page, `(() => {
    const capture = {running: true, frames: []};
    window.__nativeNavigationCapture = capture;
    function frame() {
      capture.frames.push({at: performance.now(), width: innerWidth, height: innerHeight});
      if (capture.running) requestAnimationFrame(frame);
    }
    frame();
  })()`);
}

async function stopViewportRecording(page) {
  return evaluate(page, `(() => {
    const capture = window.__nativeNavigationCapture;
    capture.running = false;
    return {reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
      frames: capture.frames};
  })()`);
}

function assertViewportMotion(recording, width, fromHeight, toHeight, label) {
  assert(recording.frames.every(frame => frame.width === width),
         label + ' changed the page width');
  const heights = recording.frames.filter((frame, i, frames) =>
    i === 0 || frame.height !== frames[i - 1].height);
  assert.equal(heights[0].height, fromHeight, label + ' started at the wrong height');
  assert.equal(heights.at(-1).height, toHeight, label + ' ended at the wrong height');
  const direction = Math.sign(toHeight - fromHeight);
  assert(direction, label + ' did not resize the page');
  assert(heights.slice(1).every((frame, i) =>
    direction * (frame.height - heights[i].height) > 0),
    label + ' changed direction while under steady input');
  if (!recording.reducedMotion) {
    assert(heights.length >= 5, label + ' jumped instead of producing intermediate heights');
    const movementMs = heights.at(-1).at - heights[1].at;
    // The paint trace drops the first and last sub-pixel changes and can be
    // delayed by presentation. The implementation uses a 500 ms interval.
    assert(movementMs >= 240 && movementMs <= 850,
           label + ' visible movement took ' + Math.round(movementMs) + ' ms');
    console.log(`  ${label}: ${heights.length - 2} intermediate heights, ${Math.round(movementMs)} ms of visible motion`);
  } else {
    console.log('  Reduced motion enabled, checked height endpoints for ' + label);
  }
}

async function check(label, fn) {
  try {
    await fn();
    console.log('PASS', label);
  } catch (error) {
    console.error('FAIL', label, '-', error.message);
    failures.push(label);
  }
}

async function connectTarget(target) {
  const connection = await connect(target.webSocketDebuggerUrl);
  connections.push(connection);
  return connection;
}

async function focusAddress() {
  await keys('CTRL', 'L');
  await poll(async () => {
    return (await rpc('focusedInfo')).item?.className === omnibox.className;
  }, 'Ctrl+L did not put keyboard focus in the native address field');
}

async function enterAddress(page, path) {
  const url = origin + path;
  await focusAddress();
  await rpc('typeText', {text: url});
  await keys('ENTER');
  await poll(async () => await urlOf(page) === url,
             'Entered address did not navigate the intended tab or pane');
}

async function focusContent(rect, fraction = 0.5) {
  const point = {x: Math.round(rect.left + rect.width * fraction),
    y: Math.round(rect.top + rect.height * 0.59)};
  await rpc('clickPoint', point);
  await rpc('moveMouse', point);
}

let browser;
try {
  await rpc('ping');
  const endpoint = await waitFor(async () => {
    const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
    const [port, path] = file.trim().split(/\r?\n/);
    return path && 'http://127.0.0.1:' + port;
  }, 'isolated DevTools port');
  const listTargets = async () => (await fetch(endpoint + '/json/list')).json();
  const version = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(version.webSocketDebuggerUrl);
  const leftTarget = await waitFor(async () =>
    (await listTargets()).find(t => t.url === origin + '/left'), 'left test page');
  const left = await connectTarget(leftTarget);
  const {windowId} = await browser.send('Browser.getWindowForTarget', {targetId: leftTarget.id});
  const client = async () => (await rpc('windowInfo')).client;
  const pageColor = 0x53a312;  // Win32 COLORREF stores the red component first.
  const covered = async () => {
    const rect = await client();
    return (await rpc('screenColor', {x: center(rect).x, y: rect.top + 57})).color !== pageColor;
  };
  await browser.send('Target.activateTarget', {targetId: leftTarget.id});
  await waitFor(async () => (await rpc('focusWindow')).foreground, 'foreground for isolated browser');
  await focusContent(await client());
  if (process.argv.includes('--diagnose')) {
    console.log('At-rest geometry:', await client(), await size(left),
        await nativeElements(omnibox), (await rpc('focusedInfo')).item, await covered());
  }

  await check('auto-hide at rest excludes the real Omnibox', async () => {
    await poll(async () => !(await covered()),
               'Address field remains visible after focus moves to content');
  });

  await check('pointer reveals animated top bar shrinking the page and restores it', async () => {
    const initial = await size(left);
    const rect = await client();
    const midpoint = center(rect).x;
    await startViewportRecording(left);
    // Physical points start at the client edge, not the outer resize border.
    for (const offset of [1, 3, 7, 11]) {
      await rpc('moveMouse', {x: midpoint, y: rect.top + offset});
      await delay(100);
      if (await covered()) break;
    }
    await poll(covered,
               'Top-edge hover did not reveal the native address field', 2000);
    await poll(async () => (await size(left)).height < initial.height,
               'Top-bar reveal did not shrink page height', 1500);
    await delay(650);
    const revealed = await size(left);
    assert(initial.height - revealed.height >= 40, 'Toolbar should reserve tab and address rows');
    assertViewportMotion(await stopViewportRecording(left), initial.width,
                         initial.height, revealed.height, 'Reveal');
    if (process.argv.includes('--diagnose')) {
      console.log('After top-edge geometry:', revealed, await nativeElements(omnibox));
    }
    await startViewportRecording(left);
    await move(rect);
    await poll(async () => !(await covered()), 'Top bar remains visible after mouse leaves', 2000);
    await poll(async () => (await size(left)).height === initial.height,
               'Page height did not restore after top bar hid', 1500);
    await evaluate(left, 'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    assertViewportMotion(await stopViewportRecording(left), initial.width,
                         revealed.height, initial.height, 'Hide');
  });

  await check('Ctrl+L from auto-hide routes address to the active tab', async () => {
    await focusContent(await client());
    await enterAddress(left, '/auto-hide-entry');
    if (captureDir) {
      await focusAddress();
      await delay(550);
      await capture('address-bar');
    }
  });

  let pinned = false;
  await check('pinned toolbar keeps address reachable and navigates', async () => {
    await focusAddress();
    await poll(covered, 'Toolbar did not move into the window after Ctrl+L');
    await delay(240);
    const [pin] = await nativeButton('Закрепить верхнюю панель');
    assert(pin, 'Pin button missing');
    await click(pin.rect);
    await poll(async () => (await nativeButton('Открепить верхнюю панель')).length,
               'Pin state did not change');
    pinned = true;
    await focusContent(await client());
    assert((await nativeElements(omnibox)).length, 'Pinned address field disappears');
    await enterAddress(left, '/pinned-entry');
  });

  await check('address navigation in a maximized window', async () => {
    await browser.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'maximized'}});
    await delay(300);
    await focusContent(await client());
    await enterAddress(left, '/maximized-entry');
  });

  await navigate(left, '/history-seed');
  await poll(async () => await urlOf(left) === origin + '/history-seed', 'Seed visit did not load');
  await delay(450);

  let hasPanel = false;
  await check('right panel opens without shrinking the page and Ctrl+L still navigates', async () => {
    assert(pinned, 'Pinned state was not established');
    const pageSize = await size(left);
    await focusContent(await client());
    const [sidePanel] = await nativeButton('Боковая панель');
    assert(sidePanel, 'Toolbar side panel button is missing');
    await click(sidePanel.rect);
    hasPanel = await poll(async () => (await nativeButton('История')).length > 0,
                          'Right panel History switcher was not exposed');
    assert.deepEqual(await size(left), pageSize);
    await enterAddress(left, '/panel-open-entry');
    assert((await nativeButton('История')).length, 'Right panel closed during navigation');
    assert.deepEqual(await size(left), pageSize);
  });

  await check('clicking History shows the recorded visit inside the right panel', async () => {
    assert(hasPanel, 'Right panel is unavailable');
    const [history] = await nativeButton('История');
    assert(history, 'Right panel History button is missing');
    await click(history.rect);
    const target = await poll(async () =>
      (await listTargets()).find(t => t.url.startsWith('chrome://history-side-panel.top-chrome/')),
      'History WebUI did not open');
    const historyPage = await connectTarget(target);
    try {
      await poll(() => evaluate(historyPage, String.raw`(() => {
        const nodes = [document];
        for (const node of nodes) {
          if ([...node.querySelectorAll('a')].some(a => a.href.endsWith('/history-seed'))) return true;
          for (const element of node.querySelectorAll('*')) {
            if (element.shadowRoot) nodes.push(element.shadowRoot);
          }
        }
        return false;
      })()`), 'The History WebUI did not render a link to the seeded visit');
      const panelWidth = (await client()).width;
      await poll(async () => {
        const matches = await nativeElements({nameContains: 'Navigation fixture /history-seed'});
        const {left} = await client();
        return matches.some(node => node.controlType === 'ControlType.Hyperlink' &&
            node.rect.left > left + panelWidth / 2);
      }, 'Seeded visit is not accessible as a link inside the visible right panel');
      await capture('right-history');
    } catch (error) {
      console.log('History WebUI:', await evaluate(historyPage,
        '({url: location.href, text: document.body?.innerText})'));
      throw error;
    }
  });
  if (hasPanel) {
    const [sidePanel] = await nativeButton('Боковая панель');
    if (sidePanel) await click(sidePanel.rect);
  }
  await navigate(left, '/before-split');
  await poll(async () => await urlOf(left) === origin + '/before-split', 'Left test page did not load');
  let rightTarget;
  await check('address navigation follows whichever split pane is active', async () => {
    const before = await size(left);
    const beforeTargets = new Set((await listTargets()).map(t => t.id));
    await focusContent(await client());
    const [tab] = await nativeElements({
      controlType: 'ControlType.TabItem', nameContains: 'Navigation fixture /before-split',
    });
    assert(tab, 'Left tab is not visible in the strip');
    await rpc('clickPoint', {...center(tab.rect), rightButton: true});
    try {
      const menuItem = await poll(async () =>
        (await nativeElements({controlType: 'ControlType.MenuItem'}))
            .find(el => /(?:new split view with current tab|раздел[её]нн.*экран|разделить.*вкладк|для параллельного просмотра)/i.test(el.name)),
        'Split command was not present in the tab context menu', 2000);
      await click(menuItem.rect);
    } catch (error) {
      console.log('Split menu:', (await nativeElements({controlType: 'ControlType.MenuItem'})).map(i => i.name));
      await keys('ESC');
      throw error;
    }
    rightTarget = await poll(async () => {
      const candidates = (await listTargets()).filter(t => t.type === 'page' && !beforeTargets.has(t.id));
      return (await size(left)).width < before.width * 0.7 && candidates[0];
    }, 'Split View did not create two visible panes');
    const right = await connectTarget(rightTarget);
    await navigate(right, '/right');
    await poll(async () => await urlOf(right) === origin + '/right', 'Right test page did not load');
    await focusContent(await client(), 0.75);
    await enterAddress(right, '/right-entered');
    assert.equal(await urlOf(left), origin + '/before-split');
    await focusContent(await client(), 0.25);
    await enterAddress(left, '/left-entered');
    assert.equal(await urlOf(right), origin + '/right-entered');
  });
  if (rightTarget) {
    await browser.send('Target.closeTarget', {targetId: rightTarget.id});
    await delay(400);
  }

  await check('F11 leaves native address hidden and restores it on exit', async () => {
    await focusContent(await client());
    await browser.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'fullscreen'}});
    try {
      await poll(async () =>
        (await browser.send('Browser.getWindowBounds', {windowId})).bounds.windowState === 'fullscreen',
        'Windows did not enter F11 fullscreen');
      await poll(async () => !(await covered()),
                 'Address field is visibly covering the page in F11 fullscreen');
      await keys('CTRL', 'L');
      await delay(400);
      assert(!(await covered()), 'Omnibox unexpectedly appears during F11');
    } finally {
      await browser.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'normal'}});
    }
    await delay(350);
    await enterAddress(left, '/fullscreen-exit');
  });

} finally {
  if (browser) void browser.send('Browser.close').catch(() => {});
  if (proc.exitCode === null) {
    await Promise.race([exited, delay(3500, undefined, {ref: false})]);
    if (proc.exitCode === null) {
      proc.kill();
      await exited;
    }
  }
  browser?.close();
  for (const connection of connections) connection.close();
  await uia.close();
  await new Promise(resolveClose => server.close(resolveClose));
  await rm(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 180});
}

assert.equal(failures.length, 0, 'Failed cases: ' + failures.join(', '));
