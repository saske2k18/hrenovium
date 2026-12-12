// node scripts/verify-local-call.mjs <chrome.exe> <output-directory>
// Two real PeerConnections. Only generated media, no device or desktop capture.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect, evaluate, waitFor } from './chromium-test-cdp.mjs';
import { closeNativeTestBrowser, removeNativeTestProfile } from './native-browser-uia.mjs';

const [exe,out] = process.argv.slice(2);
// Optional negative control: keep the installed default UDP policy unchanged.
const policyOverride = process.env.HR_CALL_STOCK_POLICY !== '1';
const conditions = {
  policyOverride:policyOverride?'default':'none',
  loopbackFlag:true, fakeDevices:true, localTestAudioPermission:true,
  media:'generated canvas and tones only', profiles:2, iceServers:0,
};
if (!exe || !out) throw Error('Usage: node scripts/verify-local-call.mjs <chrome.exe> <output-directory>');
await access(exe);
await mkdir(out,{recursive:true});
const server = createServer((req,res) => {
  res.writeHead(200,{
    'Content-Type':'text/html; charset=utf-8',
    'Permissions-Policy':'camera=(), microphone=(), display-capture=()',
    'Content-Security-Policy':"default-src 'none'; media-src blob:; style-src 'unsafe-inline'",
  });
  res.end('<!doctype html><title>Local RTC lab</title><body style="margin:0;background:#121722">'+
    (req.url === '/chart' ? '<canvas width="640" height="360"></canvas>' :
      '<video muted autoplay playsinline width="640" height="360"></video>'));
});

