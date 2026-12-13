// From the repository root:
// node scripts/verify-home-r15.mjs CHROME_EXE OUT_DIR [--fixtures-only]
// No seed databases, borrowed favicons, browser-resource overrides or user data.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const {connect, evaluate, waitFor} = await import(
    pathToFileURL(resolve('scripts/chromium-test-cdp.mjs')));
const [exe,out,option] = process.argv.slice(2);
assert(exe && out && (!option || ['--fixtures-only','--liquid-glass'].includes(option)));
const fixturesOnly = option === '--fixtures-only';
await mkdir(out,{recursive:true});
const profile = await mkdtemp(join(tmpdir(),'hr-home15-'));
if (option === '--liquid-glass') {
  await writeFile(join(profile, 'Local State'), JSON.stringify({hrenovium:{glass_mode:1,glass_blur:25}}));
}
const report = {fixturesOnly, fixtures:{}, captures:[], passed:[]};
let phase = 'start';
const pass = label => { report.passed.push(label); console.log('PASS', label); };
const ntp = 'chrome://new-tab-page-third-party/?skipWelcome=1';
const bar = 'chrome://bookmarks/';
const labels = ('Прилив Полюс Ноты Кит Ветка Грани Верфь Фокус Орбита Книги Парус Зерно '+
    'Кедр Ветер Плёнка Лист Ритм Неон Палитра Камни Янтарь Перо Сад Дюны '+
    'Студия Обзор Маршрут Схемы Афиша Папки Карты Мир Видео Погода Порт Встречи '+
    'Театр Письма Курс Маяк Каркас Волна Наука Линии Проект Рецепты Сцена Архив '+
    'Поиск Тексты Задачи План Город Галерея Простор Звуки Свет Фото Бюро Кино '+
    'Снег Альбом Очерк Эфир Коллекция Метро Стиль Лаборатория').split(' ');
labels[55]='Очень длинное название для проверки читаемости и доступного полного заголовка';
const visits=48;
const images=[];
const iconHits=new Set(), pageHits=new Set();
let requests=0, rows=[], browser, page, child;
const server=createServer((req,res)=>{
  const path=req.url.match(/^\/(page|icon)\/(\d+)$/);
  if(!path || req.method!=='GET') {res.writeHead(404).end();return;}
  const index=Number(path[2]);
  if(!rows[index] || req.headers.host!==new URL(rows[index].url).host) {
    res.writeHead(404).end();return;
  }
  ++requests;
  if(path[1]==='icon') {
    iconHits.add(index);
    res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'public, max-age=3600'});
    res.end(images[index]);
  } else {
    pageHits.add(index);
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
    res.end('<!doctype html><meta charset=utf-8><title>'+rows[index].title+
      '</title><link rel="icon" sizes="64x64" type="image/png" href="/icon/'+index+'">'+
      '<main id="fixture" data-index="'+index+'">'+rows[index].title+'</main>');
  }
});

