// Run only on the synthetic test page, in an isolated test profile.
// Observe the final gain signal without changing playback or the source buffer.
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {waitFor} from './chromium-test-cdp.mjs';

export async function voiceProbe(page,seconds=15) {
  let world;
  page.on('Runtime.executionContextCreated',({context})=>{
    if(context.origin.startsWith('chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln')) world=context.id;
  });
  await page.send('Runtime.enable');
  async function run(fn){
    const res=await page.send('Runtime.evaluate',{
      contextId:world,expression:'('+fn.toString()+')('+Math.min(40,seconds)+')',returnByValue:true,
    });
    if(res.exceptionDetails)throw new Error(res.exceptionDetails.exception?.description);
    return res.result.value;
  }
  return {
    reset(){world=null;},
    async tagBuffers(){
      await waitFor(()=>world,'video content script');
      await run(()=>{
        // Test fixture only. Match the bytes returned by the native voice
        // engine to the exact AudioBuffer handed to start(), not to a label.
        const responses=new Map();
        const tags=globalThis.studioTags=new WeakMap();
        const connect=chrome.runtime.connect.bind(chrome.runtime);
        const decode=BaseAudioContext.prototype.decodeAudioData;
        chrome.runtime.connect=(...args)=>{
          const channel=connect(...args);
          if(channel.name==='studio')channel.onMessage.addListener(msg=>{
            if(msg?.audio && /^ru-voca-[mf]$/.test(msg.voice)){
              responses.set(msg.audio,{preset:msg.voice,role:msg.role||0});
            }
          });
          return channel;
        };
        BaseAudioContext.prototype.decodeAudioData=function(bytes,...args){
          const key=new Uint8Array(bytes).toBase64();
          const tag=responses.get(key);
          responses.delete(key);
          const decoded=decode.call(this,bytes,...args);
          if(tag)decoded.then(buffer=>tags.set(buffer,tag),()=>{});
          return decoded;
        };
      });
    },
    async attach(){
      await waitFor(()=>world,'video content script');
      await run((limit)=>{
        const original=AudioNode.prototype.connect;
        const start=AudioBufferSourceNode.prototype.start;
        const stop=AudioBufferSourceNode.prototype.stop;
        const data=globalThis.studioProbe={pcm:[],starts:[],started:0,ended:0,interrupted:0};
        AudioNode.prototype.connect=function(node,...args){
          const result=original.call(this,node,...args);
          if(this instanceof GainNode && node===this.context.destination && !data.meter){
            const meter=data.meter=this.context.createScriptProcessor(1024,1,1);
            meter.onaudioprocess=e=>{
              if(data.started && data.pcm.length<this.context.sampleRate*limit)data.pcm.push(...e.inputBuffer.getChannelData(0));
            };
            original.call(this,meter);
            original.call(meter,node);
          }
          return result;
        };
        AudioBufferSourceNode.prototype.start=function(...args){
          data.started++;
          const video=document.getElementById('media');
          data.starts.push({time:video.currentTime,...globalThis.studioTags?.get(this.buffer),rate:this.playbackRate.value,offset:args[1]||0,
            duration:this.buffer.duration,sourceRate:this.buffer.sampleRate,videoRate:video.playbackRate});
          this.addEventListener('ended',()=>{data.ended++;});
          return start.apply(this,args);
        };
        AudioBufferSourceNode.prototype.stop=function(...args){
          data.interrupted++;
          return stop.apply(this,args);
        };
      });
    },
    async timing(){return run(()=>({starts:studioProbe.starts,ended:studioProbe.ended,interrupted:studioProbe.interrupted}));},
    async verify(file){
      await waitFor(()=>run(()=>studioProbe.ended>0),'first spoken phrase ends',20000);
      const result=await run(()=>{
        const {started,ended,interrupted,pcm,meter}=studioProbe;
        const step=meter.context.sampleRate/16000;
        const samples=new Int16Array(Math.floor(pcm.length/step));
        for(let i=0;i<samples.length;i++){
          const t=i*step,j=Math.floor(t),f=t-j;
          samples[i]=Math.round(32767*Math.min(1,Math.max(-1,pcm[j]*(1-f)+(pcm[j+1]||0)*f)));
        }
        const bytes=new Uint8Array(samples.buffer);
        let raw='';
        for(let i=0;i<bytes.length;i+=16000)raw+=String.fromCharCode(...bytes.slice(i,i+16000));
        return {started,ended,interrupted,rate:meter.context.sampleRate,pcm:btoa(raw)};
      });
      const {started,ended,interrupted,rate,pcm}=result;
      const bytes=Buffer.from(pcm,'base64');
      if(file)await writeFile(file,bytes);
      assert([16000,24000,48000].includes(rate));
      assert.equal(interrupted,0,'a spoken sentence was cut off');
      let speech=0;
      for(let i=0;i<bytes.length;i+=2)if(Math.abs(bytes.readInt16LE(i))>300)speech++;
      assert(speech>2000,'insufficient signal at output');
      console.log('PASS rendered audio',{started,ended,interrupted,seconds:bytes.length/32000,rate});
      console.log('Voice timing',JSON.stringify(await this.timing()));
    }
  };
}
