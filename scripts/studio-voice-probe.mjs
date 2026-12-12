// Run only on the synthetic test page, in an isolated test profile.
// Observe the final gain signal without changing playback or the source buffer.
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {waitFor} from './chromium-test-cdp.mjs';

export async function voiceProbe(page) {
  let world;
  page.on('Runtime.executionContextCreated',({context})=>{
    if(context.origin.startsWith('chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln')) world=context.id;
  });
  await page.send('Runtime.enable');
  async function run(fn){
    const res=await page.send('Runtime.evaluate',{
      contextId:world,expression:'('+fn.toString()+')()',returnByValue:true,
    });
    if(res.exceptionDetails)throw new Error(res.exceptionDetails.exception?.description);
    return res.result.value;
  }
  return {
    reset(){world=null;},
    async attach(){
      await waitFor(()=>world,'video content script');
      await run(()=>{
        const original=AudioNode.prototype.connect;
        const start=AudioBufferSourceNode.prototype.start;
        const stop=AudioBufferSourceNode.prototype.stop;
        const data=globalThis.studioProbe={pcm:[],started:0,ended:0,interrupted:0};
        AudioNode.prototype.connect=function(node,...args){
          const result=original.call(this,node,...args);
          if(this instanceof GainNode && node===this.context.destination && !data.meter){
            const meter=data.meter=this.context.createScriptProcessor(1024,1,1);
            meter.onaudioprocess=e=>{
              if(data.started && data.pcm.length<16000*15)data.pcm.push(...e.inputBuffer.getChannelData(0));
            };
            original.call(this,meter);
            original.call(meter,node);
          }
          return result;
        };
        AudioBufferSourceNode.prototype.start=function(...args){
          data.started++;
          this.addEventListener('ended',()=>{data.ended++;});
          return start.apply(this,args);
        };
        AudioBufferSourceNode.prototype.stop=function(...args){
          data.interrupted++;
          return stop.apply(this,args);
        };
      });
    },
    async verify(file){
      await waitFor(()=>run(()=>studioProbe.ended>0),'first spoken phrase ends',20000);
      const result=await run(()=>{
        const {started,ended,interrupted,pcm,meter}=studioProbe;
        const samples=Int16Array.from(pcm,n=>Math.round(32767*Math.min(1,Math.max(-1,n))));
        const bytes=new Uint8Array(samples.buffer);
        let raw='';
        for(let i=0;i<bytes.length;i+=16000)raw+=String.fromCharCode(...bytes.slice(i,i+16000));
        return {started,ended,interrupted,rate:meter.context.sampleRate,pcm:btoa(raw)};
      });
      const {started,ended,interrupted,rate,pcm}=result;
      const bytes=Buffer.from(pcm,'base64');
      if(file)await writeFile(file,bytes);
      assert.equal(rate,16000);
      assert.equal(interrupted,0,'a spoken sentence was cut off');
      let speech=0;
      for(let i=0;i<bytes.length;i+=2)if(Math.abs(bytes.readInt16LE(i))>300)speech++;
      assert(speech>2000,'insufficient signal at output');
      console.log('PASS rendered audio',{started,ended,interrupted,seconds:bytes.length/32000});
    }
  };
}
