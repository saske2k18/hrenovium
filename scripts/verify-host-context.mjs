// Read-only internal-page diagnostics. Run from the HrenOvium repository.
// node verify-host-context.mjs <chrome.exe> <report directory>
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, writeFile, readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
const helper = name => import(pathToFileURL(resolve('scripts', name + '.mjs')));
const {connect, evaluate, waitFor} = await helper('chromium-test-cdp');
const {closeNativeTestBrowser, removeNativeTestProfile} = await helper('native-browser-uia');
const [exe, out] = process.argv.slice(2);
assert(exe && out);
await mkdir(out, {recursive:true});
const bounded = (p, ms=4200) => Promise.race([p,delay(ms, 0, {ref:false}).then(()=>{throw Error('timeout')})]);

async function isolated(run) {
  const profile = await mkdtemp(join(tmpdir(), 'hr-host-context-'));
  const child = spawn(resolve(exe), [
    '--headless=new','--window-size=1280,820','--no-default-browser-check',
    '--disable-sync','--disable-background-networking','--no-first-run',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--no-pings','--mute-audio','--lang=ru','--user-data-dir='+profile,
    '--remote-debugging-port=0','about:blank'
  ], {stdio:'ignore', windowsHide:true});
  const clients = [];
  let browser;
  try {
    const endpoint = await waitFor(async ()=>'http://127.0.0.1:'+
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP');
    browser = await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
    const list = async () => await (await fetch(endpoint+'/json/list')).json();
    const open = async () => {
      const {targetId} = await bounded(browser.send('Target.createTarget',{url:'about:blank'}));
      const info = await waitFor(async()=>(await list()).find(t=>t.id===targetId),'target');
      const p = await connect(info.webSocketDebuggerUrl);
      clients.push(p);
      await p.send('Network.enable');
      await p.send('Network.setBlockedURLs',{urls:['http://*','https://*','ws://*','wss://*','ftp://*']});
      return {p,targetId};
    };
    await run({open, list, browser});
  } finally {
    await closeNativeTestBrowser(child, browser, clients);
    await removeNativeTestProfile(profile);
  }
}
async function hiddenPopup(browser) {
  const {targetInfos} = await browser.send('Target.getTargets',{filter:[{}]});
  const found = targetInfos.find(t=>t.url==='chrome://omnibox-popup.top-chrome/');
  if(!found)return {preloaded:false};
  const {sessionId} = await bounded(browser.send('Target.attachToTarget',{targetId:found.targetId,flatten:false}));
  try {
    const reply=Promise.withResolvers();
    browser.on('Target.receivedMessageFromTarget',e=>{
      if(e.sessionId!==sessionId)return;
      const msg=JSON.parse(e.message);
      if(msg.id===1)reply.resolve(msg.result?.result?.value);
    });
    const expression='('+popupState.toString()+')()';
    await browser.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,returnByValue:true}})});
    return {preloaded:true,...await bounded(reply.promise)};
  } finally {
    await browser.send('Target.detachFromTarget',{sessionId}).catch(()=>{});
  }
}

