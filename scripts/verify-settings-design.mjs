import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const scripts = existsSync(new URL('./chromium-test-cdp.mjs', import.meta.url)) ?
    import.meta.url : pathToFileURL(resolve('scripts/verify-settings-design.mjs'));
const {connect, evaluate, waitFor} = await import(new URL('./chromium-test-cdp.mjs', scripts));
const {closeNativeTestBrowser, removeNativeTestProfile} = await import(new URL('./native-browser-uia.mjs', scripts));

const [exe, output, preview] = process.argv.slice(2);
assert(exe, 'Usage: node scripts/verify-settings-design.mjs CHROME_EXE [CAPTURE_DIR] [LOCAL_CSS_DIR]');
async function inspect() {
  // The optional fixture is only for previewing a draft on an older browser.
  // Without it the test reads both palettes directly from the installed build.
  const profile = await mkdtemp(join(tmpdir(), 'hr-settings-design-'));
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
  const css = {};
  if (preview) {
    for (const key of ['personal','menu','ui','section','shared']) {
      css[key] = await readFile(join(preview,key+'.css'), 'utf8');
    }
    css.shared = css.shared.slice(css.shared.lastIndexOf('@media (forced-colors: none)'));
  }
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
      const {data} = await page.send('Page.captureScreenshot');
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
      if (preview) {
        await read(`(() => {
          const css = ${JSON.stringify(css)};
          for (const [selector,key] of [['settings-ui','ui'],['settings-menu','menu'],['settings-section','section']]) {
            const node=all(selector)[0];
            if (node) node.shadowRoot.adoptedStyleSheets.at(-1).replaceSync(css[key]);
          }
          const shared = ui.adoptedStyleSheets.at(-2);
          const base = [...shared.cssRules].map(r=>r.cssText).join('\\n');
          shared.replaceSync(base.slice(0,base.lastIndexOf('@media (forced-colors: none)'))+css.shared);
        })()`);
      }
      if (url !== 'chrome://settings/') return;
      const iframe=await waitFor(async ()=>(await (await fetch(base+'/json/list')).json())
          .find(t=>t.type==='iframe' && t.url==='chrome://personal-settings/?embedded'),'embedded settings');
      frame=await connect(iframe.webSocketDebuggerUrl);
      await frame.send('Emulation.setEmulatedMedia',media);
      await waitFor(()=>inside("!!document.querySelector('.theme-swatch[aria-selected=true]')"),'selected theme');
      if (preview) {
        await inside(`(() => {
          const group = document.querySelector('[aria-labelledby="tabs-title"] .settings-group');
          const [sizing,widths] = group.querySelectorAll('.field-grid');
          const options = document.createElement('div');
          options.className = 'memory-options';
          sizing.className = 'tab-sizing';
          options.append(group.querySelector('details'),sizing.querySelector('.memory-actions'));
          sizing.append(...widths.children);
          widths.replaceWith(options);
          const sheet = new CSSStyleSheet();
          sheet.replaceSync(${JSON.stringify(css.personal)});
          document.styleSheets[0].disabled=true;
          document.adoptedStyleSheets=[...document.adoptedStyleSheets,sheet];
        })()`);
      }
      await delay(240);
    };
    const colors={
      apricot:{
        light:['#bb3263','#ffffff','#a62854','#e85882','#fcf4f6'],
        dark:['#ffa1bc','#32101c','#ffabc3','#eb5884','#2a2428'],
      },
      nordic:{
        light:['#1767bb','#ffffff','#115bab','#4984b9','#f2f6fa'],
        dark:['#90c2ff','#0d2540','#94c7ff','#629ad0','#20252d'],
      },
    };
    const palette=async (theme,scheme)=>{
      const values=colors[theme][scheme];
      if(frame) {
        await inside(`document.querySelector('[data-theme=${theme}]').click()`);
        await waitFor(()=>inside(`document.querySelector('[data-theme=${theme}]').ariaSelected==='true'`),'new theme');
        await delay(300);
      }
      if(!preview) return;
      const set=`['accent','on-accent','accent-ink','tint','panel-bg'].forEach((key,i)=>
          document.documentElement.style.setProperty('--hr-'+key,${JSON.stringify(values)}[i]))`;
      await read(set);
      if(frame)await inside(set);
      await delay(220);
    };
    const jump=async name=>{
      await read(`ui.querySelector('#personalLinks a[href="#${name}-title"]').click()`);
      await delay(380);
    };
    const rgb = value => 'rgb(' + value.match(/[a-f\d]{2}/gi).map(s=>parseInt(s,16)).join(', ') + ')';
    const fits = async label=>{
      const overflow = await inside(`[...document.querySelectorAll('main input, main select, main button, main .toggle-row, main a, main .file-picker-name')]
          .filter(e=>e.offsetWidth && (e.getBoundingClientRect().right>innerWidth+1 || e.getBoundingClientRect().left < -1))
          .map(e=>e.id || e.className || e.localName)`);
      assert.deepEqual(overflow,[],label+' personal row overflow');
      assert(await inside('document.documentElement.scrollWidth <= innerWidth'),label+' personal width');
      const [x,width] = await read("['scrollWidth','clientWidth'].map(k=>ui.querySelector('#container')[k])");
      assert(x<=width+1,label+' outer width '+x+'/'+width);
    };
    const tokens = async (target,theme,scheme) => {
      if(preview) return colors[theme][scheme].map(rgb);
      return waitFor(async()=>{
        const result=await target(`['accent','on-accent','accent-ink','tint','panel-bg'].map(key=>{
          const el=document.documentElement;
          const val=getComputedStyle(el).getPropertyValue('--hr-'+key).trim();
          if(!val) return null;
          const canvas=document.createElement('canvas');
          const ctx=canvas.getContext('2d');
          ctx.fillStyle=val;
          return ctx.fillStyle;
        })`);
        return result.every(Boolean) && result.map(rgb);
      }, 'live theme tokens on '+theme+' '+scheme);
    };
    const checkPalette = async(theme,scheme)=>{
      const outer=await tokens(read,theme,scheme);
      const inner=await tokens(inside,theme,scheme);
      assert.deepEqual(outer,inner,'both WebUIs must have the same colors');
      const [accent,onAccent,link]=outer;
      const selectedColors=()=>read(`(()=>{
        const s=getComputedStyle(ui.querySelector('#personalLinks a[aria-current]'));
        return [s.backgroundColor,s.color];
      })()`);
      // The WebUI variables and the painted item update on separate frames.
      // Keep the original assertion after a bounded wait for the real colors.
      const since=performance.now();
      let painted=await selectedColors();
      const initial=painted;
      while((painted[0]!==accent || painted[1]!==onAccent) && performance.now()-since<1800) {
        await delay(50);
        painted=await selectedColors();
      }
      if(initial!==painted)console.log('sidebar settled',theme,scheme,initial,painted,
                                      Math.round(performance.now()-since));
      assert.deepEqual(painted,[accent,onAccent],'active sidebar item');
      await waitFor(()=>inside(`getComputedStyle(document.querySelector('.toggle-row input:checked')).backgroundColor===${JSON.stringify(accent)}`),'switch transition');
      assert.deepEqual(await inside(`(()=>{
        const style=s=>getComputedStyle(document.querySelector(s));
        return [style('#save-btn').backgroundColor,style('#save-btn').color,
          style('#build-link').color,style('.toggle-row input:checked').backgroundColor,
          style('.toggle-chip input:checked').backgroundColor,
          getComputedStyle(document.querySelector('.theme-swatch[aria-selected=true]'),'::before').backgroundColor];
      })()`),[accent,onAccent,link,accent,accent,accent],'personal controls');
      const slider=await inside(`[...document.styleSheets].length && getComputedStyle(document.querySelector('#pref-tab-normal-width-slider')).getPropertyValue('--range-position')`);
      assert(slider.includes('%'),'slider fill follows the saved value');
      return outer;
    };
    const key=async (key,code)=>{
      for(const type of ['rawKeyDown','keyUp']) {
        await page.send('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code});
      }
      await delay(110);
    };
    const gallery=async (theme,scheme)=>{
      await jump('appearance');
      await inside(`document.querySelector('.theme-swatch[aria-selected=true]').focus({preventScroll:true})`);
      await key('ArrowDown',40);
      const focused=await inside(`(()=>{
        const items=[...document.querySelectorAll('.theme-swatch')];
        return [items.indexOf(document.activeElement)-items.findIndex(b=>b.ariaSelected==='true'),
          document.activeElement.matches(':focus-visible'), getComputedStyle(document.activeElement).outlineWidth,
          getComputedStyle(document.activeElement).outlineColor];
      })()`);
      assert.deepEqual(focused,[5,true,'2px',(await tokens(inside,theme,scheme))[2]],'keyboard focus and independent selection');
      await screenshot(theme+'-'+scheme+'-gallery');
      await key('ArrowUp',38);
      assert(await inside('document.activeElement.ariaSelected==="true"'));
    };
    const observed=[];
    for(const [theme,scheme,width] of [['apricot','light',1280],['apricot','dark',1440],
        ['nordic','dark',1440],['nordic','light',1280]]){
      const label=theme+'-'+scheme;
      await dimensions(width,width===1280?820:900,scheme);
      await open();
      await palette(theme,scheme);
      await fits(label);
      const [accent,onAccent,link]=await checkPalette(theme,scheme);
      observed.push(accent);
      const geometry=await read(`(()=>{
        const [left,title,content]=['#left','#toolbar','#contentColumn'].map(s=>box(ui.querySelector(s)));
        return [left[1],left[2],title[0]-left[0],content[0]-left[0]-left[2]];
      })()`);
      assert.deepEqual(geometry,[34,236,0,28],'aligned desktop columns');
      const searchOutline=await read("getComputedStyle(ui.querySelector('#toolbar').getSearchField()).outlineColor");
      assert.equal(searchOutline,link,'theme-aware search focus');
      await screenshot(label+'-home');
      await gallery(theme,scheme);
      await jump('shortcuts');
      await screenshot(label+'-shortcuts');
      await jump('updates');
      assert(await read("location.hash==='#updates-title'"));
      assert(await inside("document.querySelector('#updates-title').getBoundingClientRect().height>0"));
      assert(await inside(`(()=>{
        const h=document.getElementById('updates-title');
        const outline=getComputedStyle(h);
        const inset=parseFloat(outline.outlineWidth)+parseFloat(outline.outlineOffset);
        return h.getBoundingClientRect().left>=inset;
      })()`),'unclipped heading focus');
      await screenshot(label+'-updates');
      if(label==='apricot-light'){
        await jump('tabs');
        await inside("document.querySelector('.memory-options details').open=true");
        await delay(160);
        await fits('expanded');
        await screenshot('expanded');
        await inside("document.querySelector('.memory-options details').open=false");
        for (const width of [1140,980,979,700,390,320]) {
          await dimensions(width,760,scheme);
          await fits(width);
          if(width===390) {
            assert.equal(await inside("getComputedStyle(document.querySelector('#theme-gallery')).gridTemplateColumns.split(' ').length"),3);
            await read("ui.querySelector('#container').scrollTop=0");
            await delay(160);
            await screenshot('compact');
          }
        }
        await dimensions(390,760,'light',true);
        await fits('forced colors');
        assert(await inside("getComputedStyle(document.querySelector('#pref-memory-saver')).appearance!=='none'"));
        await screenshot('contrast');
        await dimensions(1280,820,scheme);
      }
      await open('chrome://settings/privacy');
      await palette(theme,scheme);
      const selected=await read(`(()=>{
        const row=ui.querySelector('#leftMenu').shadowRoot.querySelector('#menu a[selected]');
        return [getComputedStyle(row).backgroundColor,getComputedStyle(row).color];
      })()`);
      assert.deepEqual(selected,[accent,onAccent],'Chromium page selection');
      await screenshot(label+'-privacy');
      console.log('PASS',label,accent,onAccent,link);
    }
    assert.equal(new Set(observed).size,4,'each theme/scheme uses its own accent');
  } finally {
    await closeNativeTestBrowser(child, browser, [page,frame].filter(Boolean));
    await removeNativeTestProfile(profile);
  }
}
await inspect();
