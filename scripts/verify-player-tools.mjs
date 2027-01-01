import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {desktopFixture,component,video,respond,evaluate,waitFor,delay} from './desktop-fixture.mjs';

import {connect} from './chromium-test-cdp.mjs';
const [exe,out]=process.argv.slice(2);
const before=process.argv.includes('--before');
// Synthetic VP8 test chart with two 30 px bars and three measurement tones.
// The fixture is served from the test process. No real profile or device.
const fixture=await readFile(process.argv[4]);
const html='<!doctype html><meta charset="utf-8"><title>Тестовая запись</title>'+
  '<style>body{margin:4vh 8vw;font:18px system-ui;background:#18202a;color:#ecf0f9}video{display:block;width:min(820px,83vw);margin:auto}h1{font-size:22px;text-align:center}</style>'+
  '<h1>Проверка изображения и звука</h1><video id="film" playsinline controls src="/test.webm"></video>';
const checks=[];
await desktopFixture(exe,out,(req,res)=>{
  if(req.url==='/test.webm')return video(req,res,fixture);
  respond(res,html);
},async({open,shot,browser,endpoint})=>{
  const downloads=resolve(out,'downloads');
  await mkdir(downloads,{recursive:true});
  await browser.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloads});
  const options=await open(component+'options.html');
  const ext=expr=>evaluate(options,expr);
  await waitFor(()=>ext("!!document.querySelector('#blockAds')"),'options loaded');
  const page=await open('https://watch.test/episode?id=135');
  const read=expr=>evaluate(page,expr);
  await waitFor(()=>read('document.querySelector("video")?.readyState>=2'),'chart');
  const shadowButton=async(match,field='id')=>{
    const {root}=await page.send('DOM.getDocument',{depth:-1,pierce:true});
    const find=n=>{
      if((field==='id'||n.nodeName==='BUTTON') && (field==='id'?n.attributes?.some((k,i,a)=>k==='id'&&a[i+1]===match):
        n.children?.some(c=>c.nodeValue===match)))return n;
      for(const child of [...(n.children||[]),...(n.shadowRoots||[])]){
        const result=find(child);if(result)return result;
      }
    };
    return find(root)?.backendNodeId;
  };
  const point=async(x,y)=>{
    for(const type of ['mouseMoved','mousePressed','mouseReleased'])await page.send('Input.dispatchMouseEvent',{x,y,type,button:type==='mouseMoved'?'none':'left',clickCount:1});
  };
  const pressShadow=async(match,field)=>{
    const backendNodeId=await waitFor(()=>shadowButton(match,field),'button '+match,3500);
    await page.send('DOM.scrollIntoViewIfNeeded',{backendNodeId});await delay(60);
    const {model:{border:b}}=await page.send('DOM.getBoxModel',{backendNodeId});
    await point((b[0]+b[4])/2,(b[1]+b[5])/2);
  };

  const menu=async()=>{
    const pt=await read('(()=>{const b=film.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+65}})()');
    await page.send('Input.dispatchMouseEvent',{...pt,type:'mouseMoved'});
    try {
      await waitFor(()=>read('!!document.querySelector("[data-hrenovium-media-download][data-pointer-near]")'),'pointer',12000);
    }catch(error){
      console.log('Missed input',pt,await read(`[film.readyState, film.matches(':hover'), document.visibilityState,
        document.querySelectorAll('[data-hrenovium-media-download]').length, document.documentElement.dataset]`));
      console.log('Extension',await ext('chrome.runtime.getManifest().version'),await ext('chrome.tabs.query({url:"https://watch.test/*"}).then(t=>chrome.scripting.executeScript({target:{tabId:t[0].id},func:()=>Object.keys(globalThis).filter(k=>k.toLowerCase().includes("hrenovium"))})).then(x=>x[0].result)'));
      await shot(page,'pointer',1080,728,'dark');
      throw error;
    }
    await pressShadow('toggle');await delay(220);
  };
  const measure=async id=>{
    const ref=await shadowButton(id);if(!ref)return null;
    const {model}=await page.send('DOM.getBoxModel',{backendNodeId:ref});
    return [model.width,model.height];
  };
  const justSound=process.argv.includes('--sound');
  if(!justSound)await menu();
  const first=await measure('toggle');
  if(!justSound){
  // Give the native initial buffering indicator time to fade before capture.
  await waitFor(()=>read('film.readyState>=3'),'decoded chart');
  await delay(1100);
  const screen=await shot(page,'menu',1080,728,'dark');
  const tools=!!(await shadowButton('player-tools'));
  checks.push({first,screen,tools});
  console.log('menu',JSON.stringify(checks[0]));
  if(before){assert(!tools);return;}
  assert(tools);
  }
  const el=async(id,fn,params=[])=>{
    const backendNodeId=await waitFor(()=>shadowButton(id),'find '+id,5000);
    const {object}=await page.send('DOM.resolveNode',{backendNodeId});
    try{
      const answer=await page.send('Runtime.callFunctionOn',{objectId:object.objectId,functionDeclaration:fn.toString(),
          arguments:params.map(value=>({value})),returnByValue:true,awaitPromise:true});
      if(answer.exceptionDetails)throw Error('control '+id);
      return answer.result.value;
    }finally{await page.send('Runtime.releaseObject',{objectId:object.objectId});}
  };
  const val=(id,value)=>el(id,function(v){this.value=v;this.dispatchEvent(new Event('input',{bubbles:true}));return this.value;},[value]);
  const check=(test,actual,ok=true)=>{
    checks.push({test,actual,ok});
    console.log(ok?'PASS':'FAIL',test,JSON.stringify(actual).slice(0,200));
    assert(ok,test);
  };
  const execute=fn=>ext('chrome.tabs.query({url:"https://watch.test/*"}).then(t=>chrome.scripting.executeScript({target:{tabId:t[0].id},func:'+fn+'})).then(x=>x[0].result)');
  if(!justSound){
  check('loaded on demand',await execute('()=>!!globalThis.hrenoviumPlayerTools'),!await execute('()=>!!globalThis.hrenoviumPlayerTools'));
  await pressShadow('player-tools');
  await waitFor(()=>shadowButton('sound-on'),'panel');
  const measurePanel=()=>el('details',function(){const b=this.getBoundingClientRect();return [this.scrollWidth-this.clientWidth,Math.round(b.left),Math.round(b.top),Math.round(innerWidth-b.right),Math.round(innerHeight-b.bottom)];});
  for(const [w,h,mode] of [[1080,728,'dark'],[390,695,'light'],[1280,920,'light']]){
    await shot(page,'effects-'+w+'-'+mode,w,h,mode);
    const size=await measurePanel();check('containment '+w,size,size.every((v,i)=>i?v>=-1:v<=1));
  }
  await execute('('+function(){
    const connect=AudioNode.prototype.connect;
    AudioNode.prototype.connect=function(node,...args){
      if(node instanceof AudioDestinationNode) {
        const a=this.context.createAnalyser();
        a.fftSize=4096;a.smoothingTimeConstant=0;
        connect.call(this,a);
        globalThis.readTones=()=>{
          const b=new Float32Array(a.frequencyBinCount);a.getFloatFrequencyData(b);
          return [110,1700,6100].map(hz=>{
            const i=Math.round(hz*a.fftSize/a.context.sampleRate);
            return Math.round(Math.max(...b.slice(i-2,i+3))*10)/10;
          });
        };
        globalThis.testContext=this.context;
      }
      return connect.call(this,node,...args);
    };
  }.toString()+')');
  await read('film.play()');
  await pressShadow('sound-on');
  await delay(410);
  const status=()=>el('download-status',function(){return this.textContent;});
  console.log('sound',await status(),await read('[film.muted,film.paused]'));
  const signal=async()=>execute('()=>globalThis.readTones?.()||[]');
  const beforeEQ=await signal();
  check('measurable signal',beforeEQ,beforeEQ.length===3&&beforeEQ.every(x=>Number.isFinite(x)&&x>-80));
  await val('bass',-10);
  await val('treble',8);
  await pressShadow('dialogues');
  await delay(570);
  const afterEQ=await signal();
  check('frequency response',afterEQ,afterEQ[0]<beforeEQ[0]-5&&afterEQ[1]>beforeEQ[1]+1&&afterEQ[2]>beforeEQ[2]+3);
  await pressShadow('normalize');
  await delay(730);
  const normal=await signal();
  check('compressor output',normal,normal.every(Number.isFinite)&&normal.some((v,i)=>Math.abs(afterEQ[i]-v)>.2));
  await pressShadow('save-eq');
  await waitFor(()=>ext('chrome.storage.local.get("playerEQ:https://watch.test").then(x=>Object.values(x)[0]?.bass===-10)'),'save EQ');
  await pressShadow('sound-on');
  await waitFor(()=>read('!film.muted'),'audio restored');
  const closed=await execute('()=>globalThis.testContext?.state');
  check('released processing',closed,closed==='closed');
  await pressShadow('player-part-1');
  await read('film.pause();film.currentTime=12.02');await delay(310);
  await pressShadow('frame-next');await delay(240);
  const next=await read('film.currentTime');
  console.log('frame',await status());
  check('one forward',next,Math.abs(next-12.06)<.003);
  await pressShadow('frame-back');await delay(250);
  const back=await read('film.currentTime');
  check('one back',back,Math.abs(back-12.02)<.003);
  await pressShadow('frame-save');
  const pngName=await waitFor(async()=>(await readdir(downloads)).find(n=>/^HrenOvium-.*\.png$/i.test(n)),'saved frame');
  const png=await readFile(join(downloads,pngName));
  const sizePng=[png.readUInt32BE(16),png.readUInt32BE(20)];
  check('native PNG size',sizePng,png[0]===137&&sizePng.join()==='480,270');
  await pressShadow('resume');
  await waitFor(()=>ext('chrome.storage.local.getKeys().then(a=>a.some(x=>x.startsWith("played:")))'),'resume record');
  await pressShadow('player-part-2');
  await val('sharpen',72);await val('denoise',70);
  await pressShadow('upscale');await pressShadow('crop-bars');
  await read('const tr=film.addTextTrack("captions","Local","en");tr.mode="hidden";tr.addCue(new VTTCue(0,34,"Подпись к контрольному кадру"));film.play()');
  await pressShadow('player-window');
  await delay(1350);
  console.log('window',await status());
  await shot(page,'player',1280,920,'dark');
  const size=await el('picture',function(){const c=this.querySelector('canvas');return [c.width,c.height,this.querySelector('span').textContent];});
  const spare=await el('picture',function(){const b=this.getRootNode().querySelector('dialog').getBoundingClientRect();const bar=this.nextElementSibling.getBoundingClientRect();return Math.round(b.bottom-bar.bottom);});
  check('no unused space under controls',spare,Math.abs(spare)<5);
  check('scaled and cropped',size,size[0]===960&&Math.abs(size[1]-420)<8&&size[2].includes('Подпись'));
  await pressShadow('play');
  await delay(120);
  check('pause in player',await read('film.paused'),await read('film.paused'));
  const prevTime=await read('film.currentTime');
  await pressShadow('next');await delay(245);
  check('seek in player',await read('film.currentTime'),Math.abs(await read('film.currentTime')-prevTime-10)<.08);
  await pressShadow('close');
  await delay(200);
  check('player dismissed',await shadowButton('picture')||false,!await shadowButton('picture'));
  await read('film.currentTime=15');await delay(380);
  await page.send('Page.reload');
  await waitFor(()=>read('document.querySelector("video")?.readyState>=2'),'second chart');
  await read('film.play()');
  await waitFor(()=>read('film.currentTime>14.9 && film.currentTime<18'),'restored position',2800);
  check('resume on same site',await read('film.currentTime'));
  await menu();await pressShadow('player-tools');
  await waitFor(async()=>await el('bass',function(){return +this.value;})===-10,'remembered levels');
  check('EQ after reload',await el('bass',function(){return +this.value;}));
  await pressShadow('resume');
  await waitFor(()=>ext('chrome.storage.local.getKeys().then(a=>!a.some(x=>x.startsWith("played:")))'),'forget site');
  check('cleared history',true);
  await pressShadow('player-part-2');
  await shot(page,'effects-video',1140,810,'light');
  const have=await read("'documentPictureInPicture' in window");
  console.log('supports PiP',have);
  if(have){
    await read('const tr=film.addTextTrack("subtitles","Test","ru");tr.mode="hidden";tr.addCue(new VTTCue(0,37,"Плавающая подпись"));');
    await pressShadow('player-pip');
    await delay(600);
    console.log('PiP status',await status());
    const pips=async()=> (await (await fetch(endpoint+'/json/list')).json()).filter(t=>t.type==='page' && t.id!==page.id && t.id!==options.id);
    const list=await pips();
    let result=null;
    for(const t of list){
      const pop=await connect(t.webSocketDebuggerUrl);
      try{
        const shown=await evaluate(pop,'!!document.querySelector("#picture canvas")');
        if(!shown)continue;
        result=await evaluate(pop,'[document.querySelector("#subtitles").textContent,document.querySelector("#speed").value,!!document.querySelector("#next"),innerWidth,innerHeight]');
        await writeFile(join(out,'pip.png'),Buffer.from((await pop.send('Page.captureScreenshot')).data,'base64'));
        await evaluate(pop,`(()=>{const s=document.querySelector('#speed');s.value='1.5';s.dispatchEvent(new Event('change'));})()`);
        await waitFor(()=>read('film.playbackRate===1.5'),'change playback speed in floating view');
        check('speed in floating player',await read('film.playbackRate'));
        const pos=await evaluate(pop,'(()=>{const b=document.querySelector("#close").getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()');
        for(const type of ['mousePressed','mouseReleased'])await pop.send('Input.dispatchMouseEvent',{...pos,type,button:'left',clickCount:1}).catch(()=>{});
      }finally{pop.close();}
    }
    check('floating captions and speed',result,!!result&&result[0].includes('Плавающая')&&result[1]==='1'&&result[2]);
  }
  }
  await read(`film.pause();film.remove();
    document.querySelector('h1').textContent="Аудиозапись";
    const a=Object.assign(document.createElement('audio'),{
      id:'testAudio',controls:true,src:'/test.webm',preload:'auto'});
    a.style.cssText='display:block;width:min(760px,85vw);margin:8px auto';
    document.body.append(a);a.play()`);
  await waitFor(()=>read('testAudio.readyState>=2 && testAudio.currentTime>.25'),'audio ready');
  await shot(page,'sound-before',1060,880,'light');
  const hover=await read('(()=>{const b=testAudio.getBoundingClientRect();return {x:b.x+120,y:b.y+17}})()');
  await page.send('Input.dispatchMouseEvent',{...hover,type:'mouseMoved'});
  const control=await waitFor(()=>shadowButton('audio-tools'),'audio tools');
  const {model:{border}}=await page.send('DOM.getBoxModel',{backendNodeId:control});
  await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:border[0]+15,y:border[1]+15});
  await delay(350);
  await shot(page,'audio-hover',1060,880,'light');
  const visible=await el('audio-tools',function(){const c=getComputedStyle(this);return [c.pointerEvents,c.opacity];});
  check('audio controls reachable',visible,visible[0]!=='none' && Number(visible[1])>.9);
  await pressShadow('audio-tools');
  await waitFor(()=>shadowButton('sound-on'),'audio-only controls');
  await shot(page,'sound',940,730,'light');
  check('sound only',!!await shadowButton('frame-next'),!await shadowButton('frame-next'));
  await pressShadow('sound-on');
  await waitFor(()=>read('testAudio.muted'),'audio-only processing');
  await read('testAudio.muted=false');
  await waitFor(async()=>await el('sound-on',function(){return this.getAttribute('aria-pressed');})==='false','release to page');
  check('site restores its own audio',await read('!testAudio.muted && !testAudio.paused'));
  await pressShadow('sound-on');
  await waitFor(()=>read('testAudio.muted'),'sound again');
  await read('testAudio.pause()');
  await delay(155);
  await read('testAudio.play()');
  await waitFor(()=>read('testAudio.currentTime>1.5 && testAudio.muted'),'sound after pause');
  await read('testAudio.src="/test.webm"');
  await waitFor(()=>read('!testAudio.muted'),'new source cleared effects');
  check('audio after source change',true);
  await read('testAudio.pause()');
});
await writeFile(join(out,'player.json'),JSON.stringify(checks,null,2)+'\n');