// Measure descendants even under a zero-height host or display:contents.
// No values, URLs from the page, arbitrary labels or text leave this function.
function readState(key) {
  function visible(el) {
    if (!el?.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
    const rect=el.getBoundingClientRect();
    return rect.width>0 && rect.height>0 && rect.right>0 && rect.bottom>0 &&
      rect.left<innerWidth && rect.top<innerHeight;
  }
  const elements=[];
  let roots=0;
  function collect(root) {
    for (const el of root.querySelectorAll('*')) {
      elements.push(el);
      if (el.shadowRoot) {
        roots++;
        collect(el.shadowRoot);
      }
    }
  }
  collect(document);
  const any = css => elements.some(el=>el.matches(css)&&visible(el));
  const all = css => elements.filter(el=>el.matches(css)&&visible(el));
  const has = css => elements.some(el=>el.matches(css));
  const titled = css => all(css).some(el=>!!el.textContent.trim());
  const focusable = css => all(css).some(el=>el.tabIndex>=0 && !el.disabled);
  const signal = {};
  switch (key) {
    case 'apps':
      signal.shadowList = has('app-list');
      signal.emptyNotice = has('app-home-empty-page') && titled('.container p');
      signal.installHelp = focusable('.container a') && titled('cr-button');
      signal.noApps = !has('app-item');
      break;
    case 'blob-internals':
      signal.emptyMessage = document.body?.innerText.trim()==='No available blob data.';
      break;
    case 'blob-held':
      signal.mime = document.body?.innerText.includes('application/x-hr-fixture');
      signal.finished = document.body?.innerText.includes('BlobStatus::DONE');
      signal.entries = any('li');
      break;
    case 'internals':
      signal.headers = all('h3').length>=2;
      signal.sections = all('pre').length>=2;
      signal.serviceState = titled('pre');
      break;
    case 'net-internals':
      signal.tabs = all('#tab-list a').length>=3;
      signal.eventsNotice = titled('#events-view-tab-content');
      signal.exportLink = focusable('#events-view-tab-content a[href^="chrome://net-export"]');
      break;
    case 'profile-picker':
      signal.realCard = any('profile-card') && focusable('#profileCardButton');
      signal.pickerHeading = titled('h1');
      signal.addProfile = focusable('#addProfile');
      signal.profileInput = any('#nameInput');
      break;
    case 'profile-customization':
      signal.nameField = any('#nameInput') && focusable('input');
      signal.palette = any('cr-theme-color-picker') && any('cr-theme-color');
      signal.done = titled('#doneButton');
      break;
    case 'support-tool':
      signal.issueForm = any('issue-details') && titled('h1');
      signal.description = any('#description') && focusable('textarea');
      signal.contactField = any('select') && any('.support-case-id');
      signal.nextStep = titled('#continueButton');
      break;
    case 'support-generator':
      signal.form = has('url-generator') && titled('h1') && any('#caseIdInput');
      signal.sourceChoices = all('cr-checkbox').length>2;
      signal.selection = any('#selectAllCheckbox');
      break;
    case 'dino': {
      const canvas=document.querySelector('.runner-container canvas.runner-canvas');
      signal.canvas = visible(canvas) && canvas.width>0 && canvas.height>0;
      signal.runner = focusable('.runner-container[role=application][aria-label]');
      signal.liveRegion = has('.offline-runner-live-region[aria-live]');
      signal.offlineDocument = location.protocol==='chrome-error:' && has('.offline');
      if (signal.canvas) {
        const pixels=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;
        signal.drawn = new Set(new Uint32Array(pixels.buffer)).size>=2;
      }
      break;
    }
    case 'grouped':
      signal.history = any('history-app');
      signal.groups = any('history-clusters');
      signal.tabs = any('cr-tabs');
      break;
    case 'newtab':
      signal.startPage = location.host==='new-tab-page-third-party';
      signal.startContent = focusable('#query') ||
        (any('dialog#welcome[open]') && focusable('#welcome-skip-btn'));
      break;
    case 'newtab-footer':
      signal.app = has('new-tab-footer-app');
      signal.noticeOrControls = any('#infoContainer button,#infoContainer p,ntp-customize-buttons');
      break;
  }
  const ready = document.readyState==='complete' && !document.hidden &&
    Object.keys(signal).length>0 && Object.values(signal).every(Boolean);
  return {ready, roots, signal, overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth)};
}
function popupState() {
  const app = document.querySelector('omnibox-popup-app');
  return {loaded:document.readyState==='complete', hidden:document.hidden,
    mounted:!!app?.shadowRoot, height:innerHeight};
}

const checks = [];
const errors=[];
const sampleKeys = [
  ['apps','apps/'], ['profile-picker','profile-picker/'],
  ['profile-customization','profile-customization/'], ['net-internals','net-internals/'],
  ['support-tool','support-tool/'], ['support-generator','support-tool/url-generator'],
  ['internals','internals/session-service'], ['dino','dino/'],
  ['newtab','newtab/'], ['newtab-footer','newtab-footer/'],
  ['grouped','history/grouped']
];
const samples = [[1280,820,'light'],[1440,820,'dark']];

