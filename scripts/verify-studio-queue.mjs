// Deterministic message-level tests. No native process or network access.
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
const src = await readFile(process.argv[2], 'utf8');
const code = src.slice(src.indexOf('const studioHome ='));
const event = () => {
  let listener;
  return {addListener(fn){listener=fn;},dispatch(data){return listener(data);}};
};
const native = [];
function port() {
  const received = [];
  return {name:'studio', onDisconnect:event(), onMessage:event(),received,
    sender:{id:'local',tab:{},url:'https://test.invalid/'},
    postMessage(data){received.push(data);},disconnect(){this.onDisconnect.dispatch();}};
}
const runtime = {id:'local',getURL:path=>'chrome-extension://local/'+path,
  onConnect:event(), onMessage:event(), connectNative(name){
    assert.equal(name,'org.hrenovium.studio');
    const p=port();
    native.push(p);
    return p;
  }};
runInNewContext(code,{chrome:{runtime,storage:{
  local:{get:async()=>({studioConfig:{}})},session:{get:async()=>({})}
}},mediaHttpUrl:value=>new URL(value)});
const clients = [port(),port(),port(),port()];
for(const [i,p] of clients.entries()){
  runtime.onConnect.dispatch(p);
  await p.onMessage.dispatch({action:'save',pageUrl:p.sender.url,url:p.sender.url+i,id:i+1});
}
assert.equal(native.length,1);
assert.equal(native[0].received[0].id,1);
await clients[1].onMessage.dispatch({action:'pause'});
await clients[2].onMessage.dispatch({action:'cancel'});
assert.equal(clients[2].received.at(-1).error,'Отменено');
native[0].onMessage.dispatch({id:1,progress:'50%'});
assert.equal(native.length,1);
native[0].onMessage.dispatch({id:1,file:'one'});
assert.equal(native[1].received[0].id,4);
await clients[1].onMessage.dispatch({action:'resume'});
assert.equal(native.length,2);
clients[3].disconnect();
assert.equal(native[2].received[0].id,2);
await clients[1].onMessage.dispatch({action:'cancel'});
assert.equal(native[2].received.at(-1).action,'cancel');
console.log('PASS FIFO, progress, pause/resume, queued cancellation, disconnect, active cancellation');
