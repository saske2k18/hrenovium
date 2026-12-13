import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile, startUiaHelper} from './native-browser-uia.mjs';

const executable = process.argv[2];
assert(executable, 'Usage: node verify-native-navigation.mjs PATH_TO_CHROME_EXE');
assert.equal(process.platform, 'win32', 'This test needs the Windows desktop');
const quoteOnly = process.argv.includes('--quote-menu');
const previewOnly = process.argv.includes('--link-preview');
const splitOnly = process.argv.includes('--split-only');
const carouselOnly = process.argv.includes('--carousel-only');
const savedLayoutCapacity = process.argv.includes('--saved-layout-capacity');
const savedLayout = savedLayoutCapacity || process.argv.includes('--saved-layout');
const savedLayoutTitle = 'Проверка четырёх областей';
const oldestLayoutTitle = 'Самая ранняя раскладка';
const toolbarChecks = process.argv.includes('--toolbar-checks');
const edgeFlag = process.argv.find(arg => arg.startsWith('--edge-delay='));
const edgeDelay = edgeFlag ? Number(edgeFlag.slice('--edge-delay='.length)) : 320;
assert([0, 180, 320, 650].includes(edgeDelay), 'Unexpected reveal delay');
const edgeOnly = Boolean(edgeFlag) || process.argv.includes('--edge-only');
const captionChecks = process.argv.includes('--window-buttons');
const siteNavigation = process.argv.includes('--site-navigation');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-native-nav-'));
await mkdir(join(profile, 'Default'));
await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
  ...(siteNavigation ? {bookmark_bar: {visibility_state: 1, show_on_all_tabs: false}} : {}),
  personal_browser: {
    ...(siteNavigation ? {colors: {theme: 'emerald'}} : {}),
    top_bar_pinned: splitOnly || siteNavigation,
    ...(edgeFlag ? {top_bar_dwell_ms: edgeDelay} : {}),
    ...(savedLayoutCapacity ? {saved_split_layouts: Array.from({length: 24}, (_, index) => ({
      title: index === 0 ? oldestLayoutTitle
        : index === 23 ? savedLayoutTitle : 'Старая раскладка ' + index,
      urls: ['https://example.test/one', 'https://example.test/two'],
      active: 0,
    }))} : {}),
    side_panel: {overlay: true},
    toolbar: {show_side_panel: true, show_pin_top_bar: true, show_split_tabs: true},
    shortcuts: {side_panel: 'Ctrl+Shift+U', split_view: 'Alt+Shift+N'},
  },
}));
const bookmarkTitle = 'Контрольная закладка HrenOvium';
let manifest, withdrawnManifest, withdrawn = false, manifestCount = 0;
const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (toolbarChecks && path === '/update-manifest') {
    response.setHeader('Content-Type', 'application/json');
    ++manifestCount;
    response.end(JSON.stringify(withdrawn ? withdrawnManifest : manifest));
    return;
  }
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><meta charset="utf-8"><title>Navigation fixture ' +
               path + '</title><style>html{background:#12a353}</style><p>Navigation fixture</p>' +
               '<input aria-label="Fixture editor" id="fixture-input">');
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const origin = 'http://127.0.0.1:' + server.address().port;
const updateArgs = [];
if (toolbarChecks) {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const tag = '158.0.8127.88-1.1';
  const revision = 999;
  const file = 'fixture.exe';
  const url = origin + '/' + file;
  const sha256 = createHash('sha256').update('not an installer').digest('hex');
  const signature = sign(null, Buffer.from(
      ['hrenovium', tag, revision, file, sha256, url].join('\n')), privateKey);
  manifest = {
    product: 'hrenovium', tag, build_revision: revision, verified: true,
    launch_test_passed: true, installed: false,
    artifacts: {installer_exe: {file, sha256, url}},
    signature_ed25519: signature.toString('hex'),
  };
  const olderRevision = 14;
  withdrawnManifest = {...manifest, build_revision:olderRevision,
    signature_ed25519:sign(null, Buffer.from(
      ['hrenovium', tag, olderRevision, file, sha256, url].join('\n')), privateKey).toString('hex')};
  const key = publicKey.export({format: 'der', type: 'spki'}).subarray(-32);
  updateArgs.push('--personal-update-dry-run',
      '--personal-update-feed=' + origin + '/update-manifest',
      '--personal-update-test-pubkey=' + key.toString('hex'));
}
if (process.argv.includes('--liquid-glass')) {
  await writeFile(join(profile, 'Local State'), JSON.stringify({hrenovium:{glass_mode:1,glass_blur:25}}));
}
const proc = spawn(resolve(executable), [
  '--user-data-dir=' + profile,
  '--remote-debugging-port=0',
  '--window-position=12,12',
  '--window-size=1150,760',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-search-engine-choice-screen',
  '--lang=ru',
  '--disable-background-networking',
  '--force-renderer-accessibility',
  ...updateArgs,
  ...(process.argv.includes('--diagnose') ? ['--enable-logging=stderr'] : []),
  origin + '/left',
], {stdio: process.argv.includes('--diagnose') ? ['ignore', 'ignore', 'inherit'] : 'ignore'});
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
    // Measure visible frames, excluding pointer dwell and sub-pixel endpoints.
    // PersonalTopBarAnimator uses 215 ms in 1.15 and 500 ms in older builds.
    const [minMs,maxMs] = process.argv.includes('--legacy-motion') ?
        [240,850] : [120,345];
    assert(movementMs >= minMs && movementMs <= maxMs,
           label + ' visible movement took ' + Math.round(movementMs) + ' ms');
    console.log(`  ${label}: ${heights.length - 2} intermediate heights, ${Math.round(movementMs)} ms of visible motion`);
  } else {
    console.log('  Reduced motion enabled, checked height endpoints for ' + label);
  }
}

