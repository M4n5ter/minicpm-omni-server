import {Duplex} from './duplex.mjs';
import {createRequire} from 'node:module';
import {readFileSync as read} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';
const audio=createRequire(import.meta.url)('../../../build/duplex/audio.node');
const source=Array.from({length:18},(_,i)=>read('build/duplex/inputs/barge/'+i+'.f32'));
const onset=JSON.parse(read('build/duplex/inputs/barge/cuts.json')).interrupt[0];
export function replay(send,log,picture){
 let start=performance.now(),cut,forced,listen,queuedUntil,rendered=0,spoken='';
 const clock=()=>performance.now()-start;
 audio.clear();
 const pipe=new Duplex({video:true,speaker:true,clock,log,play:audio.push,
  stop(){
   queuedUntil=pipe.lastTail;
   audio.clear();
   cut=clock();
  },
  send(pcm,pic,id,force){
   assert.equal(pic,picture);
   assert(Buffer.from(pcm.buffer).equals(source[id]));
   if(force&&!forced)forced=clock();
   send({type:'input.append',input:{input_id:'u'+id,force_listen:force,audio_base64:source[id].toString('base64'),video_frames:[pic]}});
  }});
 return {
  receive(e,buf){
   const unit_index=e.unit_index;
   if(e.type==='response.spoken.end'){
    pipe.receive(e.reason==='listen'?{kind:'listen',unit_index}:{type:'response.done',unit_index});
    if(forced&&e.reason==='listen'&&!listen)listen=clock();
   }
   if(buf){
    pipe.receive({kind:'audio',unit_index,pcm:new Float32Array(buf.buffer,buf.byteOffset,buf.length/4)});
    pipe.lastTail=pipe.tail;
   }
   if(e.steps&&e.type==='response.spoken.delta')spoken+=e.steps.map(x=>x.text).join('');
  },
  async run(){
   for(let i=0;i<source.length;i++){
    const b=source[i],pcm=new Float32Array(b.buffer,b.byteOffset,16000);
    for(let j=0;j<100;j++){
     const deadline=i*1000+(j+1)*10;
     while(clock()<deadline)await sleep(Math.max(1,deadline-clock()));
     pipe.push(pcm.subarray(160*j,160*j+160),j===99?picture:null);
     const block=audio.tick();
     if(block.some(Boolean))rendered++;
     if(cut&&clock()-cut<500)assert(!block.some(Boolean));
    }
   }
   log({onset,cut,forced,listen,localMs:cut-onset,queuedMs:queuedUntil-cut,sendToListenMs:listen-forced,onsetToListenMs:listen-onset,rendered,spoken});
   assert(cut>onset&&queuedUntil>cut&&listen>forced&&forced>=cut);
   assert.equal(pipe.id,source.length);
  }
 };
}
