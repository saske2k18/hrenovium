// Local PDF viewer test. No print, save, network calls or persistent changes. Run from the HrenOvium repository.
// node verify-pdf.mjs <chrome.exe> <report directory> [--before]
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, writeFile, readFile} from 'node:fs/promises';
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
  const profile = await mkdtemp(join(resolve(out), 'hr-pdf15-'));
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
    await waitFor(async () => (await list()).some(t=>t.type==='page' && t.url==='about:blank'),
        'isolated PDF window');
    const open = async () => {
      const {targetId} = await bounded(browser.send('Target.createTarget',{url:'about:blank'}));
      const info = await waitFor(async()=>(await list()).find(t=>t.id===targetId),'target');
      const p = await connect(info.webSocketDebuggerUrl);
      clients.push(p);
      await p.send('Network.enable');
      await p.send('Network.setBlockedURLs',{urls:['http://*','https://*','ws://*','wss://*','ftp://*']});
      return {p,targetId};
    };
    await run({open, list, browser, clients});
  } finally {
    await closeNativeTestBrowser(child, browser, clients);
    await removeNativeTestProfile(profile);
  }
}

// Small deterministic PDF with searchable text and named outline destinations.
function fixture() {
  const objects=[];
  objects[1]='<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /PageMode /UseThumbs >>';
  objects[2]='<< /Type /Pages /Count 3 /Kids [5 0 R 7 0 R 9 0 R] >>';
  objects[3]='<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  objects[4]='<< /Type /Outlines /First 11 0 R /Last 13 0 R /Count 3 >>';
  const sections=['Field notes','Weather records','Observation log'];
  sections.forEach((title,i)=>{
    const page=5+2*i;
    const commands=[
      '0.14 0.21 0.32 rg',
      'BT /F 11 Tf 60 714 Td (NORTH SOUND   /   FIELD JOURNAL                                       VOLUME 12) Tj ET',
      '0.14 0.21 0.32 RG 60 696 m 550 696 l S',
      'BT /F 34 Tf 60 624 Td ('+title+') Tj ET',
      'BT /F 14 Tf 60 580 Td (A short survey of light and weather along the northern shore.) Tj ET',
      '0.85 0.91 0.94 rg 60 282 490 245 re f',
      '0.38 0.55 0.6 rg 60 282 m 60 336 l 216 490 l 351 367 l 441 425 l 550 325 l 550 282 l h f',
      '0.23 0.34 0.41 rg 60 282 m 60 352 l 212 306 l 356 403 l 550 352 l 550 282 l h f',
      'BT /F 11 Tf 60 256 Td (FIG. 0'+(i+1)+'   /   NORTH SHORE) Tj ET',
      'BT /F 14 Tf 60 207 Td (The afternoon cloud layer lifted shortly before the second reading.) Tj ET',
      'BT /F 14 Tf 60 183 Td (The same survey path was used on each visit.) Tj ET',
      'BT /F 12 Tf 60 70 Td (PAGE  0'+(i+1)+') Tj ET'
    ].join('\n')+'\n';
    objects[page]='<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 3 0 R >> >> /Contents '+(page+1)+' 0 R >>';
    objects[page+1]='<< /Length '+commands.length+' >>\nstream\n'+commands+'endstream';
    objects[11+i]='<< /Title ('+title+') /Parent 4 0 R /Dest ['+page+' 0 R /Fit] '+
      (i>0?'/Prev '+(10+i)+' 0 R ':'')+(i<2?'/Next '+(12+i)+' 0 R ':'')+'>>';
  });
  let doc='%PDF-1.6\n';
  const offsets=[];
  for(let i=1;i<objects.length;i++){
    offsets.push(String(doc.length).padStart(10,'0')+' 00000 n \n');
    doc+=i+' 0 obj\n'+objects[i]+'\nendobj\n';
  }
  return doc+'xref\n0 '+objects.length+'\n0000000000 65535 f \n'+offsets.join('')+
    'trailer\n<< /Size '+objects.length+' /Root 1 0 R >>\nstartxref\n'+doc.length+'\n%%EOF\n';
}
const pdfPath=resolve(out,'Field notes.pdf');
await writeFile(pdfPath,fixture(),'ascii');
const docUrl=pathToFileURL(pdfPath).href;

