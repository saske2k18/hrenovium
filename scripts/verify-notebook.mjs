import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe, out, fixture] = process.argv.slice(2);
assert(exe && out, 'Usage: node scripts/verify-notebook.mjs CHROME_EXE OUT_DIR [DIRECTORY_WITH_NOTEBOOK_FILES]');
const profile = await mkdtemp(join(tmpdir(), 'hr-notebook-'));
await mkdir(out, {recursive:true});
const downloads = join(profile, 'mock-downloads');
await mkdir(downloads);
const args = ['--headless=new','--no-default-browser-check','--no-first-run',
  '--disable-renderer-backgrounding','--disable-background-networking','--lang=ru',
  '--user-data-dir=' + profile, '--remote-debugging-port=0'];
let id = 'ndhjhjmpgogamhnpmmbofookpjppfdln';
if (fixture) {
  // A separate extension origin allows testing the actual source on a previous Preview build.
  const path = join(profile, 'mock-notebook');
  await mkdir(path);
  const key = generateKeyPairSync('rsa', {modulusLength:2048}).publicKey.export({format:'der',type:'spki'});
  id = createHash('sha256').update(key).digest('hex').slice(0,32).replace(/./g,
      hex => String.fromCharCode(97 + parseInt(hex,16)));
  await writeFile(join(path, 'manifest.json'), JSON.stringify({
    manifest_version:3, name:'Notebook layout fixture', version:'1.0',
    key:key.toString('base64'), permissions:['storage','tabs'],
  }));
  for (const ext of ['html','css','js']) {
    await copyFile(join(fixture,'notebook.' + ext),join(path,'notebook.' + ext));
  }
  args.push('--load-extension=' + path);
}
const url = 'chrome-extension://' + id + '/notebook.html';
const child = spawn(resolve(exe), [...args,'about:blank'],{stdio:'ignore', windowsHide:true});
const connections = [], traffic = [], exceptions = [];
let browser;
try {
  const endpoint = await waitFor(async ()=>'http://127.0.0.1:' +
      (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0], 'CDP port');
  browser = await connect((await (await fetch(endpoint + '/json/version')).json()).webSocketDebuggerUrl);
  await browser.send('Browser.setDownloadBehavior', {behavior:'allow', downloadPath:downloads});
  const read = (page, expr) => evaluate(page,'(()=>{const $=id=>document.getElementById(id);return ('+expr+')})()');
  const ready = (page,expr) => waitFor(()=>read(page,expr),expr);
  async function open() {
    const {targetId} = await browser.send('Target.createTarget',{url:'about:blank'});
    const info = await waitFor(async ()=>(await (await fetch(endpoint+'/json/list')).json())
      .find(x=>x.id===targetId),'tab');
    const page = await connect(info.webSocketDebuggerUrl);
    connections.push(page);
    page.on('Network.requestWillBeSent', e=>{if(/^https?:/.test(e.request.url))traffic.push('http')});
    page.on('Runtime.exceptionThrown', e=>exceptions.push(e.exceptionDetails.text));
    await page.send('Network.enable');
    await page.send('Runtime.enable');
    await page.send('Page.navigate',{url});
    await ready(page,'$("notebook")?.hidden === false');
    return page;
  }
  async function draft(page,item) {
    await read(page,'(async()=>{const tab=await chrome.tabs.getCurrent();return chrome.storage.session.set({["fragment-tab:"+tab.id]:'+JSON.stringify(item)+'})})()');
    await page.send('Page.navigate',{url:url+'?draft'});
  }
  async function type(page,fields,save=true) {
    await read(page,'(()=>{for(const [id,value] of Object.entries('+JSON.stringify(fields)+')){const el=$(id);el.value=value;el.dispatchEvent(new Event("input",{bubbles:true}))}'+(save?'$("save").click();':'')+'})()');
    if(save) await ready(page,'$("save").disabled && !$("remove").disabled');
  }
  const act = (page,id)=>read(page, '$('+JSON.stringify(id)+').click()');
  async function capture(page,name,width,height=780,theme='light') {
    await page.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
    await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
    await delay(120);
    const invalid = await read(page,`[...document.querySelectorAll('html,body,aside,main,footer,header,article,section,button,#source-fields,#notice,.reference,textarea')]
      .filter(el=>el.clientWidth && (el.getBoundingClientRect().right > innerWidth+1 || el.scrollWidth>el.clientWidth+1)).map(el=>el.id||el.tagName)`);
    const {data} = await page.send('Page.captureScreenshot',{format:'png'});
    await writeFile(join(out,name+'.png'),Buffer.from(data,'base64'));
    assert.deepEqual(invalid,[],name+' horizontal layout');
    const clipped = await read(page,`[...document.querySelectorAll('textarea')]
      .filter(el=>el.clientHeight && el.scrollHeight > el.clientHeight).map(el=>[el.id,el.clientHeight,el.scrollHeight])`);
    assert.deepEqual(clipped,[],name+' clipped editor');
  }

  const a = await open();
  await capture(a,'empty',1240);
  assert.equal(await read(a,'$("notes").children.length'),0);
  const source = 'https://example.test/article#:~:text=Chosen%20passage';
  const quote = 'Память о месте начинается с деталей.\nСвет в окне, звук трамвая, тень на стене.';
  const thought = 'В начале главы оставить только звук. Показать город после первой реплики.';
  await draft(a,{url:source,title:'Городские истории',quote,incognito:false});
  await ready(a,'location.search==="" && !$("remove").disabled && $("notes").children.length===1');
  assert.equal(await read(a,'$("quote").value'),quote);
  assert.equal(await read(a,'$("open-source").href'),source);
  assert(await read(a,'(async()=>{const key="fragment-tab:"+(await chrome.tabs.getCurrent()).id;return !(await chrome.storage.session.get(key))[key]})()'));
  await type(a,{title:'Город крупным планом',thought},false);
  await ready(a,'$("save").disabled && $("notes").innerText.includes("Город крупным")');
  await a.send('Page.reload');
  await ready(a,'performance.getEntriesByType("navigation")[0]?.type==="reload" && $("thought")?.value === '+JSON.stringify(thought));
  await act(a,'create');
  await ready(a,'$("title").value==="" && !$("title").readOnly');
  await type(a,{title:'Свет в студии', thought:'Проверить мягкую тень от окна и отражения на стекле.'});
  await act(a,'create');
  await ready(a,'$("title").value==="" && !$("title").readOnly');
  await type(a,{title:'Сценарий короткого фильма', thought:'Финал остаётся открытым. Два варианта монтажа.'});
  await ready(a,'$("notes").children.length===3');
  await read(a,'$("notes").lastElementChild.firstElementChild.click()');
  await ready(a,'$("title").value==="Город крупным планом"');
  await capture(a,'wide',1400,850);
  await capture(a,'dark',980,680,'dark');
  await capture(a,'phone',320,640);
  await act(a,'toggle-source');
  await capture(a,'edit-source',320,680,'dark');
  await act(a,'toggle-source');
  await act(a,'back');
  await ready(a,'!$("notebook").classList.contains("show-editor")');
  await capture(a,'list',320,580,'dark');
  await type(a,{search:'тРаМваЯ EXAMPLE'},false);
  assert.equal(await read(a,'$("notes").children.length'),1);
  await act(a,'export-list');
  const file=await waitFor(async()=> (await readdir(downloads)).find(x=>x.endsWith('.md')),'Markdown file');
  const md = await readFile(join(downloads,file),'utf8');
  assert(md.includes('> Память о месте') && md.includes(source) && md.includes('Показать город'));
  assert(!md.includes('Свет в студии'));
  console.log('PASS draft ownership, storage, search, Markdown and adaptive layout');
  await type(a,{search:''},false);
  await read(a,'$("notes").lastElementChild.firstElementChild.click()');
  await ready(a,'$("notebook").classList.contains("show-editor")');
  await act(a,'remove');
  await ready(a,'$("notes").children.length===2 && !$("undo").hidden');
  await act(a,'undo');
  await ready(a,'$("notes").children.length===3 && $("quote").value.length>0');
  await capture(a,'undo',390,680);
  const b=await open();
  await ready(b,'$("title").value==="Город крупным планом"');
  await read(b,'$("thought").focus()');
  await type(b,{thought:'Моя параллельная правка'},false);
  await type(a,{thought:'Первая версия'});
  await type(b,{thought:'Моя параллельная правка'});
  await ready(a,'$("notes").children.length===4');
  const versions=await read(a,'$("notes").textContent');
  assert(versions.includes('Первая версия') && versions.includes('Моя параллельная правка'));
  await capture(b,'conflict',1024);
  console.log('PASS delete and undo, concurrent edits both preserved');
  const guard=await open();
  await draft(guard,{url:source,title:'Private',quote:'private-fixture',incognito:true});
  await ready(guard,'$("unavailable")?.hidden===false && $("notebook").hidden');
  assert.equal(await read(guard,'$("notes").children.length'),0);
  const c=await open();
  await ready(c,'$("notes").children.length===4');
  assert(!await read(c,'$("notes").textContent.includes("private-fixture")'));
  await act(c,'create');
  await ready(c,'$("title").value==="" && !$("title").readOnly');
  await act(c,'toggle-source');
  await type(c,{url:'javascript:void(0)',quote:'<img src=x onerror=alert(1)>'},false);
  await act(c,'save');
  await ready(c,'!$("url-error").hidden && $("open-source").hidden');
  await type(c,{url:'https://example.test/ok',title:'<img src=x>',thought:'a'.repeat(1600)});
  assert.equal(await read(c,'document.images.length'),0);
  await capture(c,'long-text',320,680);
  await type(c,{title:'',source:'',url:'',quote:'',thought:''},false);
  await act(c,'remove');
  await ready(c,'$("notes").children.length===4 && !$("undo").hidden');
  await act(c,'undo');
  await ready(c,'$("notes").children.length===5 && $("thought").value.length===1600');
  console.log('PASS empty-note removal restores last saved version');
  assert.deepEqual(traffic,[]);
  assert.deepEqual(exceptions,[]);
  console.log('PASS private draft rejected, invalid URL blocked, literal text and no HTTP requests');
} finally {
  await closeNativeTestBrowser(child,browser,connections);
  await removeNativeTestProfile(profile);
}
