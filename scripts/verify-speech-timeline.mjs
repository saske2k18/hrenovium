// Local, throwaway profile only. No desktop input. Measure starts in the
// extension's isolated world against the media clock, not the computer clock.
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {mkdtemp,readFile,writeFile,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect,waitFor,evaluate} from './chromium-test-cdp.mjs';
import {voiceProbe} from './studio-voice-probe.mjs';
import {closeNativeTestBrowser,removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe,out,selection='all']=process.argv.slice(2);
assert(exe && out,'CHROME_EXE OUT [all|change|guard|SPEED|lifetime|long] [FFMPEG_EXE]');
const lifetime=selection==='lifetime';
// The extended check has its own synthetic, silent 10-minute time base.
// No network or playback data is needed to generate it.
const extended=selection==='long';
const marks=extended?Array.from({length:120},(_,i)=>8+i*5+[0,.23,-.14,.11,-.06][i%5]):[8,12,16,20,24,28,32,36,40];
const duration=610;
async function longClip() {
 const ffmpeg=process.argv[5]||join(process.env.LOCALAPPDATA,'HrenOvium','Video','media-downloader','ffmpeg.exe');
 await mkdir(out,{recursive:true});
 const path=join(await mkdtemp(join(out,'source-')),'timebase.webm');
 await promisify(execFile)(ffmpeg,[
   '-nostdin','-hide_banner','-loglevel','error','-f','lavfi','-i','color=0x203246:size=640x360:rate=5',
   '-f','lavfi','-i','anullsrc=r=24000:cl=mono','-t',String(duration),'-c:v','libvpx',
   '-threads','2','-deadline','realtime','-cpu-used','8','-g','10','-c:a','libopus','-b:a','12k',
   '-f','webm','-n',path
 ],{windowsHide:true,timeout:60000});
 return readFile(path);
}
const clip=extended?await longClip():await readFile('docs/audit-r11/english-fixture.webm');
const lines=['Hello, welcome to the world of science.','The green chair is empty.','We are ready to start.','Can you see the light?'];
if(extended)lines.push(
 'Could you open the window, please?', 'We have five minutes left.', 'Tell me what you see.',
 'This room is quiet.', 'Now let us try again.', 'There is a light on the wall.',
 'When will the train arrive?', 'Let us take a short break.', 'We can walk from here.',
 'Thank you for your help.', 'The screen is on the left.', 'Is everyone ready to go?'
);
const script='const track=media.addTextTrack("subtitles","Test","en");track.mode="hidden";'+
  marks.map((t,i)=>'track.addCue(new VTTCue('+t+','+(t+3.6)+','+JSON.stringify(lines[i%lines.length])+'));').join('');
