// node scripts/verify-relayed-call.mjs <chrome.exe> <output-directory>
// Two real PeerConnections. Only generated media, no device or desktop capture.
import { createServer as createTCPServer } from 'node:net';
import { createSocket } from 'node:dgram';
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect, evaluate, waitFor } from './chromium-test-cdp.mjs';
import { closeNativeTestBrowser, removeNativeTestProfile } from './native-browser-uia.mjs';

const [exe,out] = process.argv.slice(2);
const conditions = {
  policyOverride:'none',loopbackFlag:false,mediaPermission:false,physicalCapture:false,
  fakeDevices:true,sourceWidth:640,sourceHeight:360,sourceFps:20,
  media:'generated canvas and tones only',profiles:2,iceServers:1,
};
if (!exe || !out) throw Error('Usage: node scripts/verify-relayed-call.mjs <chrome.exe> <output-directory>');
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

// A short-lived RFC 5766 test fixture, restricted to these two allocations.
// Each RTCPeerConnection talks TURN over TCP. Only the two server-side UDP
// sockets can exchange packets, exclusively with one another over loopback.
// No STUN discovery, alternate servers, user-supplied addresses or forwarding.
const local = '127.0.0.1';
const cookie = 0x2112a442;
const realm = 'local-test';
const u16 = n => {const b=Buffer.alloc(2); b.writeUInt16BE(n); return b;};
const u32 = n => {const b=Buffer.alloc(4); b.writeUInt32BE(n); return b;};
const block = (id, value) => Buffer.concat([u16(id), u16(value.length), value,
    Buffer.alloc((-value.length) & 3)]);
const attr = (id, value) => block(id, Buffer.from(value));
const address = port => Buffer.concat([u16(1),u16(port^(cookie>>>16)),u32(0x7f000001^cookie)]);
const mac = (key, bytes) => createHmac('sha1',key).update(bytes).digest();
function message(type,tx,attrs,key) {
  const body = Buffer.concat(attrs);
  const bytes = Buffer.concat([u16(type),u16(body.length+(key?24:0)),u32(cookie),tx,body]);
  return key ? Buffer.concat([bytes,attr(8,mac(key,bytes))]) : bytes;
}

const relayStats = {challenges:0,allocations:0,permissions:0,channels:0,
  toA:0,toB:0,discarded:0,errors:0};
const peers = ['A','B'].map(side=>({
  side, udp:createSocket('udp4'),
  username:randomBytes(12).toString('hex'), credential:randomBytes(24).toString('hex'),
}));
const clientsTCP = new Set();

