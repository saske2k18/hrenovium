import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const args = process.argv.slice(2);
const navigationOnly = args.includes('--navigation-only');
const [exe, captureDirectory] = args.filter(arg => arg !== '--navigation-only');
assert(exe, 'Usage: node verify-unified-settings.mjs CHROME_EXE [CAPTURE_DIR] [--navigation-only]');
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-unified-settings-'));
// The headless browser has no foreground HWND. Keep inactive renderers
// scheduled while checking that palette changes reach already-open pages.
const child = spawn(resolve(exe), [
  '--headless=new', '--disable-renderer-backgrounding', '--no-first-run', '--disable-background-networking',
  '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
], {stdio: 'ignore', windowsHide: true});
const exited = once(child, 'exit');
const connections = [];
let browser;

try {
  const endpoint = await waitFor(async () => {
    const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
    return 'http://127.0.0.1:' + portFile.trim().split(/\r?\n/)[0];
  }, 'isolated DevTools port');
  const version = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(version.webSocketDebuggerUrl);
  async function open(url) {
    const {targetId} = await browser.send('Target.createTarget', {url});
    const info = await waitFor(async () =>
      (await (await fetch(endpoint + '/json/list')).json()).find(x => x.id === targetId),
    url);
    const connection = await connect(info.webSocketDebuggerUrl);
    connections.push(connection);
    return connection;
  }

  const settings = await open('chrome://settings/');
  const viewport = width => settings.send('Emulation.setDeviceMetricsOverride',
      {width, height: 900, deviceScaleFactor: 1, mobile: false});
  const read = expression => evaluate(settings, expression);
  await viewport(1140);
  await waitFor(() => read(`(() => {
    const settings = document.querySelector('settings-ui')?.shadowRoot;
    const frame = settings?.querySelector('#personalSettings');
    const standard = settings?.querySelector('settings-main')?.shadowRoot;
    return frame?.offsetHeight > 1200 && standard &&
        ['people', 'privacy', 'yourSavedInfo', 'performance', 'appearance',
          'search', 'defaultBrowser', 'onStartup', 'languages', 'downloads',
          'a11y', 'system', 'reset', 'about'].every(
          id => standard.querySelector('#' + id)?.offsetHeight > 0);
  })()`), 'both types of settings in the same scroll');

  const frame = await waitFor(async () => {
    const targets = await browser.send('Target.getTargets');
    return targets.targetInfos.find(
        target => target.type === 'iframe' &&
            target.url.startsWith('chrome://personal-settings/?embedded'));
  }, 'embedded personal settings document');
  const personal = await connect(version.webSocketDebuggerUrl.replace(
      /browser\/[^/]+$/, 'page/' + frame.targetId));
  connections.push(personal);
  assert.equal(await evaluate(personal,
      'getComputedStyle(document.documentElement).overflowY'), 'hidden');

  const root = 'document.querySelector("settings-ui").shadowRoot';
  const scroll = () => read(root + '.querySelector("#container").scrollTop');
  const railTop = () => read(root + '.querySelector("#left").getBoundingClientRect().top');
  async function key(key, code, windowsVirtualKeyCode) {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await settings.send('Input.dispatchKeyEvent', {type, key, code, windowsVirtualKeyCode});
    }
  }
  const embeddedRead = async expression => {
    const {targetInfos} = await browser.send('Target.getTargets');
    const target = targetInfos.find(t => t.type === 'iframe' &&
        t.url.startsWith('chrome://personal-settings/?embedded'));
    if (!target) return null;
    const connection = await connect(version.webSocketDebuggerUrl.replace(
        /browser\/[^/]+$/, 'page/' + target.targetId));
    try {
      return await evaluate(connection, expression);
    } finally {
      connection.close();
    }
  };
  async function capture(name) {
    if (!captureDirectory) {
      return;
    }
    await mkdir(captureDirectory, {recursive: true});
    const screenshot = await settings.send('Page.captureScreenshot');
    await writeFile(join(captureDirectory, name + '.png'),
                    Buffer.from(screenshot.data, 'base64'));
  }
  assert.equal(await scroll(), 0);
  const initialRailTop = await railTop();
  await capture('settings-overview');
  assert(await evaluate(personal, `(() => {
    const main = document.querySelector('main');
    return main.querySelector('h1').getBoundingClientRect().height > 24 &&
        parseFloat(getComputedStyle(main.querySelector('h2')).fontSize) >= 18 &&
        main.querySelector('.page-header #save-btn').offsetWidth > 0;
  })()`), 'the page heading and save action share the header');

  await read(root + '.querySelector("#personalLinks a[href=\'#backup-title\']").click()');
  await waitFor(async () => (await scroll()) > 900, 'left link jumps to personal backup settings');
  assert.equal(await read('location.hash'), '#backup-title');
  const personalScroll = await scroll();
  await read(`${root}.querySelector('#leftMenu').shadowRoot.querySelector('#downloads').click()`);
  await waitFor(async () => (await scroll()) > personalScroll + 500,
                'left link jumps farther down to standard downloads settings');
  assert(Math.abs((await railTop()) - initialRailTop) < 3,
         'the left quick links stay in the viewport while scrolling');
  assert.equal(await read('location.pathname'), '/');
  assert(await read(root + '.querySelector("#personalSettings").offsetHeight > 1200'));
  assert(await read(`(() => {
    const main = ${root}.querySelector('settings-main').shadowRoot;
    const a = main.querySelector('#appearance').getBoundingClientRect();
    const b = main.querySelector('#search').getBoundingClientRect();
    return a.height > 300 && a.bottom <= b.top &&
        main.querySelector('#downloads').offsetHeight > 0 &&
        main.querySelector('#privacy').offsetHeight > 0;
  })()`), 'navigating preserves the continuous standard sections');

  const frameHeight = () => read(root + '.querySelector("#personalSettings").offsetHeight');
  const fullHeight = await frameHeight();
  const search = query => read(root +
      '.querySelector("#toolbar").getSearchField().setValue(' + JSON.stringify(query) + ')');
  const noResults = () => read(root + '.querySelector("#main").shadowRoot.querySelector("#noSearchResults").hidden === false');
  const allPersonalCardsVisible = () => evaluate(personal,
      'document.querySelectorAll("main section.card[hidden]").length === 0');
  await search('резервная');
  await waitFor(async () => {
    const height = await frameHeight();
    return height > 0 && height < fullHeight / 2;
  }, 'the main search filters personal cards');
  await waitFor(() => read(root + '.querySelector("#toolbar").spinnerActive === false'),
                'the shared search finishes');
  assert.equal(await noResults(), false);
  assert.match(await evaluate(personal,
      "document.querySelector('.card:not([hidden]) .settings-search-path').innerText"),
      /›.+/u, 'personal result shows its settings path');
  await search('скачанные');
  await waitFor(() => read(`(() => {
    const section = ${root}.querySelector('settings-main').shadowRoot.querySelector('#downloads')
        ?.querySelector('settings-downloads-page')?.shadowRoot?.querySelector('settings-section');
    const path = section?.shadowRoot?.querySelector('#searchRoot');
    return path && path.offsetWidth > 0 && path.innerText.includes('›');
  })()`), 'standard search results show their settings path');
  await search('hrenovium-test-no-result-8f4730');
  await waitFor(noResults, 'a search without any matches shows the empty state');
  await search('');
  await waitFor(async () => (await allPersonalCardsVisible()) &&
      await frameHeight() > fullHeight * 0.9,
  'clearing search restores personal cards');
  await waitFor(() => read(`${root}.querySelector('settings-main').shadowRoot
      .querySelector('#downloads').offsetHeight > 0`),
  'clearing search restores all standard settings');

  await viewport(390);
  await read(root + '.querySelector("#toolbar").getSearchField().getSearchInput().blur()');
  await waitFor(() => read(`(() => {
    const shadow = ${root};
    const container = shadow.querySelector('#container');
    return container.scrollWidth <= container.clientWidth + 2 &&
        shadow.querySelector('#contentColumn').offsetWidth >=
            container.clientWidth - 2 &&
        getComputedStyle(shadow.querySelector('#personalJump')).display !== 'none' &&
        shadow.querySelector('#toolbar').shadowRoot.querySelector('#menuButton')
            ?.offsetWidth > 0;
  })()`), 'narrow layout fits and includes quick links');
  assert(await evaluate(personal, `(() => {
    const gallery = document.querySelector('.theme-gallery');
    return gallery.scrollWidth <= gallery.clientWidth + 1 &&
        getComputedStyle(gallery).gridTemplateColumns.split(' ').length === 3;
  })()`), 'the three-column gallery fits a narrow screen');
  await capture('settings-narrow');
  await read(root + '.querySelector("#toolbar").shadowRoot.querySelector("#menuButton").click()');
  await waitFor(() => read(`(() => {
    const drawer = ${root}.querySelector('#drawer');
    const dialog = drawer.shadowRoot.querySelector('dialog');
    return drawer.open && Math.abs(dialog.getBoundingClientRect().left) < 1;
  })()`), 'the narrow settings menu opens');
  await read(`${root}.querySelector('#drawer').querySelector('settings-menu')
      .shadowRoot.querySelector('#downloads').click()`);
  await waitFor(() => read('!' + root + '.querySelector("#drawer").open'),
                'choosing a narrow quick link closes the menu');
  await viewport(1140);

  if (!navigationOnly) {
    const themedPages = [settings];
    for (const url of [
      'chrome://history/', 'chrome://downloads/', 'chrome://bookmarks/',
      'chrome://extensions/', 'chrome://password-manager/passwords',
      'chrome://certificate-manager/',
    ]) {
      themedPages.push(await open(url));
    }
    await waitFor(() => evaluate(personal,
        '!!document.querySelector(".theme-swatch[aria-selected=true]")'),
    'personal theme gallery');
    const accent = page => evaluate(page,
        'document.documentElement && getComputedStyle(document.documentElement).getPropertyValue("--hrenovium-accent").trim()');
    const original = await waitFor(() => accent(settings), 'original palette');
    await waitFor(async () => (await Promise.all(themedPages.map(accent)))
        .every(color => color === original), 'standard pages use the default theme');
    const livePrint = await open('chrome://print/');
    const printCssVersion = () => evaluate(livePrint, `(() => {
      const sheet = document.querySelector('link[href*="//theme/colors.css"]');
      return sheet && new URL(sheet.href).searchParams.get('version');
    })()`);
    let livePrintVersion = await waitFor(async () =>
      (await accent(livePrint)) === original && await printCssVersion(),
    'open print preview subscribes to palette updates');
    const changed = [];
    for (const [id, hues] of [
      ['emerald', ['#94edb1', '#102c22']],
      ['amber', ['#ffd17c', '#3b261a']],
    ]) {
      const old = await accent(settings);
      await evaluate(personal, `document.querySelector('[data-theme="${id}"]').click()`);
      const color = await waitFor(async () => {
        const [current, ...otherColors] = await Promise.all(themedPages.map(accent));
        return current && current !== old &&
            otherColors.every(value => value === current) &&
            hues.includes(current.slice(0, 7).toLowerCase()) && current;
      }, id + ' applies live across standard pages');
      livePrintVersion = await waitFor(async () => {
        const version = await printCssVersion();
        return version && version !== livePrintVersion &&
            (await accent(livePrint)) === color && version;
      }, 'open print preview updates to the ' + id + ' theme');
      const printPreview = await open('chrome://print/');
      await waitFor(async () => (await accent(printPreview)) === color,
                    'new print preview uses the ' + id + ' theme');
      changed.push(color);
      if (captureDirectory) {
        await read(root + '.querySelector("#personalLinks a[href=\'#layout-title\']").click()');
        await waitFor(() => read('location.hash === "#layout-title"'), 'appearance links are ready');
        await capture(id + '-settings');
      }
    }
    assert.equal(new Set([original, ...changed]).size, 3);
    console.log('PASS unified theme updates', changed);
  }
  const pageCount = async () => (await browser.send('Target.getTargets'))
      .targetInfos.filter(t => t.type === 'page').length;
  const before = await pageCount();
  await settings.send('Page.bringToFront');
  const follow = async (connection, expression) => {
    const result = await connection.send('Runtime.evaluate', {expression, userGesture: true});
    assert(!result.exceptionDetails, result.exceptionDetails?.text);
  };
  await follow(personal, 'document.querySelector(\'a[href="chrome://settings/downloads"]\').click()');
  await waitFor(async () => await read('location.pathname === "/"') &&
      await scroll() > fullHeight, 'personal quick link jumps into the shared downloads section');
  await read(root + '.querySelector("#personalLinks a[href=\'#import-title\']").focus()');
  await key('Enter', 'Enter', 13);
  await waitFor(() => embeddedRead("document.activeElement?.id === 'import-title'"),
                'keyboard jump focuses the import heading inside the frame');
  await key('Tab', 'Tab', 9);
  const csvFocus = "document.activeElement?.getAttribute('href') === 'chrome://password-manager/settings'";
  await waitFor(() => embeddedRead(csvFocus), 'one Tab reaches password import');
  const returnPosition = await scroll();
  await key('Enter', 'Enter', 13);
  await waitFor(() => read('location.href.startsWith("chrome://password-manager/settings")'),
                'password import opens in the settings tab');
  assert.equal(await pageCount(), before);
  await read('history.back()');
  await waitFor(async () => await read('location.hash === "#import-title"') &&
      Math.abs(await scroll() - returnPosition) < 40 && await embeddedRead(csvFocus),
      'Back restores the section, scroll and initiating link');
  await search('CSV');
  await waitFor(() => embeddedRead("document.querySelector('.card[aria-labelledby=\"import-title\"] .settings-search-path')?.offsetWidth > 0"),
                'CSV search result is visible');
  await embeddedRead("document.querySelector('a[href=\"chrome://password-manager/settings\"]').focus()");
  await key('Enter', 'Enter', 13);
  await waitFor(() => read('location.hostname === "password-manager"'), 'open from search');
  await read('history.back()');
  await waitFor(async () => (await read(root + '.querySelector("#toolbar").getSearchField().getValue()')) === 'CSV' &&
      await embeddedRead(csvFocus), 'Back restores the search query and its initiating result', 40000);
  await search('');
  await waitFor(() => read('!location.search'), 'search cleared');
  await follow(settings, root + '.querySelector("#leftMenu").shadowRoot.querySelector("#extensionsLink").click()');
  await waitFor(() => read('location.hostname === "extensions"'), 'extensions open in the settings tab');
  assert.equal(await pageCount(), before);
  await read('history.back()');
  await waitFor(() => read(root + '.querySelector("#leftMenu").shadowRoot.activeElement?.id === "extensionsLink"'),
                'Back restores the extensions link in the desktop menu');
  const standardPasswords = `(() => {
    const visit = node => {
      if (node.id === 'passwordManagerButton') return node;
      for (const child of [...node.children, ...(node.shadowRoot?.children || [])]) {
        const found = visit(child);
        if (found) return found;
      }
    };
    return visit(document.documentElement);
  })()`;
  await waitFor(() => read('!!' + standardPasswords), 'standard password manager control');
  await follow(settings, standardPasswords + '.click()');
  await waitFor(() => read('location.hostname === "password-manager"'),
                'standard password manager opens in the settings tab');
  assert.equal(await pageCount(), before);
  await read('history.back()');
  const hasFocus = expression => read(`(() => {
    const target = ${expression};
    return !!target && (target.matches(':focus-within') || target.matches(':focus'));
  })()`);
  await waitFor(() => hasFocus(standardPasswords), 'Back focuses the standard password row');
  await settings.send('Page.navigate', {url: 'chrome://settings/security'});
  const certificates = standardPasswords.replace('passwordManagerButton', 'manageCertificatesLinkRow');
  await waitFor(() => read('!!' + certificates), 'certificate manager row');
  await follow(settings, certificates + '.click()');
  await waitFor(() => read('location.hostname === "certificate-manager"'), 'open certificates');
  await read('history.back()');
  await waitFor(async () => await read('location.pathname === "/security"') &&
      await hasFocus(certificates), 'Back restores the certificate-manager row on its subpage');
  console.log('PASS same-tab password import and extensions, return to scroll position');
  console.log('PASS unified scroll, keyboard focus, search paths and layout at width 390px');
} finally {
  if (browser) void browser.send('Browser.close').catch(() => {});
  if (child.exitCode === null) {
    const timeout = setTimeout(() => child.kill(), 3500);
    await exited;
    clearTimeout(timeout);
  }
  for (const connection of connections) connection.close();
  browser?.close();
  await rm(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 180});
}
