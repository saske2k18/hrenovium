import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {desktopCases,visibleSignals} from './audit-visible.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out,scope='core']=process.argv.slice(2);
if(!exe || !out) throw Error('Usage: node scripts/audit-design.mjs CHROME_EXE OUT_DIR [core|all|sample|extra|settings]');
if(!['core','all','sample','extra','settings'].includes(scope))throw Error('Unknown scope');
await mkdir(out,{recursive:true});
const profile=await mkdtemp(join(tmpdir(),'hrenovium-ui-'));
if (process.argv.includes('--liquid-glass')) {
  await writeFile(join(profile,'Local State'),JSON.stringify({hrenovium:{glass_mode:1,glass_blur:25}}));
}
const child=spawn(resolve(exe),['--headless=new','--mute-audio','--no-default-browser-check','--no-first-run',
  '--disable-background-networking','--lang=ru','--user-data-dir='+profile,'--remote-debugging-port=0','about:blank'],{stdio:'ignore',windowsHide:true});
const core=`chrome-urls newtab/?skipWelcome=1 personal-settings settings settings/privacy settings/clearBrowserData
history downloads bookmarks extensions password-manager/passwords certificate-manager settings/help
@popup @options @research @import @notebook @record @shot @projects settings/appearance settings/search settings/languages settings/content
settings/accessibility settings/performance settings/onStartup settings/autofill settings/downloads settings/system
settings/reset settings/defaultBrowser settings/people settings/security settings/cookies settings/content/all
settings/content/notifications settings/content/camera settings/content/microphone settings/content/location
settings/content/sound settings/content/pdfDocuments settings/content/popups settings/content/automaticDownloads
settings/content/usbDevices settings/importData settings/searchEngines settings/addresses settings/payments
password-manager/checkup password-manager/settings extensions/shortcuts history/syncedTabs history/grouped
bookmarks-side-panel.top-chrome read-later.top-chrome tab-search.top-chrome customize-chrome-side-panel.top-chrome
print management policy version new-tab-page-third-party settings/handlers settings/content/clipboard settings/content/midiDevices settings/content/bluetoothDevices settings/content/filesystem settings/content/hidDevices settings/content/serialPorts settings/content/protectedContent settings/content/ads settings/content/backgroundSync settings/content/sensors settings/content/zoomLevels settings/content/javascript settings/content/images settings/content/insecureContent settings/content/idleDetection settings/content/windowManagement settings/content/autoPictureInPicture settings/content/federatedIdentityApi settings/content/localNetwork settings/content/loopbackNetwork settings/content/storageAccess settings/content/localFonts settings/content/automaticFullScreen settings/content/webAppInstallations settings/content/vr settings/content/siteData settings/content/paymentHandler settings/content/keyboardLock settings/content/v8 settings/content/autoVerify settings/content/capturedSurfaceControl settings/content/ar settings/privacy/guide settings/contactInfo settings/identityDocs settings/travel settings/shopping settings/passkeys settings/googleServices settings/clearBrowserData settings/syncSetup settings/manageProfile settings/privacySandbox settings/securityKeys settings/safetyCheck settings/resetProfileSettings settings/editDictionary settings/passwords settings/ai settings/fonts settings/printing settings/captions`.split(/\s+/);
const extra=`debug-webuis-disabled default-browser new-tab-page newtab-footer saved-tab-groups-unsupported watermark ungoogled-first-run app-service-internals apps bluetooth-internals connectors-internals dino extensions-internals extensions-zero-state history-side-panel.top-chrome iwa-dev media-engagement metrics-internals ntp-tiles-internals on-device-translation-internals organizer-panel.top-chrome segmentation-internals shopping-insights-side-panel.top-chrome skills suggest-internals terms traces traces-internals updater webnn-internals
components flags credits about accessibility autofill-internals blob-internals chrome-signin conflicts connection-help crashes device-log discards download-internals family-link-user-internals
gcm-internals gpu histograms indexeddb-internals inspect interstitials local-state media-internals
net-export net-internals network-errors omnibox optimization-guide-internals password-manager-internals
predictors prefs-internals process-internals profile-internals quota-internals
sandbox serviceworker-internals signin-internals site-engagement sync-internals system tracing
translate-internals usb-internals user-actions web-app-internals webrtc-internals webrtc-logs history-clusters-side-panel.top-chrome`.split(/\s+/);
let browser, page;
const results=[];
try{
 const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
 browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
 const first=await waitFor(async ()=>(await (await fetch(endpoint+'/json/list')).json())
     .find(x=>x.type==='page'&&x.webSocketDebuggerUrl),'initial page');
 page=await connect(first.webSocketDebuggerUrl);
 const active=scope==='settings'?core.filter(name=>name.startsWith('settings')):scope==='sample'?core.slice(0,18).concat(core.slice(50,62)):scope==='all'?[...core,...extra]:scope==='extra'?extra:core;
 for(const [i,name] of [...new Set(active)].entries()){
  const url=name.startsWith('@')?'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/'+name.slice(1)+'.html':'chrome://'+name;
  const id=name.replace(/[^a-z0-9-]+/ig,'_');
  const bound=async p=>Promise.race([p,delay(6000,null,{ref:false}).then(()=>{throw Error('timeout')})]);
  try{
   const nav=await bound(page.send('Page.navigate',{url}));
   if(nav.errorText)throw Error(nav.errorText);
   await delay(240);
   if(name==='chrome-urls')await writeFile(join(out,'routes.json'),JSON.stringify(await evaluate(page,`(()=>{const links=[];function scan(r){for(const e of r.querySelectorAll('*')){if(e.localName==='a')links.push(e.href);if(e.shadowRoot)scan(e.shadowRoot)}}scan(document);return links})()`),null,2));
   for(const [w,h,mode] of desktopCases(name,core.includes(name))){
    await bound(page.send('Emulation.setDeviceMetricsOverride',{width:w,height:h,mobile:false,deviceScaleFactor:1}));
    await bound(page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:mode==='split'?'dark':mode}]}));
    await delay(165);
    const info=await bound(evaluate(page,`(()=>{
       const d=document.documentElement;
       const root=getComputedStyle(d);
       const b=document.body;
       const overflowInside=[];
       function inspect(root){
         for(const el of root.querySelectorAll('*')){
           if(el.shadowRoot)inspect(el.shadowRoot);
           if(el.clientWidth<16 || el.scrollWidth-el.clientWidth<3 || el.clientHeight<8)continue;
           const style=getComputedStyle(el);
           if(!['auto','scroll'].includes(style.overflowX) && style.textOverflow==='ellipsis')continue;
           const rect=el.getBoundingClientRect();
           if(rect.left>=innerWidth || rect.right<=0 || rect.top>=innerHeight || rect.bottom<=0)continue;
           if(overflowInside.length<10)overflowInside.push([el.getRootNode().host?.localName,el.localName+'#'+el.id,el.clientWidth,el.scrollWidth,style.overflowX]);
         }
       }
       inspect(document);
       const vis=!!b && b.getBoundingClientRect().height>0;
       const loaded=b && [...b.children].some(el=>el.clientHeight>0||el.getBoundingClientRect().height>0);
       const placeholder=!(b?.innerText.trim() || Array.from(b?.children??[]).some(el=>el.shadowRoot||el.localName.includes('-')||el.localName==='iframe'));
       return {href:location.protocol+'//'+location.host+location.pathname,visible:vis,loaded,placeholder,title:document.title.slice(0,90),
        ...(${visibleSignals})(),overflowInside,scheme:root.colorScheme,background:root.backgroundColor,css:root.getPropertyValue('--hrenovium-shell'),overflow:d.scrollWidth-innerWidth,
        font:b?getComputedStyle(b).fontFamily:'',card:root.getPropertyValue('--cr-card-border-radius')};
     })()`));
    const filename=id+'-'+mode+'.jpg';
    const strip=u=>u.split('?')[0].replace(/\/$/,'');
    info.outcome=strip(info.href)!==strip(url)?'redirect':!info.visible||!info.loaded||info.placeholder?'inspect':'rendered';
    results.push({name,mode,w,...info,filename});
    if(info.visible && !['extensions-internals','bluetooth-internals','usb-internals','about','accessibility','local-state','prefs-internals','version','conflicts','system','device-log','profile-internals','gpu','signin-internals','sync-internals','policy','webrtc-logs'].includes(name)){
      const {data}=await bound(page.send('Page.captureScreenshot',{format:'jpeg',quality:90}));
      await writeFile(join(out,filename),Buffer.from(data,'base64'));
    }
   }
  }catch(e){results.push({name,error:e.message.slice(0,90)});}
  await writeFile(join(out,'audit.json'),JSON.stringify(results,null,2));
  if(i%10===0)console.log(i,name);
 }
}finally{await closeNativeTestBrowser(child,browser,page?[page]:[]);await removeNativeTestProfile(profile);}