function handleClient(socket) {
  if (socket.remoteAddress!==local || clientsTCP.size>=4) return socket.destroy();
  clientsTCP.add(socket);
  socket.setNoDelay(true);
  socket.setTimeout(30000,()=>socket.destroy());
  const nonce = randomBytes(18).toString('hex');
  let stream=Buffer.alloc(0), me;
  socket.on('error',()=>socket.destroy());
  socket.on('close',()=>clientsTCP.delete(socket));

  function handle(type,packet) {
    // ChannelData frames contain the encrypted datagram after a 4-byte header.
    if (type>=0x4000 && type<=0x7fff) {
      if (!me?.allowed || me.channel!==type) throw Error();
      me.udp.send(packet.subarray(4));
      return;
    }
    if (packet.readUInt32BE(4)!==cookie) throw Error();
    const tx = packet.subarray(8,20);
    const attrs = new Map();
    let integrityOffset=0;
    for (let i=20; i<packet.length;) {
      const id=packet.readUInt16BE(i), len=packet.readUInt16BE(i+2);
      if (i+4+len>packet.length || attrs.has(id)) throw Error();
      attrs.set(id,packet.subarray(i+4,i+4+len));
      if (id===8) {integrityOffset=i;break;}
      i+=4+((len+3)&~3);
    }
    if (type===3 && !integrityOffset && !me) {
      relayStats.challenges++;
      socket.write(message(0x113,tx,[
        attr(9,Buffer.concat([u32(0x401),Buffer.from('Unauthorized')])),
        attr(0x14,realm),attr(0x15,nonce),
      ]));
      return;
    }
    const candidate=me ?? peers.find(p=>p.username===attrs.get(6)?.toString());
    if (!candidate) throw Error();
    if (type!==0x16) {
      if (attrs.get(6)?.toString()!==candidate.username ||
          attrs.get(0x14)?.toString()!==realm || attrs.get(0x15)?.toString()!==nonce ||
          !integrityOffset) throw Error();
      const prefix=Buffer.from(packet.subarray(0,integrityOffset));
      prefix.writeUInt16BE(integrityOffset+4,2);
      if (!timingSafeEqual(mac(candidate.key,prefix),attrs.get(8))) throw Error();
    }
    const reply = attrs=>socket.write(message(type|0x100,tx,attrs,candidate.key));
    if (type===3) {
      if (candidate.socket || attrs.get(0x19)?.[0]!==17) throw Error();
      me=candidate;
      me.socket=socket;
      relayStats.allocations++;
      reply([attr(0x16,address(me.port)),attr(0x20,address(socket.remotePort)),attr(0xd,u32(600))]);
      return;
    }
    if (!me || me.socket!==socket) throw Error();
    if (type===4) {
      reply([attr(0xd,attrs.get(0xd)??u32(600))]);
      return;
    }
    if (!attrs.get(0x12)?.equals(address(me.other.port))) throw Error();
    if (type===8) {
      me.allowed=true;
      relayStats.permissions++;
      reply([]);
    } else if (type===9) {
      const channel=attrs.get(0xc).readUInt16BE();
      if (channel<0x4000 || channel>0x7fff) throw Error();
      me.allowed=true;
      me.channel=channel;
      relayStats.channels++;
      reply([]);
    } else if (type===0x16 && me.allowed && attrs.has(0x13)) {
      me.udp.send(attrs.get(0x13));
    } else throw Error();
  }
  socket.on('data',chunk=>{
    try {
      stream=Buffer.concat([stream,chunk]);
      while (stream.length>=4) {
        const type=stream.readUInt16BE(0);
        const size=(type>=0x4000?4:20)+stream.readUInt16BE(2);
        const padded=(size+3)&~3;
        if (stream.length<padded) return;
        handle(type,stream.subarray(0,size));
        stream=stream.subarray(padded);
      }
    } catch {
      relayStats.discarded++;
      socket.destroy();
    }
  });
}
const turn = createTCPServer(handleClient);
async function startRelay() {
  for (const peer of peers) {
    peer.key=createHash('md5').update(peer.username+':'+realm+':'+peer.credential).digest();
    peer.udp.bind(0,local);
    await once(peer.udp,'listening');
    peer.port=peer.udp.address().port;
  }
  for (const peer of peers) {
    peer.other=peers.find(other=>other!==peer);
    peer.udp.connect(peer.other.port,local);
    await once(peer.udp,'connect');
    peer.udp.on('error',()=>relayStats.errors++);
    peer.udp.on('message',payload=>{
      if (!peer.allowed || !peer.socket?.writable) return;
      const frame=peer.channel ? block(peer.channel,payload) :
          message(0x17,randomBytes(12),[attr(0x12,address(peer.other.port)),attr(0x13,payload)]);
      peer.socket.write(frame);
      relayStats['to'+peer.side]++;
    });
  }
  turn.listen(0,local);
  await once(turn,'listening');
}


