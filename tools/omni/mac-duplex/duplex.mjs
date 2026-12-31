// Input: 10 ms at 16 kHz, mono, float32. Output: 24 kHz, mono.
// Video is a fixed A/V clock: never synthesize a frame or move a picture.
export class Duplex {
  constructor({video=false,nearEnd=true,speaker=false,send,stop,log,clock,play}){
    Object.assign(this,{video,nearEnd,speaker,send,stop,log,clock,play});
    this.frame=new Float32Array(16000);
    this.offset=this.id=this.hot=this.quiet=this.silent=0;
    this.talking=this.speaking=this.interrupt=false;
    this.cut=-1;
    this.endpointId=-1;
    this.tail=this.lead=0;
    this.noise=.002;
    this.quietFrame=true;
    this.waitingAudio=new Set();
    this.pending=new Set();
  }
  emit(pcm,picture,reason){
    const id=this.id++;
    this.pending.add(id);
    const force=(this.interrupt && this.talking) || (this.video && this.cut===id);
    if(force)this.cut=id;
    this.log({type:'sent',t:this.clock(),input_id:'u'+id,reason,force});
    this.send(pcm,picture,id,force);
  }
  push(block,picture){
    if(block.length!==160)throw Error('expected 160 samples');
    if(this.nearEnd)this.detectVoice(block);
    this.frame.set(block,this.offset);
    this.offset+=160;
    if(this.offset===16000){
      if(!this.lead||!this.quietFrame)this.emit(this.frame,picture,'clock');
      if(this.lead)this.lead--;
      this.frame=new Float32Array(16000);
      this.offset=0;
      this.quietFrame=true;
    }
    if(!this.nearEnd)return;
    if(this.talking){
      if(this.quiet>=28 || this.silent>=7){
        this.talking=false;
        this.log({type:'endpoint',t:this.clock()});
        this.interrupt=false;
        if(this.video)return;
        if(!this.quietFrame){
          this.emit(this.frame,null,'flush');
          this.frame=new Float32Array(16000);
          this.quietFrame=true;
          this.lead=1;
        }
        this.endpointId=this.id;
        this.emit(new Float32Array(16000),null,'endpoint');
        this.lead++;
      }
    }else if(this.video){
      return;
    }else if(this.endpointId===this.id-1 && this.endpointId>=0 && !this.pending.size &&
             !this.speaking && this.quietFrame && !this.hot){
      // Listen on the endpoint: advance one decision, then resume real time.
      // Never carry synthetic silence debt into a waiting turn.
      this.endpointId=-1;
      this.lead=0;
      this.emit(new Float32Array(16000),null,'continue_listening');
    }else if(this.speaking && !this.pending.size && this.quietFrame &&
             !this.hot && this.tail-this.clock()+this.waitingAudio.size*500<570 && this.waitingAudio.size<2){
      this.emit(new Float32Array(16000),null,'lead');
      this.lead++;
    }
  }
  detectVoice(block){
    let e=0;
    for(const v of block)e+=v*v;
    const rms=Math.sqrt(e/block.length);
    if(!this.talking)this.noise=Math.max(.001,this.noise+.035*(Math.min(rms,2*this.noise)-this.noise));
    this.hot=rms>Math.max(.012,3*this.noise)?this.hot+1:0;
    if(rms>Math.max(.003,1.5*this.noise))this.quietFrame=false;
    // During physical playback a cold VPIO can leak a short loud transient.
    // Keep listening at the same level, but require 50 ms of sustained input.
    const playing=this.speaker && this.tail>0 && this.clock()<this.tail+150;
    if(!this.talking && this.hot>=(playing?5:3)){
      this.talking=true;
      this.endpointId=-1;
      this.quiet=this.silent=0;
      this.lead=0;
      if(this.speaking || this.clock()<this.tail || this.waitingAudio.size || this.pending.size || this.preroll){
        // Video carries the force flag on the next real unit, even if
        // speech ends before its picture arrives.
        this.cut=this.video?this.id:this.id-1;
        this.interrupt=true;
        this.waitingAudio.clear();
        this.speaking=false;
        this.tail=0;
        this.preroll=null;
        this.stop();
        this.log({type:'cut',t:this.clock(),through:this.cut});
        // A forced silent unit ends the old turn without consuming or splitting
        // the first phoneme. The next real frame still carries the whole input.
        if(!this.video)this.emit(new Float32Array(16000),null,'interrupt');
      }
      this.log({type:'voice',t:this.clock()});
    }
    if(this.talking){
      this.quiet=rms<Math.max(.003,1.5*this.noise)?this.quiet+1:0;
      this.silent=rms<.00001?this.silent+1:0;
    }
  }
  receive(ev){
    const id=ev.unit_index;
    const listen=ev.kind==='listen';
    if(listen || ev.type==='response.done'){
      this.pending.delete(id);
      if(id>this.cut){
        if(!listen)this.endpointId=-1;
        this.speaking=!listen;
        if(listen)this.waitingAudio.clear();
        else this.waitingAudio.add(id);
      }
    }
    if(ev.kind!=='audio')return;
    for(const i of this.waitingAudio)if(i<=id)this.waitingAudio.delete(i);
    if(id<=this.cut || this.interrupt){
      ev.dropped=true;
      return;
    }
    let pcm=ev.pcm;
    // Synchronized video units cannot be advanced. Buffer one small jitter
    // margin only at the start of each speech segment, never between units.
    if(this.video){
      const t=this.clock();
      const margin=this.lastVideoUnit===id-1 ? 0 : 60;
      this.lastVideoUnit=id;
      if(margin)this.play(new Float32Array(margin*24));
      ev.trim=0;
      ev.play=Math.max(t,this.tail)+margin;
      this.tail=ev.play+pcm.length/24;
      this.play(pcm);
      return;
    }
    if(this.preroll){
      const joined=new Float32Array(this.preroll.length+pcm.length);
      joined.set(this.preroll);
      joined.set(pcm,this.preroll.length);
      ev.prefix=this.preroll.length;
      this.preroll=null;
      pcm=joined;
    }
    let pad=0;
    while(pad<pcm.length && pcm[pad]===0)pad++;
    // Only the leading pad on the first synthesized unit. Keep 50 ms before
    // sustained energy, including weak consonants. Never trim interior pauses.
    if((pad>=240 || ev.prefix) && pad<pcm.length){
      let peak=0;
      for(let i=pad;i<pcm.length;i++)peak=Math.max(peak,Math.abs(pcm[i]));
      // A short first window can contain just decoder noise. Keep its tail
      // with the next packet so a soft onset crossing the boundary survives.
      if(!ev.prefix && peak<.01){
        this.preroll=pcm.slice(Math.max(pad,pcm.length-1200));
        ev.trim=pcm.length-this.preroll.length;
        ev.held=true;
        return;
      }
      for(let i=pad;i+480<=pcm.length;i+=240){
        let a=0,b=0;
        for(let j=i;j<i+240;j++){
          a+=pcm[j]*pcm[j];b+=pcm[j+240]*pcm[j+240];
        }
        if(Math.min(a,b)>240*.01*.01){
          pad=Math.max(pad,i-1200);
          break;
        }
      }
    }
    // Cover the next decoding and synthesis pass when the first unit is short.
    if(pad<pcm.length)pad=Math.min(pad,Math.max(0,pcm.length-24*340));
    ev.trim=pad;
    if(pad===pcm.length)return;
    const t=this.clock();
    ev.play=Math.max(t,this.tail);
    this.tail=ev.play+(pcm.length-pad)/24;
    this.play(pcm.subarray(pad));
  }
}
