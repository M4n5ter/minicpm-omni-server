// Local-only acoustic test. No microphone samples leave memory.
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {setTimeout as sleep} from 'node:timers/promises';

import {Duplex} from './duplex.mjs';
const audio=createRequire(import.meta.url)('../../../build/duplex/audio.node');
function pcm(path){
 const b=readFileSync(path);
 return new Float32Array(b.buffer,b.byteOffset,b.length/4);
}
// Both test inputs are synthesized locally by prepare.py.
const reply=pcm('build/duplex/inputs/speaker.f32');
const user=pcm('build/duplex/inputs/barge/9.f32').subarray(3200);
async function test(mode){
 const events=[],levels=[],force=[];
 if(mode==='human')console.log('听到数到三或四时，正常音量说“停一下，别数了”，听它是否停下。');
 let i=0,clears=0;
 const client=new Duplex({speaker:true,clock:()=>i*10,play:audio.push,stop(){clears++;audio.clear();},
   log:e=>{
     if(['voice','cut'].includes(e.type))events.push([e.type,e.t]);
     if(e.force)force.push([e.reason,e.t]);
   },
   send:(frame,pic,id)=>client.receive({kind:'listen',unit_index:id})});
 client.emit(new Float32Array(16000),null,'test');
 client.receive({kind:'audio',unit_index:0,pcm:reply});
 const start=performance.now();
 while(i<440){
   if(performance.now()-start>6500)throw Error('No microphone clock');
   const b=audio.read();
   if(!b){await sleep(3);continue;}
   const x=new Float32Array(b.buffer,b.byteOffset,160);
   levels.push(Math.sqrt(x.reduce((sum,v)=>sum+v*v,0)/160));

   if(mode==='inject'&&i>=180&&i<260){
     for(let j=0;j<160;j++)x[j]+=user[(i-180)*160+j]*.65;
   }
   i++;
   client.push(x);
 }
 audio.clear();

 const db=v=>Math.round(20*Math.log10(Math.max(v,1e-8)));
 const active=levels.slice(0,mode==='echo'?385:180);
 const peak=levels.findIndex((v,j)=>j>=180&&v>.012);
 let corr=-1,delay=0;
 const ref=active.map((_,k)=>Math.sqrt(reply.subarray(k*240,k*240+240).reduce((z,x)=>z+x*x,0)/240));
 for(let d=0;d<=25;d++){
   const a=ref.slice(0,active.length-d),b=active.slice(d);
   const dot=(x,y)=>x.reduce((s,z,i)=>s+z*y[i],0);
   const center=x=>{const m=x.reduce((s,z)=>s+z,0)/x.length;return x.map(z=>z-m)};
   const x=center(a),y=center(b),c=dot(x,y)/Math.sqrt(dot(x,x)*dot(y,y));
   if(c>corr){corr=c;delay=d*10}
 }
 const stats={mode,corr:+corr.toFixed(2),delay,blocks:i,ms:Math.round(performance.now()-start),peak10ms_db:db(Math.max(...active)),
   rms_db:db(Math.sqrt(active.reduce((s,v)=>s+v*v,0)/active.length)),nonzero:active.filter(v=>v>0).length,
   overlapPeak:db(Math.max(...levels.slice(180,300))),firstHot:peak<0?null:peak*10,events,clears,force};
 console.log(JSON.stringify(stats));
 if(!active.some(v=>v>0))return false;
 if(mode==='human'){
   const cut=events.find(([kind])=>kind==='cut');
   return clears===1 && cut && cut[1]>=1000 && cut[1]<3850 && force.filter(([kind])=>kind==='interrupt').length===1;
 }
 if(mode==='echo')return !events.length&&!clears&&!force.length;
 return clears===1 && events[0][0]==='cut' && events[0][1]>=1800 &&
   events[0][1]<=1900 && force.filter(([kind])=>kind==='interrupt').length===1 &&
   force[0][1]===events[0][1] && force.some(([kind])=>kind==='clock');
}
console.log('内置麦克风测试外放回声，只输出电平、时序和打断计数。');
if(process.argv.length<3||!process.argv.slice(2).every(m=>['echo','inject','human'].includes(m)))throw Error('expected echo, inject or human');
audio.start();
try{
 console.log('VoiceProcessingIO started, bypass=0');
 for(const mode of process.argv.slice(2)){
   if(!await test(mode))process.exitCode=1;
 }
}finally{audio.stop();}
console.log(process.exitCode?'CHECK FAILED':'PASS');