async function visit(p, key, path) {
  const requested='chrome://'+path;
  const nav = await bounded(p.send('Page.navigate',{url:requested}));
  let same=false;
  if (key==='dino') {
    const {frameTree}=await p.send('Page.getFrameTree');
    const {currentIndex,entries}=await p.send('Page.getNavigationHistory');
    same = nav.errorText==='net::ERR_INTERNET_DISCONNECTED' &&
      frameTree.frame.unreachableUrl===requested && entries[currentIndex]?.url===requested;
  } else {
    const dest = key==='newtab'?'chrome://new-tab-page-third-party/':requested;
    const valid = 'document.readyState==="complete" && location.href.split("#")[0]==='+JSON.stringify(dest);
    same = !nav.errorText && !!await waitFor(()=>evaluate(p,valid),'route',2700).catch(()=>false);
  }
  if(!same) return {key, matched:false, ready:false};
  const expression = '('+readState.toString()+')('+JSON.stringify(key)+')';
  const results=[];
  for(const [width,height,theme] of samples) {
    await p.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
    await p.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
    await delay(220);
    let s;
    await waitFor(async()=>{
      s = await bounded(evaluate(p,expression));
      return s.ready;
    },key,key==='newtab-footer'?300:1700).catch(()=>false);
    if (s?.ready && ['apps','net-internals'].includes(key)) {
      // Only the static empty applications list and removed viewer notice.
      // No profile cards, service logs, blobs, help requests or URL records.
      const file=key+'-'+theme+'.png';
      const {data}=await bounded(p.send('Page.captureScreenshot',{format:'png'}));
      await writeFile(join(out,file),Buffer.from(data,'base64'));
      s.image=file;
    }
    results.push({width,height,theme,...s});
  }
  return {key,matched:same,ready:results.every(r=>r.ready),results};
}

async function runCase(ctx,key,path) {
  const {p,targetId}=await ctx.open();
  try {
    checks.push(await bounded(visit(p,key,path),11000));
  } catch {
    errors.push(key);
  } finally {
    await bounded(ctx.browser.send('Target.closeTarget',{targetId})).catch(()=>{});
  }
}

async function blobs(ctx) {
  const producer = await ctx.open();
  try {
    await runCase(ctx,'blob-internals','blob-internals/');
    const token = await evaluate(producer.p,'URL.createObjectURL(new Blob(["Fixture data."],{type:"application/x-hr-fixture"}))');
    try {
      await runCase(ctx,'blob-held','blob-internals/');
    } finally {
      await evaluate(producer.p,'URL.revokeObjectURL('+JSON.stringify(token)+')');
    }
  } finally {
    await ctx.browser.send('Target.closeTarget',{targetId:producer.targetId});
  }
  await delay(420);
  await runCase(ctx,'blob-internals','blob-internals/');
}

await isolated(async ctx=>{
  await blobs(ctx);
  for (const [k,p] of sampleKeys.slice(0,8)) await runCase(ctx,k,p);
});
await isolated(async ctx=>{
  await delay(750);
  try {
    checks.push({key:'popup',...await hiddenPopup(ctx.browser)});
  } catch { errors.push('popup'); }
  for (const [k,p] of sampleKeys.slice(8)) await runCase(ctx,k,p);
});

// Classification is intentionally separate from routes.csv. The list is fixed,
// and the script never navigates to a URL read from an inventory or report.
const selected = key => checks.filter(c=>c.key===key);
const ok = key => selected(key).length>0 && selected(key).every(c=>c.ready);
const hosts = [];
function record(name,status,note,dependencies=[],isolated=false) {
  const scheme = isolated?'chrome-untrusted':'chrome';
  hosts.push({url:scheme+'://'+name+'/',status,note,checks:dependencies});
}
for(const [host,note] of [
  ['apps','Виден экран пустого списка приложений со справочной ссылкой.'],
  ['blob-internals','Пустое хранилище, готовый Blob с тестовым MIME-типом и пустое хранилище после отзыва URL и закрытия создавшей его вкладки.'],
  ['net-internals','Видны вкладки, сообщение о снятом просмотрщике событий и ссылка на встроенный экспорт. Экспорт не запускался.'],
  ['profile-picker','Заголовок, карточка тестового профиля, кнопка профиля, поле имени и кнопка создания нового профиля. Выбор не выполнялся.'],
  ['profile-customization','Видны поле имени, палитра и кнопка завершения. Изменения не сохранялись.'],
  ['support-tool','Видна штатная форма обращения. Сбор, копирование и отправка данных не запускались.']
]) {
  const blob = host==='blob-internals';
  const passed = ok(host) && (!blob || (ok('blob-held') && selected(host).length===2));
  record(host,passed?'direct':'incomplete',passed?note:'Проверка содержимого не пройдена.',
    blob?[host,'blob-held']:[host]);
}
record('dino',ok('dino')?'offline-runner':'incomplete',ok('dino')?
  'Ожидаемая ошибка офлайн-навигации. Адрес подтверждён в истории навигации и дереве фреймов. Видны поле с отрисованными пикселями и элемент с ролью application. Игра не запускалась.':
  'Игровое поле не подтверждено.',['dino']);