const server=createServer((req,res)=>{
 if(req.url==='/test.webm'){
  const r=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range||'');
  const start=r?+r[1]:0,end=Math.min(clip.length-1,+(r?.[2]||clip.length-1));
  if(start>end){res.writeHead(416);res.end();return;}
  const headers={'Content-Type':'video/webm','Content-Length':end-start+1,'Accept-Ranges':'bytes','Cache-Control':'no-store'};
  if(r)headers['Content-Range']='bytes '+start+'-'+end+'/'+clip.length;
  res.writeHead(r?206:200,headers);res.end(clip.subarray(start,end+1));return;
 }
 res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
 const chapters=req.url==='/guard'?'const tr=media.addTextTrack("chapters");tr.mode="hidden";tr.addCue(new VTTCue(15.7,28,"Sponsor break"));':'';
 res.end('<!doctype html><body style="margin:32px"><video id="media" controls width="800" height="490" src="/test.webm"></video><script>'+(req.url==='/speech'?'':script)+chapters+'</script></body>');
});
await mkdir(out,{recursive:true});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const jobs=extended?[1,1.5]:lifetime?['subtitles','speech']:[.75,1,1.25,1.5,2,'change','guard'].filter(v=>selection==='all'||String(v)===selection);
assert(jobs.length);
const rows=[];
// Request only the numeric process tree and image names. Do not query URLs,
// command lines, titles or other data from a running regular browser.
async function processSample(child,stage,seen){
 assert(child.exitCode===null&&Number.isInteger(child.pid)&&child.pid>0);
 const script="$ErrorActionPreference='Stop';$base="+child.pid+
   ";$list=Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,PrivatePageCount,WorkingSetSize;"+
   "$ids=@($base);for($k=0;$k -lt 7;$k++){"+
   "$extra=@($list|Where-Object {$_.ParentProcessId -in $ids -and $_.ProcessId -notin $ids}|ForEach-Object ProcessId);"+
   "if(!$extra.Count){break};$ids+=$extra};"+
   "$known=@("+[...seen].join(',')+");"+
   "$subset=@($list|Where-Object {($_.ProcessId -in $ids -or $_.ProcessId -in $known) -and $_.Name -in 'chrome.exe','StudioHost.exe','python.exe','ffmpeg.exe'}|Select-Object Name,ProcessId,PrivatePageCount,WorkingSetSize);"+
   "ConvertTo-Json -Compress -InputObject $subset";
 const {stdout}=await promisify(execFile)('pwsh.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:14000});
 const list=JSON.parse(stdout);assert(list.some(p=>p.ProcessId===child.pid));
 const hosts=list.filter(p=>p.Name.toLowerCase()!=='chrome.exe');
 for(const p of hosts){assert(Number.isInteger(p.ProcessId)&&p.ProcessId>0);seen.add(p.ProcessId);}
 const memory=(items,k='PrivatePageCount')=>Number((items.reduce((a,p)=>a+Number(p[k]),0)/1048576).toFixed(2));
 return {stage,browserMiB:memory(list.filter(p=>p.Name.toLowerCase()==='chrome.exe')),
      moduleMiB:memory(hosts),moduleWorkingSetMiB:memory(hosts,'WorkingSetSize'),
      nativeProcesses:hosts.length,python:hosts.some(x=>x.Name.toLowerCase()==='python.exe')};
}
async function trial(speed,index){
 const profile=await mkdtemp(join(tmpdir(),'hr-voice-sweep-'));
 const child=spawn(resolve(exe),['--user-data-dir='+profile,'--headless=new','--remote-debugging-port=0','--mute-audio',
   '--window-size=1280,800','--disable-background-networking','--no-default-browser-check','--no-first-run',
   '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--autoplay-policy=no-user-gesture-required','about:blank'],{stdio:'ignore',windowsHide:true});
 let browser,page;
 const voice=index%2||speed==='change'?'ru-voca-m':'ru-voca-f';
 const row=lifetime?{mode:speed,voice,measures:[]}:{speed,voice,marks};
 const seen=new Set();
 const sample=async stage=>{const state=await processSample(child,stage,seen);row.measures.push(state);console.log(stage,state.moduleMiB,state.nativeProcesses);return state;};
 try{
  const endpoint=await waitFor(async()=>'http://127.0.0.1:'+(await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  browser=await connect((await (await fetch(endpoint+'/json/version')).json()).webSocketDebuggerUrl);
  const target=await waitFor(async()=>(await (await fetch(endpoint+'/json/list')).json()).find(x=>x.type==='page' && x.url==='about:blank'),'blank');
  page=await connect(target.webSocketDebuggerUrl);
  await page.send('DOM.enable');
  if(speed==='guard'){
   await page.send('Page.navigate',{url:'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html'});
   await waitFor(()=>evaluate(page,'!!document.querySelector("#blockAds") && !!chrome.storage?.local'),'settings in fixture');
   await evaluate(page,'chrome.storage.local.set({skipSponsors:true})');
   row.marks=[8,12,28,32,36,40];
  }
  const probe=await voiceProbe(page);
  await page.send('Page.navigate',{url:origin+(speed==='speech'?'/speech':speed==='guard'?'/guard':'/scene')});
  await waitFor(()=>evaluate(page,speed==='speech'?'window.media?.readyState>=2':'window.media?.readyState>=2 && media.textTracks[0].cues.length==='+marks.length),'cues');
  await evaluate(page,'media.play()');
  await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:402,y:242});
  const control=async selector=>{
   const {root}=await page.send('DOM.getDocument',{depth:1});
   const host=(await page.send('DOM.querySelector',{nodeId:root.nodeId,selector:'[data-hrenovium-media-download]'})).nodeId;
   if(!host)return;
   const shadow=(await page.send('DOM.describeNode',{nodeId:host,pierce:true})).node.shadowRoots.at(0);
   const inner=(await page.send('DOM.pushNodesByBackendIdsToFrontend',{backendNodeIds:[shadow.backendNodeId]})).nodeIds[0];
   return (await page.send('DOM.querySelector',{nodeId:inner,selector})).nodeId;
  };
  const button=async selector=>{
   const point=await waitFor(async()=>{
    const nodeId=await control(selector);if(!nodeId)return;
    const quad=(await page.send('DOM.getContentQuads',{nodeId})).quads[0];if(!quad)return;
    return {x:(quad[0]+quad[4])/2,y:(quad[1]+quad[5])/2,button:'left',clickCount:1};
   },selector);
   for(const type of ['mousePressed','mouseReleased'])await page.send('Input.dispatchMouseEvent',{...point,type});
  };
  if(lifetime){await delay(900);await sample('before');}
  await button('#toggle');
  await button('#translate');
  await button('#dub-options');
  await waitFor(async()=>{
   const nodeId=await control('#voice');if(!nodeId)return;
   const {object}=await page.send('DOM.resolveNode',{nodeId});
   const {result}=await page.send('Runtime.callFunctionOn',{objectId:object.objectId,returnByValue:true,
     functionDeclaration:'function(v){if(![...this.options].some(o=>o.value===v))return false; this.value=v;this.dispatchEvent(new Event("change"));return this.value===v}',
     arguments:[{value:voice}]});
   return result.value;
  },'available compact voice');
  await button('#back-config');
  if(lifetime){await delay(500);await sample('options');}
  await evaluate(page,'media.pause();media.currentTime=0;media.playbackRate='+JSON.stringify(typeof speed==='number'?speed:1));
  await waitFor(()=>evaluate(page,'!media.seeking && media.readyState>=2'),'seek to origin');
  await probe.attach();
  await button('#start-dub');
  await delay(700);
  await evaluate(page,'media.play()');
  if(lifetime){
   await delay(3500);
   await sample('running');
   await waitFor(async()=>(await probe.timing()).starts.length>0,'voice playing',35000);
   const active=await sample('speaking');
   row.first=(await probe.timing()).starts[0];
   await button('#start-dub');
   const stoppedAt=performance.now();
   await waitFor(()=>evaluate(page,'media.volume===1'),'volume after stop');
   await delay(1800);
   const short=await sample('stopped');
   row.firstCheckMs=Math.round(performance.now()-stoppedAt);
   await delay(15000);
   const last=await sample('idle');
   row.lastCheckMs=Math.round(performance.now()-stoppedAt);
   row.pass=!!(active.python && active.moduleMiB>0 && !last.nativeProcesses && !short.nativeProcesses);
   return;
  }
  if(speed==='change'){
   await waitFor(()=>evaluate(page,'media.currentTime>10.9'),'first phrase',18000);
   await evaluate(page,'media.playbackRate=1.5');
   await waitFor(()=>evaluate(page,'media.currentTime>17.8'),'rate change',12000);
   await evaluate(page,'media.currentTime=26.3');
   await waitFor(()=>evaluate(page,'media.currentTime>30.8'),'seek ahead',11000);
   await evaluate(page,'media.currentTime=18.3;media.playbackRate=1');
   await waitFor(()=>evaluate(page,'media.currentTime>22.4'),'rewind',12000);
   await evaluate(page,'media.currentTime=32.4;media.playbackRate=1.25');
   // All three seeks land in spoken parts of existing 3.6 s cues. The
   // first resumes prefetched audio, the next two request a new tempo.
   row.marks=[8,12,16,26.3,28,18.3,20,32.4,36,40];
  }
  if(extended){
   for(const at of [60,180,300,420,540,608]){
    await waitFor(()=>evaluate(page,'media.currentTime>='+at),'playback at '+at,160000);
    console.log('Elapsed media seconds',at,'starts',(await probe.timing()).starts.length);
   }
  }else await waitFor(()=>evaluate(page,'media.currentTime>43.7'),'last phrase',76000);
  await evaluate(page,'media.pause()');
  const result=await probe.timing();
  row.starts=result.starts;row.interruptions=result.interrupted;
  if(extended)row.ended=result.ended;
  row.levelRestored=await evaluate(page,'media.volume===1');
  row.errorMs=result.starts.map((event,i)=>Math.round(1000*(event.time-row.marks[i])/event.videoRate));
   row.pass=!!((!extended || (row.ended===marks.length && !row.interruptions &&
    result.starts.every(e=>e.videoRate===speed && !e.offset && e.duration>0))) &&
    result.starts.length===row.marks.length && Math.max(...row.errorMs.map(Math.abs))<=160 &&
    (speed!=='change'||(Math.abs(result.starts[3].offset-(result.starts[3].time-24)/1.5)<.05 &&
      result.starts.every((s,i)=>s.videoRate===[1,1.5,1.5,1.5,1.5,1,1,1.25,1.25,1.25][i])))&&
    row.levelRestored && result.starts.every(e=>e.rate===1 && e.sourceRate===24000));
 }catch(e){row.error=e.message.slice(0,115);row.pass=false;}
 finally{
  rows.push(row);
  console.log('Job',speed,voice,row.pass,'ms',JSON.stringify(row.errorMs),'interruptions',row.interruptions,row.error||'');
  await writeFile(join(out,extended?'long.json':lifetime?'lifetime.json':'timeline.json'),JSON.stringify(rows,null,2)+'\n');
  await closeNativeTestBrowser(child,browser,page?[page]:[]);await removeNativeTestProfile(profile);
 }
}
try{for(const [i,speed] of jobs.entries())await trial(speed,i);}
finally{server.closeAllConnections();server.close();}
if(rows.some(r=>!r.pass))process.exitCode=1;
