import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const scripts = existsSync(new URL('./chromium-test-cdp.mjs', import.meta.url)) ?
    import.meta.url : pathToFileURL(resolve('scripts/verify-personal-tools.mjs'));
const {connect, evaluate, waitFor} = await import(new URL('./chromium-test-cdp.mjs', scripts));
const {closeNativeTestBrowser, removeNativeTestProfile} = await import(new URL('./native-browser-uia.mjs', scripts));

const [exe, output] = process.argv.slice(2);
assert(exe&&output,'test executable and output directory required');
async function inspect() {
  const profile = await mkdtemp(join(tmpdir(), 'hr-controls-'));
  const child = spawn(resolve(exe), [
    '--headless=new','--no-first-run','--no-default-browser-check',
    '--disable-background-networking','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--mute-audio','--lang=ru','--user-data-dir=' + profile,
    '--remote-debugging-port=0',
    'about:blank',
  ], {windowsHide:true,stdio:'ignore'});
  let browser;
  let page;
  let frame;
  try {
    const port = await waitFor(async () =>
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
    const base = 'http://127.0.0.1:' + port;
    browser = await connect((await (await fetch(base + '/json/version')).json()).webSocketDebuggerUrl);
    const target = await waitFor(async () =>
      (await (await fetch(base + '/json/list')).json()).find(t => t.type === 'page' && t.webSocketDebuggerUrl),
      'initial settings test tab');
    page = await connect(target.webSocketDebuggerUrl);
    await page.send('Emulation.setFocusEmulationEnabled',{enabled:true});
    const read = expression => evaluate(page, expression);
    let media;
    const dimensions = async (width, height, scheme, forced = false) => {
      await page.send('Emulation.setDeviceMetricsOverride', {width, height, mobile:false, deviceScaleFactor:1});
      media={features:[
        {name:'prefers-color-scheme', value:scheme},
        {name:'forced-colors', value:forced ? 'active' : 'none'},
      ]};
      await page.send('Emulation.setEmulatedMedia',media);
      if(frame) await frame.send('Emulation.setEmulatedMedia',media);
      await delay(140);
    };
    const screenshot = async suffix => {
      if (!output) return;
      await mkdir(output, {recursive:true});
      // The import card directly below Privacy can list local profiles.
      // Capture only the viewport up to the end of the privacy card.
      const [top,width,viewport]=await read(`(()=>{
        const frame=all('iframe').filter(e=>e.src.startsWith('chrome://personal-settings/') && e.offsetWidth);
        if(frame.length!==1)throw Error('Expected the settings frame');
        return [frame[0].getBoundingClientRect().top,innerWidth,innerHeight];
      })()`);
      const [end,buttons]=await inside(`[
        document.querySelector('#privacy-title').closest('section').getBoundingClientRect().bottom,
        document.querySelector('#lock-apply').getBoundingClientRect().bottom
      ]`);
      const height=Math.min(viewport,Math.floor(top+end)-2);
      assert(Number.isFinite(height) && height>180 && height>=top+buttons,
        'Confirmation must fit without capturing the import card');
      const {data}=await page.send('Page.captureScreenshot',{clip:{x:0,y:0,width,height,scale:1}});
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
        window.ui = document.querySelector('settings-ui')?.shadowRoot;
      })()`);
      await delay(360);
    };
    const inside = script => evaluate(frame,script);
    const open = async (url='chrome://settings/') => {
      if(frame) frame.close();
      frame = undefined;
      await visit(url);
      if (url !== 'chrome://settings/') return;
      const iframe=await waitFor(async ()=>(await (await fetch(base+'/json/list')).json())
          .find(t=>t.type==='iframe' && t.url==='chrome://personal-settings/?embedded'),'embedded settings');
      frame=await connect(iframe.webSocketDebuggerUrl);
      await frame.send('Emulation.setEmulatedMedia',media);
      await waitFor(()=>inside("!!document.querySelector('.theme-swatch[aria-selected=true]')"),'selected theme');
      await delay(240);
    };
    const jump=async name=>{
      await read(`ui.querySelector('#personalLinks a[href="#${name}-title"]').click()`);
      await delay(380);
    };
    const fits = async label=>{
      const overflow = await inside(`[...document.querySelectorAll('main input, main select, main button, main .toggle-row, main a, main .file-picker-name')]
          .filter(e=>e.offsetWidth && (e.getBoundingClientRect().right>innerWidth+1 || e.getBoundingClientRect().left < -1))
          .map(e=>e.id || e.className || e.localName)`);
      assert.deepEqual(overflow,[],label+' personal row overflow');
      assert(await inside('document.documentElement.scrollWidth <= innerWidth'),label+' personal width');
      const [x,width] = await read("['scrollWidth','clientWidth'].map(k=>ui.querySelector('#container')[k])");
      assert(x<=width+1,label+' outer width '+x+'/'+width);
    };
    const rows=[];
    function check(label,result,expected=true){
      rows.push({label,result,expected});
      assert.deepEqual(result,expected,label);
      console.log('PASS',label);
    }
    const change=async(id,value)=>{
      await inside(`(()=>{
        const e=document.getElementById(${JSON.stringify(id)});
        if(!e||e.disabled)throw Error('control unavailable');
        const v=${JSON.stringify(value)};
        if(e.type==='checkbox'){
          if(e.checked!==v)e.click();
        }else{
          e.value=String(v);
          if(e.value!==String(v))throw Error('unknown option');
          e.dispatchEvent(new Event('change',{bubbles:true}));
        }
      })()`);
      await delay(240);
    };
    // Never invoke the opt-in button. A fixture profile cannot lock the computer.
    for(const scheme of ['light','dark']){
      await dimensions(1280,820,scheme);await open();
      await jump('privacy');
      const value=()=>inside("document.getElementById('pref-idle-lock').value");
      const hidden=()=>inside("document.getElementById('lock-confirm').hidden");
      check('off by default',await value(),'0');
      check('choices',await inside("[...document.querySelectorAll('#pref-idle-lock option')].map(e=>Number(e.value))"),[0,5,15,30,60]);
      for(const size of [[1280,820],[960,660],[720,540]]){
        await dimensions(...size,scheme);
        for(const minutes of [5,15,30,60]){
          await change('pref-idle-lock',minutes);
          check('confirmation required '+minutes,!await hidden());
          if(minutes===5){
            check('visible Windows confirmation',await inside("document.getElementById('lock-apply').textContent.includes('Windows')"));
            await inside("document.getElementById('lock-confirm').scrollIntoView({block:'center',behavior:'instant'})");
            await delay(340);
            await fits('privacy '+size);
            await screenshot('lock-'+scheme+'-'+size[0]);
          }
          await inside("document.querySelector('#lock-cancel').click()");
          check('cancel resets and returns focus',await hidden()&&(await value())==='0'&&await inside("document.activeElement?.id==='pref-idle-lock'"));
        }
      }
      await open('chrome://version/');await open();
      check('still off after reopening',await value(),'0');
    }
    await writeFile(join(output,'idle.json'),JSON.stringify(rows,null,2));
    console.log("PASS idle",rows.length);
  } finally {
    await closeNativeTestBrowser(child, browser, [page,frame].filter(Boolean));
    await removeNativeTestProfile(profile);
  }
}
await inspect();