record('internals',ok('internals')?'subroute':'incomplete',ok('internals')?
  'Открыт chrome://internals/session-service с двумя секциями. Корневой URL не засчитан.':
  'Маршрут службы сеансов не подтвердился.',['internals']);
record('app-settings',ok('apps')?'prerequisite-missing':'untested',
  'Требуется идентификатор установленного веб-приложения. Установка в Windows не выполнялась.',['apps']);
record('history-clusters-side-panel.top-chrome',ok('grouped')?'related-only':'untested',
  'Проверен только раздел chrome://history/grouped. Он не подтверждает открытие отдельной боковой панели.',['grouped']);
const footer = selected('newtab-footer')[0];
record('newtab-footer',ok('newtab-footer')?'direct':footer?.results?.every(s=>s.signal?.app)?'shell':'incomplete',
  ok('newtab-footer')?'Видны элементы футера.':
  'Новая вкладка HrenOvium проверена отдельно. Для адреса футера видимые элементы управления не подтверждены.',
  ['newtab','newtab-footer']);
const popup = selected('popup')[0];
record('omnibox-popup.top-chrome',popup?.mounted && popup?.hidden?'hidden-preload':'unconfirmed',
  popup?.mounted && popup?.hidden ? 'Предзагружена штатная скрытая панель браузера. Видимые подсказки не проверены.' :
  'Видимая панель подсказок не подтверждена.',['popup']);
const skipped = {
  'actor-overlay':'Требуется активный сеанс управления вкладкой.',
  'chrome-signin':'Вход в учётную запись исключён из проверки.',
  'constrained-test':'Для адреса без родительского диалога исходный аудит получил ERR_INVALID_URL.',
  'contextual-tasks':'Не запускался внешний контекст задач.',
  'history-sync-optin':'Не запрашивалось согласие на синхронизацию истории.',
  'managed-user-profile-notice':'Нет сеанса добавления управляемой учётной записи.',
  'signin-dice-web-intercept.top-chrome':'Нет события входа в аккаунт через сайт.',
  'signin-email-confirmation':'Не запускалось подтверждение адреса при входе.',
  'signin-error':'Не создавалась ошибка входа.',
  'signout-confirmation':'Нет активной учётной записи для выхода.',
  'view-cert':'Не открывался диалог сертификата с данными сайта или системного хранилища.'
};
for(const [host,reason] of Object.entries(skipped)) record(host,'not-run',reason);
for(const [host,reason] of Object.entries({
  glic:'Внешний сервис и сеанс помощника не запускались.',
  'lens-overlay':'Не выполнялись захват и передача изображения.',
  lens:'Не запускался поиск по изображению.',
  print:'Не создавалось задание печати. Корневая страница предварительного просмотра не подтверждает готовность вложенного документа.',
  'read-anything-side-panel.top-chrome':'Нет подтверждённого запуска встроенной панели чтения по команде окна браузера.'
})) record(host,'parent-required',reason,[],true);
hosts.sort((a,b)=>a.url.localeCompare(b.url));
assert.equal(new Set(hosts.map(h=>h.url)).size,28);
const totals = {};
for(const host of hosts) totals[host.status]=(totals[host.status]||0)+1;
const failures = [...new Set([...errors, ...checks.filter(c=>!['newtab-footer','popup'].includes(c.key) &&
  (!c.ready || c.results?.some(r=>r.overflow>1))).map(c=>c.key)])];
const extra = {supportUrlGenerator:ok('support-generator'),blobLifecycle:ok('blob-held')&&
    selected('blob-internals').length===2&&ok('blob-internals')};
const result = {totals,extra,failures,hosts,checks};
await writeFile(join(out,'host-context.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({totals,extra,failures}));
if(failures.length) process.exitCode=1;
