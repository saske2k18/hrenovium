// Run from the HrenOvium repository.
// node verify-interrupted-update.mjs CHROME_EXE OUT_DIR [--require-range] [--extended] [--long-running]
// Local non-executable fixtures only. A passing dry-run exits its own process.
// The browser's package cache is isolated as well as its --user-data-dir.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, generateKeyPairSync, sign, verify} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const [exe,out,...options]=process.argv.slice(2);
assert(exe && out && options.every(s=>['--require-range','--extended','--long-running'].includes(s)),
    'Usage: node verify-interrupted-update.mjs CHROME_EXE OUT_DIR [--require-range] [--extended] [--long-running]');
const extended=options.includes('--extended');
const longRunning=options.includes('--long-running');
const requireRange=options.includes('--require-range');
const {connect, evaluate, waitFor}=await import(
    pathToFileURL(resolve('scripts','chromium-test-cdp.mjs')));
await mkdir(out,{recursive:true});
const {privateKey, publicKey}=generateKeyPairSync('ed25519');
const key=publicKey.export({format:'der',type:'spki'}).subarray(-32).toString('hex');
const bytes=Buffer.alloc(4*1024*1024);
for(let n=0;n<bytes.length;n+=4) bytes.writeUInt32LE(n,n);
const cut=1024*1024;
const hash=data=>createHash('sha256').update(data).digest('hex');
const digest=hash(bytes);
const invalidDigest=hash(Buffer.from('different signed test content'));
const file='fixture.exe';
const checks=[], http=[];
let revision, tag, observedLabel, origin, active, rangeServerVerified=false;
function manifest({rev=revision+1, build=tag, badSignature=false,
                   installed=false, badHash=false}={}) {
  const sha=badHash?invalidDigest:digest;
  const url=origin+'/'+file;
  const payload=Buffer.from(['hrenovium',build,rev,file,sha,url].join('\n'));
  const signature=sign(null,payload,privateKey);
  if(badSignature)signature[0]^=1;
  assert.equal(verify(null,payload,publicKey,signature),!badSignature);
  return JSON.stringify({
    product:'hrenovium',tag:build,build_revision:rev,verified:true,
    launch_test_passed:true,installed,
    artifacts:{installer_exe:{file,sha256:sha,url}},
    signature_ed25519:signature.toString('hex')
  });
}
function useCase(name,options={}) {
  active={name,options,meta:[],body:[],started:Date.now(),confirmed:false};
  return active;
}
const server=createServer((req,res)=>{
  res.on('error',()=>{});
  if (!active || req.method!=='GET' || req.headers.host!=='127.0.0.1:'+server.address().port ||
      !['/manifest','/'+file].includes(req.url)) {
    res.writeHead(404).end();
    return;
  }
  const ctx=active;
  const meta=req.url==='/manifest';
  const queue=meta?ctx.meta:ctx.body;
  const row={client:ctx.name.startsWith('server-range-self-test')?'fixture':'browser',scenario:ctx.name,request:meta?'manifest':'package',method:'GET',
    attempt:queue.length+1,ms:Date.now()-ctx.started};
  http.push(row);
  queue.push(row);
  res.setHeader('Cache-Control','no-store');
  if(meta) {
    row.noCache=(req.headers['cache-control']||'').includes('no-cache');
    const code=ctx.options.outage?([503,502][row.attempt-1]??200):200;
    row.status=code;
    res.writeHead(code,{'Content-Type':'application/json'});
    res.end(code===200?manifest(ctx.options):'{}');
    return;
  }
  row.confirmed=ctx.confirmed;
  const range=req.headers.range;
  const parsed=range?.match(/^bytes=(\d+)-(\d*)$/);
  let start=0, end=bytes.length-1;
  if(parsed) {
    start=Number(parsed[1]);
    if(parsed[2])end=Number(parsed[2]);
  }
  if((range && !parsed) || start>end || end>=bytes.length) {
    row.status=416;
    res.writeHead(416,{'Content-Range':'bytes */'+bytes.length}).end();
    return;
  }
  if(!ctx.confirmed || row.attempt>3) {
    row.status=409;
    res.writeHead(409).end();
    return;
  }
  row.rangeStart=parsed?start:null;
  if(parsed) row.rangeEnd=end;
  row.ifRange=req.headers['if-range']==='"test-package-v1"';
  const action=ctx.options.action;
  if(action==='package-503-502-200' && row.attempt<3) {
    row.status=row.attempt===1?503:502;
    res.writeHead(row.status).end();
    return;
  }
  if(parsed && action==='range-416') {
    row.status=416;
    res.writeHead(416,{'Content-Range':'bytes */'+bytes.length}).end();
    return;
  }
  if(action==='ignored-range-200') start=0;
  row.status=parsed && start!==0?206:200;
  row.advertisedBytes=end-start+1;
  if(row.status===206) {
    const reportedStart=action==='wrong-range-start'?start+1:start;
    const value='bytes '+reportedStart+'-'+end+'/'+bytes.length;
    res.setHeader('Content-Range',action==='duplicate-range'?[value,value]:value);
  }
  if(action==='oversized-response')row.advertisedBytes=2147483649;
  res.writeHead(row.status,{
    'Content-Type':'application/octet-stream','ETag':'"test-package-v1"',
    'Accept-Ranges':'bytes','Content-Length':row.advertisedBytes,
  });
  const partial=ctx.options.interrupt && row.attempt===1;
  const part=Buffer.from(bytes.subarray(start,partial?cut:end+1));
  if(parsed && action==='corrupt-suffix')part[0]^=1;
  row.sentBytes=part.length;
  if(action==='oversized-response') {
    row.sentBytes=0;
    res.flushHeaders();
    setTimeout(()=>res.destroy(),1500).unref();
    return;
  }
  if(action==='slow-stream') {
    // Stay active past Gold14's hard five-minute timeout. A test opt-in only.
    let cursor=0;
    const step=()=>{
      if(res.destroyed)return;
      if(cursor+131072>=part.length) {
        // Finish on the last chunk. Content-Length readers can exit immediately.
        res.end(part.subarray(cursor),()=>{row.finished=true;});
        return;
      }
      res.write(part.subarray(cursor,cursor+131072));
      cursor+=131072;
      setTimeout(step,10000).unref();
    };
    step();
    return;
  }
  if(partial && action==='idle-timeout') {
    res.write(part);
    res.on('close',()=>{row.interrupted=true;});
    return;
  }
  if(partial) {
    // Let the browser consume the prefix, then tear down just this HTTP stream.
    const sever=()=>{
      if(res.destroyed)return;
      row.interrupted=true;
      res.destroy();
    };
    res.write(part,()=>{
      if(action==='resume-progress'){
        ctx.advancePrefix=sever;
        setTimeout(sever,5500).unref();
      }else setTimeout(sever,500).unref();
    });
    return;
  }
  if(parsed && action==='resume-progress') {
    // Cross the progress throttle after exactly half the original package.
    res.write(part.subarray(0,cut-4096));
    setTimeout(()=>{
      if(res.destroyed)return;
      res.write(part.subarray(cut-4096,cut));
      // Hold the 50% checkpoint until the UI has actually been sampled.
      // Later chunks once raced the 120 ms poll and a valid download
      // could finish with a last observed value of 51% or higher.
      ctx.checkpoint='half';
      const finish=()=>{
        if(ctx.checkpoint!=='half' || res.destroyed)return;
        ctx.checkpoint='released';
        res.end(part.subarray(cut),()=>{row.finished=true;});
      };
      ctx.advance=finish;
      setTimeout(finish,7000).unref();
    },250).unref();
    return;
  }
  res.end(part,()=>{row.finished=true;});
});

