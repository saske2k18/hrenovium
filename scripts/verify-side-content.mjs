import {createServer} from 'node:http';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const scripts = existsSync(new URL('./chromium-test-cdp.mjs', import.meta.url)) ?
    import.meta.url : pathToFileURL(resolve('scripts/verify-side-content.mjs'));
const {connect, evaluate, waitFor} = await import(new URL('./chromium-test-cdp.mjs', scripts));
const {closeNativeTestBrowser, removeNativeTestProfile} = await import(new URL('./native-browser-uia.mjs', scripts));

const [exe, output] = process.argv.slice(2);
assert(exe, 'Usage: node scripts/verify-side-content.mjs CHROME_EXE [CAPTURE_DIR]');
async function inspect(populated) {
  const profile = await mkdtemp(join(tmpdir(), 'hr-side-layout-'));
  const fixtures = [];
  if(populated) {
    const dir=join(profile,'synthetic');
    await mkdir(dir);
    await writeFile(join(dir,'manifest.json'), JSON.stringify({
      name:'Side panel layout',version:'1.0',manifest_version:3,
      permissions:['bookmarks','history','readingList'],background:{service_worker:'entries.js'},
    }));
    await writeFile(join(dir,'entries.js'),`chrome.runtime.onInstalled.addListener(async () => {
      const [tree] = await chrome.bookmarks.getTree();
      const bar=tree.children[0].id;
      const folder=await chrome.bookmarks.create({parentId:bar,title:'Материалы для чтения'});
      const titles=['Дневник путешествия','Открытие новой линии и расписание поездов для длинного маршрута','Список остановок','Карта маршрута'];
      for (const [i,title] of titles.entries()) {
        const url='https://route-'+i+'.example.invalid/journal';
        await chrome.bookmarks.create({parentId:bar,title,url});
        await chrome.history.addUrl({url});
        await chrome.readingList.addEntry({title,url,hasBeenRead:i>1});
      }
      await chrome.bookmarks.create({parentId:folder.id,title:'Путеводитель',url:'https://guide.example.invalid/'});
    });`);
    fixtures.push(dir);
  }
  const child = spawn(resolve(exe), [
    '--headless=new','--no-first-run','--no-default-browser-check',
    '--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--mute-audio','--lang=ru','--user-data-dir=' + profile,
    '--remote-debugging-port=0',...(populated ? ['--load-extension=' + fixtures.join(',')] : []),
    'about:blank',
  ], {windowsHide:true,stdio:'ignore'});
  let browser;
  let page;
  let fixture;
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
    const file='Описание маршрута и список снаряжения.txt';
    if(populated){
      const downloadPath = join(profile, 'fixture-files');
      await mkdir(downloadPath);
      fixture = createServer((req, res) => {
        if(req.url==='/fixture'){
          res.writeHead(200, {
            'Content-Type':'application/octet-stream',
            'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file),
          });
          res.end('local fixture');
          return;
        }
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
        res.end('<title>Список снаряжения и описание маршрута</title><p><a download href="/fixture">Скачать</a></p>');
      });
      fixture.listen(0,'127.0.0.1');
      await once(fixture,'listening');
      await visit('http://127.0.0.1:'+fixture.address().port+'/');
      await browser.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath});
      await page.send('Runtime.evaluate',{expression:"first('a').click()",userGesture:true});
      await waitFor(async () => await readFile(join(downloadPath,file),'utf8')==='local fixture','local download');
    }
    const update=async()=>await delay(145);
    const check=(code,msg)=>waitFor(()=>read(code),msg);
    const click=async selector=>{
      await read(`first(${JSON.stringify(selector)}).click()`);
      await delay(270);await update();
    };
    const screen=async(label,selectors)=>{
      for(const [width,scheme] of [[360,'dark'],[390,'light'],[320,'light'],[465,'dark']]){
        await dimensions(width,650,scheme);await update();
        const errors=await read(`(() => {
          const edges=all(${JSON.stringify(selectors)}).filter(e=>e.offsetWidth&&getComputedStyle(e).visibility!=='hidden')
              .filter(e=>{const box=e.getBoundingClientRect();return box.left< -1 || box.right>innerWidth+1;})
              .map(e=>[e.id,e.tagName,box(e)]);
          if(document.documentElement.scrollWidth>innerWidth+1)edges.push(['document']);
          return edges;
        })()`);
        assert.deepEqual(errors,[],label+' '+width);
        if(width===360||width===390)await screenshot(label+'-'+scheme);
      }
    };
    await dimensions(360,650,'dark');
    await visit('chrome://bookmarks-side-panel.top-chrome/');
    if(!populated){
      for(const [name,url] of [['bookmarks','bookmarks-side-panel.top-chrome/'],['reading','read-later.top-chrome/'],['history','history-side-panel.top-chrome/'],['downloads','downloads/?sidepanel=1']]){
        if(name!=='bookmarks')await visit('chrome://'+url);
        await update();
        const label=await read(`first('sp-empty-state,[role="status"],#no-downloads,power-bookmark-row-item')?.getBoundingClientRect().width`);
        assert(label>0,name+' empty state');
        await screenshot(name+'-empty');
      }
      console.log('PASS empty side panels');
      return;
    }
    await check("!!first('power-bookmark-row-item')",'bookmarks');
    await screen('bookmarks','cr-url-list-item,#addCurrentTabButton,#actions-container,#searchInput');
    await click('cr-url-list-item');
    await check("all('cr-url-list-item').length>=5",'opened folder');
    await screen('folder','cr-url-list-item,#addCurrentTabButton,#actions-container,#searchInput');
    const [x,y]=await read("box(first('cr-url-list-item'))");
    await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:x+68,y:y+14});
    await delay(240);await screenshot('folder-hover');
    await read("first('#viewButton').focus()");
    for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
    await check("first('#editButton').matches(':focus-visible')",'bookmark edit keyboard focus');
    await screenshot('edit-focus');
    await click('#editButton');
    await check("!!first('cr-checkbox:not([disabled])')",'edit mode');
    await click('cr-checkbox:not([disabled])');
    await check("!!first('cr-checkbox[checked]')",'bookmark selected');
    await screen('selected','cr-checkbox,cr-url-list-item,#actions-container,#deleteButton');
    await visit('chrome://read-later.top-chrome/');
    await check("!!first('reading-list-item')",'reading list entries');
    await screen('reading','cr-url-list-item,sp-heading,#currentPageActionButton');
    const [rx,ry]=await read("box(first('reading-list-item'))");
    await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:rx+80,y:ry+15});
    await check("!!first('#updateStatusButton')",'reading-list hover actions');
    await screenshot('reading-hover');
    await click('#updateStatusButton');
    await check("all('reading-list-item').filter(e=>e.offsetWidth).length===1",'reading-list status changed');
    await visit('chrome://history-side-panel.top-chrome/');
    await check("!!first('li a')",'local history');
    await screen('history','li a,.full,input,button');
    await read("first('#query').value='route-2.example.invalid';first('form').requestSubmit()");
    await check("all('li a').length===1 && first('li a').href.includes('route-2')",'history search');
    await update();await screenshot('history-query');
    await visit('chrome://downloads/?sidepanel=1');
    await check("!!first('#fileLink')",'download');
    await screen('downloads','#fileLink,#action-icon-buttons,#clearAll,#searchInput');
    assert(await read("!!first('#clearAll') && first('#searchInput').offsetWidth > 150 && !first('cr-toolbar').pageName"),'compact download toolbar');
    await dimensions(320,650,'light',true);
    await screenshot('download-contrast');
    await dimensions(360,650,'light');
    await visit('chrome://downloads/');
    assert(await read("!!first('cr-toolbar').pageName && !document.documentElement.hasAttribute('hr-sidepanel')"),'full downloads retained');
    console.log('PASS isolated side content');
  } finally {
    fixture?.close(); fixture?.closeAllConnections();
    await closeNativeTestBrowser(child, browser, page ? [page] : []);
    await removeNativeTestProfile(profile);
  }
}
await inspect(false);
await inspect(true);