// Serialized into each isolated test page by CDP. No network signaling service.
async function prepare(side,server) {
  const pc = new RTCPeerConnection({iceServers:[server],bundlePolicy:'max-bundle'});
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
      // Only the fixture's loopback relay candidates may cross to the other profile.
      const lines = pc.localDescription.sdp.split('\r\n').map(line =>
        line.startsWith('c=IN IP') ? 'c=IN IP4 0.0.0.0' : line
      ).filter(line => !line.startsWith('a=candidate:') ||
        /^a=candidate:\S+ \d+ udp \d+ 127\.0\.0\.1 \d+ typ relay\b/i.test(line));
      if (!lines.some(line=>line.startsWith('a=candidate:'))) throw Error('No relay candidate');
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
      const viaTCP = stats.get(pair.localCandidateId)?.relayProtocol==='tcp';
      const loopback = viaTCP && [pair.localCandidateId,pair.remoteCandidateId].every(id=>{
        const c = stats.get(id);
        return c?.address==='127.0.0.1' && c.candidateType==='relay' && c.protocol==='udp';
      });
      const incoming = kind=>reports.find(r=>r.type==='inbound-rtp' && r.kind===kind);
      const [r,g,b] = rgb(.93,.92);
      const key = b>150 && r<100 ? 'A' : g>100 && r<85 ? 'B' : r>125 && b>90 && g<105 ? 'chart' : '?';
      return {loopback,key,white:rgb(.085,.85)[0]>128,hz:frequency(),
        at:performance.now(),frames:incoming('video')?.framesDecoded,
        videoCodec:stats.get(incoming('video')?.codecId)?.mimeType,
        audioCodec:stats.get(incoming('audio')?.codecId)?.mimeType,
        dropped:incoming('video')?.framesDropped,videoLost:incoming('video')?.packetsLost,
        packets:incoming('audio')?.packetsReceived,audioLost:incoming('audio')?.packetsLost,
        width:video.videoWidth,height:video.videoHeight};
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
  const profile = await mkdtemp(join(tmpdir(),'hr-relayed-call-'));
  const url = 'http://127.0.0.1:'+server.address().port+'/'+side;
  const proc = spawn(resolve(exe),[
    '--user-data-dir='+profile,'--headless=new','--remote-debugging-port=0',
    '--no-first-run','--no-default-browser-check','--mute-audio','--disable-background-networking',
    '--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--use-fake-device-for-media-stream',
    '--disable-background-timer-throttling','--disable-renderer-backgrounding',
    url,
  ],{stdio:'ignore',windowsHide:true});
  const client = {proc,profile};
  clients.push(client);
  const port = await waitFor(async()=> (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'port');
  const json = async key=>(await fetch('http://127.0.0.1:'+port+'/json/'+key)).json();
  client.browser = await connect((await json('version')).webSocketDebuggerUrl);
  const target = await waitFor(async()=> (await json('list')).find(t=>t.type==='page' && t.url===url),'test page');
  const page = client.page = await connect(target.webSocketDebuggerUrl);
  await waitFor(()=>evaluate(page,'!!document.querySelector("video")'),'video');
  const {username,credential}=peers.find(p=>p.side===side);
  const config={urls:'turn:'+local+':'+turn.address().port+'?transport=tcp', username, credential};
  const ready = await page.send('Runtime.evaluate',{
    expression:'('+prepare.toString()+')('+JSON.stringify(side)+','+JSON.stringify(config)+')',
    userGesture:true,awaitPromise:true,
  });
  if (ready.exceptionDetails) throw Error();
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
    const elapsed=sample.at-first.at;
    if (markers.size===2 && elapsed>=2500 && frames>=20 && packets>=60) {
      return {source:key,relayProtocol:'tcp',durationMs:Math.round(elapsed),
        width:sample.width,height:sample.height,decodedFrames:frames,
        videoCodec:sample.videoCodec,audioCodec:sample.audioCodec,
        fps:Number((1000*frames/elapsed).toFixed(1)),framesDropped:sample.dropped-first.dropped,
        audioPackets:packets,peakHz:sample.hz,videoPacketsLost:sample.videoLost-first.videoLost,
        audioPacketsLost:sample.audioLost-first.audioLost};
    }
  },'remote frames and tone',10000);
}

let stage='startup';
async function run(){
  await startRelay();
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
    images[name]=Buffer.from(await b('frame()'),'base64');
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
  stage='verify relay';
  if (relayStats.allocations!==2 || relayStats.channels<2 || relayStats.permissions<2 ||
      relayStats.toA<10 || relayStats.toB<10 || relayStats.errors || relayStats.discarded) throw Error();
  stage='save decoded frames';
  for (const [name,bytes] of Object.entries(images))
    await writeFile(join(out,'relayed-call-'+name+'.png'),bytes);
  return {pass:true,...conditions,transport:'localhost TURN/TCP on both peers',phases,bothClosed:true};
}

let timer, result;
try {
  result = await Promise.race([run(),new Promise((_,reject)=>{timer=setTimeout(reject,70000);})]);
} catch (error) {
  // Never emit SDP, candidates, page URLs, command lines or profile names.
  result={pass:false,...conditions,stage};
  if (error?.message?.includes('No relay candidate')) result.reason='no-local-relay-candidate';
  process.exitCode=1;
} finally {
  clearTimeout(timer);
  turn.close();
  for (const socket of clientsTCP) socket.destroy();
  for (const {udp} of peers) {try {udp.close();} catch {}}
  result.relayStats=relayStats;
  server.close();
  server.closeAllConnections();
  for (const c of clients) {
    await closeNativeTestBrowser(c.proc,c.browser,c.page?[c.page]:[]);
    await removeNativeTestProfile(c.profile);
  }
}
await writeFile(join(out,'relayed-call.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result));
