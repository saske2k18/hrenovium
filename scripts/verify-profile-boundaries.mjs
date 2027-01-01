// Run only with two temporary browser profiles in a unique disposable profile. No global input.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out]=process.argv.slice(2);
assert(exe && out && process.platform==='win32' && !/[\\/]out[\\/]Default[\\/]/i.test(exe));

// Same executable, user-data root, origin, cookie path and DOM storage key.
// Exercise --profile-directory instead of approximating isolation with
// separate browser installations or incognito contexts.
if(process.env.HRENOVIUM_NATIVE_TEST_LOG!==join(resolve(out),'isolated.log'))
  throw Error('Use scripts/fixtures/isolated-profiles.py on a separate desktop');
const {appendFileSync}=await import('node:fs');
const log=(...values)=>appendFileSync(join(resolve(out),'isolated.log'),values.join(' ')+'\n');
console.log=log;
process.on('uncaughtExceptionMonitor',error=>log(String(error.stack??error).slice(0,1700)));
const root=await mkdtemp(join(tmpdir(),'hr-accounts-'));
for(const name of ['Default','Profile 1']){
  await mkdir(join(root,name));
  await writeFile(join(root,name,'Preferences'),JSON.stringify({profile:{name:'Example '+name}}));
}
const profiles={'Default':{name:'Session A',avatar_icon:'chrome://theme/IDR_PROFILE_AVATAR_1'},'Profile 1':{name:'Session B',avatar_icon:'chrome://theme/IDR_PROFILE_AVATAR_2'}};
await writeFile(join(root,'Local State'),JSON.stringify({profile:{info_cache:profiles,last_used:'Default'}}));
const observations=new Map();
const server=createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');
  const name=req.url.slice(1);
  if(/^report\/(a|b)[12]\/[01][01][01]$/.test(name)){
    const [,path,code]=name.split('/');
    observations.set(path,code);
    res.writeHead(204);res.end();return;
  }
  if(!/^[ab][12]$/.test(name)){res.writeHead(404);res.end();return}
  const letter=name[0],expected=name[1]==='1'?'':letter;
  const header=(req.headers.cookie||'')===(expected?'trial='+expected:'');
  res.setHeader('Content-Type','text/html;charset=utf-8');
  res.end('<!doctype html><title>Test '+name+'</title><h1>Local account test</h1><script>'+
    'const expected='+JSON.stringify(expected)+',id='+JSON.stringify(letter)+';'+
    'const fields=['+(header?'true':'false')+',document.cookie===(expected?"trial="+expected:""),(localStorage.getItem("profile-slot")||"")===expected];'+
    'if(!expected){document.cookie="trial="+id+"; Path=/; SameSite=Lax";localStorage.setItem("profile-slot",id)}'+
    'fetch("/report/'+name+'/"+fields.map(Number).join(""));</script>');
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const origin="http://127.0.0.1:"+server.address().port;
const flags=['--user-data-dir='+root,'--remote-debugging-port=0','--no-default-browser-check',
  '--disable-background-networking','--no-first-run','--disable-background-timer-throttling','--mute-audio','--no-proxy-server'];
const send=(name)=>spawn(resolve(exe),[...flags.filter(f=>name==="a1"||!f.startsWith("--remote-debugging")),'--profile-directory='+(name[0]==='a'?'Default':'Profile 1'),'--new-window',origin+'/'+name],
  {windowsHide:true,stdio:'ignore'});
const first=send('a1');
let browser;
try{
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(root,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port',28000);
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  const tabs=async()=>await (await fetch(endpoint+'/json/list')).json();
  for(const name of ['a1','b1','a2','b2']){
    const child=name==='a1'?first:send(name);
    if(child!==first)child.on('exit',code=>console.log('Delegate',name,code));
    const code=await waitFor(()=>observations.get(name),'connected page '+name,25000);
    console.log('profile fixture',name,'server cookie, document cookie, storage',code);
    assert.equal(code,'111','wrong profile boundary');
    if(child!==first)await waitFor(()=>child.exitCode===0,'delegation to same browser',15000);
  }
  await delay(400);
  const roots=await readFile(join(root,'Local State'),'utf8').then(JSON.parse);
  const keys=Object.keys(roots.profile.info_cache);
  assert(keys.includes('Default')&&keys.includes('Profile 1'));
  const opened=(await tabs()).filter(p=>p.type==='page' && p.url.startsWith(origin+'/')).length;
  assert.equal(opened,4,'all four pages remained open');
  const rows=Array.from(observations,([name,code])=>({fixture:name,cookieSent:code[0]==='1',cookieRead:code[1]==='1',domStorage:code[2]==='1'}));
  await mkdir(out,{recursive:true});
  await writeFile(join(out,'profiles.json'),JSON.stringify({profiles:2,opened,rows},null,2)+'\n');
  console.log('PASS profile boundaries in one running browser');
}finally{
  await closeNativeTestBrowser(first,browser,[]);
  server.closeAllConnections();server.close();
  await removeNativeTestProfile(root);
}
