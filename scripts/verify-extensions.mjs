import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const scripts = existsSync(new URL('./chromium-test-cdp.mjs', import.meta.url)) ?
    import.meta.url : pathToFileURL(resolve('scripts/verify-extensions.mjs'));
const {connect, evaluate, waitFor} = await import(new URL('./chromium-test-cdp.mjs', scripts));
const {closeNativeTestBrowser, removeNativeTestProfile} = await import(new URL('./native-browser-uia.mjs', scripts));

const [exe, output] = process.argv.slice(2);
assert(exe, 'Usage: node scripts/verify-extensions.mjs CHROME_EXE [CAPTURE_DIR]');
const names = ['Блокнот', 'Панель для сортировки закладок и чтения сохранённых страниц', 'Заметки', 'Поиск по вкладкам'];

async function inspect(populated) {
  const profile = await mkdtemp(join(tmpdir(), 'hr-extension-layout-'));
  const fixtures = [];
  if (populated) {
    for (const [i,name] of names.entries()) {
      // Fixtures have no executable code, host permissions or external requests.
      const dir = join(profile,'fixture-' + i);
      await mkdir(dir);
      await writeFile(join(dir,'manifest.json'), JSON.stringify({
        manifest_version:3, name, version:'1.2.' + i,
        description:i === 1 ?
            'Чтение длинных статей с рабочего стола и хранение локальных закладок с длинными названиями, которые удобно искать по ключевым словам.' :
            'Управление заметками на этом компьютере.',
        commands:i < 2 ? {
          open: {description:'Открыть список заметок',suggested_key:{default:i ? 'Alt+Shift+7' : 'Alt+Shift+8'}},
          copy: {description:'Скопировать выделенный текст в новую заметку'},
        } : undefined,
        // A benign unknown manifest key produces a real install warning.
        unknown_layout_test_key: i === 2 ? true : undefined,
      }));
      fixtures.push(dir);
    }
  }
  const child = spawn(resolve(exe), [
    '--headless=new','--no-first-run','--no-default-browser-check',
    '--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND',
    '--mute-audio','--lang=ru','--user-data-dir=' + profile,
    '--remote-debugging-port=0',...(populated ? ['--load-extension=' + fixtures.join(',')] : []),
    'about:blank',
  ], {windowsHide:true,stdio:'ignore'});
  let browser;
  let page;
  try {
    const port = await waitFor(async () =>
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
    const base = 'http://127.0.0.1:' + port;
    browser = await connect((await (await fetch(base + '/json/version')).json()).webSocketDebuggerUrl);
    const target = (await (await fetch(base + '/json/list')).json()).find(t => t.type === 'page');
    page = await connect(target.webSocketDebuggerUrl);
    await page.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    const read = expression => evaluate(page, expression);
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
      await writeFile(join(output, suffix + '.png'), Buffer.from(data, 'base64'));
    };

    const visit = async url => {
      const nav = await page.send('Page.navigate',{url});
      assert(!nav.errorText,nav.errorText);
      await waitFor(() => read(`document.readyState === 'complete' && location.href === ${JSON.stringify(url)}`),url);
      await read(`(() => {
        window.all = (selector, root = document) => [
          ...root.querySelectorAll(selector),
          ...[...root.querySelectorAll('*')].flatMap(e => e.shadowRoot ? all(selector,e.shadowRoot) : []),
        ];
        window.first = (s, r) => all(s,r).find(e=>e.getBoundingClientRect().width);
        window.box = e => {
          const {x,y,width,height} = e.getBoundingClientRect();
          return [x,y,width,height].map(Math.round);
        };
        window.items = () => all('extensions-item').filter(e=>e.offsetWidth);
      })()`);
      await delay(360);
    };
    const update = async () => { await delay(145); };
    const check = (code,title) => waitFor(() => read(code),title);
    const click = async selector => {
      await read(`first(${JSON.stringify(selector)}).click()`);
      await update();
    };
    const point = async selector => {
      const [x,y,width,height] = await read(`box(first(${JSON.stringify(selector)}))`);
      for (const type of ['mousePressed','mouseReleased']) {
        await page.send('Input.dispatchMouseEvent',{
          type,x:x+width/2,y:y+height/2,button:'left',clickCount:1,
        });
      }
      await update();
    };
    const key = async (value,code,keyCode) => {
      for (const type of ['keyDown','keyUp']) {
        await page.send('Input.dispatchKeyEvent',{type,key:value,code,windowsVirtualKeyCode:keyCode,
          text:value === 'Enter' && type === 'keyDown' ? '\r' : ''});
      }
      await delay(80);
    };
    const layout = async (width,height,scheme,forced=false) => {
      await dimensions(width,height,scheme,forced);
      await update();
      const bounds = await read(`(() => {
        const root = document.querySelector('extensions-manager').shadowRoot;
        const sidebar = root.querySelector('#left');
        const toolbar = root.querySelector('#toolbar');
        const main = root.querySelector('#container');
        const menu = sidebar.querySelector('extensions-sidebar');
        const visible = s => all(s).filter(e=>e.getBoundingClientRect().width);
        const overflow = visible('extensions-manager, #viewManager, #button-strip, #content-wrapper, .shortcut-card, .page-content, #name, #extension-id, .command-entry, .command-name, .error-message')
          .filter(e=>e.scrollWidth-e.clientWidth>2 && e.clientWidth)
          .map(e=>[e.id || e.className || e.tagName,e.scrollWidth,e.clientWidth]);
        const offscreen = visible('#detailsButton,#removeButton,#enableToggle,#devMode,.md-select,#inputContainer,#loadUnpacked,#packExtensions,#updateNow,#closeButton,.command-name')
          .filter(e=>getComputedStyle(e).visibility!=='hidden' && (e.getBoundingClientRect().left < -1 ||
            e.getBoundingClientRect().right>innerWidth+1))
          .map(e=>[e.id,e.tagName,box(e)]);
        return {overflow,offscreen,horizontal:main.scrollWidth - main.clientWidth,
          rail:sidebar.offsetWidth,hidden:!menu?.offsetWidth,
          collision:menu && toolbar.getBoundingClientRect().bottom-menu.getBoundingClientRect().top,
          main:main.clientWidth,toolbar:box(toolbar),height:innerHeight};
      })()`);
      const label = width + ' ' + scheme + ' ' + JSON.stringify(bounds);
      assert.deepEqual(bounds.overflow,[],label);
      assert.deepEqual(bounds.offscreen,[],label);
      assert(bounds.horizontal<=2,label);
      if (width>=1000 && !forced) {
        assert(!bounds.hidden && bounds.rail>=220 && bounds.rail<=260 && bounds.collision<=1,label);
        assert(bounds.main >= Math.min(750,width-320),label);
      }
      if (width<1000) assert(bounds.hidden,label);
    };
    await dimensions(1280,820,'light');
    await visit('chrome://extensions/');
    await check(populated ? "items().length === 4" : "!!first('#no-items')",'isolated extension list');
    await update();
    if (!populated) {
      await layout(1280,820,'light');
      await screenshot('empty-light');
      await layout(760,610,'dark');
      await screenshot('empty-dark');
      await visit('chrome://extensions/shortcuts');
      await check("!!first('#noShortcuts')",'empty command list');
      await layout(390,680,'light');
      await screenshot('empty-shortcuts');
      console.log('PASS empty extensions and shortcuts');
      return;
    }
    const found = await read("items().map(e=>e.data.name)");
    assert.deepEqual(found.sort(),[...names].sort());
    await layout(1280,820,'light');
    await screenshot('list-light');
    await layout(1440,900,'dark');
    await screenshot('list-dark');
    const search = async text => {
      await read(`(() => {
        const input=first('#searchInput');
        input.value=${JSON.stringify(text)};
        input.dispatchEvent(new Event('input',{bubbles:true}));
      })()`);
    };
    await search('Блокнот');
    await check("items().length===1 && items()[0].data.name==='Блокнот'",'filter a single card');
    await search('zz-no-match');
    await check("!!first('#no-search-results')",'no search results');
    await screenshot('search-empty');
    await click('#clearSearch');
    await check('items().length === 4','restored list');
    await point('#devMode');
    await check("!!first('#devDrawer[expanded]') && !!first('#extension-id')",'developer tools');
    await read("first('#dev-reload-button',items().find(e=>e.data.name==='Заметки').shadowRoot).click()");
    await check("!!first('#errors-button')",'real unknown manifest key warning');
    await update();
    for(const [w,h] of [[1440,900],[1140,760],[1001,680],[1000,680],[999,680],[990,660],[760,610],[390,690],[320,620]]) {
      await layout(w,h,'dark');
      if([1440,1000,999,760,390].includes(w)) await screenshot('developer-' + w);
    }
    await layout(760,610,'light');
    await point('#menuButton');
    await check("!!first('cr-drawer[open]') || !!first('cr-drawer')?.open",'narrow navigation');
    await screenshot('drawer');
    await key('Escape','Escape',27);
    await check("!first('cr-drawer')?.open",'drawer dismissed');
    await layout(1280,820,'light',true);
    await screenshot('contrast');
    await layout(1280,820,'light');
    await screenshot('developer-light');
    await read("first('#errors-button').focus()");
    await key('Enter','Enter',13);
    await check("!!first('extensions-error-page,extensions-install-warnings-dialog')",'warning via keyboard');
    await layout(1280,820,'light');
    await screenshot('warning-light');
    await layout(760,610,'dark');
    await screenshot('warning-dark');
    if (await read("!!first('extensions-error-page')")) {
      assert(await read("first('.error-message').textContent.includes('unknown_layout_test_key')"));
      await read("first('.error-item .start').focus()");
      await key('Enter','Enter',13);
      await check("first('.error-item .start').getAttribute('aria-expanded')==='false'",'collapse error');
      await key('Enter','Enter',13);
      await check("first('.error-item .start').getAttribute('aria-expanded')==='true'",'expand error');
      await click('#closeButton');
    } else {
      await click('extensions-install-warnings-dialog cr-button,.action-button');
    }
    await check("items().length===4",'back to list');
    await layout(1280,820,'light');
    await read("first('#detailsButton',items().find(e=>e.data.name.startsWith('Панель')).shadowRoot).focus()");
    await key('Enter','Enter',13);
    await check("!!first('extensions-detail-view')",'details');
    await layout(1280,820,'light');
    assert(await read("!!first('#id-section') && !!first('#no-permissions') && !!first('#siteSettings')"));
    await screenshot('details-light');
    await layout(760,610,'dark');
    await screenshot('details-dark');
    await layout(390,680,'light');
    await screenshot('details-390');
    await click('#closeButton');
    await check('items().length===4','back to grid');
    await layout(1280,820,'light');
    await click('#devMode');
    await check("!first('#devDrawer[expanded]')",'exit developer mode');
    await read("first('#sectionsExtensions').focus()");
    const menuSize=await read("all('#sectionMenu > a').filter(e=>e.offsetWidth).length");
    for(let i=1;i<menuSize;i++)await key('ArrowDown','ArrowDown',40);
    assert(await read("first('#sectionsShortcuts').matches(':focus-visible')"),'menu keyboard focus');
    await screenshot('menu-focus');
    await key('Enter','Enter',13);
    await check("!!first('.shortcut-card')",'keyboard navigation');
    await layout(1280,820,'light');
    assert.equal(await read("all('.command-entry').length"),4);
    await screenshot('shortcuts-light');
    const contrast = () => read(`(() => {
      const field=first('cr-shortcut-input').shadowRoot;
      const luminance = color => {
        const [r,g,b] = color.match(/\\d+/g).slice(0,3).map(v => {
          v=Number(v)/255;
          return v<=.04045 ? v/12.92 : ((v+.055)/1.055)**2.4;
        });
        return .2126*r + .7152*g + .0722*b;
      };
      const a=luminance(getComputedStyle(first('input',field)).color);
      const b=luminance(getComputedStyle(first('#inner-input-container',field)).backgroundColor);
      return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);
    })()`);
    assert(await contrast()>4.5,'light shortcut contrast');
    await layout(760,610,'dark');
    assert(await contrast()>4.5,'dark shortcut contrast');
    await screenshot('shortcuts-dark');
    await layout(390,700,'dark');
    await screenshot('shortcuts-390');
    await layout(1280,820,'light');
    await read("first('#edit',first('cr-shortcut-input').shadowRoot).focus()");
    await key('Enter','Enter',13);
    await check("first('input',first('cr-shortcut-input').shadowRoot).matches(':focus')",'shortcut editing focus');
    assert(await read(`(() => {
      const field=first('input',first('cr-shortcut-input').shadowRoot);
      const style=getComputedStyle(field);
      const ctx=document.createElement('canvas').getContext('2d');
      ctx.font=style.font;
      return ctx.measureText(field.placeholder).width + parseFloat(style.paddingLeft) +
          parseFloat(style.paddingRight) <= field.clientWidth;
    })()`),'shortcut placeholder fits');
    await screenshot('shortcut-focus');
    await key('Escape','Escape',27);
    await check("!!first('#edit:not([disabled])',first('cr-shortcut-input').shadowRoot)",'cancel shortcut capture');
    await click('#sectionsExtensions');
    await check('items().length===4','keyboard page returns to list');
    console.log('PASS list, search, developer controls, manifest warning, details, shortcuts, keyboard and contrast');
  } finally {
    await closeNativeTestBrowser(child, browser, page ? [page] : []);
    await removeNativeTestProfile(profile);
  }
}
await inspect(false);
await inspect(true);
