import {Duplex} from './duplex.mjs';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const audio=createRequire(import.meta.url)('../../../build/duplex/audio.node');
let t=0;
const sent=[],log=[];
const p=new Duplex({clock:()=>t,stop:audio.clear,play:audio.push,log:e=>log.push(e),send:(block,pic,id,force)=>sent.push({block,id,force})});
function feed(n,level){for(let i=0;i<n;i++){t+=10;p.push(new Float32Array(160).fill(level));}}
function packet(id,level){const e={kind:'audio',unit_index:id,pcm:new Float32Array(4800).fill(level)};p.receive(e);return e;}
feed(20,.2);feed(25,.001);feed(20,.25);assert.equal(sent.length,0);
feed(10,0);assert.equal(log.filter(e=>e.type==='endpoint').length,1);
const early=sent.at(-1).id;
feed(3,.1);assert.ok(sent.at(-1).force);
assert.ok(packet(early,.1).dropped);
for(let i=0;i<2;i++){
 feed(9,0);
 const id=sent.at(-1).id;
 p.receive({type:'response.done',unit_index:id});
 packet(id,.5);packet(id,.25);
 assert.equal(audio.tick().readFloatLE(),.5);
 feed(3,.125);assert.ok(sent.at(-1).force);
 assert.ok(packet(id,.5).dropped);
 assert.ok(!audio.tick().some(Boolean));
}
feed(100,0);
assert.equal(log.filter(e=>e.type==='cut').length,3);
for(const [level,blocks] of [[.2,20],[.25,20],[.1,3],[.125,6]]){
 assert.equal(sent.reduce((n,{block})=>n+block.filter(x=>x===Math.fround(level)).length,0),blocks*160);
}
for(const [name,n] of [['short',10],['barge',20]]){
 const actual=[],expected=[];
 const client=new Duplex({clock:()=>t,log:()=>{},stop:audio.clear,play:audio.push,send:x=>{
   for(const f of x)if(f)actual.push(f);
   assert.ok(actual.length<=expected.length);
 }});
 for(let j=0;j<n;j++){
  const b=readFileSync('build/duplex/inputs/'+name+'/'+j+'.f32');
  const a=new Float32Array(b.buffer,b.byteOffset,16000);
  for(let i=0;i<a.length;i+=160){
   t+=10;
   const block=a.subarray(i,i+160);
   for(const f of block)if(f)expected.push(f);
   client.push(block);
  }
 }
 assert.deepEqual(actual,expected);
 console.log(name,expected.length,'nonzero input samples in order');
}
console.log('pause, resumption before PCM, repeated cut, late packets and recovery passed');
// VPIO can emit an impulse during cold speaker playback. Keep the mic open.
let clears=0;
const live=new Duplex({speaker:true,clock:()=>t,log:()=>{},send:()=>{},stop(){clears++;audio.clear()},play:audio.push});
live.emit(new Float32Array(16000),null,'test');
live.receive({kind:'audio',unit_index:0,pcm:new Float32Array(24000).fill(.3)});
const speak=(n,v)=>{for(let i=0;i<n;i++){t+=10;live.push(new Float32Array(160).fill(v));}};
speak(3,.16);speak(6,0);
assert.equal(clears,0);
speak(5,.018);
assert.equal(clears,1);
assert.ok(!audio.tick().some(Boolean));
console.log('speaker transient rejected, quiet overlap stopped playback');
// Timings from the stalled turn: a partial unit, then two Listen decisions.
for(const next of ['quiet','resume','answer']){
 let ms=0;
 const packets=[];
 const d=new Duplex({speaker:true,clock:()=>ms,stop:()=>{},play:()=>{},log:()=>{},
   send:(x,pic,id,force)=>packets.push({id,ms,force,x})});
 function step(count,v){for(let k=0;k<count;k++){ms+=10;d.push(new Float32Array(160).fill(v));}}
 const listen=unit_index=>d.receive({kind:'listen',unit_index});
 step(16,.08);step(28,.001);
 assert.equal(packets.length,2);
 step(15,0);listen(0);
 step(11,next==='resume'?.08:0);
 if(next==='answer')d.receive({type:'response.done',unit_index:1});else listen(1);
 if(next==='quiet'){
  step(1,0);
  assert.equal(packets.length,3,'silent endpoint must advance at next audio block');
  assert.ok(!packets[2].force && !packets[2].x.some(Boolean));
  listen(2);step(29,0);
  assert.deepEqual(packets.map(x=>x.ms),[440,440,710,1000]);
 }else if(next==='resume'){
  step(30,.08);
  assert.equal(packets.filter(p=>!p.force && !p.x.some(Boolean)).length,1);
  assert.equal(packets.at(-1).x.filter(x=>x>0).length,41*160);
 }else{
  step(1,0);assert.equal(packets.length,3); // one ordinary playback lead
 }
}
console.log('endpoint Listen: immediate bounded advance, resumed speech intact');
// A short interruption may finish before the next video timestamp.
for(const nearEnd of [true,false]){
 let ms=0,stops=0;
 const units=[];
 const d=new Duplex({video:true,nearEnd,speaker:true,clock:()=>ms,log:()=>{},
   stop:()=>stops++,play:()=>{},send:(pcm,pic,id,force)=>units.push({pcm,pic,id,force})});
 const frame=new Float32Array(16000);
 function push(pic){
   for(let i=0;i<100;i++){
     ms+=10;
     d.push(frame.subarray(i*160,i*160+160),i===99?pic:null);
   }
 }
 push('a');
 d.receive({type:'response.done',unit_index:0});
 d.receive({kind:'audio',unit_index:0,pcm:new Float32Array(24000).fill(.1)});
 frame.fill(.15,1600,3200);
 push('b');
 assert.equal(stops,nearEnd?1:0);
 assert.deepEqual(units[1].pcm,frame);
 const late={kind:'audio',unit_index:0,pcm:new Float32Array(240)};
 d.receive(late);
 assert.equal(!!late.dropped,nearEnd);
 frame.fill(0);
 push('c');
 assert.deepEqual(units.map(u=>[u.pic,u.id,u.force]),[['a',0,false],['b',1,nearEnd],['c',2,false]]);
}
console.log('video barge-in, short speech, late audio and mixed soundtrack passed');