function record(ctx,pass,details={}) {
  const result={scenario:ctx.name,pass:!!pass,...details};
  checks.push(result);
  console.log(pass?'PASS':'FAIL',ctx.name);
}
const exited=p=>p.exitCode!==null || p.signalCode!==null;
async function session(name,run) {
  // ToolbarView checks its feed before the requested WebUI even opens.
  // Answer that native request independently with a valid, older build.
  const startup=useCase('startup-'+name,{rev:0,build:'1.0.0.0-1.1'});
  const root=await mkdtemp(join(tmpdir(),'hr-update15-'));
  const profile=join(root,'isolated');
  const temp=join(root,'cache');
  await mkdir(temp);
  const proc=spawn(resolve(exe),[
    '--headless=new','--no-default-browser-check','--no-first-run',
    '--disable-sync','--disable-background-networking','--lang=ru',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0','--user-data-dir='+profile,
    '--personal-update-dry-run','--personal-update-test-pubkey='+key,
    '--personal-update-feed='+origin+'/manifest','about:blank'
  ],{env:{...process.env,TMP:temp,TEMP:temp},windowsHide:true,stdio:'ignore'});
  const done=once(proc,'exit');
  let browser,page;
  try {
    const base=await waitFor(async()=>'http://127.0.0.1:'+
        (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
    browser=await connect((await (await fetch(base+'/json/version')).json()).webSocketDebuggerUrl);
    const version=(await browser.send('Browser.getVersion')).product.match(/(\d+(?:\.\d+){3})$/)?.[1];
    assert(version,'No platform version from local browser');
    tag??=version+'-1.1';
    // The browser endpoint can be up before its initial tab is attachable.
    // Wait for this isolated profile's explicit blank page, not another target.
    let tabPolls=0;
    const target=await waitFor(async()=>{
      tabPolls++;
      const tabs=await (await fetch(base+'/json/list')).json();
      return tabs.find(t=>t.type==='page' && t.url==='about:blank' && t.webSocketDebuggerUrl);
    },'initial update test tab');
    if(tabPolls>1)console.log('Initial tab polls',name,tabPolls);
    page=await connect(target.webSocketDebuggerUrl);
    const read=cmd=>evaluate(page,cmd);
    const navigate=async(ntp=false)=>{
      const url=ntp?'chrome://new-tab-page-third-party/?skipWelcome':'chrome://personal-settings/';
      const nav=await page.send('Page.navigate',{url});
      assert(!nav.errorText);
      await waitFor(()=>read('document.readyState==="complete" && !!document.querySelector("'+
        (ntp?'#update-notice':'#check-update-btn')+'")'),'WebUI');
    };
    await waitFor(()=>startup.meta.length>0,'toolbar',1100).catch(()=>{});
    await delay(110);
    assert.equal(startup.body.length,0);
    await run({proc,done,read,navigate,temp});
  } finally {
    if(!exited(proc)) {
      if(browser)void browser.send('Browser.close').catch(()=>{});
      await Promise.race([done,delay(8000,false,{ref:false})]);
      if(!exited(proc)) {
        proc.kill();
        await done;
      }
    }
    page?.close();
    browser?.close();
    await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
}

function settingsState() {
  const el=id=>document.getElementById(id);
  const summary=el('update-summary')?.textContent.trim();
  if(!summary || el('check-update-btn')?.disabled) return null;
  const match=summary.match(/HrenOvium\s+(?:(Stable|Preview)\s+1\.|r)(\d+)\b/i);
  const checkbox=el('confirm-local-update'), install=el('install-update-btn');
  return {
    revision:match?Number(match[2]):null,
    label:match?.[1]||'legacy',
    offered:!checkbox.disabled && !install.hidden,
    disabled:install.disabled,
    unchecked:!checkbox.checked,
    signatureError:/подпис|signature/i.test(summary),
    manifestError:/манифест|manifest/i.test(summary),
    current:/актуальн|обновлений нет|уже установлен|up to date/i.test(summary),
    older:/более нов|версия новее|version is newer|older/i.test(summary),
  };
}
async function status(s,ctx) {
  return waitFor(()=>ctx.meta.length && s.read('('+settingsState.toString()+')()'),'settings',22000);
}
async function confirm(s,ctx,ntp=false) {
  assert.equal(ctx.body.length,0);
  if(!ntp) {
    await s.read('document.getElementById("confirm-local-update").click()');
    assert(await s.read('!document.getElementById("install-update-btn").disabled'));
  }
  ctx.confirmed=true;
  const id=ntp?'update-notice-install':'install-update-btn';
  await s.read('document.getElementById("'+id+'").click()');
}
async function outcome(s,ntp=false,ctx) {
  const end=Date.now()+(ctx?.options.timeout||32000);
  while(Date.now()<end) {
    if(exited(s.proc))return s.proc.exitCode===0?'dry-run-exit':'abnormal-exit';
    if(ctx?.options.interrupt && ctx.body.length<=2) {
      const percent=await s.read('document.getElementById("update-download-progress")?.value').catch(()=>0);
      const field=ctx.body.length===1?'partialPercent':'resumedPercent';
      if(percent>0 && percent<100 && ctx.checkpoint!=='released'){
        ctx[field]=Math.max(percent,ctx[field]||0);
        if(field==='partialPercent' && percent===25)ctx.advancePrefix?.();
        if(ctx.checkpoint==='half' && percent===50)ctx.advance();
      }
    }
    const state=await s.read(ntp?
        'document.getElementById("update-notice-install").disabled ? "waiting" : "rejected"':
        'document.getElementById("update-status").classList.contains("err") ? '+
          '(/sha.?256|контрольн|checksum/i.test(document.getElementById("update-status").textContent) ? "sha-rejected" : "rejected") : "waiting"'
    ).catch(()=>'waiting');
    if(state!=='waiting')return state;
    await delay(120);
  }
  return 'timeout';
}
async function checkedFile(s) {
  try {
    const disk=await readFile(join(s.temp,'HrenOviumUpdate',tag,file));
    return hash(disk)===digest?'matches':'different';
  } catch(e) {
    return e.code==='ENOENT'?'not-retained':'unreadable';
  }
}
async function checksAndHash(s) {
  const initial=useCase('discover-current',{rev:999});
  await s.navigate();
  const ui=await status(s,initial);
  assert(Number.isInteger(ui.revision) && ui.revision>0 && ui.revision<999);
  revision=ui.revision;
  observedLabel=ui.label;
  record(initial,ui.offered && ui.unchecked && ui.disabled && !initial.body.length,
      {revision,channel:observedLabel});
  const olderTag=(Number(tag.split('.')[0])-1)+'.0.0.0-1.1';
  const cases=[
    ['same-revision',{rev:revision},v=>v.current],
    ['older-revision',{rev:revision-1},v=>v.older||v.current],
    ['older-engine-higher-revision',{rev:revision+9,build:olderTag},v=>v.older||v.current],
    ['bad-signature',{badSignature:true},v=>v.signatureError],
    ['already-installed',{installed:true},v=>v.manifestError||v.current],
    ['newer-revision',{},v=>v.offered],
    ['bad-package-sha',{badHash:true},v=>v.offered],
  ];
  for (const [name,args,expected] of cases) {
    const ctx=useCase(name,args);
    await s.read('document.getElementById("check-update-btn").click()');
    const state=await status(s,ctx);
    const offer=name==='newer-revision'||name==='bad-package-sha';
    const ok=expected(state) && state.offered===offer && state.unchecked &&
      state.disabled && ctx.body.length===0 && ctx.meta.length===1;
    if(name!=='bad-package-sha' || !ok) {
      record(ctx,ok,{offered:state.offered});
      continue;
    }
    await confirm(s,ctx);
    const terminal=await outcome(s);
    const reset=!exited(s.proc) && await s.read(
      '!document.getElementById("confirm-local-update").checked && document.getElementById("install-update-btn").disabled');
    record(ctx,terminal==='sha-rejected' && reset && ctx.body.length>=1 &&
      ctx.meta.length===2 && ctx.body.every(h=>h.confirmed),{terminal,reset});
  }
}
async function retryManifest(s) {
  const ctx=useCase('manifest-503-502-200',{outage:true});
  await s.navigate();
  const ui=await status(s,ctx);
  const responses=ctx.meta.map(h=>h.status);
  record(ctx,ui.offered && ui.unchecked && ui.disabled && responses.join(',')==='503,502,200' &&
      ctx.body.length===0,{offered:ui.offered,responses});
}
async function packageCase(s,interrupt) {
  const ntp=!interrupt;
  const ctx=useCase(interrupt?'interrupted-package':'automatic-notice',{interrupt});
  await s.navigate(ntp);
  if(ntp) {
    await waitFor(()=>s.read('document.getElementById("update-notice")?.hidden===false && !document.getElementById("update-notice-install").disabled'),'notice');
  } else {
    const state=await status(s,ctx);
    assert(state.offered && state.unchecked && state.disabled);
  }
  const initial=ctx.meta.length;
  await confirm(s,ctx,ntp);
  const terminal=await outcome(s,ntp,ctx);
  const disk=await checkedFile(s);
  const [first,second]=ctx.body;
  const resumed=!!(second && second.rangeStart===cut && second.status===206 &&
    second.sentBytes===bytes.length-cut && second.finished);
  const full=row=>row?.status===200 && row.rangeStart===null && row.sentBytes===bytes.length && row.finished;
  const valid=interrupt?
    ctx.body.length===2 && first.status===200 && first.interrupted && first.sentBytes===cut &&
      (resumed || (!requireRange && full(second))) :
    ctx.body.length===1 && full(first);
  record(ctx,initial===1 && ctx.meta.length===2 && ctx.body.every(r=>r.confirmed) &&
      terminal==='dry-run-exit' && valid && ['matches','not-retained'].includes(disk),
      {terminal,disk,requests:ctx.body.length,resumed,partialPercent:ctx.partialPercent});
}
const extraCases=[
  ['ignored-range-200','dry-run-exit',[200,200]],
  ['wrong-range-start','rejected',[200,206]],
  ['duplicate-range','rejected',[200,206]],
  ['range-416','rejected',[200,416]],
  ['corrupt-suffix','sha-rejected',[200,206]],
  ['resume-progress','dry-run-exit',[200,206]],
  ['package-503-502-200','dry-run-exit',[503,502,200]],
  ['oversized-response','rejected',[200]]
];
const slowCases=[
  ['idle-timeout','dry-run-exit',[200,206],115000],
  ['slow-stream','dry-run-exit',[200],375000]
];
async function transferCase(s,[action,expected,responses,timeout]) {
  const interrupt=responses.length===2;
  const ctx=useCase(action,{action,interrupt,timeout});
  await s.navigate();
  const ui=await status(s,ctx);
  assert(ui.offered && ui.unchecked && ui.disabled);
  await confirm(s,ctx);
  const started=Date.now();
  const terminal=await outcome(s,false,ctx);
  const elapsedMs=Date.now()-started;
  const clean=!(await readdir(s.temp)).some(n=>/^HrenOviumUpdate(?:-|$)/i.test(n));
  const statusCodes=ctx.body.map(r=>r.status);
  const [first,second]=ctx.body;
  const noCache=ctx.meta.length===2 && ctx.meta.every(r=>r.noCache);
  const offsetValid=!interrupt || (first?.interrupted && first.sentBytes===cut &&
      second?.rangeStart===cut && second.ifRange===true && second.rangeEnd===bytes.length-1);
  const meterValid=action!=='resume-progress' ||
      (ctx.partialPercent===25 && ctx.resumedPercent===50);
  const timeValid=action!=='slow-stream' || elapsedMs>300000;
  const complete=expected!=='dry-run-exit' || ctx.body.at(-1)?.finished;
  record(ctx,terminal===expected && statusCodes.join(',')===responses.join(',') &&
      ctx.body.every(h=>h.confirmed) && noCache && clean && offsetValid &&
      meterValid && timeValid && complete,
      {terminal,statusCodes,noCache,clean,elapsedMs,offsetValid:!!offsetValid,
       partialPercent:ctx.partialPercent,resumedPercent:ctx.resumedPercent});
}
async function save() {
  await writeFile(join(out,'update-results.json'),JSON.stringify({
    requireRange,extended,longRunning,rangeServerVerified,revision,channel:observedLabel,packageBytes:bytes.length,
    prefixBytes:cut,checks,http,
  },null,2)+'\n');
}
server.listen(0,'127.0.0.1');
await once(server,'listening');
origin='http://127.0.0.1:'+server.address().port;
try {
  // Exercise the HTTP fixture with a separate local client, even when the old
  // browser never retries. Keep these records distinct from browser traffic.
  const probe=useCase('server-range-self-test');
  probe.confirmed=true;
  const response=await fetch(origin+'/'+file,{headers:{Range:'bytes='+cut+'-'}});
  const suffix=Buffer.from(await response.arrayBuffer());
  assert.equal(response.status,206);
  assert.equal(response.headers.get('Content-Range'),'bytes '+cut+'-'+(bytes.length-1)+'/'+bytes.length);
  assert.equal(hash(Buffer.concat([bytes.subarray(0,cut),suffix])),digest);
  if(extended) {
    // Gold14 doesn't request a second response. Validate each server variant
    // with an independent loopback client before attempting browser cases.
    for(const action of ['ignored-range-200','wrong-range-start','duplicate-range',
                         'range-416','corrupt-suffix']) {
      const fixture=useCase('server-range-self-test-'+action,{action});
      fixture.confirmed=true;
      const reply=await fetch(origin+'/'+file,{headers:{Range:'bytes='+cut+'-',
        'If-Range':'"test-package-v1"'}});
      const result=Buffer.from(await reply.arrayBuffer());
      const value=reply.headers.get('Content-Range');
      const canonical='bytes '+cut+'-'+(bytes.length-1)+'/'+bytes.length;
      assert.equal(reply.status,action==='range-416'?416:action==='ignored-range-200'?200:206);
      if(action==='ignored-range-200') {
        assert.equal(value,null);
        assert.equal(hash(result),digest);
      } else if(action==='range-416') {
        assert.equal(value,'bytes */'+bytes.length);
      } else if(action==='wrong-range-start') {
        assert.equal(value,'bytes '+(cut+1)+'-'+(bytes.length-1)+'/'+bytes.length);
      } else if(action==='duplicate-range') {
        assert.equal(value,canonical+', '+canonical);
      } else {
        assert.equal(value,canonical);
        assert.notEqual(hash(Buffer.concat([bytes.subarray(0,cut),result])),digest);
      }
    }
  }
  rangeServerVerified=true;
  for (const [name,fn] of [
    ['settings',checksAndHash],
    ['retry-manifest',retryManifest],
    ['notification',s=>packageCase(s,false)],
    ['retry-download',s=>packageCase(s,true)],
    ...(extended?extraCases:[]).map(c=>[c[0],s=>transferCase(s,c)]),
    ...(longRunning?slowCases:[]).map(c=>[c[0],s=>transferCase(s,c)])
  ]) {
    try {
      await session(name,fn);
    } catch (error) {
      const source=String(error?.stack||'').split('\n').slice(1)
        .map(line=>/verify-interrupted-update[.]mjs:(\d+):/.exec(line)?.[1]).find(Boolean);
      record({name},false,{terminal:'incomplete',at:active?.name,line:Number(source)||0});
    }
    await save();
    if(!Number.isInteger(revision))break;
  }
} finally {
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
}
const failed=checks.filter(c=>!c.pass).map(c=>c.scenario);
console.log(JSON.stringify({scenarios:checks.length,failed}));
if(failed.length) process.exitCode=1;
