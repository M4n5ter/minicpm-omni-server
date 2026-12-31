import {readFileSync as read,writeFileSync as write,existsSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {createRequire} from 'node:module';
import {Duplex} from './duplex.mjs';
const audio=createRequire(import.meta.url)('../../../build/duplex/audio.node');
const [dir,test]=process.argv.slice(2);
const live=dir==='--mic',video=test==='av',n={short:10,barge:20,av:36}[test];
if(!live&&(!dir||!n))throw Error('usage: live-replay.mjs --mic | DIR short|barge|av');
let start=performance.now(),ok=false,seq=0,closed=false,ending=false;
const clock=()=>performance.now()-start;
const log=e=>{
 if(!live)console.log(JSON.stringify(e));
 else if(e.type==='cut')console.log('\n[已停播]');
 else if(e.type==='response.done' && e.text)process.stdout.write(e.text);
 else if(e.type==='error'||e.type==='session.error')console.error(e);
};
const ws=new WebSocket('ws://127.0.0.1:19095/backend');
const send=e=>ws.send(JSON.stringify(e));
const pipe=new Duplex({video,nearEnd:!video,speaker:!video,clock,log,stop:audio.clear,play:audio.push,send(pcm,picture,id,force){
 const input={input_id:'u'+id,audio_base64:Buffer.from(pcm.buffer).toString('base64'),force_listen:force};
 if(video){input.video_frames=[picture];input.max_slice_nums=1;}
 send({type:'input.append',input});
}});
ws.onopen=()=>send({type:'session.init',payload:{mode:'full_duplex',input_mode:video?'omni':'audio',use_tts:true,fc_duplex:false,config:{seed:123,ls_log_prob:true}}});
function floats(b){return new Float32Array(b.buffer,b.byteOffset,b.length/4)}
async function microphone(){
 audio.start();
 console.log('已连接，系统回声消除已启用。Ctrl-C 结束通话。');
 process.once('SIGINT',()=>{ending=true;audio.clear();audio.stop();end()});
 while(!closed&&!ending){
  let b;
  while((b=audio.read()))pipe.push(floats(b));
  await sleep(3);
 }
}
const rendered=[];
async function tick(input){
 const deadline=rendered.length*10;
 while(clock()<deadline)await sleep(Math.max(1,deadline-clock()));
 if(input)input();
 rendered.push(audio.tick());
}
async function replay(){
 await tick();
 for(let i=0;i<n;i++){
  const pcm=floats(read((process.env.INPUTS||'build/duplex/inputs')+'/'+test+'/'+i+'.f32'));
  for(let j=0;j<100;j++){
    if(closed)return;
    if(existsSync(dir+'/stop'))return end();
    await tick(()=>{
    const picture=video&&j===99?read('tools/omni/assets/test_case/duplex_omni_test_case/duplex_omni_test_case_'+String(i).padStart(4,'0')+'.jpg').toString('base64'):null;
    pipe.push(pcm.subarray(j*160,j*160+160),picture);
    });
  }
 }
 await end();
}
async function end(){
 while(!closed&&pipe.pending.size)await (live?sleep(30):tick());
 if(!live){
   const until=clock()+1600;
   while(clock()<Math.max(until,pipe.tail+30))await tick();
   write(dir+'/'+test+'.rendered',Buffer.concat(rendered));
 }
 if(!closed)send({type:'session.close'});
}
ws.onmessage=e=>{
 const t=clock(),r=JSON.parse(e.data);
 if(r.type==='session.created'){log({type:'init',ms:t});start=performance.now();if(live)microphone();else replay();return}
 if(r.kind==='audio'){
  const a=Buffer.from(r.audio,'base64');delete r.audio;
  r.pcm=floats(a);
  if(!live){
   let peak=0,first=-1;
   for(let j=0;j<r.pcm.length;j++){
     const v=Math.abs(r.pcm[j]);if(!Number.isFinite(v))throw Error('invalid PCM');
     if(first<0&&v>.005)first=j;peak=Math.max(peak,v);
   }
   Object.assign(r,{peak,onset:first,samples:a.length/4,file:test+'-'+(seq++)+'.f32'});
   write(dir+'/'+r.file,a);
  }
 }
 if(!ending||r.kind!=='audio')pipe.receive(r);
 delete r.pcm;log({...r,t});
 if(r.type==='error'||r.type==='session.error'){process.exitCode=1;ws.close()}
 if(r.type==='session.closed'){
  ok=r.reason==='client_closed';
  if(!ok)console.error('会话关闭',r.reason);
  ws.close();
 }
}
ws.onerror=e=>{console.error(e.message);process.exitCode=1}
ws.onclose=()=>{closed=true;if(live)audio.stop();log({type:'closed',pending:pipe.pending.size});if(!ok||(!live&&pipe.pending.size))process.exitCode=1};
