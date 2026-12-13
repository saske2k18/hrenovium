import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {desktopCases,visibleSignals} from './audit-visible.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out]=process.argv.slice(2);
if(!exe || !out) throw Error('Usage: node scripts/audit-hosted.mjs CHROME_EXE AUDIT_DIR');
const path=join(out,'audit.json');
const checks=JSON.parse(await readFile(path));
const routes=JSON.parse(await readFile(join(out,'routes.json')));
const actual=new Set(checks.map(r=>r.name.split('/')[0]));
const pending=routes.filter(s=>s.startsWith('chrome://')).map(s=>new URL(s).hostname)
  .filter(name=>!actual.has(name));
const states=['incognito','guest',...new Set(pending)];
const bound=p=>Promise.race([p,delay(4200,null,{ref:false}).then(()=>{throw Error('timeout')})]);
async function inspect(name){
  const special=['incognito','guest'].includes(name);
  const target=special?'newtab':name;
  const profile=await mkdtemp(join(tmpdir(),'hr-hosted-'));
  if(process.argv.includes('--liquid-glass')) {
    await writeFile(join(profile,'Local State'),JSON.stringify({hrenovium:{glass_mode:1,glass_blur:25}}));
  }
  const child=spawn(resolve(exe),['--headless=new','--mute-audio','--no-default-browser-check','--no-first-run',
    '--disable-background-networking','--lang=ru','--user-data-dir='+profile,'--remote-debugging-port=0',
    ...(special?['--'+name]:[]),'about:blank'],{stdio:'ignore',windowsHide:true});
  let browser,page;
  const rows=[];
  try {
    const port=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port',7000);
    browser=await connect((await (await fetch(port+'/json/version')).json()).webSocketDebuggerUrl);
    const pageInfo=await waitFor(async ()=>(await (await fetch(port+'/json/list')).json())
        .find(x=>x.type==='page' && x.webSocketDebuggerUrl),'initial page',7000);
    page=await connect(pageInfo.webSocketDebuggerUrl);
    const url='chrome://'+target+'/';
    const nav=await bound(page.send('Page.navigate',{url}));
    if(nav.errorText)throw Error(nav.errorText);
    await delay(450);
    for(const [w,h,mode] of desktopCases(name)){
      await bound(page.send('Emulation.setDeviceMetricsOverride',{width:w,height:h,mobile:false,deviceScaleFactor:1}));
      await bound(page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:mode}]}));
      await delay(230);
      const info=await bound(evaluate(page,`(()=>{
        const text=[];
        function walk(node){
          if(node.nodeType===3){text.push(node.textContent.trim());return;}
          if(!node.getClientRects?.().length && getComputedStyle(node).display!=='contents')return;
          for(const el of node.shadowRoot?.childNodes??node.childNodes)if(el.nodeType===1||el.nodeType===3)walk(el);
        }
        walk(document.body);
        return {href:location.protocol+'//'+location.host+location.pathname,
          ...(${visibleSignals})(),visible:text.join('').length>12, overflow:document.documentElement.scrollWidth-innerWidth,
          privateMode:!!document.querySelector('#bulletpoints-wrapper'),guest:!!document.querySelector('.content > h1')};
      })()`));
      const outcome=(special?!(name==='guest'?info.guest&&!info.privateMode:info.privateMode):info.href!==url)?'redirect':info.visible?'rendered':'inspect';
      const filename=name+'-'+mode+'.jpg';
      if(info.visible && !['support-tool','feedback'].includes(name)){
        const {data}=await bound(page.send('Page.captureScreenshot',{format:'jpeg',quality:90}));
        await writeFile(join(out,filename),Buffer.from(data,'base64'));
      }
      rows.push({name,mode,w,...info,outcome,filename});
    }
  } catch(e){rows.push({name,error:e.message.slice(0,90)});}
  finally {await closeNativeTestBrowser(child,browser,page?[page]:[]);await removeNativeTestProfile(profile);}
  console.log(name,rows.map(r=>r.error||r.outcome).join(','));
  return rows;
}
const results=[];
for(let i=0;i<states.length;i+=2){
  results.push(...(await Promise.all(states.slice(i,i+2).map(inspect))).flat());
  await writeFile(join(out,'hosted.json'),JSON.stringify(results,null,2));
}
await writeFile(path,JSON.stringify([...checks.filter(c=>!states.includes(c.name)),...results],null,2));