// Serialized into each isolated test page by CDP. No network signaling service.
async function prepare(side) {
  const pc = new RTCPeerConnection({iceServers:[],bundlePolicy:'max-bundle'});
  const remote = new MediaStream();
  const video = document.querySelector('video');
  video.srcObject = remote;
  const audio = new AudioContext({sampleRate:48000});
  await audio.resume();
  const tone = audio.createOscillator(), gain = audio.createGain();
  const output = audio.createMediaStreamDestination(), meter = audio.createAnalyser();
  gain.gain.value = 0.18;
  tone.frequency.value = side === 'A' ? 440 : 880;
  tone.connect(gain).connect(output);
  tone.start();
  const mic = output.stream.getAudioTracks()[0];
  pc.addTrack(mic);
  pc.ontrack = ({track}) => {
    remote.addTrack(track);
    if (track.kind === 'audio') audio.createMediaStreamSource(new MediaStream([track])).connect(meter);
    else video.play().catch(() => {});
  };
  const colors = {A:'#2468d8', B:'#109069', chart:'#ac408c'};
  const tracks = [mic];
  function source(canvas,key) {
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext('2d');
    let tick = 0;
    function paint() {
      ctx.fillStyle = colors[key];
      ctx.fillRect(0,0,640,360);
      ctx.fillStyle = '#fff';
      ctx.font = '600 30px Segoe UI';
      ctx.fillText(key === 'chart' ? 'Диаграмма из тестовой вкладки' : 'Тестовый поток ' + key,32,58);
      ctx.font = '20px Segoe UI';
      ctx.fillText('Синтетическое видео   ·   Кадр ' + tick,32,95);
      if (key === 'chart') {
        for (let i=0;i<10;i++) ctx.fillRect(35+i*57,260,32,-85-50*Math.sin(i+tick/12));
      }
      ctx.fillStyle = tick++ % 10 < 5 ? '#fff' : '#000';
      ctx.fillRect(32,284,48,48);
    }
    paint();
    const timer = setInterval(paint,50);
    const track = canvas.captureStream(20).getVideoTracks()[0];
    tracks.push(track);
    return {track,stop(){clearInterval(timer);track.stop();}};
  }
  const camera = source(document.createElement('canvas'),side);
  const sender = pc.addTrack(camera.track);
  let tab,chart;
  const pixel = document.createElement('canvas').getContext('2d',{willReadFrequently:true});
  pixel.canvas.width = pixel.canvas.height = 1;
  function rgb(x,y) {
    pixel.drawImage(video,video.videoWidth*x,video.videoHeight*y,1,1,0,0,1,1);
    return pixel.getImageData(0,0,1,1).data;
  }
  function frequency() {
    const bins = new Float32Array(meter.frequencyBinCount);
    meter.getFloatFrequencyData(bins);
    const peak = Math.max(...bins);
    return peak > -50 ? Math.round(bins.indexOf(peak)*audio.sampleRate/meter.fftSize) : 0;
  }
  window.lab = {
    async description(other) {
      if (other) await pc.setRemoteDescription(other);
      await pc.setLocalDescription();
      const deadline = performance.now()+7000;
      while (pc.iceGatheringState !== 'complete' && performance.now()<deadline)
        await new Promise(resolve=>setTimeout(resolve,50));
      // Only loopback UDP host candidates may cross to the other profile.
      const lines = pc.localDescription.sdp.split('\r\n').map(line =>
        line.startsWith('c=IN IP') ? 'c=IN IP4 0.0.0.0' : line
      ).filter(line => !line.startsWith('a=candidate:') ||
        /^a=candidate:\S+ \d+ udp \d+ 127\.0\.0\.1 \d+ typ host\b/i.test(line));
      if (!lines.some(line=>line.startsWith('a=candidate:'))) throw Error('No loopback candidate');
      return {type:pc.localDescription.type,sdp:lines.join('\r\n')};
    },
    answer:desc => pc.setRemoteDescription(desc),
    openChart(){tab = window.open('/chart','_blank');return !!tab;},
    chartReady(){return !!tab?.document.querySelector('canvas');},
    async share(){
      chart = source(tab.document.querySelector('canvas'),'chart');
      await sender.replaceTrack(chart.track);
    },
    async restore(){
      await sender.replaceTrack(camera.track);
      chart.stop();
      tab.close();
      return chart.track.readyState === 'ended';
    },
    frame(){
      // Copy only the decoded synthetic video, never a desktop or browser window.
      const copy = document.createElement('canvas');
      copy.width=640;copy.height=360;
      copy.getContext('2d').drawImage(video,0,0,640,360);
      return copy.toDataURL('image/png').split(',')[1];
    },
    async read(){
      const stats = await pc.getStats();
      const reports = [...stats.values()];
      const pair = stats.get(reports.find(r=>r.type==='transport')?.selectedCandidatePairId);
      if (!pair || pc.connectionState!=='connected' || video.readyState<2) return null;
      const loopback = [pair.localCandidateId,pair.remoteCandidateId].every(id=>{
        const c = stats.get(id);
        return c?.address==='127.0.0.1' && c.candidateType==='host' && c.protocol==='udp';
      });
      const incoming = kind=>reports.find(r=>r.type==='inbound-rtp' && r.kind===kind);
      const [r,g,b] = rgb(.93,.92);
      const key = b>150 && r<100 ? 'A' : g>100 && r<85 ? 'B' : r>125 && b>90 && g<105 ? 'chart' : '?';
      return {loopback,key,white:rgb(.085,.85)[0]>128,hz:frequency(),
        frames:incoming('video')?.framesDecoded,packets:incoming('audio')?.packetsReceived};
    },
    async stop(){
      pc.close();
      camera.stop();chart?.stop();tab?.close();
      tone.stop();mic.stop();
      video.srcObject=null;
      for (const track of remote.getTracks()) track.stop();
      await audio.close();
      return pc.connectionState==='closed' && audio.state==='closed' &&
        [...tracks,...remote.getTracks()].every(track=>track.readyState==='ended');
    },
  };
}