async function check(label, fn) {
  if (edgeOnly && !/^(auto-hide|pointer|Ctrl\+L)/.test(label)) return;
  if (captionChecks !== label.startsWith('caption:')) return;
  if (previewOnly !== label.startsWith('preview:')) return;
  if (quoteOnly !== label.startsWith('quote:')) return;
  if (splitOnly && !label.startsWith('split:')) return;
  if (siteNavigation !== label.startsWith('site:')) return;
  if (carouselOnly && !label.startsWith('carousel:')) return;
  if (toolbarChecks !== label.startsWith('toolbar:')) return;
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
  if (process.argv.includes('--diagnose')) {
    console.log('Focus after Ctrl+L:', (await rpc('focusedInfo')).item);
  }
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
  // Read the browser's own modifier before choosing the expected UIA contract.
  // Never silently fall back to the old button if a modern TabItem disappears.
  async function modernShell() {
    const {targetId} = await browser.send('Target.createTarget',
        {url: 'chrome://version/', background: true});
    try {
      const target = await waitFor(async () => (await listTargets()).find(t => t.id === targetId),
                                   'isolated version page');
      const info = await connectTarget(target);
      // r10 had an empty modifier. Wait for the element, not a nonempty string.
      const {modifier} = await waitFor(() => evaluate(info,
          'document.querySelector("#version #copy-content") && ' +
          '({modifier:document.querySelector("#version #copy-content > span:nth-of-type(3)")?.textContent || ""})'),
      'browser version modifier');
      return /HrenOvium (Stable|Preview) 1\.\d+\b/.test(modifier);
    } finally {
      await browser.send('Target.closeTarget', {targetId});
    }
  }
  const client = async () => (await rpc('windowInfo')).client;
  const pageColor = 0x53a312;  // Win32 COLORREF stores the red component first.
  const covered = async () => {
    const rect = await client();
    return (await rpc('screenColor', {x: center(rect).x, y: rect.top + 57})).color !== pageColor;
  };
  await browser.send('Target.activateTarget', {targetId: leftTarget.id});
  if (previewOnly || quoteOnly || siteNavigation || captionChecks) {
    await left.send('Page.bringToFront');
    await waitFor(async () => (await rpc('focusWindow', {focusFixture: true})).foreground,
      'foreground for isolated browser');
  } else if (!toolbarChecks && !siteNavigation) {
    await waitFor(async () => (await rpc('focusWindow',{focusFixture:true})).foreground, 'foreground for isolated browser');
    await focusContent(await client());
    if (process.argv.includes('--diagnose')) {
      console.log('At-rest geometry:', await client(), await size(left),
          await nativeElements(omnibox), (await rpc('focusedInfo')).item, await covered());
    }
  }

  async function webContextMenu(element, name) {
    await rpc('clickPoint', {...center(element.rect), rightButton: true});
    try {
      if (quoteOnly) {
        // Two selection actions in 1.15 share the component's native submenu.
        const row = await poll(async () => (await nativeElements({
          controlType:'ControlType.MenuItem', includeOwnedWindows:true,
        })).find(el=>el.name===name || el.name==='HrenOvium · Сайты и видео'),
        'Selection tools');
        if(row.name!==name){
          await rpc('moveMouse', center(row.rect));
          await poll(async () => (await nativeElements({
            controlType:'ControlType.MenuItem',includeOwnedWindows:true,
          })).some(el=>el.name==='Добавить цитату в Блокнот'),'Notebook command');
        }
      }
      await poll(async () => (await rpc('activate', {name, controlType: 'ControlType.MenuItem',
        includeOwnedWindows: true})).activated, 'Missing native command: ' + name);
    } catch (error) {
      console.error('Test menu items', (await nativeElements({
        controlType: 'ControlType.MenuItem', includeOwnedWindows: true,
      })).map(el=>el.name));
      throw error;
    }
  }

  await check('caption: minimize, maximize, restore and close the isolated window', async () => {
    const state=async()=> (await browser.send('Browser.getWindowBounds',{windowId})).bounds.windowState;
    const caption = async pattern => {
      const rect=await client();
      const match = await poll(async()=>{
        const buttons=(await nativeElements({controlType:'ControlType.Button'})).filter(b=>
          b.rect.right>rect.right-230 && b.rect.top>=rect.top-10 &&
          b.rect.top<rect.top+55 && b.rect.width>0 && b.rect.height>0);
        const matches=buttons.filter(b=>pattern.test(b.name));
        return matches.length===1 && matches;
      },'Visible caption button '+pattern,2500);
      await click(match[0].rect);
    };
    await delay(500);
    await caption(/^(Свернуть|Minimize)$/i);
    await poll(async()=>await state()==='minimized','Window did not minimize');
    await browser.send('Browser.setWindowBounds',{windowId,bounds:{windowState:'normal'}});
    await poll(async()=> (await rpc('focusWindow')).foreground,'Window did not restore');
    await delay(400);
    await caption(/^(Развернуть|Maximize)$/i);
    await poll(async()=>await state()==='maximized','Window did not maximize');
    await delay(500);
    const rect=await client();
    await focusContent(rect);
    await poll(async()=>!(await covered()),'Toolbar did not settle after maximizing');
    await delay(450);
    await rpc('moveMouse',{x:center(rect).x,y:rect.top+1});
    await delay(750);
    await caption(/^(Восстановить|Вернуть.*|Restore.*)$/i);
    await poll(async()=>await state()==='normal','Window did not return to normal');
    await delay(450);
    await caption(/^(Закрыть|Закрыть окно|Close|Close window)$/i);
    await poll(()=>proc.exitCode!==null,'Isolated browser did not exit',12000);
  });

  await check('preview: open beside the source, dismiss, reuse, and keep the live page', async () => {
    await evaluate(left, `document.body.style.padding = "18vh 5vw"; document.body.innerHTML =
      '<a href="/preview-a">Preview fixture A</a><p><a href="/preview-b">Preview fixture B</a></p>';
      document.documentElement.dataset.original = 'retained'`);
    const fullWidth = (await size(left)).width;
    const {bounds: initialBounds} = await browser.send('Browser.getWindowBounds', {windowId});
    const sourceWidthIntact = async () => Math.abs((await size(left)).width - fullWidth) <= 2;
    const findVisible = async (controlType, name) =>
      (await nativeElements({controlType: 'ControlType.' + controlType, name}))[0];
    const openFromMenu = async suffix => {
      await evaluate(left, `document.querySelector('a[href="/preview-${suffix.toLowerCase()}"]').focus()`);
      const link = await poll(() => findVisible('Hyperlink', 'Preview fixture ' + suffix),
        'Fixture link missing');
      await webContextMenu(link, 'Предпросмотр ссылки рядом');
      return poll(async () => (await listTargets()).find(target =>
        target.type === 'page' && target.url === origin + '/preview-' + suffix.toLowerCase()),
      'Target page did not open');
    };
    const keepButton = () => findVisible('Button', 'Оставить в разделённом виде');
    const first = await openFromMenu('A');
    await poll(async () => {
      const keep = await keepButton();
      const rect = await client();
      return keep && keep.rect.left > rect.left + rect.width * 0.5 &&
        keep.rect.right <= rect.right && keep.rect.top < rect.top + rect.height * 0.4 &&
        await sourceWidthIntact();
    }, 'Expected a floating sheet with a top header over the full-width source');
    await poll(async () => {
      const {rect} = await keepButton();
      const point = center(rect);
      const {color} = await rpc('screenColor', point);
      const source = await client();
      const backdrop = await rpc('screenColor', {x: source.left + 20, y: point.y});
      return backdrop.color === pageColor && color !== pageColor && color !== 0xffffffff;
    }, 'The Keep button must paint above the source document');
    const updated = await openFromMenu('B');
    assert.equal(updated.id, first.id, 'Opening a second link should reuse the preview');
    const preview = await connectTarget(updated);
    await poll(() => evaluate(preview, 'document.hasFocus()'), 'Preview did not receive focus');
    await keys('ESC');
    await poll(async () => !(await listTargets()).some(target => target.id === first.id),
      'Esc did not close the temporary pane');
    await poll(async () => (await size(left)).width === fullWidth &&
        await evaluate(left, 'document.hasFocus()'), 'Source size and focus did not return');
    assert.equal(await evaluate(left, 'document.documentElement.dataset.original'), 'retained');
    assert.equal(await evaluate(left, 'document.activeElement?.textContent'), 'Preview fixture B');
    const second = await openFromMenu('A');
    const saved = await connectTarget(second);
    await waitFor(() => evaluate(saved, 'document.readyState === "complete"'), 'loaded preview');
    await evaluate(saved, "document.documentElement.dataset.keepState = 'retained'");
    await poll(keepButton, 'Keep action missing on second preview');
    await browser.send('Browser.setWindowBounds', {windowId, bounds: {width: 620}});
    await poll(async () => {
      const keep = await keepButton();
      const [sourceSize, sheetSize, rect] = await Promise.all([size(left), size(saved), client()]);
      return sourceSize.width < 720 && sheetSize.width >= sourceSize.width * 0.88 &&
        sheetSize.width <= sourceSize.width && keep && keep.rect.left >= rect.left &&
        keep.rect.right <= rect.right && keep.rect.top < rect.top + rect.height * 0.4;
    }, 'Compact preview must fit within the window and keep its controls visible');
    await browser.send('Browser.setWindowBounds', {windowId, bounds: {width: initialBounds.width}});
    await poll(sourceWidthIntact, 'Source viewport after resizing back to desktop');
    await click((await poll(keepButton, 'Keep button after resizing')).rect);
    await poll(async () => !await keepButton(), 'Temporary action still visible after keeping');
    await focusContent(await client(), 0.75);
    await keys('ESC');
    await delay(250);
    assert((await listTargets()).some(target => target.id === second.id));
    assert((await size(left)).width < fullWidth * 0.75, 'Kept split closed after Escape');
    assert.equal(await evaluate(saved, 'document.documentElement.dataset.keepState'), 'retained');
    const probes = [[left, 'Source document action'], [saved, 'Kept document action']];
    const controls = [];
    for (const [page, label] of probes) {
      assert.equal(await evaluate(page, 'document.visibilityState'), 'visible');
      await evaluate(page, `(() => {
        const button = document.createElement('button');
        button.textContent = ${JSON.stringify(label)};
        button.style.cssText = 'position:fixed;left:20%;top:45%;padding:14px';
        button.onclick = () => document.body.dataset.probe = 'clicked';
        document.body.append(button);
      })()`);
      const control = await poll(() => findVisible('Button', label), label);
      controls.push(control.rect);
      await click(control.rect);
      await poll(() => evaluate(page, `document.body.dataset.probe === 'clicked' && document.hasFocus()`),
        'A physical click did not reach ' + label);
    }
    assert(controls[0].right < controls[1].left, 'Kept documents must be visible side by side');
    await capture('kept-link-preview');
  });

  await check('quote: save a selected passage through the native context menu', async () => {
    const phrase = 'Native quotation fixture';
    await poll(async () => (await listTargets()).some(t=>t.type==='service_worker' &&
      t.url.endsWith('/worker.js')), 'Bundled sites worker has not started');
    await delay(450);
    await evaluate(left, `document.body.style.padding = '18vh 5vw';
      document.body.innerHTML = '<p id="quote-source">Native quotation fixture</p>';
      const text = document.getElementById('quote-source').firstChild;
      getSelection().setBaseAndExtent(text, 0, text, text.length)`);
    const words = await poll(async () => (await nativeElements({
      controlType: 'ControlType.Text', name: phrase,
    }))[0], 'Selected passage missing');
    assert.equal(await evaluate(left, 'getSelection().toString()'), phrase);
    await webContextMenu(words, 'Сохранить фрагмент в закладки');
    const target = await poll(async () => (await listTargets()).find(candidate =>
      new URL(candidate.url).pathname === '/research.html'), 'Editor tab did not open');
    const editor = await connectTarget(target);
    await poll(async () => await evaluate(editor, "document.getElementById('quote')?.textContent") === phrase,
      'Selected text did not reach the editor');
    await evaluate(editor, "document.getElementById('label').value = 'Native menu citation'");
    const button = await poll(async () => (await nativeButton('Сохранить закладку'))[0],
      'Save button missing');
    assert((await rpc('activate', {name: button.name, controlType: button.controlType})).activated);
    const result = await poll(() => evaluate(editor, `chrome.bookmarks.search({query:'Native menu citation'})
        .then(nodes => nodes.find(item => item.url?.includes(':~:text=')))`), 'No bookmark created');
    assert(result.title.includes(phrase));
    assert.equal(new URL(result.url).pathname, '/left');
    await capture('saved-native-quotation');
  });
  await check('site: native toolbar follows the active website and bookmark clicks reuse only the start page', async () => {
    const sampleFrame = async filename => {
      const rect = await client();
      return (await rpc('windowPixel', {
        x: Math.round(rect.left + rect.width * 0.62), y: rect.top + 17,
        path: captureDir && join(captureDir, filename),
      })).color;
    };
    const matches = (actual, expected) => [0, 8, 16].every(shift =>
        Math.abs(((actual >> shift) & 255) - ((expected >> shift) & 255)) <= 16);
    const checkColor = async (expected, filename, message) => {
      let actual;
      await poll(async () => {
        actual = await sampleFrame(filename);
        return matches(actual, expected);
      }, message);
      const rgb = [0, 8, 16].map(shift => ((actual >> shift) & 255).toString(16).padStart(2, '0')).join('');
      console.log(filename, 'frame #' + rgb);
    };
    await checkColor(pageColor, 'native-site-background-color.png',
                     'The native frame did not use the website header color');
    await evaluate(left, `const meta = document.createElement('meta');
        meta.name = 'theme-color'; meta.content = '#862bad'; document.head.append(meta)`);
    await checkColor(0xad2b86, 'native-site-color.png',
                     'The native frame did not update to the declared theme-color');
    await left.send('Page.navigate', {url: 'chrome://bookmarks/'});
    await waitFor(() => evaluate(left, "typeof chrome.bookmarks?.create === 'function'"),
                  'bookmark manager APIs');
    const destination = origin + '/bookmark';
    await evaluate(left, `chrome.bookmarks.create({parentId: '1',
      title: ${JSON.stringify(bookmarkTitle)}, url: ${JSON.stringify(destination)}})`);
    const pages = async () => (await listTargets()).filter(t => t.type === 'page');
    const count = (await pages()).length;
    const clickBookmark = async () => {
      const item = await poll(async () => (await nativeElements({name: bookmarkTitle}))[0],
                              'Bookmark button is missing');
      await click(item.rect);
    };
    await left.send('Page.navigate', {url: 'chrome://newtab/'});
    await poll(async () => /^chrome:\/\/(newtab|new-tab-page(-third-party)?)\//.test(await urlOf(left)), 'New tab page');
    await clickBookmark();
    await poll(async () => await urlOf(left) === destination, 'New tab was not reused');
    assert.equal((await pages()).length, count);
    await navigate(left, '/original');
    await poll(async () => await urlOf(left) === origin + '/original', 'Original page');
    await clickBookmark();
    await poll(async () => (await pages()).some(t => t.url === destination && t.id !== leftTarget.id),
               'Bookmark did not open in another tab');
    assert.equal(await urlOf(left), origin + '/original');
    assert.equal((await pages()).length, count + 1);
    console.log('Start page reused its tab. Opening a bookmark from a website preserved the source URL in its own tab.');
  });

  await check('toolbar: bookmarks are visible on normal websites', async () => {
    await left.send('Page.navigate', {url: 'chrome://bookmarks/'});
    await waitFor(() => evaluate(left, "typeof chrome.bookmarks?.create === 'function'"),
                  'bookmark manager APIs');
    const created = await evaluate(left, `chrome.bookmarks.create({
      parentId: '1', title: ${JSON.stringify(bookmarkTitle)},
      url: 'https://example.test/bookmark',
    })`);
    assert(created.id);
    await navigate(left, '/left');
    await poll(async () => await urlOf(left) === origin + '/left', 'Initial website did not load');
    const bookmark = () => nativeElements({name: bookmarkTitle});
    await poll(async () => (await bookmark()).length,
               'The bookmark is missing on the initial website');
    await navigate(left, '/bookmarks-second-page');
    await poll(async () => await urlOf(left) === origin + '/bookmarks-second-page' &&
        (await bookmark()).length, 'The bookmark bar disappeared on another website');
  });

  await check('toolbar: the update dialog keeps the address bar in place', async () => {
    const modern = await modernShell();
    await left.send('Page.bringToFront');
    await waitFor(async () => (await rpc('focusWindow', {focusFixture: true})).foreground,
                  'foreground for isolated browser');
    await browser.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'maximized'}});
    await poll(async () =>
      (await browser.send('Browser.getWindowBounds', {windowId})).bounds.windowState === 'maximized',
      'Windows did not maximize the update test window');
    await delay(450);
    const rect = await client();
    await focusContent(rect);
    await poll(async () => !(await covered()), 'The top bar did not hide');
    await rpc('moveMouse', {x: center(rect).x, y: rect.top + 1});
    const update = () => nativeElements({
      controlType: 'ControlType.Button',
      nameContains: modern ? 'Обновление HrenOvium Stable 1.' + manifest.build_revision : 'Обновление 158.',
    });
    await poll(async () => (await update()).length, 'The update button did not appear');
    await poll(async () => covered(), 'The address bar did not appear');
    await delay(550);
    await click((await update())[0].rect);
    const confirmation = () => nativeButton(
        modern ? 'Обновить и перезапустить' : 'Установить и перезапустить');
    await poll(async () => (await confirmation()).length,
               'The update confirmation did not open');
    await capture('update-confirmation');
    await rpc('moveMouse', {x: center(rect).x, y: rect.top + 400});
    await delay(1000);
    assert(await covered(), 'The address bar hid while the update confirmation was open');
    await keys('ESC');
    await poll(async () => !(await confirmation()).length,
               'The update confirmation did not close');
    if (modern) {
      // Keep the focus in the real Views confirmation. A background
      // preference page rechecks the signed channel while it stays open.
      const {targetId} = await browser.send('Target.createTarget',
          {url:'chrome://personal-settings/', background:true});
      try {
        const target = await waitFor(async () => (await listTargets()).find(t => t.id===targetId),
            'background updates page');
        const preferences = await connectTarget(target);
        await waitFor(() => evaluate(preferences, `
          document.readyState==='complete' &&
          document.querySelector('#check-update-btn')?.disabled===false &&
          document.querySelector('#confirm-local-update')?.disabled===false`),
        'settings recognizes the pending update');
        await focusContent(rect);
        await poll(async () => !(await covered()), 'bar hidden before second reveal');
        await rpc('moveMouse', {x:center(rect).x,y:rect.top+1});
        await poll(async() => covered(), 'update bar for second confirmation');
        await delay(460);
        await click((await update())[0].rect);
        await poll(async() => (await confirmation()).length, 'second confirmation');
        const before = manifestCount;
        withdrawn = true;
        await evaluate(preferences, 'document.querySelector("#check-update-btn").click()');
        await waitFor(async() => manifestCount>before && evaluate(preferences, `
          document.querySelector('#check-update-btn').disabled===false &&
          document.querySelector('#confirm-local-update').disabled &&
          /актуальн|более новая|up to date|newer/i.test(
              document.querySelector('#update-summary').textContent)`),
        'manual refresh withdraws update');
        await poll(async() => !(await update()).length && !(await confirmation()).length,
            'obsolete native button and confirmation both disappear');
        console.log('PASS native confirmation dismissed after a new signed answer');
      } finally {
        await browser.send('Target.closeTarget', {targetId});
      }
    }
    await focusContent(rect);
    await poll(async () => !(await covered()), 'Auto-hide did not resume after closing the confirmation');
  });

  await check('auto-hide at rest excludes the real Omnibox', async () => {
    // Restored windows always keep their toolbar. Only maximized windows auto-hide.
    await browser.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'maximized'}});
    await poll(async () =>
      (await browser.send('Browser.getWindowBounds', {windowId})).bounds.windowState === 'maximized',
      'Windows did not maximize the browser');
    await focusContent(await client());
    await poll(async () => !(await covered()),
               'Address field remains visible after focus moves to content');
    await delay(550);  // Finish the slide before recording the reverse motion.
  });

  await check('auto-hide leaves the top of the website interactive and ignores a passing pointer', async () => {
    const rect = await client();
    const x = center(rect).x;
    const initial = await size(left);
    await evaluate(left, `(() => {
      const b = document.createElement('button');
      b.id = 'edge-probe';
      b.style.cssText = 'position:fixed;inset:0 0 auto;height:23px;border:0;z-index:99';
      b.textContent = 'Проверка верхнего края сайта';
      b.onclick = () => b.dataset.hit = 'yes';
      document.body.append(b);
    })()`);
    try {
      const outside = Math.max(3, Math.ceil(2 * await evaluate(left, 'devicePixelRatio')));
      for (const offset of [17, 7, outside]) {
        await rpc('moveMouse', {x, y: rect.top + offset});
        await delay(550);
        assert(!(await covered()), 'Spurious reveal at +' + offset);
      }
      await rpc('clickPoint', {x, y: rect.top + 7});
      await poll(() => evaluate(left, "document.getElementById('edge-probe').dataset.hit === 'yes'"),
                 'Click did not reach the topmost website control');
      await rpc('moveMouse', {x, y: rect.top + 1});
      await delay(80);
      await rpc('moveMouse', {x, y: rect.top + 12});
      await delay(480);
      assert(!(await covered()), 'Brief edge pass opened the toolbar');
      await evaluate(left, "delete document.getElementById('edge-probe').dataset.hit");
      await rpc('moveMouse', {x, y: rect.top + 1});
      await rpc('clickPoint', {x, y: rect.top + 1});
      await poll(() => evaluate(left, "document.getElementById('edge-probe').dataset.hit === 'yes'"),
                 'Click at +1 did not reach the page');
      await delay(500);
      assert(!(await covered()), 'A page click triggered the toolbar');
      await rpc('moveMouse', {x, y: rect.top + 16});
      for (let i = 0; i < 9; i++) {
        await rpc('moveMouse', {x: x + i * 22, y: rect.top});
        await delay(65);
      }
      assert(!(await covered()), 'Moving along the edge should not open the toolbar');
      await rpc('moveMouse', {x, y: rect.top + 15});
      assert.equal((await size(left)).height, initial.height);
    } finally {
      await evaluate(left, "document.getElementById('edge-probe')?.remove()");
      await move(rect);
    }
  });

  await check(edgeDelay === 0 ? 'pointer disabled leaves the page untouched' :
      'pointer reveals animated top bar after ' + edgeDelay + ' ms and restores the page', async () => {
    const initial = await size(left);
    const rect = await client();
    const midpoint = center(rect).x;
    await startViewportRecording(left);
    // Physical points start at the client edge, not the outer resize border.
    await rpc('moveMouse', {x: midpoint, y: rect.top + 1});
    if (!edgeDelay) {
      await delay(1200);
      assert(!(await covered()), 'Keyboard-only mode still responds to the pointer');
      assert.equal((await size(left)).height, initial.height);
      await stopViewportRecording(left);
      await move(rect);
      return;
    }
    await delay(edgeDelay === 650 ? 400 : edgeDelay === 180 ? 50 : 110);
    assert(!(await covered()), 'The intentional edge delay was skipped');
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
    await browser.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'normal'}});
    await delay(350);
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

  if (!captionChecks) {
    await navigate(left, '/history-seed');
    await poll(async () => await urlOf(left) === origin + '/history-seed', 'Seed visit did not load');
    await delay(450);
  }

  let hasPanel = false, historyRole;
  const historySwitcher = () => nativeElements({name: 'История', controlType: historyRole});
  await check('right panel opens without shrinking the page and Ctrl+L still navigates', async () => {
    assert(pinned, 'Pinned state was not established');
    historyRole = await modernShell() ? 'ControlType.TabItem' : 'ControlType.Button';
    await focusContent(await client());
    await delay(550);
    const pageSize = await size(left);
    const [sidePanel] = await nativeButton('Боковая панель');
    assert(sidePanel, 'Toolbar side panel button is missing');
    await click(sidePanel.rect);
    hasPanel = await poll(async () => (await historySwitcher()).length > 0,
                          'Right panel History switcher was not exposed');
    await delay(700);  // Let the side panel finish opening and taking focus.
    assert.deepEqual(await size(left), pageSize);
    await enterAddress(left, '/panel-open-entry');
    assert((await historySwitcher()).length, 'Right panel closed during navigation');
    assert.deepEqual(await size(left), pageSize);
  });

  await check('clicking History shows the recorded visit inside the right panel', async () => {
    assert(hasPanel, 'Right panel is unavailable');
    const [history] = await historySwitcher();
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
  await check('carousel: accessible options, search, Escape, and activation', async () => {
    await navigate(left, '/carousel-source');
    const {targetId} = await browser.send('Target.createTarget', {
      url: origin + '/carousel-target',
      background: true,
    });
    try {
      const fixture = await poll(async () =>
        (await listTargets()).find(target =>
          target.id === targetId && target.title === 'Navigation fixture /carousel-target'),
        'The carousel fixture tab did not load');
      const target = await connectTarget(fixture);
      await browser.send('Target.activateTarget', {targetId: leftTarget.id});
      await focusAddress();
      const options = path => nativeElements({
        name: 'Navigation fixture /carousel-' + path,
        controlType: 'ControlType.ListItem',
      });
      // UIA can retain the hidden edit control after the carousel closes.
      // Its keyboard focus and the virtual list items reflect the active view.
      const search = () => nativeElements({name: 'Поиск по вкладкам'});
      await keys('CTRL', 'SHIFT', 'Y');
      await poll(async () => (await search()).length &&
          (await options('source')).length && (await options('target')).length,
        'Both tabs must be exposed as carousel list items');
      await delay(350);
      await capture('carousel-open');
      if (process.argv.includes('--wheel-checks')) {
        const selected = async path => (await rpc('selectionItem', {
          name: 'Navigation fixture /carousel-' + path,
        })).selected;
        for (const [delta,path] of [[-60,'source'],[-60,'target'],[120,'source'],[-240,'source'],[-360,'target'],[360,'source']]) {
          await rpc('testWheel',{delta});
          await delay(45);
          await poll(()=>selected(path),'wheel selection '+delta+' to '+path);
        }
        await delay(430);
        await capture('carousel-settled');
      }
      await rpc('typeText', {text: 'not-present-in-the-carousel'});
      await delay(120);
      await poll(async () => (await nativeElements({name: 'Вкладки не найдены'})).length &&
          !(await options('target')).length,
        'Empty search must expose its status and remove stale options');
      await keys('ESC');
      await poll(async () => !(await options('target')).length &&
          (await rpc('focusedInfo')).item?.className === omnibox.className,
        'Escape must close the carousel and restore focus to the address field');

      await keys('CTRL', 'SHIFT', 'Y');
      await poll(async () => (await search()).length && (await options('target')).length,
                 'Carousel did not reopen');
      await rpc('typeText', {text: 'carousel-target'});
      await poll(async () => (await options('target')).length &&
          !(await options('source')).length, 'Search did not update accessible options');
      await capture('carousel-filtered');
      await keys('ENTER');
      await poll(async () => !(await options('target')).length &&
          await evaluate(target, "document.visibilityState === 'visible'"),
        'Enter did not open the selected tab');

      await browser.send('Target.activateTarget', {targetId: leftTarget.id});
      await focusContent(await client());
      await keys('CTRL', 'SHIFT', 'Y');
      await poll(async () => (await options('target')).length, 'Carousel list item missing on reopen');
      const selection = path => ({
        name: 'Navigation fixture /carousel-' + path,
      });
      const selected = await rpc('selectionItem', selection('source'));
      assert(selected.found && selected.selected, 'The active tab was not marked selected in UIA');
      const other = await rpc('selectionItem', {...selection('target'), select: true});
      assert(other.found && !other.selected, 'The inactive tab did not expose a UIA selection action');
      await poll(async () => !(await options('target')).length &&
          await evaluate(target, "document.visibilityState === 'visible'"),
        'The accessible selection action did not open its tab');
    } finally {
      if ((await nativeElements({name: 'Navigation fixture /carousel-target',
                                controlType: 'ControlType.ListItem'})).length) {
        await keys('ESC');
      }
      await browser.send('Target.closeTarget', {targetId});
      await browser.send('Target.activateTarget', {targetId: leftTarget.id});
    }
  });

  if (!captionChecks) {
    await navigate(left, '/before-split');
    await poll(async () => await urlOf(left) === origin + '/before-split', 'Left test page did not load');
  }
  let rightTarget;
  await check('split: create two panes and navigate between them', async () => {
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
    await check('split: add, navigate and close the third and fourth panes', async () => {
      const right = await connectTarget(rightTarget);
      const extraTargets = [];
      const savedTitle = savedLayoutTitle;
      const runPalette = async (command, rowName, activate = true) => {
        await keys('CTRL', 'SHIFT', 'K');
        const search = () => nativeElements({name: 'Поиск в палитре команд'});
        await delay(350);
        if (!(await search()).length) {
          const [menu] = await nativeElements({className: 'BrowserAppMenuButton'});
          assert(menu, 'Browser menu button is missing');
          await click(menu.rect);
          const entry = await poll(async () => (await nativeElements({
            controlType: 'ControlType.MenuItem', nameContains: 'Палитра команд',
          }))[0], 'Command palette is missing from the browser menu');
          await click(entry.rect);
        }
        await poll(async () => (await search()).length, 'Command palette did not open');
        await rpc('typeText', {text: command});
        const row = await poll(async () =>
          (await nativeElements({name: rowName}))[0], 'Palette item is missing: ' + rowName);
        if (activate) await click(row.rect);
        return row;
      };
      const pair = await size(left);
      async function openSplitMenu() {
        const rect = await client();
        await rpc('moveMouse', {x: center(rect).x, y: rect.top + 1});
        const button = await poll(async () =>
          (await nativeElements({className: 'SplitTabsToolbarButton'}))[0],
        'Split View toolbar button is missing');
        await click(button.rect);
        return await poll(async () =>
          (await nativeElements({controlType: 'ControlType.MenuItem'}))
              .find(item => item.name === 'Добавить область просмотра'),
        'Add pane command is missing');
      }

      try {
        await focusContent(await client(), 0.75);
        await poll(() => evaluate(right, 'document.hasFocus()'),
                   'Right pane was not active before adding the third pane');
        for (const [paneCount, x, y] of [[3, 5 / 6, 0.6], [4, 0.75, 0.75]]) {
          const known = new Set((await listTargets()).map(target => target.id));
          await click((await openSplitMenu()).rect);
          const target = await poll(async () => (await listTargets())
            .find(item => item.type === 'page' && !known.has(item.id)),
          'Pane ' + paneCount + ' did not create a tab');
          extraTargets.push(target);
          const pane = await connectTarget(target);
          await navigate(pane, '/pane-' + paneCount);
          await poll(async () => {
            const viewport = await size(left);
            return paneCount === 3 ? viewport.width < pair.width * 0.8
                                   : viewport.height < pair.height * 0.75;
          }, 'Pane ' + paneCount + ' did not change the visible layout');
          const rect = await client();
          await rpc('clickPoint', {
            x: Math.round(rect.left + rect.width * 0.2),
            y: Math.round(rect.top + rect.height * 0.35),
          });
          await poll(() => evaluate(left, 'document.hasFocus()'),
                     'Click did not activate the first pane');
          await rpc('clickPoint', {
            x: Math.round(rect.left + rect.width * x),
            y: Math.round(rect.top + rect.height * y),
          });
          await poll(() => evaluate(pane, 'document.hasFocus()'),
                     'Click did not activate pane ' + paneCount);
          await enterAddress(pane, '/pane-' + paneCount + '-entered');
          assert.equal(await urlOf(left), origin + '/left-entered');
          assert.equal(await urlOf(right), origin + '/right-entered');
          await capture('split-' + paneCount);
        }
        if (savedLayoutCapacity) {
          const deniedTitle = 'Двадцать пятая раскладка';
          const denied = await runPalette('сохранить раскладку ' + deniedTitle,
                           'Раскладка Сохранить «' + deniedTitle + '»', false);
          assert.equal(denied.isEnabled, false, 'An unrecognized name is writable at capacity');
          await keys('ENTER');
          assert((await nativeElements({name: 'Поиск в палитре команд'})).length,
                 'The palette closed as if it saved a new name at capacity');
          await keys('ESC');
        }
        if (savedLayout) {
          const saved = await runPalette('сохранить раскладку ' + savedTitle,
                           'Раскладка Сохранить «' + savedTitle + '»');
          assert(saved.isEnabled, 'The same-name layout must remain replaceable at capacity');
        }
        if (savedLayoutCapacity) {
          await runPalette(oldestLayoutTitle, 'Раскладка ' + oldestLayoutTitle, false);
          await keys('ESC');
        }
      } finally {
        for (const target of extraTargets.reverse()) {
          if (proc.exitCode !== null) break;
          await browser.send('Target.closeTarget', {targetId: target.id});
          await poll(async () => !(await listTargets()).some(item => item.id === target.id),
                     'Extra pane did not close');
        }
      }
      await poll(async () => Math.abs((await size(left)).width - pair.width) < 3,
                 'Closing extra panes did not restore the two-pane layout');
      if (savedLayout) {
        const known = new Set((await listTargets()).map(target => target.id));
        await runPalette(savedTitle, 'Раскладка ' + savedTitle);
        const paths = ['/left-entered', '/right-entered', '/pane-3-entered', '/pane-4-entered'];
        const restored = await poll(async () => {
          const targets = (await listTargets()).filter(target => !known.has(target.id));
          const panes = paths.map(path => targets.find(target => target.url === origin + path));
          return panes.every(Boolean) && panes;
        }, 'Saved layout did not restore all four pages');
        const restoredPages = await Promise.all(restored.map(connectTarget));
        await poll(async () => {
          const visibility = await Promise.all(restoredPages.map(page =>
            evaluate(page, 'document.visibilityState')));
          return visibility.every(state => state === 'visible');
        }, 'Restored pages are not simultaneously visible');
        await capture('split-restored');
        // A restored four-pane group has a divider at the centre sample point.
        // Leave the original test tab active for the single-page F11 check.
        for (const target of restored.reverse()) {
          await browser.send('Target.closeTarget', {targetId: target.id});
        }
        await browser.send('Target.activateTarget', {targetId: leftTarget.id});
        await poll(() => evaluate(left, "document.visibilityState === 'visible'"),
            'Original page was not visible after leaving the restored group');
      }
    });
  }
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
      // The temporary fullscreen exit hint overlays the center pixel at 125% DPI.
      const rect = await client();
      const sample = await rpc('screenColor', {
        x: rect.right - Math.round(rect.width * 0.1), y: rect.top + 57,
      });
      assert.equal(sample.color, pageColor, 'Visible address in fullscreen');
      await poll(async () => !(await covered()), 'Fullscreen overlay did not clear', 8000);
    } finally {
      await browser.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'normal'}});
    }
    await delay(350);
    await enterAddress(left, '/fullscreen-exit');
  });

} finally {
  await closeNativeTestBrowser(proc, browser, connections, uia);
  server.closeAllConnections();
  await new Promise(resolveClose => server.close(resolveClose));
  await removeNativeTestProfile(profile);
}

assert.equal(failures.length, 0, 'Failed cases: ' + failures.join(', '));