// Draw transparent PNG originals on a blank tab. The browser then obtains them
// normally through the <link rel=icon> in each local page.
function drawIcons(count) {
  const paths=[
    ['M3 32C22 30 18 2 48 9Q29 13 34 31T61 33C49 56 7 62 3 32Z','M9 35Q25 51 49 40Q22 57 9 35Z'],
    ['M32 1Q36 26 61 32Q36 36 32 63Q27 36 2 32Q27 26 32 1Z','M49 1Q50 11 60 12Q50 13 49 23Q47 13 38 12Q47 11 49 1Z'],
    ['M19 15L54 5V43A11 9 0 1 1 46 34V19L27 25V49A11 9 0 1 1 19 41Z','M22 18L51 10V14L22 22Z'],
    ['M2 32Q15 16 31 25Q49 36 50 21Q39 21 41 8Q53 9 54 18Q55 7 63 8Q64 18 57 22Q57 55 27 54Q7 53 2 32Z','M11 41Q26 52 47 39Q32 61 11 41Z M14 31a3 3 0 1 0 6 0a3 3 0 1 0-6 0'],
    ['M9 56Q9 11 56 6Q60 47 22 49L45 18Q25 33 16 59Z','M15 36Q18 19 38 14Q23 19 15 36Z'],
    ['M2 24L16 7H48L62 24L32 60Z','M16 7L24 24H2ZM48 7L40 24H62ZM24 24H40L32 60Z'],
    ['M4 35L32 45L61 35Q56 56 33 58Q10 56 4 35Z M28 5H35V39H28Z','M24 9L5 30L24 36Z M39 10L59 30L39 36Z'],
    ['M4 28V12Q4 5 12 5H27V13H12V28Z M37 5H52Q60 5 60 12V28H52V13H37Z M4 36H12V51H27V59H12Q4 59 4 52Z M37 51H52V36H60V52Q60 59 52 59H37Z','M19 32a13 13 0 1 0 26 0a13 13 0 1 0-26 0'],
    ['M10 32a22 22 0 1 0 44 0a22 22 0 1 0-44 0','M1 43Q-1 35 15 26Q3 40 14 38Q59 25 51 17Q76 22 46 37Q8 54 1 43Z'],
    ['M3 9Q16 6 29 15V57Q16 48 3 51Z M35 15Q48 6 61 9V51Q48 48 35 57Z','M9 16L24 21V26L9 21Z M41 21L55 16V21L41 26Z'],
    ['M5 45L33 3V45Z M5 51H60L50 59H14Z','M39 14L60 45H39Z'],
    ['M5 52Q1 23 23 10Q41-1 55 11Q29 15 31 33Q31 54 12 58Z','M13 59Q39 49 37 32Q35 18 58 11Q64 46 41 55Q30 61 13 59Z']
  ];
  const colors=['#037dee','#ffffff','#ff456c','#167bbf','#09a66e','#9050fd','#fc7c29',
    '#fa4b50','#2d54e9','#d57424','#12acaf','#7a51cc','#16b36c','#477bff','#ff5289','#25746f'];
  const canvas=document.createElement('canvas');
  canvas.width=canvas.height=64;
  const g=canvas.getContext('2d',{willReadFrequently:true});
  return Array.from({length:count},(_,i)=>{
    g.clearRect(0,0,64,64);
    const color=colors[(i+Math.floor(i/12)*3)%colors.length];
    const [main,detail]=paths[i%paths.length];
    g.fillStyle=color;
    g.fill(new Path2D(main));
    g.fillStyle=color==='#ffffff'?color:'#fff';
    g.globalAlpha=color==='#ffffff'?1:.71;
    g.fill(new Path2D(detail));
    g.globalAlpha=1;
    const pixels=g.getImageData(0,0,64,64).data;
    let opaque=0,clear=0,white=0;
    for(let n=0;n<pixels.length;n+=4) {
      if(pixels[n+3]===0)clear++;
      if(pixels[n+3]===255) {
        opaque++;
        if(pixels[n]===255&&pixels[n+1]===255&&pixels[n+2]===255)white++;
      }
    }
    return {image:canvas.toDataURL('image/png').split(',')[1],opaque,clear,white};
  });
}
const read=expr=>evaluate(page,expr);
const run=(fn,...values)=>read('('+fn.toString()+')(...'+JSON.stringify(values)+')');
const when=(fn,label,ms=12000)=>waitFor(()=>run(fn),label,ms);
async function go(url) {
  const result=await page.send('Page.navigate',{url,transitionType:'typed'});
  assert(!result.errorText,'navigation');
  await waitFor(()=>run(url=>location.href===url&&document.readyState==='complete',url),'document');
}
async function seed() {
  phase='fixture images';
  await go('about:blank');
  const generated=await run(drawIcons,labels.length);
  assert(generated.every(i=>i.clear>650 && i.opaque>160));
  assert.equal(generated[1].white,generated[1].opaque);
  images.push(...generated.map(v=>Buffer.from(v.image,'base64')));
  phase='bookmark insertion';
  await go(bar);
  await when(()=>!!chrome.bookmarks?.create,'bookmarks API');
  const inserted=await run(async entries=>{
    for(const entry of entries)await chrome.bookmarks.create({parentId:'1',...entry});
    return (await chrome.bookmarks.getChildren('1')).filter(v=>v.url).length;
  },rows);
  assert.equal(inserted,rows.length);
  phase='real page visits';
  for(let i=0;i<visits;i++) {
    await go(rows[i].url);
    await waitFor(()=>iconHits.has(i),'favicon '+i,5500);
    await delay(80);
  }
  await delay(420);
  assert.equal(pageHits.size,visits);
  assert.equal(iconHits.size,visits);
  report.fixtures={bookmarks:inserted,visits:pageHits.size,icons:iconHits.size,
                   whiteMonochrome:true,transparent:true};
  pass('real local visits, bookmarks and icon responses');
}
async function fixtureCollections() {
  phase='local icon cache';
  await go(ntp);
  const oldRequests=requests;
  for(const name of ['bookmarks','frequent','recent']) {
    await waitFor(()=>run(key=>{
      const button=document.querySelector('nav [data-collection="'+key+'"]');
      if(!button)return false;
      button.click();
      return true;
    },name),'collection button');
    const data=await waitFor(()=>run(()=>{
      const links=[...document.querySelectorAll('#collection-list a.site-card-link')];
      const images=links.map(a=>a.querySelector('img.site-icon')).filter(Boolean);
      // A broken image becomes complete before the error event replaces it
      // with the local fallback. Wait for one resolved mark per link.
      return links.length && images.every(i=>i.complete && i.naturalWidth>0) &&
          links.every(a=>a.querySelector('img.site-icon,.site-missing')) && {
        links:links.length,decoded:images.filter(i=>i.naturalWidth>0).length,
        missing:links.filter(a=>a.querySelector('.site-missing')).length,
        local:images.every(i=>i.src.startsWith('chrome://favicon2/')),
        white:links.some(a=>a.href.endsWith('/page/1')&&a.querySelector('img')?.naturalWidth>0)
      };
    }),name);
    report.fixtures[name+'Collection']=data;
    assert.equal(data.links,name==='bookmarks'?rows.length:visits,name+' page count');
    assert.equal(data.decoded,visits,name+' favicon cache');
    const natural=await read('[...document.querySelectorAll("#collection-list img.site-icon")].map(i=>i.naturalWidth)');
    assert(natural.every(n=>n===64),'preserve full 64px icons in '+name+' got '+[...new Set(natural)]);
    assert(data.local&&data.white);
    if(name==='bookmarks') {
      assert.equal(data.missing,rows.length-visits);
      assert(await run(entries=>[...document.querySelectorAll('#collection-list a.site-card-link')]
          .every((a,i)=>a.href===entries[i].url&&a.querySelector('.site-name').textContent===entries[i].title),
          rows),'bookmark order and titles');
    }
  }
  assert.equal(requests,oldRequests,'favicon rendering must not contact sites');
  pass('cached local favicons and browser collections');
}

