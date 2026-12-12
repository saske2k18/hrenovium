// Reproduce a fast second translation while the first is still speaking.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
const content=await readFile(process.argv[2],'utf8');
const queue=content.indexOf('    const spokenQueue=');
const section=content.slice(queue>=0?queue:content.indexOf('    function silence(){'),content.indexOf('    function reset(){',content.indexOf('    function play(item)')));
const events=[];
const sources=[];
const m={currentTime:20.159,volume:.8,paused:false,playbackRate:1};
const audio={createBufferSource(){
  const source={playbackRate:{},connect(){},
    start(){events.push('start '+this.buffer.id);},
    stop(){events.push('stop '+this.buffer.id);}};
  sources.push(source);
  return source;
}};
const context={audio,m,line(){},volume:{value:30},caption:{},mix:{},session:true,
  playing:null,original:1,previousVolume:null,current:null,lastTime:0};
runInNewContext(section,context);
const phrase=(id,duration)=>({live:true,start:0,end:3,audio:{duration,id}});
context.play(phrase('one',2.589));
context.volume.value=50;
context.updateOriginalLevel();
assert.equal(m.volume,.4,'the level should change mid-sentence');
context.volume.value=30;
context.updateOriginalLevel();
assert.equal(m.volume,.24);
m.currentTime+=.44;
context.play(phrase('two',1.2));
context.play(phrase('three',1.5));
assert.deepEqual(events,['start one'],'the second result interrupted the first sentence');
sources[0].onended();
assert.deepEqual(events,['start one','start two']);
assert.equal(m.volume,.24);
sources[1].onended();
assert.deepEqual(events,['start one','start two','start three']);
sources[2].onended();
assert.equal(m.volume,.8);
context.play(phrase('four',2));
context.play(phrase('discard',1));
m.paused=true;
context.silence();
sources.at(-1).onended();
assert.equal(m.volume,.8);
assert.deepEqual(events.slice(-2),['start four','stop four']);
context.play(phrase('external',2));
m.volume=.57;
context.updateOriginalLevel();
context.silence();
assert.equal(m.volume,.57,'the site changed its own level');
console.log('PASS full sentence, FIFO speech, no volume drift, pause discards stale queue');
