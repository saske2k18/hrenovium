// Real extension tab and real Chromium downloads on an isolated loopback fixture.
// No files outside the test profile or the requested output directory are needed.
import assert from 'node:assert/strict';
import {writeFile,readFile,mkdir,readdir,truncate} from 'node:fs/promises';
import {join,resolve,basename} from 'node:path';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {desktopFixture,respond,component,evaluate,waitFor,delay} from './desktop-fixture.mjs';

const [exe,out]=process.argv.slice(2);
const records=[],calls=[];
function check(label,result,expected=true) {
  records.push({label,result,expected});
  assert.deepEqual(result,expected,label);
  console.log('PASS',label);
}
const root='https://files.test/';
const other='https://tables.test/';
const bytes=Buffer.alloc(1146891);
for(let i=0;i<bytes.length;i++)bytes[i]=(i*37+11)&255;
const small=Buffer.from('Контрольный образец № 24.\n','utf8');
let active=0,peak=0,drop=true,version='1';
const downloads=(req,res)=>{
  const path=req.url.split('?')[0];
  const body=['/normal.txt','/simple.txt','/top.txt','/next.txt','/weak.txt'].includes(path)?small:bytes;
  const raw=req.headers.range;
  const r=/^bytes=(\d+)-(\d+)$/.exec(raw||'');
  const headers={'Accept-Ranges':'bytes','Content-Type':'application/octet-stream',
    'Content-Disposition':'attachment; filename="'+path.slice(1)+'"',
    'Cache-Control':'no-store','Access-Control-Allow-Origin':'*','Access-Control-Expose-Headers':'ETag,Content-Range',
    'ETag':path==='/weak.txt'?'W/"w"':path==='/changed.zip'?'"'+version+'"':'"q1"'};
  const from=r?+r[1]:0,to=r?Math.min(+r[2],body.length-1):body.length-1;
  calls.push({path,from,to,ifRange:req.headers['if-range']||'',range:!!r,cookie:!!req.headers.cookie,
    referrer:!!req.headers.referer});
  if(path==='/go.pdf'){
    res.writeHead(302,{Location:root+'hidden.exe'});res.end();return;
  }
  if(path==='/simple.txt'||!r){
    return respond(res,body,'application/octet-stream',200,headers);
  }
  if(path==='/large.pdf'){
    return respond(res,'x','application/octet-stream',206,{...headers,'Content-Range':'bytes 0-0/1073741825'});
  }
  if(from>to)return respond(res,'','text/plain',416);
  if(path==='/retry.zip'&&r && to>0 && drop){
    drop=false;
    res.writeHead(206, {...headers,'Content-Range':'bytes '+from+'-'+to+'/'+body.length,
      'Content-Length':String(to-from+1)});
    res.write(body.subarray(from,from+12));
    setTimeout(()=>res.destroy(),8);return;
  }
  const span=body.subarray(from,to+1);
  headers['Content-Range']='bytes '+(path==='/error.pdf'&&to>0?from+1:from)+'-'+to+'/'+body.length;
  if(to>0){
    active++;peak=Math.max(active,peak);
    res.once('close',()=>active--);
    setTimeout(()=>{if(!res.destroyed)respond(res,span,'application/octet-stream',206,headers)},100);
  }else respond(res,span,'application/octet-stream',206,headers);
};
await desktopFixture(exe,out,(req,res)=>{
  if(req.url==='/favicon.ico')return respond(res,'','image/x-icon',404);
  if(req.headers.host==='files.test' && /^\/[a-z0-9-]+\.[a-z]+/.test(req.url))return downloads(req,res);
  if(req.url==='/document')return respond(res,'<!doctype html><meta charset="utf-8"><title>Контрольная книга</title><style>p{font:22px Arial;} p+p{break-before:page}</style><p>Первая страница</p><p>Страница 2</p><p>Итог 3</p>');
  const table='<table><tr><th>Название</th><th>Размер</th></tr><tr><td>Подшипник</td><td>608</td></tr><tr><td rowspan="2">Защита</td><td>2RS</td></tr><tr><td><b>Z</b></td></tr><tr><td colspan="2">=1+1</td></tr><tr><td><span style="opacity:0">Скрыто</span></td><td contenteditable>Черновик</td></tr><tr><td><input value="Данные"></td><td><span aria-hidden="true">Тайна</span></td></tr></table><table><tr><td>Москва</td><td>Казань</td></tr></table>';
  respond(res,'<!doctype html><meta charset="utf-8"><title>Мастерская</title><a download href="/normal.txt">Загрузить</a>'+table+(req.url==='/access'?'<input type="password">':''));
},async({open,shot,browser,dir})=>{
  const folder=join(dir,'received');
  await mkdir(folder,{recursive:true});
  const app=await open(component+'files.html');
  const run=expr=>evaluate(app,expr);
  const wait=(expr,label,timeout=14000)=>waitFor(()=>run(expr),label,timeout);
  const clickAt=async(page,expr)=>{
    const point=await evaluate(page,'(()=>{const e='+expr+';if(!e||e.disabled||!e.offsetWidth)throw Error("control not ready");e.scrollIntoView({block:"center",behavior:"instant"});const b=e.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};})()');
    for(const type of ['mousePressed','mouseReleased'])
      await page.send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
  };
  const click=sel=>clickAt(app,'document.querySelector('+JSON.stringify(sel)+')');
  const row=(name,what)=>'[...document.querySelectorAll("#jobs li")].find(e=>e.querySelector("strong").textContent==='+JSON.stringify(name)+')'+
      (what?'.querySelectorAll("button")':'');
  const push=(name,text)=>clickAt(app,'[...'+row(name,true)+'].find(b=>b.textContent==='+JSON.stringify(text)+')');
  const recent=name=>'[...document.querySelectorAll("#recent li strong")].some(e=>e.textContent==='+JSON.stringify(name)+')';
  const address=async(link,speed=0,priority=1,lanes=2)=>{
    await run('document.querySelector("#address").value='+JSON.stringify(link)+';document.querySelector("#priority").value="'+priority+'";document.querySelector("#streams").value="'+lanes+'";document.querySelector("#speed").value="'+speed+'"');
    await click('#new-task button');
  };
  const add=async(name,...settings)=>address(root+name,...settings);
  const read=(name,expected)=>waitFor(async()=>{
    const files=await readdir(folder,{recursive:true});
    const path=files.find(t=>basename(t)===name);
    if(!path)return false;
    const value=await readFile(join(folder,path));
    if(expected && !value.equals(expected))return false;
    return {path:path.replaceAll('\\','/'),value};
  },'output '+name,13500);
  const shotCheck=async(label,width=1180,height=892,theme='light')=>{
    await run('window.scrollTo(0,0)');
    const size=await shot(app,label,width,height,theme);
    check(label+' viewport',size[2]===await run('document.documentElement.clientWidth'));
    const overflow=await run('[...document.querySelectorAll("button,input,select,textarea,nav a,summary,li")].filter(e=>e.offsetWidth && (e.getBoundingClientRect().right>innerWidth+1 || e.getBoundingClientRect().left < -1)).map(e=>e.id || e.className || e.localName)');
    check(label+' controls',overflow,[]);
  };
  let dialogs=0;
  app.on('Page.javascriptDialogOpening',async d=>{
    if(d.type==='confirm')dialogs++;
    await app.send('Page.handleJavaScriptDialog',{accept:d.type==='beforeunload'||d.type==='confirm'&&d.message.startsWith('Создать отдельные файлы PDF?')});
  });
  const errors=[];
  app.on('Runtime.exceptionThrown',d=>{const message=d.exceptionDetails.exception?.description || d.exceptionDetails.text;errors.push(message);console.error(message)});
  await app.send('Runtime.enable');
  await app.send('Page.enable');
  try{
    await wait('document.querySelector("#address")?.disabled===false&&document.readyState==="complete"','ready');
    const config='(await chrome.storage.local.get("hrFileQueueV1")).hrFileQueueV1';
    const jobs='(async()=>'+config+' || [])()';
    const clean='!document.querySelector("#jobs li")';
    const empty=()=>wait(clean,'empty queue');
    if(!process.argv.includes('--tools-only')){
      check('no parsers on startup',await run('!performance.getEntriesByType("resource").some(r=>/pdf[.-]|file_tools/.test(r.name))'));
      check('untouched settings',await run('document.querySelector("#sort").value==="standard"'));
      const source=await open(root);
      await waitFor(()=>evaluate(source,'!!document.querySelector("a")'),'source');
      await evaluate(source,'document.cookie="color=warm; Path=/; Secure"');
      await app.send('Page.bringToFront');
      for(const addr of ['http://files.test/simple.txt','https://127.0.0.1/simple.txt',root+'hidden.exe.pdf',root+'empty']){
        await address(addr);
        check('reject '+addr,await run('document.querySelector("#new-status").dataset.status==="error"&&'+clean));
      }
      check('invalid links made no requests',calls.length,0);
      await add('guide.zip',320,1,4);
      await wait('document.querySelector("#jobs [data-state=active] progress")?.value>90000','throttled progress');
      await add('next.txt',0,0);
      await add('top.txt',0,2);
      check('priority',await run('[...document.querySelectorAll("#jobs li strong")].map(e=>e.textContent)'),['guide.zip','top.txt','next.txt']);
      await add('next.txt');
      check('duplicate active',await run('document.querySelector("#new-status").textContent.includes("уже есть")'));
      await click('#pause-all');
      await wait('document.querySelectorAll("#jobs [data-state=paused]").length===3','all paused');
      await run('document.getElementById("address").value=""');
      await shotCheck('downloads',1180,1040);
      await shotCheck('downloads-dark',1240,880,'dark');
      await shotCheck('downloads-compact',390,835,'light');
      await shot(app,'downloads-window',1180,868);
      check('parallel ranges',peak>=2);
      const mark=(await run(jobs)).find(e=>e.url.includes('guide.zip')).committed;
      check('flushed prefix',mark>0&&mark<bytes.length);
      const locked=await open(component+'files.html');
      await waitFor(()=>evaluate(locked,'document.querySelector("#new-status")?.textContent.includes("другой вкладке")'),'single writer');
      check('second control locked',await evaluate(locked,'document.getElementById("address").disabled'));
      await locked.send('Page.close');
      await app.send('Page.bringToFront');
      await click('#pause-all');
      await wait('!!document.querySelector("#jobs [data-state=active]")','resumed');
      await push('guide.zip','Пауза');
      await wait(row('guide.zip')+'?.dataset.state==="paused"','file paused');
      await wait(recent('next.txt'),'two jobs completed');
      const first=calls.findIndex(item=>item.path==='/top.txt'),last=calls.findIndex(item=>item.path==='/next.txt');
      check('server high priority first',first>=0&&last>first);
      const saved=(await run(jobs))[0].committed;
      const idx=calls.length;
      await app.send('Page.reload',{ignoreCache:true});
      await delay(400);
      await wait(row('guide.zip')+'?.dataset.state==="paused"','restored after reload');
      check('no network before explicit resume',calls.length,idx);
      await push('guide.zip','Продолжить');
      await empty();
      check('resume request used stored offset',calls.slice(idx).some(x=>x.from===saved&&x.ifRange==='"q1"'));
      check('resumed bytes',(await read('guide.zip',bytes)).value.equals(bytes));
      check('anonymous ranges',calls.filter(x=>x.path==='/guide.zip').every(x=>!x.cookie&&!x.referrer));
      await wait(recent('guide.zip'),'recorded');
      await add('guide.zip',0);
      await waitFor(()=>dialogs===1,'declined duplicate');
      check('duplicate saved',await run(clean));
      await add('changed.zip',260);
      await wait('document.querySelector("#jobs progress")?.value>0','transfer to change');
      await push('changed.zip','Пауза');
      await wait(row('changed.zip')+'?.dataset.state==="paused"','stopped');
      version='2';
      await push('changed.zip','Продолжить');
      await wait(row('changed.zip')+'?.dataset.state==="failed"','validator mismatch');
      check('changed validator explanation',await run(row('changed.zip')+'.textContent.includes("изменил")'));
      await push('changed.zip','Убрать');
      await empty();
      for(const name of ['error.pdf','large.pdf','go.pdf']){
        await add(name);
        await wait(row(name)+'?.dataset.state==="failed"',name+' failed');
        await push(name,'Убрать');
        await empty();
      }
      check('no redirect followed',!calls.some(x=>x.path==='/hidden.exe'));
      await add('cancel.zip',100);
      await wait('document.querySelector("#jobs progress")?.value>0','cancellable');
      await push('cancel.zip','Отменить');
      await empty();
      await add('retry.zip');
      await empty();
      check('retry after cut connection',!drop&&(await read('retry.zip',bytes)).value.equals(bytes));
      for(const name of ['weak.txt','simple.txt']){
        await add(name);await empty();
        check('ordinary response '+name,(await read(name,small)).value.equals(small));
      }
      const begin=performance.now();
      await add('limit.zip',680,1,2);
      await empty();
      check('paced delivery',performance.now()-begin>=1500);
      check('limit bytes',(await read('limit.zip',bytes)).value.equals(bytes));
      await run('const order=document.querySelector("#sort");order.value="ru";order.dispatchEvent(new Event("change"))');
      await wait('chrome.storage.local.get("hrSortFiles").then(x=>x.hrSortFiles==="ru")','sort enabled');
      await add('sorted.zip');
      await empty();
      check('sorted queue',(await read('sorted.zip',bytes)).path,'Архивы/sorted.zip');
      await source.send('Page.bringToFront');
      await clickAt(source,'document.querySelector("a")');
      check('sorted ordinary file',(await read('normal.txt',small)).path,'Документы/normal.txt');
      await app.send('Page.bringToFront');
      await wait(recent('normal.txt'),'ordinary history');
      await run('const search=document.querySelector("#search");search.value="normal";search.dispatchEvent(new Event("input"))');
      check('search file',await run('document.querySelectorAll("#recent li").length'),1);
      await run('order.value="flat";order.dispatchEvent(new Event("change"))');
      await wait('chrome.storage.local.get("hrSortFiles").then(x=>x.hrSortFiles==="flat")','sorting disabled');
      await add('flat.zip');await empty();
      check('flat queue',(await read('flat.zip',bytes)).path,'flat.zip');
      check('no temporary data',await run('(async()=>{const d=await (await navigator.storage.getDirectory()).getDirectoryHandle("public-file-parts-v1");for await(const k of d.keys())return false;return true})()'));
      check('no retained URLs',await run(jobs),[]);
    }
    if(!process.argv.includes('--queue-only')) {
      const fixture=join(dir,'input');
      await mkdir(fixture);
      const put=async(name,data)=>{const path=join(fixture,name);await writeFile(path,data);return path};
      const use=async(selector,...files)=>{
        const root=await app.send('DOM.getDocument',{depth:1});
        const input=await app.send('DOM.querySelector',{nodeId:root.root.nodeId,selector});
        await app.send('DOM.setFileInputFiles',{nodeId:input.nodeId,files});
      };
      const show=async(id)=>{
        await click('nav a[href="#'+id+'"]');
        await wait('!document.querySelector("#'+id+'").hidden','show '+id);
        await delay(240);
      };
      const choose=async(id,value,event='change')=>{
        await run('(()=>{let field=document.getElementById('+JSON.stringify(id)+');field.value='+JSON.stringify(value)+';field.dispatchEvent(new Event('+JSON.stringify(event)+',{bubbles:true}))})()');
      };
      const target=async(id,option)=>{
        const n=await run('Array.from(document.querySelector("#'+id+'").options).findIndex(o=>o.textContent.includes('+JSON.stringify(option)+'))');
        assert(n>=0,'option '+option);
        await run('document.querySelector("#'+id+'").focus()');
        const key=async(key,code)=>{
          for(const type of ['rawKeyDown','keyUp'])await app.send('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code});
        };
        await key('Home',36);
        for(let i=0;i<n;i++)await key('ArrowDown',40);
        await wait('document.querySelector("#'+id+'").selectedIndex==='+n,'option selected');
        await delay(180);
      };
      const sample=await put('образец.txt',Buffer.concat([small,Buffer.from('<img src="https://files.test/wrong.txt">')]));
      const digest=createHash('sha256').update(await readFile(sample)).digest('hex');
      await show('checksum');
      await wait('!!document.querySelector("#hash-file").onchange','checksum parser');
      if(process.argv.includes('--limits')){
        // Only a copy of the build artifact and our own fixture are read.
        const index=process.argv.indexOf('--installer');
        const installer=index>1&&process.argv[index+1]?resolve(process.argv[index+1]):null;
        if(installer)assert.match(basename(installer),/^HrenOvium-(?:Preview-)?setup-x64\.exe$/i);
        const size=1024**3;
        const boundary=await put('Лимит.bin',small);
        await truncate(boundary,size);
        for(const [name,path] of [...(installer?[['installer',installer]]:[]),['1 GiB',boundary]]){
          const ref=createHash('sha256');
          for await (const chunk of createReadStream(path))ref.update(chunk);
          const started=Date.now();
          await use('#hash-file',path);
          await wait('!document.querySelector("#computed").hidden || document.querySelector("#hash-status").dataset.status==="error"','incremental hash',96000);
          check('SHA-256 '+name,await run('document.querySelector("#digest").value'),ref.digest('hex'));
          console.log('Elapsed',name,Date.now()-started,'ms');
          await click('#hash-reset');
        }
        await truncate(boundary,size+1);
        await use('#hash-file',boundary);
        await wait('document.querySelector("#hash-status").dataset.status==="error"','too large');
        check('reject 1 GiB plus one byte',await run('document.querySelector("#computed").hidden && document.querySelector("#hash-status").textContent.includes("1 ГиБ")'));
        check('no unhandled errors',errors,[]);
        return;
      }
      await use('#hash-file',sample);
      await wait('!document.querySelector("#computed").hidden','digest');
      check('SHA-256',await run('document.querySelector("#digest").value'),digest);
      check('plain text viewer',await run('!document.querySelector("#file-view img") && document.querySelector("#file-view pre")?.textContent.includes("<img")'));
      await choose('expected','a'.repeat(64),'input');
      check('digest mismatch',await run('document.querySelector("#hash-status").textContent.includes("различаются")'));
      await choose('expected',digest.toUpperCase(),'input');
      check('digest comparison',await run('document.querySelector("#hash-status").dataset.status==="ok"'));
      await shotCheck('verification',1160,810);
      await click('#hash-reset');
      check('checksum reset',await run('!document.querySelector("#hash-file").files.length&&document.querySelector("#file-view").hidden'));
      // Create a local file above the old 128 MiB limit, with a non-aligned tail.
      const large=await put('Большой.bin',small);
      const n=132*1024*1024+53;
      await truncate(large,n);
      const ref=createHash('sha256');
      for await (const chunk of createReadStream(large))ref.update(chunk);
      const largeHash=ref.digest('hex');
      await use('#hash-file',large);
      await wait('document.querySelector("#hash-status").textContent.includes("Считаем")','stream start');
      await click('#hash-reset');
      await use('#hash-file',sample);
      await wait('!document.querySelector("#computed").hidden','new file after reset');
      check('old digest cancelled',await run('document.querySelector("#digest").value'),digest);
      await click('#hash-reset');
      await use('#hash-file',large);
      await wait('!document.querySelector("#computed").hidden || document.querySelector("#hash-status").dataset.status==="error"','incremental hash',90000);
      check('streaming SHA-256',await run('document.querySelector("#digest").value'),largeHash);
      await choose('expected',largeHash,'input');
      check('large digest comparison',await run('document.querySelector("#hash-status").dataset.status==="ok"'));
      await click('#hash-reset');
      const empty=await put('Пустой.txt',Buffer.alloc(0));
      await use('#hash-file',empty);
      await wait('!document.querySelector("#computed").hidden','empty file');
      check('empty file digest',await run('document.querySelector("#digest").value'),createHash('sha256').digest('hex'));
      await click('#hash-reset');
      const png=await run('(()=>{const c=document.createElement("canvas");c.width=512;c.height=272;const g=c.getContext("2d");g.fillStyle="#e95532";g.fillRect(0,0,290,272);g.fillStyle="#154f85";g.fillRect(290,0,222,272);g.fillStyle="#fff";g.font="bold 44px Segoe UI";g.fillText("Форматы",30,146);g.beginPath();g.arc(399,136,68,0,Math.PI*2);g.fill();return c.toDataURL("image/png").split(",")[1]})()');
      const path=await put('Карточка.png',Buffer.from(png,'base64'));
      await use('#hash-file',path);
      await wait('document.querySelector("#file-view img")?.naturalWidth===512','preview image');
      check('image viewer',true);
      await click('#hash-reset');
      await show('images');
      await wait('!!document.querySelector("#image-input").onchange','images');
      await use('#image-input',sample);
      await wait('document.getElementById("image-status").dataset.status==="error"','bad image');
      await use('#image-input',path);
      await wait('!document.querySelector("#image-view").hidden','image accepted');
      await choose('image-width',9000,'input');
      check('excess size blocked',await run('document.getElementById("image-save").disabled'));
      await choose('image-width',256,'input');
      check('preserved ratio',await run('document.getElementById("image-height").value'),'136');
      for(const type of ['webp','jpeg','png','avif']){
        await choose('image-type',type);
        if(type==='webp')await shotCheck('conversion',1140,890,'dark');
        if(type==='avif' && !process.argv.includes('--avif')){
          console.log('SKIP native AVIF on previous host');continue;
        }
        await click('#image-save');
        await wait('!document.querySelector("#image-save").disabled && ["ok","error"].includes(document.querySelector("#image-status").dataset.status)','encode '+type,125000);
        check('encode '+type,await run('document.querySelector("#image-status").dataset.status'),'ok');
        const file=await read('Карточка 256×136.'+(type==='jpeg'?'jpg':type));
        const signature=file.value.subarray(0,12);
        const correct=type==='avif'?signature.subarray(4).toString()==='ftypavif':
            type==='webp'?signature.subarray(8).toString()==='WEBP':type==='jpeg'?signature.readUInt16BE()===0xffd8:
            signature.subarray(1,4).toString()==='PNG';
        check('output type '+type,correct);
        await use('#image-input',join(folder,file.path));
        await wait('document.querySelector("#image-view img").naturalWidth===256','round trip '+type);
        check('read '+type,await run('document.querySelector("#image-view img").naturalHeight'),136);
        await use('#image-input',path);
        await wait('document.querySelector("#image-view img").naturalWidth===512','restore source');
        await choose('image-width',256,'input');
      }
      await click('#image-reset');
      check('image reset',await run('document.querySelector("#image-view").hidden'));
      const table=await open(other);
      const pw=await open('https://protected.test/access');
      for(const page of [table,pw])await waitFor(()=>evaluate(page,'document.readyState==="complete"&&!!document.querySelector("table")'),'table fixture');
      await app.send('Page.bringToFront');
      await show('tables');
      await wait('!document.querySelector("#table-find").disabled','choose tab');
      await target('tab-list','protected.test');
      await click('#table-find');
      await wait('document.querySelector("#table-status").dataset.status==="error"','password blocked');
      check('table with password excluded',await run('document.querySelector("#table-save").disabled && document.querySelector("#table-status").textContent.includes("доступа")'));
      await target('tab-list','tables.test');
      await click('#table-find');
      await wait('!document.querySelector("#sample").hidden','sample table');
      check('multiple tables',await run('document.querySelectorAll("#table-list option").length'),2);
      check('spans',await run('[...document.querySelectorAll("#sample tr")].map(r=>[...r.cells].map(c=>c.textContent))'),
        [['Название','Размер'],['Подшипник','608'],['Защита','2RS'],['','Z'],['=1+1','']]);
      await shotCheck('tables',1190,930,'light');
      await shotCheck('tables-compact',390,835,'dark');
      await shot(app,'tables-main',1150,898);
      await click('#table-save');
      await wait('document.querySelector("#table-status").dataset.status==="ok"','table file');
      const book=await read('Таблица.xlsx');
      check('text cell not formula',book.value.includes(Buffer.from('>=1+1<'))&&!book.value.includes(Buffer.from('<f>')));
      await writeFile(join(out,'source.xlsx'),book.value);
      await target('table-list','Таблица 2');
      await wait('document.getElementById("sample").innerText.includes("Казань")','second table');
      check('change table',true);
      await evaluate(table,'document.querySelectorAll("table")[1].rows[0].cells[0].textContent="Город"');
      await click('#table-save');
      await wait('document.querySelector("#table-status").dataset.status==="error"','changed table');
      check('stale preview rejected',await run('document.querySelector("#table-status").textContent.includes("изменилась")'));
      await table.send('Page.reload',{ignoreCache:true});
      await waitFor(()=>evaluate(table,'document.readyState==="complete" && document.body.innerText.includes("Москва")'),'table reloaded');
      await app.send('Page.bringToFront');
      await click('#table-save');
      await wait('document.querySelector("#table-status").dataset.status==="error" && !document.querySelector("#table-save").disabled','changed document');
      check('same URL reload rejected',await run('!document.querySelector("#table-status").textContent.includes("изменилась")'));
      await click('#manual summary');
      await choose('pasted','Номер;Название;Цена\n001;\"A; B\";\"1,25\"\n002;\"Строка\nс переносом\";12','input');
      await click('#table-read');
      check('delimited data',await run('[...document.querySelectorAll("#sample tr")].map(r=>[...r.cells].map(c=>c.textContent))'),
          [['Номер','Название','Цена'],['001','A; B','1,25'],['002','Строка\nс переносом','12']]);
      await click('#table-save');
      await wait('document.querySelector("#table-status").dataset.status==="ok"','pasted Excel');
      const manual=await read('Таблица (1).xlsx');
      await writeFile(join(out,'paste.xlsx'),manual.value);
      await choose('pasted','A,"b','input');
      await click('#table-read');
      check('invalid quotation',await run('document.querySelector("#table-save").disabled&&document.getElementById("table-status").textContent.includes("кавычки")'));
      await click('#table-reset');
      await table.send('Page.close');await pw.send('Page.close');
      const pdfSource=await open(other+'document');
      await waitFor(()=>evaluate(pdfSource,'document.querySelectorAll("p").length===3'),'printing');
      const render=async opts=>Buffer.from((await pdfSource.send('Page.printToPDF',opts)).data,'base64');
      const one=await put('Справочник.pdf',await render({printBackground:true}));
      const two=await put('Итог.pdf',await render({pageRanges:'2'}));
      await pdfSource.send('Page.close');
      await app.send('Page.bringToFront');
      await show('documents');
      await wait('!!document.querySelector("#pdf-input").onchange','PDF module');
      const readPDF=async name=>{
        const file=await read(name);
        const b64=file.value.toString('base64');
        return await run('(async()=>{const {collect}=await import("./local_pdf.js");return collect(new File([Uint8Array.fromBase64("'+b64+'")],"copy.pdf",{type:"application/pdf"}),()=>{})})()');
      };
      await use('#pdf-input',sample);
      await wait('document.getElementById("pdf-status").dataset.status==="error"','invalid PDF');
      await use('#pdf-input',one,two);
      await wait('document.querySelectorAll("#pdf-list li").length===2','load documents');
      const range=async text=>run('(()=>{let e=document.querySelector("#pdf-list li:first-child input");e.value='+JSON.stringify(text)+';e.dispatchEvent(new Event("input"))})()');
      await range('4');
      check('invalid PDF page',await run('document.querySelector("#pdf-save").disabled'));
      await range('3–1');
      await click('#pdf-list li:first-child button:nth-child(2)');
      check('reorder documents',await run('document.querySelector("#pdf-list strong").textContent'),'Итог.pdf');
      await shotCheck('documents',1180,845,'light');
      await shotCheck('documents-small',390,842,'dark');
      await shot(app,'documents-ui',1180,845);
      await click('#pdf-save');
      await wait('document.querySelector("#pdf-status").dataset.status==="ok"','merge');
      check('content and page order',await readPDF('Новый документ.pdf'),['Страница 2','Итог 3','Страница 2','Первая страница']);
      await click('#pdf-list li:first-child button:last-child');
      await range('3,1');
      await click('#pdf-split');
      await wait('document.querySelector("#pdf-status").dataset.status==="ok"','split');
      check('split first',await readPDF('Страница 01.pdf'),['Итог 3']);
      check('split last',await readPDF('Страница 02.pdf'),['Первая страница']);
      await click('#pdf-reset');
      check('PDF reset',await run('!document.getElementById("pdf-list").children.length && document.getElementById("pdf-save").disabled'));
      check('no embedded resource requests',!calls.some(r=>r.path==='/wrong.txt'));
    }
    check('no unhandled errors',errors,[]);
  }catch(e){
    console.error('visible',await run('[...document.querySelectorAll("main [role=status],#jobs li,#note")].filter(e=>e.offsetWidth).map(e=>e.textContent.slice(0,155))').catch(()=>[]));
    console.error('files',await readdir(folder,{recursive:true}));
    console.error('requests',calls.length,JSON.stringify(calls.slice(-2)));
    await shot(app,'failure').catch(()=>{});
    throw e;
  }finally{await writeFile(join(out,'files.json'),JSON.stringify(records,null,2)+'\n')}
},[],true);
