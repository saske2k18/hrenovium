import {createHash,generateKeyPairSync} from 'node:crypto';
import {copyFile} from 'node:fs/promises';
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
    import.meta.url : pathToFileURL(resolve('scripts/verify-research-design.mjs'));
const {connect, evaluate, waitFor} = await import(new URL('./chromium-test-cdp.mjs', scripts));
const {closeNativeTestBrowser, removeNativeTestProfile} = await import(new URL('./native-browser-uia.mjs', scripts));

const [exe, output, research, notebook] = process.argv.slice(2);
assert(exe && output,'Usage: node verify-research-design.mjs CHROME_EXE OUT_DIR [RESEARCH_FILES NOTEBOOK_FILES]');
async function inspect(){
  const profile=await mkdtemp(join(tmpdir(),'hr-research-design-'));
  let id='ndhjhjmpgogamhnpmmbofookpjppfdln';
  const fixtures=[];
  if(research){
    const dir=join(profile,'research-fixture');
    await mkdir(dir);
    const key=generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({format:'der',type:'spki'});
    id=createHash('sha256').update(key).digest('hex').slice(0,32).replace(/./g,
        hex=>String.fromCharCode(97+parseInt(hex,16)));
    await writeFile(join(dir,'manifest.json'),JSON.stringify({
      name:'Research fixture',version:'1.0',manifest_version:3,key:key.toString('base64'),
      permissions:['tabs','history','bookmarks','scripting','storage'],host_permissions:['http://127.0.0.1/*'],
    }));
    for(const f of ['research.html','research.js','local_library.js','local_pdf.js'])await copyFile(join(research,f),join(dir,f));
    for(const f of ['notebook.html','notebook.css','notebook.js'])await copyFile(join(notebook,f),join(dir,f));
    fixtures.push(dir);
  }
  const populated=fixtures.length>0;
  const child = spawn(resolve(exe), [
    '--headless=new','--no-first-run','--no-default-browser-check',
    '--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--disable-renderer-backgrounding','--mute-audio','--lang=ru','--user-data-dir=' + profile,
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
    const target = await waitFor(async () =>
      (await (await fetch(base + '/json/list')).json()).find(t =>
        t.type === 'page' && t.url === 'about:blank' && t.webSocketDebuggerUrl), 'isolated research tab');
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
        window.first = selector => [...document.querySelectorAll(selector)].find(e => e.offsetWidth);
      })()`);
      await delay(360);
    };
    const url='chrome-extension://'+id+'/research.html';
    const check=(condition,label)=>waitFor(()=>read(condition),label);
    const entry={title:'Путеводитель по набережным',url:'https://guide.example.invalid/river#:~:text=прогулка',
      quote:'Прогулка по набережной начинается у пешеходного моста. После заката здесь включают фонари, а за поворотом открывается вид на старый город.'};
    const draft=async item=>{
      await read(`(async()=>{const tab=await chrome.tabs.getCurrent();return chrome.storage.session.set({['fragment-tab:'+tab.id]:${JSON.stringify(item)}})})()`);
      await visit(url+'?draft');
      await check("!!first('#quote')",'fragment loaded');
    };
    await dimensions(1200,760,'light');
    await visit(url);
    await screenshot('search');
    const fits=async label=>assert(await read(
      'document.documentElement.scrollWidth <= innerWidth && ![...document.querySelectorAll("button,input,a")].some(e=>e.getBoundingClientRect().right>innerWidth)'),label);
    assert(await read("first('#openNotebook')?.getAttribute('href') === 'notebook.html'"));
    fixture=createServer((req,res)=>{
      res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
      res.end(req.url==='/river' ? '<title>Вечер на набережной</title><p>'+entry.quote+'</p>' :
        '<title>Расписание прогулок</title><p>Экскурсия по набережной начинается в 18:30. Сбор на смотровой площадке.</p>');
    });
    fixture.listen(0,'127.0.0.1');
    await once(fixture,'listening');
    const origin='http://127.0.0.1:'+fixture.address().port;
    for(const path of ['/river','/walk']){
      await browser.send('Target.createTarget',{url:origin+path,background:true});
    }
    await check("chrome.tabs.query({url:'http://127.0.0.1/*'}).then(t=>t.filter(x=>x.status==='complete').length===2)",'two local tabs');
    await read("first('#query').value='по набережной';first('#search').requestSubmit()");
    await check("document.querySelectorAll('#results li button mark').length === 2",'two matching excerpts');
    await screenshot('results');
    await dimensions(320,580,'dark');
    await fits('search at 320px');
    await screenshot('results-small');
    await read("first('#query').value='';first('#query').dispatchEvent(new InputEvent('input'))");
    assert(await read("!first('#results li')"));
    await dimensions(1200,760,'light');
    await draft(entry);
    await screenshot('draft');
    const long={...entry,quote:'я'.repeat(1499)+'🪁'+'Ещё одна строка.\n'+entry.quote};
    await visit(url);
    await draft(long);
    await dimensions(390,600,'dark');
    await fits('long draft');
    assert(await read("!!first('#limit') && !!first('#toNotebook')"));
    await screenshot('long');
    await dimensions(320,540,'light',true);
    await fits('forced-colors');
    await screenshot('contrast');
    await read("first('#label').value='Citation';first('#save').requestSubmit();first('#save').requestSubmit();first('#toNotebook')?.click()");
    await check("first('#status')?.textContent === 'Закладка сохранена'",'bookmark saved');
    await read("first('#save').requestSubmit()");
    const saved=await read("chrome.bookmarks.search({query:'Citation'})");
    assert.equal(saved.length,1);
    assert.equal(saved[0].title,'Citation — «'+'я'.repeat(1499)+'🪁»');
    await check("chrome.tabs.getCurrent().then(t=>chrome.storage.session.get('fragment-tab:'+t.id)).then(o=>!Object.keys(o).length)",'draft cleanup');
    await dimensions(800,600,'dark');
    await visit(url);
    await draft({...entry,incognito:true});
    assert(await read("!first('#toNotebook') && !first('#openNotebook')"));
    await visit(url);
    await draft(entry);
    await read("chrome.tabs.getCurrent().then(t=>chrome.storage.session.remove('fragment-tab:'+t.id))");
    await read("first('#toNotebook').click()");
    await check("first('#status')?.textContent.includes('недоступна') && !first('#toNotebook')",'missing draft');
    await dimensions(1200,760,'dark');
    await visit(url);
    await draft(long);
    const tabId=await read('chrome.tabs.getCurrent().then(t=>t.id)');
    await read("first('#toNotebook').click()");
    await check("location.pathname==='/notebook.html' && document.querySelector('#quote')?.value.length>1500",'handoff');
    assert.equal(await read('chrome.tabs.getCurrent().then(t=>t.id)'),tabId);
    assert.equal(await read("document.querySelector('#quote').value"),long.quote);
    assert.equal(await read("document.querySelector('#url').value"),entry.url);
    await screenshot('notebook');
    console.log('PASS research results, 320px/forced colors, bookmark length, duplicate prevention, privacy flag, expired session, notebook handoff');
  } finally {
    fixture?.close(); fixture?.closeAllConnections();
    await closeNativeTestBrowser(child, browser, page ? [page] : []);
    await removeNativeTestProfile(profile);
  }
}
await inspect();
