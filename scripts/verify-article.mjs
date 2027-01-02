// Run only with an original synthetic article in a unique disposable profile. No global input.
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out,...args]=process.argv.slice(2);
assert(exe && out && process.platform==='win32' && !/[\\/]out[\\/]Default[\\/]/i.test(exe));
const source=args.includes('--test-extension') ? resolve(args[args.indexOf('--test-extension')+1]) : null;
const before=args.includes('--baseline'),dark=args.includes('--dark');
const component='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/';

const output=resolve(out);
const script=fileURLToPath(new URL('./fixtures/native-article.ps1',import.meta.url));
const run=promisify(execFile);
const screens=[];
if(process.env.HRENOVIUM_NATIVE_TEST_LOG===join(output,'isolated.log')){
  const {appendFileSync}=await import('node:fs');
  function report(...v){appendFileSync(join(output,'isolated.log'),v.map(String).join(' ')+'\n')}
  console.log=report;
  process.on('uncaughtExceptionMonitor',error=>report(String(error.stack??error).slice(0,2000)));
}
await mkdir(output,{recursive:true});
const base=`<!doctype html><meta charset="utf-8"><title>HrenOvium QA Article</title><style>
* { margin:0;box-sizing:border-box;font:18px/1.5 "Segoe UI",sans-serif }
body { color:#182631; background:#fff; }
header { position:fixed;top:0;width:100%;height:44px;background:#1a4558;color:#fff;padding:6px 6%;z-index:2 }
section { height:365px;padding:74px 8% 0 }
section:nth-of-type(even) {background:#dce7f1}
section:nth-of-type(odd) {background:#f9f8ef}
h2 {font-size:30px;font-weight:600;margin-bottom:12px}
p {max-width:760px}
</style><header>Полевой журнал · Карелия</header>`+
[
  ['До рассвета','К тропе вышли в шесть утра. Ещё два километра до кромки озера.'],
  ['У старой пристани','Воду почти не видно сквозь камыш. Повернули на север вдоль берега.'],
  ['Тихая бухта','Отметили на карте место для стоянки и короткий путь к дороге.'],
  ['По камням','После дождя гранит скользкий. Обошли прибрежные валуны по лесной тропе.'],
  ['Смотровая площадка','Облака разошлись. Видно оба острова и рыбацкую лодку между ними.'],
  ['Обратно к станции','В журнале пройдено четырнадцать километров. До поезда осталось сорок минут.']
].map(([h,p])=>'<section><h2>'+h+'</h2><p>'+p+'</p></section>').join('');
const server=createServer((req,res)=>{
  if(req.headers.host!=='127.0.0.1:'+server.address().port||req.url!=='/0')return res.writeHead(404).end();
  res.setHeader('content-type','text/html;charset=utf-8');res.end(base);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const origin="http://127.0.0.1:"+server.address().port;
const profile=await mkdtemp(join(tmpdir(),'hr-article-'));
const count=1;
  const cli=['--user-data-dir='+profile,'--remote-debugging-port=0','--no-default-browser-check',
    '--disable-background-networking','--no-first-run','--force-renderer-accessibility',
    '--disable-backgrounding-occluded-windows','--disable-features=CalculateNativeWinOcclusion',
    '--window-size=1220,860','--window-position=5,5','--no-proxy-server','--mute-audio',
    '--lang=ru','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ...(source?['--disable-component-extensions-with-background-pages','--load-extension='+source]:[]),
    ...(dark?['--force-dark-mode']:[]),origin+'/0'];
  const child=spawn(resolve(exe),cli,{stdio:'ignore',windowsHide:false});
  const pages=[];
  let browser;
  async function ui(op,name='unused'){
    const {stdout}=await run('powershell.exe',['-NoProfile','-NonInteractive','-File',script,
      '-BrowserPid',String(child.pid),'-Exe',resolve(exe),'-TempProfile',profile,'-Dir',output,
      '-Op',op,'-Count',String(count),'-Name',name],{windowsHide:true,timeout:24000});
    return stdout.trim();
  }
  try{
    const port=await waitFor(async()=>Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0]),'port',30000);
    const endpoint='http://127.0.0.1:'+port+'/json/';
    browser=await connect((await (await fetch(endpoint+'version')).json()).webSocketDebuggerUrl);
    const list=async()=>await (await fetch(endpoint+'list')).json();
    await waitFor(async()=>(await list()).some(t=>t.url===origin+'/0'),'starting page');
    await delay(800);
    const article=(await list()).find(t=>t.url===origin+'/0');
    const page=await connect(article.webSocketDebuggerUrl);
    pages.push(page);
    const view=s=>evaluate(page,s);
    await view('window.scrollTo(0,357)');
    const shape=await view('[document.documentElement.clientWidth,document.documentElement.scrollHeight,scrollY]');
    console.log('shape',JSON.stringify(shape));
    console.log(await ui('shield'));
    const target=await waitFor(async()=>(await list()).find(t=>t.url.startsWith(component+'popup.html')),'toolbar popup',7500);
    const popup=await connect(target.webSocketDebuggerUrl);
    pages.push(popup);
    const read=s=>evaluate(popup,s);
    const theme=dark?'dark':'light';
    await popup.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
    await waitFor(()=>read("document.getElementById('site-shot')?.disabled===false"),'actual activeTab',6500);
    await delay(550);
    const layout=await read('[innerWidth,innerHeight,document.documentElement.scrollWidth,document.documentElement.scrollHeight,document.hasFocus(),!!document.getElementById("site-full-shot")]');
    console.log('layout',JSON.stringify(layout));
    const paper=await read('getComputedStyle(document.documentElement).backgroundColor');
    assert.equal(await read('matchMedia("(prefers-color-scheme: dark)").matches'),dark);
    const level=Number(/^rgb[(]([0-9]+)/.exec(paper)?.[1]);
    assert(dark?level<100:level>200,'actual popup palette '+paper);
    console.log('PASS',theme,paper);
    await writeFile(join(output,'popup.png'),Buffer.from((await popup.send('Page.captureScreenshot')).data,'base64'));
    if(!before){
      assert(layout[5]);
      assert(layout[2]<=layout[0]&&layout[3]<=layout[1]);
      const status=()=>read("document.getElementById('status').value");
      async function click(id){
        const pt=await read("(()=>{const b=document.getElementById("+JSON.stringify(id)+").getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()");
        for(const type of ['mousePressed','mouseReleased']){
          await popup.send('Input.dispatchMouseEvent',{...pt,type,button:'left',clickCount:1});
        }
      }
      if(args.includes('--clear')){
        const checks=[];
        const confirm=(name,result)=>{checks.push({name,result});assert.equal(result,true,name);console.log('PASS',name)};
        const cookie=()=>view('document.cookie.includes("trial=preserve")');
        const storage=()=>view('localStorage.trial==="preserve"');
        const reload=await view('performance.timeOrigin');
        await view('document.cookie="trial=preserve; path=/";localStorage.trial="preserve";true');
        confirm('fixture data available',await cookie()&&await storage());
        await read('document.getElementById("clear-site-data").click()');
        await waitFor(async()=>/Откройте щит/.test(await status()),'untrusted action rejected');
        confirm('untrusted action ignored',await cookie()&&await storage());
        const visible=id=>read(`(()=>{
          const control=document.getElementById(${JSON.stringify(id)}),r=control.getBoundingClientRect();
          return !control.disabled&&r.width>20&&r.height>12&&r.bottom<=innerHeight+1&&control.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        })()`);
        const opened=()=>read('document.getElementById("clear-dialog").open');
        const restored=()=>waitFor(()=>read('!document.getElementById("clear-dialog").open&&document.activeElement?.id==="clear-site-data"'),'return to trigger');
        const show=async()=>{
          confirm('confirm button available',await visible('clear-site-data'));
          await click('clear-site-data');
          await waitFor(opened,'show domain warning');
          await delay(350);
          confirm('warning names exact origin',await read('document.getElementById("clear-origin").textContent')===origin);
          confirm('mentions sibling cookies and sessions',await read('/cookie всего домена с поддоменами.*выход из аккаунтов/.test(document.getElementById("clear-note").textContent)'));
          confirm('default choice is cancel',await read('document.activeElement?.id==="clear-cancel"'));
          confirm('one click preserves cookie and storage',await cookie()&&await storage());
          confirm('no reload before confirmation',await view('performance.timeOrigin')===reload);
        };
        await show();
        const box=await read('[innerWidth,innerHeight,document.documentElement.scrollWidth,document.documentElement.scrollHeight]');
        console.log('warning',JSON.stringify(box));
        await writeFile(join(output,'confirm.png'),Buffer.from((await popup.send('Page.captureScreenshot')).data,'base64'));
        confirm('both controls visible',await visible('clear-confirm')&&await visible('clear-cancel'));
        confirm('no clipping in confirmation',box[0]===box[2]&&box[1]===box[3]&&await read('(()=>{const d=document.getElementById("clear-dialog");return d.scrollWidth===d.clientWidth&&d.scrollHeight===d.clientHeight})()'));
        await read('document.getElementById("clear-confirm").click()');
        confirm('programmatic acceptance rejected',await opened()&&await cookie()&&await storage());
        await click('clear-cancel');
        await restored();
        confirm('cancel preserves data',await cookie()&&await storage());
        if(!dark){
          await show();
          await waitFor(async()=>!(await opened()),'confirmation expired',16500);
          await restored();
          confirm('timeout preserves data',await cookie()&&await storage());
        }
        await show();
        await click('clear-confirm');
        await waitFor(async()=>view('document.readyState==="complete" && performance.timeOrigin>'+reload),'reload tab after second click',10500);
        confirm('confirmation removes both values',!(await cookie())&&!(await storage()));
        confirm('original target reloaded',await view('location.href')===origin+'/0');
        await writeFile(join(output,'clear.json'),JSON.stringify({theme,checks},null,2)+'\n');
      }else{
        await click('site-full-shot');
        try{
          await waitFor(async()=>/из [3-9]/.test(await status()),'capture starts',6500);
          await click('site-full-shot');
          await waitFor(async()=>/остановлена/.test(await status()),'cancel restores original position',5200);
          assert.deepEqual(await view('[scrollY,document.querySelector("header").style.visibility]'),[357,'']);
          await view('document.body.style.minHeight="40000px"');
          await click('site-full-shot');
          await waitFor(async()=>/велика/.test(await status()),'oversize');
          assert.equal(await view('scrollY'),357);
          await view('document.body.style.minHeight=""');
          await click('site-full-shot');
          const editor=await waitFor(async()=>(await list()).find(x=>x.type==='page' && x.url===component+'shot.html'),'editor',18000);
          const socket=await connect(editor.webSocketDebuggerUrl);
          pages.push(socket);
          const results=[];
          function test(label,actual,expected=true) {
            results.push({label,actual,expected});assert.deepEqual(actual,expected,label);console.log('PASS',label);
          }
      await waitFor(()=>evaluate(socket,"!document.querySelector('#editor').hidden && document.querySelector('canvas').height > 1800"),'full resolution editor',8500);
          test('height and width without browser scrollbar',await evaluate(socket,"[document.querySelector('canvas').width,document.querySelector('canvas').height]"),shape.slice(0,2));
          const pixels=await evaluate(socket,`(()=>{
            const c=document.querySelector('canvas');
            const data=c.getContext('2d').getImageData(7,0,1,c.height).data;
            const runs=[];
            for(let y=0;y<c.height;++y){
              const hex=[...data.slice(y*4,y*4+3)].map(v=>v.toString(16).padStart(2,'0')).join('');
              if(runs.at(-1)?.[1]!==hex)runs.push([y,hex]);
            }
            return runs.slice(0,16);
          })()`);
          test('one header, no duplicated or lost rows',pixels,[[0,'1a4558'],[44,'f9f8ef'],[365,'dce7f1'],[730,'f9f8ef'],[1095,'dce7f1'],[1460,'f9f8ef'],[1825,'dce7f1']]);
          test('restored scroll and styles',await view('[scrollY,document.querySelector("header").hasAttribute("style")]'),[357,false]);

          await writeFile(join(output,'page.png'),Buffer.from((await socket.send('Page.captureScreenshot')).data,'base64'));
          await socket.send('Page.reload');
          await waitFor(()=>evaluate(socket,"document.getElementById('reason')?.textContent.includes('щит')"),'no replay');
          test('reload cannot reclaim the recording',true);
          await writeFile(join(output,'long.json'),JSON.stringify({shape,layout,theme,paper,results},null,2)+'\n');
        }catch(e){console.log('reason',await status().catch(()=>'<closed>'));throw e;}
      }
    }
    console.log('PASS article');
  } finally{
    await closeNativeTestBrowser(child,browser,pages);
    server.closeAllConnections();server.close();
    await removeNativeTestProfile(profile);
  }
