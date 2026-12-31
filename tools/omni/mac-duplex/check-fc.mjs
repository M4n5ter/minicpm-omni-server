import {replay} from './fc-replay.mjs';
import {readFileSync as read,readdirSync,watch} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const [pid,...tests]=process.argv.slice(2);
if(!/^\d+$/.test(pid)||!tests.length)throw Error('usage: check-fc.mjs SERVER_PID cold hot fc live');
const root=join(tmpdir(),'omni_ws_'+pid);
const media=f=>/\.(wav|jpe?g)$/i.test(f),files=new Set();
const watcher=watch(root,{recursive:true},(_,p)=>{if(media(p))files.add(p)});
const rss=()=>Number(execFileSync('ps',['-o','rss=','-p',pid],{encoding:'utf8'}));
const b64=p=>read(p).toString('base64');
const ref=b64('tools/omni/assets/default_ref_audio/default_ref_audio.wav');
const picture=b64('tools/omni/assets/test_case/duplex_omni_test_case/duplex_omni_test_case_0000.jpg');
const tools=[{type:'function',function:{name:'add',description:'加法计算器。听到加法问题时必须调用。',parameters:{type:'object',properties:{a:{type:'integer'},b:{type:'integer'}},required:['a','b']}}},{type:'function',function:{name:'get_weather',description:'查询天气',parameters:{type:'object',properties:{city:{type:'string'}},required:['city']}}}];
const log=e=>console.log(JSON.stringify(e));
const now=()=>performance.now();
const silence=Buffer.alloc(64000).toString('base64');
const mode=process.env.MODE||'omni';
const timeout=setTimeout(()=>{throw Error('probe timeout')},180000);
let tag=0;
async function session(test,idx){
 assert(['cold','hot','init','other_audio','other_tools','fc','live','classic','barge'].includes(test),test);
 if(test==='cold')tag++;
 const ws=new WebSocket('ws://127.0.0.1:19095/backend');
 const send=x=>ws.send(JSON.stringify(x));
 const closed=once(ws,'close');
 await once(ws,'open');
 const segments=[{kind:'text',text:'Streaming Duplex Conversation! 你是中文语音助手。遇到算术问题一定要先调用工具，再用中文播报计算结果和校验码。其他问题直接回答。\n'+(['cold','hot'].includes(test)?String(tag):'')},{kind:'audio',audio:{format:'wav',source:'base64',data:ref}}];
 const payload={mode:'full_duplex',fc_duplex:true,input_mode:mode,use_tts:true,generate_audio:true,system:{segments,tools:idx%2?[...tools].reverse():tools},config:{seed:123,decode_mode:'greedy',decoding_policy:'constrained_decoding'}};
 let start=now(),last=start;
 let rt,dir,buf,spoken='',peak=0,standalone=false;
 if(test==='other_audio')segments[1].audio.data=b64('build/duplex/inputs/short/1.wav');
 if(test==='classic'){
   payload.fc_duplex=false;
   delete payload.system;
 }
 if(test==='other_tools')payload.system.tools=tools.slice(0,1);
 let i=0,call,returned=false,pcm=0,forced=-1,reason,closing=false;
 const unit=()=>{
   const input={input_id:'u'+i,audio_base64:test==='barge'?b64('build/duplex/inputs/barge/'+i+'.f32'):(test==='fc'||test==='classic')&&i<3?b64('build/duplex/inputs/short/'+i+'.f32'):silence,force_listen:i===forced};
   if(mode==='omni')input.video_frames=[picture];
   last=now(); send({type:'input.append',input}); i++;
 };
 const end=()=>{
   const mediaPaths=readdirSync(root,{recursive:true}).filter(media);
   log({idx,init:read(dir+'/metrics.csv','utf8').split('\n')[1],media:mediaPaths});
   if(!process.env.DEBUG_DUMP)assert.equal(mediaPaths.length,0);
   else if(test==='fc'){
     assert.equal(mediaPaths.filter(p=>p.includes('/audio_')).length,i);
     if(mode==='omni')assert.equal(mediaPaths.filter(p=>p.includes('/image_')).length,i);
     assert(mediaPaths.some(p=>p.includes('/tts_wav/')));
   }
   closing=true;send({type:'session.close'})};
 ws.onmessage=({data})=>{
   const e=JSON.parse(data),t=now(),type=e.type;
   buf=null;if(e.audio){buf=Buffer.from(e.audio,'base64'); pcm+=buf.length/4; e.audio=buf.length/4;e.peak=new Float32Array(buf.buffer,buf.byteOffset,buf.length/4).reduce((m,v)=>Math.max(m,Math.abs(v)),0)}
   if(!['response.unit.metrics','response.think.delta','response.tool_call.delta'].includes(type))log({test,idx,ms:+(t-start).toFixed(2),dt:+(t-last).toFixed(2),...e});
   rt?.receive(e,buf);
   if(type==='session.created'){
     dir=root+'/'+e.session_id;
     if(test==='live'){
       rt=replay(send,log,picture);rt.run().then(()=>setTimeout(end,1200));return;
     }
     log({rssKiB:rss()});
     if(['init','cold','hot','other_audio','other_tools'].includes(test))return setTimeout(end,35);
     if(test==='fc')send({type:'standalone_event',event_id:'m1',content:'用户偏好简短的中文回答。'});
     unit();
   }
   if(type==='response.tool_call.done'){
     assert(!e.error);
     assert.equal(e.call?.name,'add');
     const {a,b}=e.call.arguments;
     assert.equal(a+b,15);call=e.tool_call_id;
     send({type:'tool_result',tool_call_id:call,content:process.env.ZH_RESULT?'计算结果为'+(a+b)+'，校验码为六九。':JSON.stringify({sum:a+b,code:'六九'})});
   }
   if(type==='response.unit.started'){
     if(e.standalone_events.some(it=>it.event_id==='m1'))standalone=true;
     if(e.tool_events.some(it=>it.type==='tool_result'&&it.tool_call_id===call))returned=true;
   }
   if(type==='response.unit.metrics'){
     assert.equal(e.input_id,'u'+e.unit_index);
     if(e.unit_index===0)log({test,idx,metrics:e});
   }
   if(e.steps&&type==='response.spoken.delta')spoken+=e.steps.map(x=>x.text).join('');
   if(buf){if(test!=='classic')assert.equal(e.sample_rate,24000);peak=Math.max(peak,e.peak)}
   if(type==='response.spoken.end'){
     reason=e.reason;
     if(e.unit_index===forced)assert.equal(reason,'listen');
   }
   if(test==='classic'&&(type==='response.done'||e.kind==='listen')){
     assert.equal(e.unit_index,i-1);
     if(type==='response.done')spoken+=e.text;
     if(i===9)setTimeout(end,600);
     else unit();
   }
   if(type==='response.unit.committed'&&!rt){
     assert.equal(e.unit_index,i-1);
     if(test==='barge'&&forced<0&&reason==='slot_eos'&&pcm>0)forced=i;
     if((forced>=0&&i>=forced+3)||i>=14) setTimeout(end,350);
     else unit();
   }
   if(type==='session.closed'){assert(closing,e.reason);assert.equal(e.reason,'client_closed');ws.close()}
 };
 send({type:"session.init",payload});
 await closed;
 assert(closing);
 if(test==='fc'){
   assert(standalone&&call&&returned&&peak>.01);
   assert.match(spoken,/十五.*六九/);
 }
 if(test==='live')assert.match(spoken,/巴黎/);
 if(test==='classic')assert(peak>.01&&spoken);
 if(test==='barge')assert(forced>=0);
 if(!process.env.DEBUG_DUMP)assert.equal(files.size,0);
 log({test,idx,pcm,call,returned,standalone,spoken,forced,files:[...files,...readdirSync(root,{recursive:true}).filter(media)]});
 await sleep(150);
}
for(const [i,test] of tests.entries())await session(test,i);
watcher.close();clearTimeout(timeout);
