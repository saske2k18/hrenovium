import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const scripts = existsSync(new URL('./chromium-test-cdp.mjs', import.meta.url)) ?
    import.meta.url : pathToFileURL(resolve('scripts/verify-private.mjs'));
const {connect, evaluate, waitFor} = await import(new URL('./chromium-test-cdp.mjs', scripts));
const {closeNativeTestBrowser, removeNativeTestProfile} = await import(new URL('./native-browser-uia.mjs', scripts));

const [exe, ...options] = process.argv.slice(2);
assert(exe, 'Usage: node scripts/verify-private.mjs CHROME_EXE [--capture=DIR]');
const output = options.find(s => s.startsWith('--capture='))?.slice(10);

async function inspect(mode, language) {
  const profile = await mkdtemp(join(tmpdir(), 'hr-' + mode + '-'));
  const child = spawn(resolve(exe), [
    '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--mute-audio', '--lang=' + language, '--user-data-dir=' + profile,
    '--remote-debugging-port=0', '--' + mode, 'about:blank',
  ], {windowsHide: true, stdio: 'ignore'});
  let browser;
  let page;
  try {
    const port = await waitFor(async () =>
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
    const base = 'http://127.0.0.1:' + port;
    browser = await connect((await (await fetch(base + '/json/version')).json()).webSocketDebuggerUrl);
    const target = (await (await fetch(base + '/json/list')).json()).find(t => t.type === 'page');
    page = await connect(target.webSocketDebuggerUrl);
    const read = expression => evaluate(page, expression);
    const navigate = await page.send('Page.navigate', {url:'chrome://newtab/'});
    assert(!navigate.errorText, navigate.errorText);
    await waitFor(() => read("document.readyState === 'complete' && document.querySelector('.content > h1')?.textContent.trim()"), mode);
    const isPrivate = mode === 'incognito';
    assert.equal(await read("!!document.querySelector('#bulletpoints-wrapper')"), isPrivate);
    const dimensions = async (width, height, scheme, forced = false) => {
      await page.send('Emulation.setDeviceMetricsOverride', {width, height, mobile:false, deviceScaleFactor:1});
      await page.send('Emulation.setEmulatedMedia',{features:[
        {name:'prefers-color-scheme', value:scheme},
        {name:'forced-colors', value:forced ? 'active' : 'none'},
      ]});
      await delay(110);
    };
    const screenshot = async suffix => {
      if (!output) return;
      await mkdir(output, {recursive:true});
      const {data} = await page.send('Page.captureScreenshot');
      await writeFile(join(output, mode + '-' + language + '-' + suffix + '.png'), Buffer.from(data, 'base64'));
    };
    const localHelp = /^(ru|en)/.test(language);
    const count = localHelp ? (isPrivate ? 2 : 1) : 0;
    const startingUrl = await read('location.href');
    const pageIds = async () => (await (await fetch(base + '/json/list')).json())
      .filter(t => t.type === 'page').map(t => t.id).sort();
    const initialPages = await pageIds();
    const prefix = [mode,language].join(' ');
    const metrics = await read(`(() => ({
      language:document.documentElement.lang,
      rtl:document.documentElement.dir === 'rtl',
      main:document.querySelectorAll('main.content > h1').length,
      button:document.querySelectorAll('button[aria-expanded="false"][aria-controls]').length,
      external:document.querySelectorAll('a[href]').length,
      label:document.querySelector('.learn-more-button').getAttribute('aria-label'),
      lists:[...document.querySelectorAll('.bulletpoints')].map(e => e.querySelectorAll('li').length),
      guestRules:document.querySelectorAll('#guest-description li').length,
      icon:getComputedStyle(document.querySelector('h1 .icon')).maskImage.startsWith('url("data:image/svg+xml'),
      iconWidth:document.querySelector('h1 .icon').offsetWidth,
      panels:[...document.querySelectorAll('.explanation')].map(e=>e.hidden),
    }))()`);
    assert.equal(metrics.language.split('-')[0], language.split('-')[0], prefix);
    assert.equal(metrics.rtl, language === 'ar', prefix);
    assert.equal(metrics.main, 1, prefix);
    assert.equal(metrics.button, count, prefix + ' disclosures');
    assert.equal(metrics.external, localHelp ? 0 : isPrivate ? 2 : 1, prefix);
    assert(metrics.label && metrics.icon && metrics.iconWidth >= 40, prefix);
    assert.deepEqual(metrics.lists, isPrivate ? [3,3] : [], prefix);
    assert.equal(metrics.guestRules, !isPrivate && localHelp ? 2 : 0, prefix);
    assert.deepEqual(metrics.panels, Array(count).fill(true), prefix);

    async function layout(width,height,scheme,forced = false, expanded = false) {
      await dimensions(width,height,scheme,forced);
      const result = await read(`(() => {
        const root=document.documentElement;
        const visible=[...document.querySelectorAll('main h1, main svg, main li, main button, main a, main p:not([hidden]), #cookie-controls-description')];
        return {
          horizontal:root.scrollWidth - root.clientWidth,
          vertical:root.scrollHeight - root.clientHeight,
          clipped:visible.filter(e => {
            const box=e.getBoundingClientRect();
            return !box.width || !box.height || box.left < 0 || box.right > root.clientWidth + 0.5;
          }).map(e=>e.tagName),
          color:getComputedStyle(document.body).backgroundColor,
        };
      })()`);
      const test = [prefix,width,height,scheme,forced ? 'contrast' : ''].join(' ');
      assert.equal(result.horizontal, 0, test);
      assert.deepEqual(result.clipped, [], test);
      if (width >= 760 && height >= 610 && !expanded) {
        assert.equal(result.vertical, 0, test);
      }
      return result.color;
    }

    const light = await layout(1200,760,'light');
    await screenshot('light');
    const dark = await layout(1200,760,'dark');
    await screenshot('dark');
    if (!isPrivate) assert.notEqual(light,dark,prefix);
    await layout(1440,900,'light');
    await screenshot('wide');
    await layout(760,610,'light');
    await screenshot('compact');
    await layout(480,650,'dark');
    await layout(320,570,'light');
    await screenshot('narrow');
    await layout(940,720,'light',true);
    await screenshot('contrast');
    await layout(1200,760,'light');
    const key = async (key,code,id) => {
      for (const type of ['keyDown','keyUp']) {
        await page.send('Input.dispatchKeyEvent', {type,key,code,windowsVirtualKeyCode:id,
          text:type === 'keyDown' && key === 'Enter' ? '\r' : ''});
      }
      await delay(35);
    };
    const check = async (index, expanded) => {
      const current = await read(`(() => {
        const button=document.querySelectorAll('button')[${index}];
        const panel=document.getElementById(button.getAttribute('aria-controls'));
        const box=panel.getBoundingClientRect();
        return {
          focus:document.activeElement===button && button.matches(':focus-visible') &&
              parseFloat(getComputedStyle(button).outlineWidth)>=2,
          label:!!button.getAttribute('aria-label') && !button.hasAttribute('aria-description'),
          visible:!panel.hidden && !!box.height && !!panel.textContent.trim(),
          expanded:button.getAttribute('aria-expanded'),
        };
      })()`);
      assert.deepEqual(current,{focus:true,label:true,visible:expanded,expanded:String(expanded)},prefix);
    };
    for(let i=0;i<count;i++) {
      await key('Tab','Tab',9);
      await check(i,false);
      await key('Enter','Enter',13);
      await check(i,true);
      await key(' ','Space',32);
      await check(i,false);
      await key('Enter','Enter',13);
    }
    if(count) {
      await screenshot('open');
      await layout(360,650,'dark',false,true);
      await layout(760,610,'light',true,true);
      await check(count-1,true);
    }
    assert.equal(await read('location.href'), startingUrl, prefix);
    assert.deepEqual(await pageIds(), initialPages, prefix);
    console.log(prefix,'installed DOM', 'OK');
  } finally {
    await closeNativeTestBrowser(child, browser, page ? [page] : []);
    await removeNativeTestProfile(profile);
  }
}
for (const language of ['ru','en-US','ar']) {
  for (const mode of ['incognito','guest']) await inspect(mode,language);
}
