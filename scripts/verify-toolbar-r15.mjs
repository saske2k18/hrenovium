import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {access, mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile, startUiaHelper} from './native-browser-uia.mjs';

const bundledScene = fileURLToPath(new URL('./fixtures/native-satin/', import.meta.url));
const [exe, output, mode='dark', legacy=''] = process.argv.slice(2);
const scene=bundledScene;
assert(['dark','light'].includes(mode));
const r15=legacy!=='--legacy';
assert(exe && output, 'Usage: node scripts/verify-toolbar-r15.mjs CHROME_EXE OUTPUT_DIR dark|light [--legacy]');
await access(exe);
const routes = new Map([
  ['/atlas/pereval', 'source.html'], ['/spravochnik/sedlovina', 'detail.html'],
  ['/map.webp', 'map.webp'], ['/section.webp', 'section.webp'],
]);
const files = new Map();
for (const [url, name] of routes) files.set(url, await readFile(join(scene, name)));
files.set('/atlas/pereval',Buffer.from(files.get('/atlas/pereval').toString().replace('<style>', '<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 16 16\'%3E%3Cpath fill=\'%2349906b\' d=\'M0 14 6 3l3 5 2-3 5 9Z\'/%3E%3C/svg%3E"><style>')));
files.set('/night', Buffer.from(`<!doctype html><html lang="ru"><meta charset="utf-8"><title>Рассеянный свет · Лаборатория</title>
<meta name="theme-color" content="#38203d"><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Ccircle cx='8' cy='8' r='8' fill='%23df88ad'/%3E%3Ccircle cx='10' cy='5' r='6' fill='%2357284f'/%3E%3C/svg%3E">
<style>html{background:#1b1121;color:#fff4fb;font:17px/1.53 'Segoe UI',sans-serif}
body{margin:0} header{display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #fff2;padding:22px 4vw;background:#38203d}
main{width:min(78vw,870px);margin:7vh auto} figure{margin:0;background:radial-gradient(circle at 50% 50%, #1b1121 0 98px,#fdf5ec 99px,#ffceb963 103px,#b856845a 121px,transparent 174px),radial-gradient(ellipse at 50% 55%, #903352aa 0%, #7a416055 54%, transparent 76%),linear-gradient(115deg,#100f20,#49294e,#160e28);height:300px;border-radius:20px}
h1{font:500 clamp(43px,5vw,68px)/1.15 Georgia;margin:12px 0 24px;letter-spacing:-.03em}p{width:min(540px,100%);color:#e7d4e5}small{color:#f3bece;font-weight:600;letter-spacing:.06em}</style>
<header><b>Лаборатория оптики</b><span>Наблюдения</span></header>
<main><small>ПРАКТИКУМ · СВЕТ</small><h1>Рассеянный свет</h1><figure></figure>
<p>Во время затмения яркая часть Солнца скрыта. На тёмном фоне видна тонкая светящаяся оболочка.</p></main>`));
await mkdir(output, {recursive: true});
const server = createServer((request, response) => {
  const file = files.get(request.url);
  if (!file) return response.writeHead(404).end();
  response.setHeader('Content-Type', request.url.endsWith('.webp') ? 'image/webp' : 'text/html;charset=utf-8');
  response.end(file);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const origin = 'http://atlas.localhost:' + server.address().port;
const mainUrl=origin+'/atlas/pereval', nightUrl=origin+'/night';
const sourceUrl=mode==='dark'?nightUrl:mainUrl;
const detailUrl = origin + '/spravochnik/sedlovina';
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-satin-'));
const profileDir = join(profile, 'Default');
await mkdir(profileDir);
await writeFile(join(profileDir, 'Preferences'), JSON.stringify({
  intl: {accept_languages: 'ru-RU,ru,en'},
  bookmark_bar: {show_on_all_tabs: true, visibility_state: 1},
  personal_browser: {top_bar_pinned:true,colors:{theme:'apricot'},toolbar:{show_extensions:true,show_side_panel:true},tabs:{normal_width:204}},
}));
const folder = (id, name, children = []) => ({id, name, type: 'folder', children});
await writeFile(join(profileDir, 'Bookmarks'), JSON.stringify({version: 1, roots: {
  bookmark_bar: folder('1', 'Bookmarks bar', [
    {id: '4', type: 'url', name: 'Полевой атлас', url: sourceUrl},
    {id: '5', type: 'url', name: 'Справочник рельефа', url: detailUrl},
  ]),
  other: folder('2', 'Other bookmarks'), synced: folder('3', 'Mobile bookmarks'),
}}));
await mkdir(join(profile,'empty-feed'));
const proc = spawn(resolve(exe), [
  '--user-data-dir=' + profile, '--remote-debugging-port=0', '--force-device-scale-factor=1',
  '--window-position=16,16', '--window-size=1420,860', '--no-first-run',
  '--no-default-browser-check', '--disable-search-engine-choice-screen', '--lang=ru',
  ...(mode==='dark'?['--force-dark-mode']:['--force-light-mode']),
  '--personal-update-feed='+join(profile,'empty-feed'),'--disable-audio-input','--disable-audio-output',
  '--no-proxy-server',
  '--disable-background-networking', '--force-renderer-accessibility', sourceUrl,
], {stdio: 'ignore'});
const uia = startUiaHelper();
const pages = [];
let browser;
async function rpc(cmd, args = {}) {
  let timeout;
  const result = await Promise.race([
    uia.send({cmd, pid: proc.pid, ...args}),
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Windows UI Automation timed out at ' + cmd)), 12000);
    }),
  ]).finally(() => clearTimeout(timeout));
  assert(result.ok, result.error || cmd);
  return result;
}
async function item(name, type) {
  return (await rpc('find', {name, ...(type && {controlType: 'ControlType.' + type}), onlyVisible: true})).items[0];
}
async function capture(name) {
  const {client} = await rpc('windowInfo');
  await rpc('moveMouse', {x: client.right - 8, y: client.bottom - 8});
  await delay(520);
  const path = resolve(output, name + '.png');
  await rpc('captureWindow', {path, visibleFrameOnly:true, fixtureFrame:true});
  console.log(path);
}
try {
  const port = await waitFor(async () =>
    (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
  const endpoint = 'http://127.0.0.1:' + port;
  const targets = async () => (await fetch(endpoint + '/json/list')).json();
  browser = await connect((await (await fetch(endpoint + '/json/version')).json()).webSocketDebuggerUrl);
  async function pageAt(url) {
    const target = await waitFor(async () => (await targets()).find(t => t.url === url), url);
    const page = await connect(target.webSocketDebuggerUrl);
    pages.push(page);
    await waitFor(() => evaluate(page,
        'document.readyState === "complete" && [...document.images].every(i => i.complete && i.naturalWidth)'),
        'Rendered ' + url);
    return page;
  }
  const source = await pageAt(sourceUrl);
  await source.send('Page.bringToFront');
  await waitFor(async () => (await rpc('focusWindow', {focusFixture: true})).foreground, 'Browser foreground');
  await source.send('Page.bringToFront');
  const alternate = mode==='dark'?mainUrl:nightUrl;
  for(const url of [alternate,detailUrl,'chrome://new-tab-page-third-party/?skipWelcome=1']){
    await browser.send('Target.createTarget',{url,background:true});
  }
  const other=await pageAt(alternate);
  await pageAt(detailUrl);
  const info=await rpc('windowInfo');
  const buttons=()=>rpc('find',{controlType:'ControlType.Button',onlyVisible:true})
      .then(r=>r.items.filter(x=>x.rect.top>=info.client.top && x.rect.bottom<info.client.top+122));
  const controls=await waitFor(async()=>{
    const bs=await buttons();
    return bs.find(b=>b.name==='Боковая панель') && bs;
  },'Visible toolbar');
  await writeFile(join(output,'controls.json'),JSON.stringify(controls,null,2));
  async function press(b){
    assert(b,'No such control');
    const {rect}=b;
    await rpc('clickPoint',{x:Math.round((rect.left+rect.right)/2),y:Math.round((rect.top+rect.bottom)/2)});
    await delay(350);
  }
  async function toolbar(pattern) {
    const bs=await buttons();
    const button=bs.find(b=>pattern.test(b.name));
    if(!button)console.log(bs.map(x=>x.name).join(' / '));
    await press(button);
  }
  const key=(...keys)=>rpc('keys',{keys});
  const real=async pref=>{
    const t=await waitFor(async()=>(await targets()).find(x=>x.url.startsWith(pref)),pref);
    const p=await connect(t.webSocketDebuggerUrl);
    pages.push(p);return p;
  };
  await delay(600);
  await capture('tabs');
  await other.send('Page.bringToFront');
  await delay(600);
  await capture('tabs-switched');
  await source.send('Page.bringToFront');
  await delay(350);
  const size=()=>evaluate(source,'[innerWidth,innerHeight]');
  const initial=await size();
  await toolbar(/^Боковая панель$/);
  const tabType=r15?'TabItem':'Button';
  const tab=async label=>waitFor(async()=>(await rpc('find',{name:label,
    controlType:'ControlType.'+tabType,onlyVisible:true})).items.find(v=>
    v.rect.left>info.client.left+info.client.width/2 && v.rect.top>info.client.top+94),label,4200);
  const names=['Закладки','История','Загрузки','Группы'];
  let previous;
  const header=await waitFor(async()=>{
    const all=(await rpc('find',{controlType:'ControlType.'+tabType,onlyVisible:true})).items;
    const items=names.map(name=>all.find(b=>b.name===name &&
      b.rect.left>info.client.left+info.client.width/2 && b.rect.top>info.client.top+94));
    if(items.some(b=>!b))return;
    const current=JSON.stringify(items.map(b=>b.rect));
    if(previous===current)return items;
    previous=current;
    await delay(180);
  },'settled sidebar header',5500);
  if(r15){
    await writeFile(join(output,'switcher.json'),JSON.stringify(header,null,2));
    for(let i=1;i<header.length;i++){
      assert(header[i].rect.left>=header[i-1].rect.right,'Header labels overlap');
      assert.equal(header[i].rect.top,header[0].rect.top,'Misaligned tabs');
      assert(header[i].rect.width>30&&header[i].rect.right<=info.client.right,'Tab outside the frame');
    }
  }
  assert.deepEqual(await size(),initial,'Overlay may not resize web content');
  await capture('bookmarks');
  await toolbar(/^Расширения/);
  await capture('extensions');
  await key('ESC');
  await delay(230);
  if(r15){
    for (const [label,name] of [['История','history'],['Загрузки','downloads'],['Группы','groups']]){
      await press(await tab(label));
      if (name==='groups') {
        await waitFor(()=>item('Библиотека'),'Library heading');
        const action=await waitFor(()=>item('Усыпить фоновые','Button'),'Visible group controls');
        assert(action.rect.width>50 && action.rect.height>16 && action.rect.right<=info.client.right);
      }
      await capture(name);
    }
    await press(await tab('История'));
    await key('RIGHT');
    await delay(330);
    const focused=await tab('Загрузки');
    assert(focused.hasFocus, 'Right arrow focuses Downloads');
    await key('HOME');
    await delay(200);
    assert((await tab('Закладки')).hasFocus,'Home returns to Bookmarks');
    await key('END');
    await delay(200);
    assert((await tab('Группы')).hasFocus,'End focuses Groups');
  }
  await toolbar(/^Боковая панель$/);
  await delay(250);
  if(r15){
    await toolbar(/^Щит приватности|Инструменты сайта|Защита сайта/);
    const ext='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/';
    const pop=await real(ext+'popup.html');
    const position=await waitFor(()=>evaluate(pop,`(()=>{
      const e=document.getElementById('site-shot');
      if(!e?.offsetWidth||e.disabled||document.getElementById('site-host').textContent!=='atlas.localhost')return;
      const r=e.getBoundingClientRect();
      return {x:r.x+r.width/2,y:r.y+r.height/2};
    })()`),'Native action granted only to the fixture');
    await capture('shield');
    const png=await pop.send('Page.captureScreenshot');
    await writeFile(join(output,'shield-content.png'),Buffer.from(png.data,'base64'));
    assert.equal(await evaluate(source,'location.href'),sourceUrl);
    for(const type of ['mousePressed','mouseReleased']){
      await pop.send('Input.dispatchMouseEvent',{type,...position,button:'left',clickCount:1});
    }
    const editor=await real(ext+'shot.html');
    const [width,height,pixel]=await waitFor(()=>evaluate(editor,`(()=>{
      const e=document.getElementById('image');
      if(!e || document.hidden || !e.offsetWidth || e.width<500)return;
      return [e.width,e.height,[...e.getContext('2d').getImageData(14,10,1,1).data]];
    })()`),'Visible native shot editor');
    console.log('Captured page',width,height,pixel);
    assert.deepEqual([width,height],initial);
    const expected=mode==='dark'?[56,32,61]:[246,243,235];
    assert(pixel.slice(0,3).every((v,i)=>Math.abs(v-expected[i])<6),'The captured pixels belong to the synthetic page');
    await capture('screenshot-editor');
    await source.send('Page.bringToFront');
    await delay(180);
    await key('CTRL','L');
    await key('CTRL','SHIFT','K');
    await waitFor(()=>item('Поиск в палитре команд'),'Palette');
    {
      for(const [text,expected] of [['скан','Текст с изображения или PDF'],['PDF','Текст с изображения или PDF'],
        ['сжать','Запись экрана'],['обрезать','Запись экрана'],['отметка','Блокнот'],['рабочее окно','Проекты']]){
        await rpc('typeText',{text});
        await waitFor(async()=>(await rpc('find',{nameContains:expected,onlyVisible:true})).items.length>0, 'Command '+text,3500);
        await key('CTRL','A');
        await key('BACKSPACE');
      }
    }
    await rpc('typeText',{text:'Блокнот'});
    await delay(350);
    await capture('notes-command');
    await key('ENTER');
    const notes=await real(ext+'notebook.html');
    await waitFor(()=>evaluate(notes,"document.readyState==='complete' && !document.hidden"),'Opened notebook');
  }
  console.log('PASS',mode,'native frame, site colors, overlay, extension menu'+(r15?', keyboard, screenshot pixels and notebook':''));
} catch (error) {
  console.error(error.message);
  try {
    await rpc('captureWindow', {path: resolve(output, 'capture-error.png')});
  } catch (diagnostic) {
    console.error('Could not capture the failed browser window: ' + diagnostic.message);
  }
  process.exitCode = 1;
} finally {
  await closeNativeTestBrowser(proc, browser, pages, uia);
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  await removeNativeTestProfile(profile);
}
