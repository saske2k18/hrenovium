// Loopback-only test harness. Launches a separate profile on a disposable port,
// trusts just this fixture's public key and uses no system input.

import {spawn,execFileSync} from 'node:child_process';
import {createHash,X509Certificate} from 'node:crypto';
import {createServer} from 'node:https';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';
export {evaluate,waitFor,delay};
export const component='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/';
export function respond(res,body,type='text/html; charset=utf-8',status=200,extra={}) {
  res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','Access-Control-Allow-Origin':'*',
    'Content-Length':Buffer.byteLength(body),...extra});res.end(body);
}
export function video(req,res,data,type='video/webm') {
  const match=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
  const start=match?+match[1]:0,end=Math.min(match?.[2]?+match[2]:data.length-1,data.length-1);
  if(start>=data.length||start>end)return respond(res,'','text/plain',416);
  respond(res,data.subarray(start,end+1),type,match?206:200,{'Accept-Ranges':'bytes',
    ...(match?{'Content-Range':'bytes '+start+'-'+end+'/'+data.length}:{})});
}
export async function desktopFixture(exe,out,serve,run,flags=[],localDownloads=false,localProxy=false){
  const flag=process.argv.indexOf('--test-extension');
  if(flag>=0){
    const dir=resolve(process.argv[flag+1]);
    if(!dir.startsWith(resolve(tmpdir())+'\\') || !(dir.endsWith('\\sites')) || dir.includes(','))throw Error('Use an isolated fixture directory');
    flags=[...flags,'--disable-component-extensions-with-background-pages','--load-extension='+dir];
  }
  const dir=await mkdtemp(join(tmpdir(),'hr-component-'));
  const cert=join(dir,'offline.crt'), key=join(dir,'offline.key');
  let server,browser,child;
  const pages=[];
  try {
  await mkdir(out,{recursive:true});
  execFileSync(process.env.OPENSSL || 'C:/Program Files/Git/usr/bin/openssl.exe',
    ['req','-x509','-newkey','rsa:2048','-keyout',key,'-out',cert,'-days','1','-nodes',
     '-subj','/CN=offline.test','-addext','subjectAltName=DNS:offline.test'],{stdio:'pipe',windowsHide:true});
  const crt=await readFile(cert);
  const spki=createHash('sha256').update(new X509Certificate(crt).publicKey.export({type:'spki',format:'der'})).digest('base64');
  server=createServer({cert:crt,key:await readFile(key)},serve);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const port=server.address().port;
  const profile=join(dir,'profile');
  if(localDownloads) {
    // CDP's Browser.setDownloadBehavior would replace the requested names.
    const dest=join(dir,'received');
    await mkdir(dest);
    await mkdir(join(profile,'Default'),{recursive:true});
    await writeFile(join(profile,'Default','Preferences'),JSON.stringify({
      download:{default_directory:dest,prompt_for_download:false,directory_upgrade:true},
      savefile:{default_directory:dest},
    }));
  }
  if(localProxy){
    if(localDownloads)throw Error('Use separate fixture configurations');
    await mkdir(join(profile,'Default'),{recursive:true});
    await writeFile(join(profile,'Default','Preferences'),JSON.stringify({proxy:{mode:'direct'}}));
  }
  child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--mute-audio','--no-default-browser-check',
    '--no-first-run','--disable-background-networking',...(localProxy?[]:['--no-proxy-server']),'--disable-quic','--remote-debugging-port=0',
    '--ignore-certificate-errors-spki-list='+spki,'--host-resolver-rules=MAP * 127.0.0.1:'+port+(localProxy?', EXCLUDE 127.0.0.1':''),
    '--window-size=1060,880','--autoplay-policy=no-user-gesture-required',...flags,'about:blank'],{stdio:'ignore',windowsHide:true});
  const portFile=join(profile,'DevToolsActivePort');
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(portFile,'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  const open=async(url)=>{
    const {targetId}=await browser.send('Target.createTarget',{url});
    const page=await connect((await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(x=>x.id===targetId),'page')).webSocketDebuggerUrl);
    pages.push(page);
    page.id=targetId;
    return page;
  };

  const shot=async(page,name,width=1120,height=820,theme='light')=>{
    await page.send('Page.bringToFront');
    await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
    await page.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
    await delay(240);
    const geometry=await evaluate(page,'[innerWidth,innerHeight,document.documentElement.scrollWidth,document.documentElement.scrollHeight]');
    await writeFile(join(out,name+'.png'),Buffer.from((await page.send('Page.captureScreenshot')).data,'base64'));
    return geometry;
  };
  return await run({open,shot,browser,endpoint,port,dir});
} finally {
  if(child)await closeNativeTestBrowser(child,browser,pages);
  if(server){server.closeAllConnections();server.close();}
  await removeNativeTestProfile(dir);
}
}