const before=process.argv.includes('--before');
const report=[];
let stage='load', failure;
try {
  await isolated(async ({open,list,clients})=>{
    const {p}=await open();
    await p.send('Page.navigate',{url:docUrl});
    const frame=await waitFor(async()=>(await list()).find(t=>t.type==='iframe' &&
        t.url.startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/')),'PDF viewer');
    const pdf=await connect(frame.webSocketDebuggerUrl);
    clients.push(pdf);
    const read=cmd=>bounded(evaluate(pdf,'(()=>{const viewer=document.querySelector("pdf-viewer"),v=viewer?.shadowRoot,toolbar=v?.querySelector("viewer-toolbar"),t=toolbar?.shadowRoot,nav=v?.querySelector("viewer-pdf-sidenav")?.shadowRoot,field=t?.querySelector("viewer-page-selector")?.shadowRoot?.querySelector("input"),zoom=t?.querySelector("#zoom-controls input"); return ('+cmd+');})()'));
    const ready=expr=>waitFor(()=>read(expr),'render',4500);
    await ready('toolbar.docLength===3 && toolbar.loadProgress===100 && !!field');
    await delay(350);
    const click=async selector=>{
      await read('t.querySelector('+JSON.stringify(selector)+').click()');
      await delay(260);
    };
    const mode=async(width,height,theme,contrast='none')=>{
      await p.send('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1});
      for(const client of [p,pdf]) await client.send('Emulation.setEmulatedMedia',{features:[
        {name:'prefers-color-scheme',value:theme},{name:'forced-colors',value:contrast},
        {name:'prefers-reduced-motion',value:'reduce'}
      ]});
      await delay(260);
    };
    const shot=async label=>{
      stage=label;
      await delay(200);
      const state=await read(`(()=>{
        const bar=t.querySelector('#toolbar');
        const fields=[field,zoom];
        function walk(root){
          const elements=[];
          for (const e of root.querySelectorAll('*')) {
            if(e.shadowRoot)elements.push(...walk(e.shadowRoot));
            if(e.matches('cr-icon-button, input') && e.getBoundingClientRect().width && e.checkVisibility({visibilityProperty:true,opacityProperty:true}))elements.push(e);
          }
          return elements;
        }
        const controls=walk(t);
        const overflow=controls.filter(e=>{const box=e.getBoundingClientRect();return box.left<0||box.right>innerWidth+1;}).length;
        const unnamed=controls.filter(e=>!e.getAttribute('aria-label')&&!e.title).length;
        const ink=t.querySelector('#annotate')?.getAttribute('aria-pressed');
        return {width:innerWidth,height:innerHeight,toolbarHeight:bar.offsetHeight,
          toolbar:getComputedStyle(bar).backgroundColor,overflow,unnamed,controls:controls.length,
          fields:fields.filter(e=>e.offsetWidth).length,page:Number(field.value),zoom:parseInt(zoom.value),
          outlineTabs:nav.querySelectorAll('[role=tab]').length,ink,
          pageOverflow:viewer.viewport.documentHasScrollbars().horizontal,
          documentWidth:Math.round(viewer.viewport.getPageScreenRect(0).width),
          availableWidth:viewer.viewport.size.width,
          clippedPanels:[...v.querySelectorAll('viewer-text-side-panel,viewer-side-panel,viewer-pdf-sidenav')].filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+1).length,
          icons:controls.filter(e=>e.localName==='cr-icon-button'&&e.shadowRoot.querySelector('cr-icon')?.shadowRoot?.querySelector('path[stroke-linecap=round]')).length};
      })()`);
      report.push({label,...state});
      const {data}=await p.send('Page.captureScreenshot',{format:'png'});
      await writeFile(join(out,label+'.png'),Buffer.from(data,'base64'));
    };
    await mode(1280,820,'light');
    await shot('light');
    stage='navigation';
    assert(await read('nav.querySelector("#thumbnailBar").shadowRoot.querySelectorAll("viewer-thumbnail").length===3'));
    assert(await read('t.querySelector("#title").textContent.trim()==="Field notes.pdf"'));
    if(!before){
      assert(await read('nav.querySelector("#icons").getAttribute("aria-orientation")==="vertical"'));
      assert(await read('t.querySelector("#title").title==="Field notes.pdf"'));
    }
    const changePage=async page=>{
      await read('(()=>{field.focus();field.value='+JSON.stringify(String(page))+';field.dispatchEvent(new Event("input",{bubbles:true}));field.dispatchEvent(new Event("change",{bubbles:true}));})()');
    };
    await changePage(2);
    await ready('toolbar.pageNo===2 && field.value==="2"');
    await changePage(9);
    await ready('field.value==="2" && toolbar.pageNo===2');
    await changePage(1);
    await ready('toolbar.pageNo===1 && field.value==="1"');
    stage='zoom';
    await click('#zoom-controls cr-icon-button:last-of-type');
    await ready('parseInt(zoom.value)>100');
    await click('#zoom-controls cr-icon-button:first-of-type');
    await ready('parseInt(zoom.value)===100');
    stage='file actions';
    for (const action of ['t.querySelector("#print")','t.querySelector("#downloads").shadowRoot.querySelector("#save")']){
      const canFocus=await read('(()=>{const e='+action+';e.focus();return !!e.getAttribute("aria-label") && e.getRootNode().activeElement===e && e.offsetWidth>=28 && !e.disabled})()');
      assert(canFocus);
    }
    await read('field.focus()');
    await shot('focus');
    await read('field.blur()');
    await mode(1440,840,'dark');
    await shot('dark');
    await read('nav.querySelectorAll("[role=tab]")[1].click()');
    await delay(200);
    await ready('nav.querySelector("#outline").shadowRoot.querySelectorAll("viewer-bookmark").length===3');
    await click('#more');
    await shot('outline');
    assert(await read('t.querySelector("#menu").open && t.querySelector("#properties-button").offsetHeight>0'));
    if(!before)assert(await read('t.querySelector("#more").getAttribute("aria-expanded")==="true"'));
    await click('#properties-button');
    await shot('properties');
    assert(await read('v.querySelector("#properties-dialog").shadowRoot.querySelector("#close").offsetWidth>0'));
    await read('v.querySelector("#properties-dialog").shadowRoot.querySelector("#close").click()');
    await click('#annotate');
    await shot('draw');
    if(!before && await read('document.documentElement.lang.startsWith("ru")'))assert(await read('v.querySelector("viewer-side-panel").shadowRoot.querySelectorAll("h2")[1].textContent==="Цвет"'));
    assert(await read('v.querySelector("viewer-side-panel").shadowRoot.querySelector("ink-color-selector").offsetWidth>0'));
    await mode(920,730,'light');
    await shot('compact');
    assert(await read('v.querySelector("viewer-bottom-toolbar").offsetHeight>0'));
    const brushMenu='v.querySelector("viewer-bottom-toolbar").shadowRoot.querySelector("#color").shadowRoot';
    if(!before) assert(await read(brushMenu+'.querySelector("div").offsetHeight===0'));
    await read(brushMenu+'.querySelector("cr-button").click()');
    await ready(brushMenu+'.querySelector("slot[name=menu]")?.isConnected');
    await shot('palette');
    if(!before && await read('document.documentElement.lang.startsWith("ru")'))assert(await read(brushMenu+'.querySelector("cr-button").title==="Цвет"'));
    await read(brushMenu+'.querySelector("cr-button").click()');
    await mode(1280,820,'light');
    await click('#text-annotate');
    await shot('text');
    assert(await read('v.querySelector("viewer-text-side-panel").shadowRoot.querySelector("#typefaceSelect").offsetHeight>0'));
    await click('#text-annotate');
    await mode(760,640,'dark');
    await shot('narrow');
    await mode(1280,820,'dark','active');
    await shot('contrast');
    await mode(1280,820,'light');
    stage='outline navigation';
    await read('nav.querySelector("#outline").shadowRoot.querySelectorAll("viewer-bookmark")[2].shadowRoot.querySelector("#title").click()');
    await ready('toolbar.pageNo===3');
    await click('#sidenavToggle');
    await ready('t.querySelector("#sidenavToggle").getAttribute("aria-expanded")==="false"');
    await click('#sidenavToggle');
    await ready('!v.querySelector("#sidenav-container").classList.contains("floating") && t.querySelector("#sidenavToggle").getAttribute("aria-expanded")==="true"');
    await click('#fit');
    await shot('fit');
    stage='geometry';
    assert(report.every(s=>s.controls>=12 && s.fields===2 && s.overflow===0 && s.unnamed===0 && s.clippedPanels===0));
    if(!before) {
      assert(report.find(r=>r.label==='light').toolbar!==report.find(r=>r.label==='dark').toolbar);
      assert(!report.find(r=>r.label==='text').pageOverflow);
      assert(report.every(s=>s.icons>=10));
    }
  });
} catch(e) {
  failure=stage;
}
await writeFile(join(out,'report.json'),JSON.stringify({report,failure},null,2)+'\n');
console.log(JSON.stringify({samples:report.length,failure}));
if(failure)process.exitCode=1;