const nav='nav.collections ';
const saved='[aria-labelledby="home-bookmarks"] ';
const first=saved+'.home-sites li > a';
const focus=async selector=>{
  assert(await run(s=>{
    const el=document.querySelector(s);
    el?.focus();
    return !!el && el===document.activeElement;
  },selector),selector);
};
const key=async key=>{
  const code={Tab:9,Enter:13,Escape:27,PageUp:33,PageDown:34,End:35,Home:36,
    ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40}[key];
  for(const type of ['keyDown','keyUp']) {
    await page.send('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code,
      ...(key==='Enter'&&type==='keyDown'?{text:'\r'}:{})});
  }
};
const enter=async selector=>{await focus(selector);await key('Enter');};
const route=async name=>enter(nav+'[data-collection="'+name+'"]');
const screenshot=async name=>{
  const {data}=await page.send('Page.captureScreenshot',{format:'png'});
  const png=Buffer.from(data,'base64');
  const [width,height]=await read('[innerWidth,innerHeight]');
  assert.equal(png.readUInt32BE(16),width);
  assert.equal(png.readUInt32BE(20),height);
  await writeFile(join(out,name+'.png'),png);
  report.captures.push({name,width,height});
};
async function size(width,height,scheme,forced=false,motion='reduce') {
  await page.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
  await page.send('Emulation.setEmulatedMedia',{features:[
    {name:'prefers-color-scheme',value:scheme},
    {name:'prefers-reduced-motion',value:motion},
    {name:'forced-colors',value:forced?'active':'none'},
  ]});
  await delay(240);
  await read('document.fonts.ready.then(()=>true)');
}
function measureDock() {
  const issues=[];
  const nav=document.querySelector('nav.collections');
  const controls=[...nav.querySelectorAll('button,a')];
  const rect=e=>e.getBoundingClientRect();
  const inside=(a,b)=>a.width>0&&a.height>0&&a.left>=b.left-1&&a.right<=b.right+1&&a.top>=b.top-1&&a.bottom<=b.bottom+1;
  const overlap=(a,b)=>a.left<b.right-1&&a.right>b.left+1&&a.top<b.bottom-1&&a.bottom>b.top+1;
  const viewport={left:0,top:0,right:innerWidth,bottom:innerHeight};
  const check=(v,why)=>{if(!v&&!issues.includes(why))issues.push(why);};
  check(inside(rect(nav),viewport)&&!overlap(rect(nav),rect(document.querySelector('#home-three-cols'))),'dock outside or covering columns');
  check(controls.length===10&&controls.at(-1)?.href==='chrome://settings/#layout-title','dock destinations');
  check(controls.filter(e=>e.getAttribute('aria-pressed')==='true').length===1&&
      controls[0].getAttribute('aria-pressed')==='true','home selection');
  for(const [i,e] of controls.entries()) {
    const r=rect(e), icon=e.querySelector('svg[aria-hidden=true]'),text=e.querySelector('span');
    check(inside(r,rect(nav))&&!!icon?.querySelector('path')&&inside(rect(icon),r)&&!!e.getAttribute('aria-label'),'dock icon');
    check(!controls.slice(i+1).some(other=>overlap(r,rect(other))),'dock overlap');
    check(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button,a')===e,'dock blocked');
    if(innerWidth>1040)check(inside(rect(text),r)&&text.scrollWidth<=text.clientWidth+1&&text.clientHeight>=12,'dock label');
    else check(text.clientWidth<=1&&!!e.title,'compact dock label');
  }
  const lines=controls.filter(e=>e.offsetTop>controls[0].offsetTop+12).length;
  check(lines===(innerWidth<=560?5:0),'dock row count');
  const columns=[...document.querySelectorAll('.home-column')];
  const dense=columns.every(e=>e.querySelector('.home-sites'));
  const root=document.querySelector('#home-three-cols');
  for(const col of columns){
    for(const action of col.querySelectorAll('.home-quiet button,.home-quiet a'))check(inside(rect(action),rect(col)),'empty action clipped');
    if(col.querySelector('.home-quiet')){
      const hint=col.querySelector('.home-quiet p');
      check(hint.innerText.length>0&&inside(rect(hint),rect(col)),'empty hint');
    }
    check(inside(rect(col),rect(root))&&col.scrollHeight<=col.clientHeight+1&&col.scrollWidth<=col.clientWidth+1,'column bounds');
  }
  if(dense){
    const widths=columns.map(e=>rect(e.querySelector('.home-sites')).width);
    check(Math.max(...widths)-Math.min(...widths)<1,'unequal grid widths');
  }
  check(document.scrollingElement.scrollHeight<=innerHeight+1&&document.scrollingElement.scrollWidth<=innerWidth+1,'page overflow');
  return issues;
}
async function dockKeyboard() {
  phase='dock keyboard';
  await focus(nav+'[data-collection=home]');
  await key('ArrowLeft');
  assert.equal(await read('document.activeElement.id'),'personal-settings-link');
  await key('ArrowRight');
  assert.equal(await read('document.activeElement.dataset.collection'),'home');
  await key('End');
  assert.equal(await read('document.activeElement.id'),'personal-settings-link');
  await key('Home');
  await key('ArrowRight');
  assert.equal(await read('document.activeElement.dataset.collection'),'overview');
  await size(520,540,'light');
  await key('ArrowDown');
  assert.equal(await read('document.activeElement.dataset.collection'),'groups');
  await key('ArrowUp');
  assert.equal(await read('document.activeElement.dataset.collection'),'overview');
  await key('Home');
  pass('one- and two-row dock, wrapping, keyboard and settings destination');
}

async function empty() {
  phase='empty home';
  await size(1440,800,'light');
  await go(ntp);
  await when(()=>document.querySelectorAll('.home-column .home-quiet').length===3,'empty');
  assert(await read('!document.querySelector("[data-collection=pinned],#quick-pins")'));
  assert(await read('document.querySelector("#manage-shortcuts").hidden'));
  assert(await read('document.querySelector(".home-quiet a").href==="chrome://settings/#import-title"'));
  await screenshot('home-empty');
  for(const [w,h,mode] of [[1440,800,'light'],[1280,650,'dark'],[680,740,'light'],[520,540,'dark']]) {
    await size(w,h,mode);
    assert.deepEqual(await run(measureDock),[]);
    if(mode==='dark')await screenshot('home-empty-'+w+'-'+mode);
  }
  await dockKeyboard();
  await size(1440,800,'light');
  await enter('.home-quiet button');
  await when(()=>document.querySelector('#pin-dialog').open&&document.activeElement.id==='pin-url','add');
  await key('Escape');
  await when(()=>!document.querySelector('#pin-dialog').open&&document.activeElement.matches('.home-quiet button'),'escape');
  await key('Enter');
  await when(()=>document.activeElement.id==='pin-url','reopen');
  // Reopen within one task. The first queued close must not clear the new target.
  assert(await run(()=>new Promise(resolve=>{
    const d=document.querySelector('#pin-dialog');
    d.addEventListener('close',()=>resolve(d.open&&document.activeElement.id==='pin-url'),{once:true});
    d.close();
    document.querySelector('.home-quiet button').click();
  })));
  await page.send('Input.insertText',{text:rows[0].url});
  await key('Tab');
  assert.equal(await read('document.activeElement.id'),'pin-name');
  await page.send('Input.insertText',{text:'Любимый'});
  const before=requests;
  await key('Enter');
  await when(()=>!document.querySelector('#pin-dialog').open &&
      document.querySelector('.home-name')?.textContent==='Любимый' &&
      !!document.querySelector('.home-sites .site-missing'),'shortcut without network');
  assert.equal(requests,before);
  assert(await run(url=>document.activeElement?.href===url,rows[0].url),'focus new link');
  assert.equal(await read('document.querySelectorAll(".home-quiet").length'),2);
  pass('empty add, Escape, keyboard submit and local fallback');
}
function measureHome() {
  const issues=[];
  const boxes=[...document.querySelectorAll('#home-three-cols > .home-column')];
  const headings=boxes.map(el=>el.getAttribute('aria-labelledby'));
  const check=(test,detail)=>{if(!test && !issues.includes(detail))issues.push(detail);};
  const rect=el=>el.getBoundingClientRect();
  const inside=(inner,outer)=>inner.width>0&&inner.height>0&&
      inner.left>=outer.left-1&&inner.top>=outer.top-1&&
      inner.right<=outer.right+1&&inner.bottom<=outer.bottom+1;
  const separate=(a,b)=>a.right<=b.left+1||b.right<=a.left+1||
      a.bottom<=b.top+1||b.bottom<=a.top+1;
  const viewport={left:0,top:0,right:innerWidth,bottom:innerHeight};
  const noScroll=(el,label)=>check(el.scrollHeight<=el.clientHeight+1&&
      el.scrollWidth<=el.clientWidth+1&&el.scrollTop===0&&el.scrollLeft===0,label);
  noScroll(document.scrollingElement,'document overflow');
  const root=document.querySelector('#home-three-cols');
  noScroll(root,'home overflow');
  const major=[document.querySelector('#search'),document.querySelector('nav.collections'),
    document.querySelector('#ntp-clock'),root]
      .filter(el=>el?.getClientRects().length).map(rect);
  major.forEach((r,i)=>{
    check(inside(r,viewport),'outside viewport');
    check(major.slice(i+1).every(other=>separate(r,other)),'major overlap');
  });
  const result=boxes.map((box,index)=>{
    const parent=rect(box);
    check(inside(parent,rect(root)),'column clipped');
    check(index===0||rect(boxes[index-1]).right<=parent.left+1,'column order');
    check(Math.abs(parent.top-rect(boxes[0]).top)<1,'column alignment');
    noScroll(box,'column overflow');
    const header=box.querySelector('header');
    const title=header.querySelector('h2 button');
    check(!!title.textContent&&title.offsetWidth>=title.scrollWidth-1&&
        title.offsetHeight>=title.scrollHeight-1,'title clipped');
    const controls=[...header.querySelectorAll('button,span')].filter(el=>el.getClientRects().length);
    controls.forEach((el,i)=>{
      check(inside(rect(el),parent),'header bounds');
      check(controls.slice(i+1).every(b=>separate(rect(el),rect(b))),'header overlap');
      if(el.matches('button'))check(!!el.getAttribute('aria-label'),'unnamed header control');
    });
    const list=box.querySelector('.home-sites');
    noScroll(list,'list overflow');
    check(inside(rect(list),parent)&&separate(rect(header),rect(list)),'list bounds');
    const links=[...list.querySelectorAll('li > a')];
    const rects=links.map(rect);
    let icons=0, placeholders=0, clamped=0;
    links.forEach((link,i)=>{
      const r=rects[i];
      check(inside(r,rect(list))&&inside(r,rect(link.parentElement)),'link clipped');
      check(rects.slice(i+1).every(other=>separate(r,other)),'link overlap');
      const name=link.querySelector('.home-name');
      const icon=link.querySelector('.site-icon,.site-missing');
      const hide=link.nextElementSibling;
      check(inside(rect(name),r)&&inside(rect(icon),r)&&separate(rect(icon),rect(name)),
            'icon or name clipped');
      check(hide.matches('.home-remove')&&hide.getAttribute('aria-label')?.includes(name.textContent)
          &&!!hide.querySelector('svg path')&&inside(rect(hide),r),'remove control');
      check(link.title.startsWith(name.textContent)&&name.textContent.length,'full label unavailable');
      if(name.scrollHeight>name.clientHeight+1) {
        ++clamped;
        check(getComputedStyle(name).webkitLineClamp!=='none','unexpected label clipping');
      }
      const style=getComputedStyle(icon);
      const tile=getComputedStyle(link);
      const active=document.querySelector('nav [aria-pressed=true]');
      const highlight=active.querySelector('.selection-light');
      const dock=getComputedStyle(highlight || active);
      if (!matchMedia('(forced-colors: active)').matches) {
        const focused=link.matches(':focus-visible');
        check((focused ? tile.outlineStyle==='solid'&&parseFloat(tile.outlineWidth)>=2&&
              tile.backgroundColor!==dock.backgroundColor : tile.backgroundColor===dock.backgroundColor)
              &&tile.borderRadius==='10px' && dock.borderRadius==='10px' &&
              highlight && highlight.offsetWidth===active.clientWidth &&
              highlight.offsetHeight===active.clientHeight &&
              dock.boxShadow!=='none' && tile.boxShadow!=='none',
              'compact shortcut and visible 10px selection filling the active button');
      }
      check(!icon.textContent.trim(),'no initials');
      check(icon.matches('img')||!!icon.querySelector('svg path'),'missing site glyph');
      check(/^rgba\(\d+, \d+, \d+, 0\)$/.test(style.backgroundColor)&&style.boxShadow==='none',
            'icon backdrop');
      if(icon.matches('img')) {
        icons++;
        const url=new URL(icon.src);
        check(url.protocol==='chrome:'&&url.host==='favicon2'&&
            url.searchParams.get('pageUrl')===link.href&&icon.complete&&icon.naturalWidth>0,
              'favicon missing or incorrect');
        check(style.objectFit==='scale-down'&&url.searchParams.get('nativeSize')==='1',
              'avoid artificial enlargement');
        check(style.filter.includes('drop-shadow'),'transparent icon edge contrast');
      } else placeholders++;
      const x=rect(icon).left+rect(icon).width/2,y=rect(icon).top+rect(icon).height/2;
      check(document.elementFromPoint(x,y)?.closest('a')===link,'blocked link');
    });
    const pages=header.querySelector('[role=status]').textContent;
    return {visible:links.length,icons,placeholders,clamped,pages,
      columns:parseInt(getComputedStyle(list).getPropertyValue('--home-columns'))};
  });
  return {issues,headings,result};
}
async function checkLayout(label) {
  phase=label;
  await when(()=>document.querySelectorAll('.home-sites').length===3&&
      [...document.querySelectorAll('.home-sites img')].every(i=>i.complete),'icon decode');
  const metrics=await run(measureHome);
  metrics.issues.push(...await run(measureDock));
  (report.layouts??=[]).push({label,...metrics});
  assert.deepEqual(metrics.headings,['home-bookmarks','home-frequent','home-recent']);
  assert(metrics.result.every(v=>v.visible>0&&v.columns>=1));
  assert.deepEqual(metrics.issues,[]);
  return metrics.result;
}
const indexOfFocus=()=>run(()=>Number(document.activeElement.pathname?.split('/').pop()??-1));
const homeReady=async()=>{
  await when(()=>!document.querySelector('#home-three-cols').hidden&&
      document.querySelectorAll('.home-sites li > a').length>0,'home');
  await delay(240);
};
async function browse() {
  phase='pagination';
  const btn=saved+'header > button';
  const previous=btn+':first-of-type',next=btn+':last-of-type';
  const links=()=>run(()=>[...document.querySelectorAll('[aria-labelledby="home-bookmarks"] li > a')]
      .map(a=>a.href));
  const initial=await links();
  assert(await run(s=>document.querySelector(s).disabled,previous));
  assert(await run(s=>!document.querySelector(s).disabled,next));
  assert(initial.length>=4&&initial.length<rows.length);
  const known=[];
  for(let turn=0;turn<rows.length;turn++) {
    await when(()=>[...document.querySelectorAll('.home-sites img')].every(i=>i.complete),'icons');
    const batch=await links();
    known.push(...batch);
    const count=Math.ceil(rows.length/initial.length);
    assert.equal(await run(s=>document.querySelector(s).textContent,saved+'header [role=status]'),
                 (turn+1)+' / '+count);
    if(turn===count-1)break;
    await enter(next);
    await delay(40);
  }
  assert.deepEqual(known,rows.map(r=>r.url));
  assert(await run(s=>document.activeElement.matches(s),previous));
  assert(await run(s=>document.querySelector(s).disabled,next));
  await screenshot('home-last-page');
  await checkLayout('last page and fallback placeholders');
  await enter(previous);
  await focus(first);
  await key('Home');
  assert.equal(await indexOfFocus(),0);
  const cols=await run(s=>parseInt(getComputedStyle(document.querySelector(s)).getPropertyValue('--home-columns')),first);
  for(const [name,index] of [['ArrowRight',1],['ArrowDown',cols+1],['ArrowUp',1],['ArrowLeft',0],
      ['PageDown',initial.length],['PageUp',0],['End',rows.length-1],['Home',0]]) {
    await key(name);
    assert.equal(await indexOfFocus(),index,name);
  }
  await key('PageDown');
  await size(680,740,'dark');
  assert.equal(await indexOfFocus(),initial.length,'focus after split resize');
  await key('Home');
  await size(1280,650,'light');
  assert.equal(await indexOfFocus(),0);
  await key('Tab');
  assert(await read('document.activeElement.matches(".home-remove")&&getComputedStyle(document.activeElement).opacity==="1"'));
  await screenshot('home-focused-remove');
  pass('all links exactly once, pagination controls, arrow keys and resize focus');
}

async function hideAndRestore() {
  phase='hide and restore';
  await key('Enter');
  await when(()=>document.activeElement.matches('.home-sites li > a') && !document.querySelector('#home-tools,#restore-hidden'),'focus stays on a site');
  const absent=()=>run(url=>![...document.querySelectorAll('.home-sites li > a')].some(a=>a.href===url),rows[0].url);
  assert(await absent());
  await screenshot('home-one-hidden');
  await checkLayout('one hidden');
  await page.send('Page.reload');
  await when(()=>!document.querySelector('#home-tools,#restore-hidden') &&
      document.querySelectorAll('.home-sites').length===3,'hidden after reload');
  assert(await absent());
  await go(bar);
  await when(()=>!!chrome.bookmarks?.getChildren,'check bookmarks');
  const retained=await run(async url=>(await chrome.bookmarks.getChildren('1'))
      .filter(item=>item.url===url).length,rows[0].url);
  assert.equal(retained,1);
  await go(ntp);
  await when(()=>document.querySelectorAll('.home-sites').length===3,'retained hiding');
  assert(await absent());
  await go('chrome://personal-settings/#appearance-title');
  await when(()=>document.querySelector('#restore-hidden')?.hidden===false,'settings command');
  assert(await read('document.querySelector("#restore-hidden").textContent.includes("(1)")'));
  await read('document.querySelector("#restore-hidden").scrollIntoView({block:"center",behavior:"instant"})');
  await screenshot('home-settings-restore');
  await enter('#restore-hidden');
  await when(()=>document.querySelector('#restore-hidden').hidden,'restored in settings');
  await go(ntp);
  await when(()=>!document.querySelector('#home-tools,#restore-hidden')&&
      document.querySelector('.home-name')?.textContent==='Прилив','restored');
  pass('hide, reload, bookmark retention and keyboard restore');
}
async function edit() {
  phase='bookmark editor roundtrip';
  await route('bookmarks');
  const ready=()=>waitFor(()=>run(n=>document.querySelectorAll('#collection-list a.site-card-link').length===n,
      rows.length),'merged bookmarks');
  await ready();
  assert(await run(url=>[...document.querySelectorAll('#collection-list a')].filter(a=>a.href===url).length===1,
      rows[0].url));
  await enter('#manage-shortcuts');
  await when(()=>document.querySelector('#manage-shortcuts').getAttribute('aria-pressed')==='true'&&
      document.querySelector('nav [data-collection=bookmarks]').getAttribute('aria-pressed')==='true'&&
      document.querySelector('#grid').offsetWidth>0&&document.querySelectorAll('#grid > li').length===12&&
      document.querySelector('#grid .site-name')?.textContent==='Любимый','editor');
  await when(()=>document.querySelector('#grid img.site-icon')?.naturalWidth>0,'editor favicon');
  await enter('#customize-tiles-btn');
  await enter('[data-cell="0"] .tile-size-bar button:nth-child(2)');
  assert(await read('document.querySelector("[data-cell=\\"0\\"]").dataset.tileSize==="2x1"'));
  await screenshot('bookmark-editor');
  await enter('#customize-tiles-btn');
  await enter('#manage-shortcuts');
  await ready();
  assert(await run(()=>document.activeElement.id==='manage-shortcuts'&&
      document.activeElement.getAttribute('aria-pressed')==='false'&&document.querySelector('#grid').hidden));
  await route('home');
  await homeReady();
  assert(await read('document.querySelector("#manage-shortcuts").hidden'));
  pass('real bookmark wins duplicate, editor keyboard entry and return');
}
async function home() {
  const requestCount=requests;
  await go(ntp);
  await homeReady();
  assert(await run(()=>[...document.querySelectorAll('nav.collections [data-collection]')].every(
      el=>el.getAttribute('aria-label')&&el.querySelector('svg[aria-hidden=true] path'))));
  for(const [w,h] of [[1920,940],[1440,800],[1280,650],[1041,625],[1000,700],[800,650],[680,740],[680,460],[520,540]]) {
    for(const mode of ['light','dark']) {
      const label='home-'+w+'x'+h+'-'+mode;
      phase=label;
      await size(w,h,mode);
      if (option === '--liquid-glass') {
        assert(await run(()=>getComputedStyle(document.querySelector('.home-sites li > a'))
            .backdropFilter.includes('blur(2.5px)')), 'glass preference on a populated page');
      }
      await screenshot(label);
      const data=await checkLayout(label);
      assert(data.every(c=>c.icons>0&&c.columns>=2),'dense rows');
      assert(data[0].icons>=2);
      assert(await run(()=>!!document.querySelector(
          '[aria-labelledby="home-bookmarks"] .home-sites li:nth-child(2) img.site-icon')));
    }
  }
  await size(1280,650,'dark',true);
  await screenshot('home-forced-dark');
  await checkLayout('forced colors dark');
  await size(1280,650,'light',true);
  await screenshot('home-forced-colors');
  await checkLayout('forced colors');
  await size(1280,650,'light');
  await browse();
  await hideAndRestore();
  await edit();
  assert.equal(requests,requestCount,'display, editing and hiding must be local');
  phase='keyboard navigation to real page';
  await enter(first);
  await when(()=>document.querySelector('#fixture')?.dataset.index==='0','opened local target');
  assert.equal(await read('location.href'),rows[0].url);
  pass('home keyboard link opens correct local destination');
}

async function largeLibrary() {
  phase='large library';
  await go(bar);
  await when(()=>!!chrome.bookmarks?.create,'bookmarks API');
  const extra=2000-rows.length;
  const prefix=rows[0].url.replace('/page/0','/extra/');
  const items=await run(async (n,prefix)=>{
    for(let i=0;i<n;i+=40) {
      await Promise.all(Array.from({length:Math.min(40,n-i)},(_,k)=>
        chrome.bookmarks.create({parentId:'1',title:'Материал '+(i+k),url:prefix+(i+k)})));
    }
    return (await chrome.bookmarks.getChildren('1')).filter(v=>v.url).map(v=>({id:v.id,url:v.url}));
  },extra,prefix);
  assert.equal(items.length,2000);
  const old=requests;
  await size(1280,650,'light');
  const start=performance.now();
  await go(ntp);
  await when(()=>document.querySelectorAll('.home-sites').length===3&&
      document.querySelectorAll('.home-sites li > a').length>0,'large library');
  report.large={bookmarks:items.length,initialMs:Math.round(performance.now()-start)};
  const metrics=await checkLayout('2000 bookmarks');
  const count=metrics[0].visible;
  assert(count>1&&count<=60);
  // The upstream WebUI endpoint returns at most 512 bookmark URLs.
  const pages=Math.ceil(512/count);
  assert.equal(metrics[0].pages,'1 / '+pages);
  await focus(first);
  await key('End');
  assert.equal(await read('document.activeElement.href'),items[511].url);
  await key('Home');
  assert.equal(await read('document.activeElement.href'),items[0].url);
  await when(()=>[...document.querySelectorAll('.home-sites img')].every(i=>i.complete),'ready');
  phase='unchanged and changed columns';
  const {targetId}=await browser.send('Target.createTarget',{url:bar,background:true});
  const base=(await fetch(endpointForTests+'/json/list').then(r=>r.json())).find(v=>v.id===targetId);
  const another=await connect(base.webSocketDebuggerUrl);
  const snapshot=()=>run(()=>{
    const columns=[...document.querySelectorAll('.home-sites')];
    const focused=document.activeElement;
    window.readUnchanged=()=>({same:columns.map(c=>c.isConnected),
      focused:focused===document.activeElement&&focused.isConnected});
  });
  const switchBack=async()=>{
    await page.send('Page.bringToFront');
    await when(()=>document.visibilityState==='visible','home visible');
  };
  try {
    await waitFor(()=>evaluate(another,'!!chrome.bookmarks?.update'),'second tab');
    await snapshot();
    await another.send('Page.bringToFront');
    await when(()=>document.hidden,'inactive');
    await switchBack();
    await delay(500);
    report.large.unchanged=await read('window.readUnchanged()');
    assert.deepEqual(report.large.unchanged,{same:[true,true,true],focused:true});
    await snapshot();
    await another.send('Page.bringToFront');
    await when(()=>document.hidden,'inactive');
    await evaluate(another,'chrome.bookmarks.update('+JSON.stringify(items[0].id)+',{title:"Справочник"}).then(()=>true)');
    const changedAt=performance.now();
    await switchBack();
    await when(()=>document.querySelector('.home-name')?.textContent==='Справочник','new bookmark title');
    report.large.refreshMs=Math.round(performance.now()-changedAt);
    report.large.changed=(await read('window.readUnchanged()')).same;
    assert.deepEqual(report.large.changed,[false,true,true]);
    assert.equal(requests,old);
    pass('2000 bookmarks, endpoint limit, stable focus and targeted refresh');
  } finally {
    another.close();
    await browser.send('Target.closeTarget',{targetId});
  }
}

let endpointForTests;
try {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  rows=labels.map((title,i)=>({title,url:'http://site'+i+'.test:'+port+'/page/'+i}));
  child=spawn(resolve(exe),['--headless=new','--no-default-browser-check','--no-first-run',
    '--disable-sync','--disable-background-networking','--no-proxy-server','--mute-audio',
    '--disable-renderer-backgrounding','--lang=ru','--user-data-dir='+profile,
    '--remote-debugging-port=0','--personal-update-feed=http://127.0.0.1:'+port+'/offline',
    '--host-resolver-rules=MAP *.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    'about:blank'],{stdio:'ignore',windowsHide:true});
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+
      (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  endpointForTests=endpoint;
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  const target=await waitFor(async ()=>(await (await fetch(endpoint+'/json/list')).json())
      .find(x=>x.type==='page' && x.webSocketDebuggerUrl),'initial page');
  page=await connect(target.webSocketDebuggerUrl);
  const filters=process.argv.includes('--filters');
  if(!fixturesOnly&&!filters)await empty();
  await seed();
  await fixtureCollections();
  if(filters){
    phase='collection layout';
    const baseline=process.argv.includes('--baseline');
    report.filters=[];
    for (const [w,h,mode] of [[1280,720,'dark'],[520,540,'light'],[1920,960,'light']]) {
      await size(w,h,mode,false,'no-preference');
      let anchor;
      for (const key of ['home','overview','bookmarks','recent','frequent','imported','groups','downloads','reading']) {
        const moving=await run(k=>{
          document.querySelector('nav [data-collection="'+k+'"]').click();
          return document.getAnimations().some(a=>a.effect.target.closest('nav') &&
              a.effect.getKeyframes().some(f=>f.transform?.includes('translate')));
        },key);
        await delay(380);
        const data=await run(()=>{
          const box=s=>{const r=document.querySelector(s).getBoundingClientRect();
            return [r.x,r.y,r.width,r.height].map(Math.round);};
          const picked=document.querySelector('nav [aria-pressed=true]');
          const tile=[...document.querySelectorAll('.home-sites li>a,.site-card-link')].find(e=>e.offsetWidth);
          const list=document.querySelector('#collection-list');
          const clip=list.getBoundingClientRect();
          const partial=[...list.querySelectorAll('.home-tile')].some(item=>{
            const r=item.getBoundingClientRect();
            return r.top<clip.bottom-1 && r.bottom>clip.bottom+1;
          });
          return {search:box('#search'),nav:box('nav'),radius:getComputedStyle(picked).borderRadius,
            partial,bottom:clip.bottom,
            tile:tile&&[tile.offsetWidth,tile.offsetHeight,getComputedStyle(tile).borderRadius],
            extra:document.documentElement.scrollWidth-innerWidth,
            active:picked.dataset.collection};
        });
        report.filters.push({w,h,key,moving,...data});
        if(w===1280||key==='overview'||key==='bookmarks')await screenshot('filter-'+w+'-'+key);
        anchor??=data;
        if(!baseline){
          assert.deepEqual(data.search,anchor.search,key);
          assert.deepEqual(data.nav,anchor.nav,key);
          assert.equal(data.active,key);
          assert(data.extra<=1);
          assert(!data.partial,key+' partial last row');
          assert(data.bottom<=data.nav[1]+1,key+' content overlaps dock');
          assert(parseFloat(data.radius)<=12);
          assert(moving,'missing motion '+key);
          if(['bookmarks','recent','frequent','overview'].includes(key))assert.equal(data.tile?.[2],'10px');
        }
      }
    }
    await size(1280,720,'dark',false,'no-preference');
    if(!baseline){
      const positions=await run(async ()=>{
        const indicator=document.querySelector('nav .selection-light');
        const x=()=>Math.round(indicator.getBoundingClientRect().x);
        const samples=[x()];
        document.querySelector('nav [data-collection=home]').click();
        const start=performance.now();
        while(performance.now()-start<340){
          await new Promise(resolve=>requestAnimationFrame(resolve));
          samples.push(x());
        }
        return samples;
      });
      assert(new Set(positions).size>=4,'selection should glide through intermediate positions');
      report.motion=positions;
    }
    await size(520,540,'light');
    const reduced=await run(()=>{
      for(const key of ['bookmarks','recent','home','reading','overview','frequent']){
        document.querySelector('nav [data-collection="'+key+'"]').click();
      }
      return document.getAnimations().filter(a=>a.effect.target.closest('nav')).length;
    });
    await delay(450);
    if(!baseline){
      assert.equal(reduced,0);
      assert(await read('!document.querySelector("#collection-list").hidden && document.querySelector("#collection-list").childElementCount>0 && document.querySelector("nav [aria-pressed=true]").dataset.collection==="frequent"'));
    }
    pass(baseline?'baseline captured':'nine filters, stable search and dock, shared tile shape, motion and reduced motion');
  }else if(!fixturesOnly){await home();await largeLibrary();}
} catch(error) {
  const line=error.stack?.match(/verify-home-r15\.mjs:(\d+):/)?.[1];
  report.failure={phase,reason:error.name,line:line&&Number(line)};
  console.error('FAIL',phase,error.name,line,error.message.slice(0,440));
  process.exitCode=1;
} finally {
  if(child && child.exitCode===null && child.signalCode===null) {
    const done=once(child,'exit');
    if(browser)void browser.send('Browser.close').catch(()=>{});
    await Promise.race([done,delay(8000,false,{ref:false})]);
    if(child.exitCode===null&&child.signalCode===null) {child.kill();await done;}
  }
  page?.close();browser?.close();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  await writeFile(join(out,'home-results.json'),JSON.stringify(report,null,2)+'\n');
  await rm(profile,{recursive:true,force:true,maxRetries:12,retryDelay:200});
}