const clients = [];
async function start(side) {
  const profile = await mkdtemp(join(tmpdir(),'hr-call-'));
  const url = 'http://127.0.0.1:'+server.address().port+'/'+side;
  const proc = spawn(resolve(exe),[
    '--user-data-dir='+profile,'--headless=new','--remote-debugging-port=0',
    '--no-first-run','--no-default-browser-check','--mute-audio','--disable-background-networking',
    '--disable-extensions','--disable-sync','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--allow-loopback-in-peer-connection',
    ...(policyOverride?['--webrtc-ip-handling-policy=default']:[]),
    '--use-fake-device-for-media-stream',
    '--disable-background-timer-throttling','--disable-renderer-backgrounding',
    '--autoplay-policy=no-user-gesture-required',url,
  ],{stdio:'ignore',windowsHide:true});
  const client = {proc,profile};
  clients.push(client);
  const port = await waitFor(async()=> (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  const json = async key=>(await fetch('http://127.0.0.1:'+port+'/json/'+key)).json();
  client.browser = await connect((await json('version')).webSocketDebuggerUrl);
  // Chromium gates full ICE interface enumeration on a media permission.
  // This temporary grant is scoped to the loopback fixture with fake devices.
  // Permissions-Policy also blocks device capture and getUserMedia is never used.
  await client.browser.send('Browser.grantPermissions',{origin:new URL(url).origin,permissions:['audioCapture']});
  const target = await waitFor(async()=> (await json('list')).find(t=>t.type==='page' && t.url===url),'test page');
  const page = client.page = await connect(target.webSocketDebuggerUrl);
  await waitFor(()=>evaluate(page,'!!document.querySelector("video")'),'video');
  await evaluate(page,'('+prepare.toString()+')('+JSON.stringify(side)+')');
  return command=>evaluate(page,'lab.'+command);
}

async function receive(client,key,hz) {
  let first;
  const markers = new Set();
  return waitFor(async()=>{
    const sample = await client('read()');
    if (!sample?.loopback || sample.key!==key || Math.abs(sample.hz-hz)>25) return;
    first ??= sample;
    markers.add(sample.white);
    const frames = sample.frames-first.frames, packets = sample.packets-first.packets;
    if (markers.size===2 && frames>=5 && packets>=8)
      return {source:key,decodedFrames:frames,audioPackets:packets,peakHz:sample.hz};
  },'remote frames and tone',10000);
}

let stage='startup';
async function run(){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const a = await start('A'), b = await start('B');
  stage='loopback offer';
  const offer = await a('description()');
  stage='loopback answer';
  const answer = await b('description('+JSON.stringify(offer)+')');
  await a('answer('+JSON.stringify(answer)+')');
  const phases = {};
  const images = {};
  async function check(name,key){
    stage=name;
    const [atA,atB] = await Promise.all([receive(a,'B',880),receive(b,key,440)]);
    phases[name]={atA,atB};
    if (name!=='restored') images[name]=Buffer.from(await b('frame()'),'base64');
  }
  await check('camera','A');
  stage='open chart tab';
  const popup = await clients[0].page.send('Runtime.evaluate',{expression:'lab.openChart()',userGesture:true});
  if (!popup.result.value) throw Error();
  await waitFor(()=>a('chartReady()'),'chart');
  await a('share()');
  await check('tabCanvas','chart');
  stage='stop sharing';
  if (!await a('restore()')) throw Error();
  await check('restored','A');
  stage='hangup';
  const stopped = await Promise.all([a('stop()'),b('stop()')]);
  if (!stopped.every(Boolean)) throw Error();
  stage='save decoded frames';
  for (const [name,bytes] of Object.entries(images))
    await writeFile(join(out,'local-call-'+name+'.png'),bytes);
  return {pass:true,...conditions,transport:'loopback UDP host',phases,bothClosed:true};
}

let timer, result;
try {
  result = await Promise.race([run(),new Promise((_,reject)=>{timer=setTimeout(reject,70000);})]);
} catch (error) {
  // Never emit SDP, candidates, page URLs, command lines or profile names.
  result={pass:false,...conditions,stage};
  if (error?.message?.includes('No loopback candidate')) result.reason='no-loopback-host-candidate';
  process.exitCode=1;
} finally {
  clearTimeout(timer);
  server.close();
  server.closeAllConnections();
  for (const c of clients) {
    await closeNativeTestBrowser(c.proc,c.browser,c.page?[c.page]:[]);
    await removeNativeTestProfile(c.profile);
  }
}
await writeFile(join(out,'local-call.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result));
