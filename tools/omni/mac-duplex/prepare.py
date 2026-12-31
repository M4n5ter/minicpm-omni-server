import numpy as np, wave,json
from pathlib import Path
import subprocess
root=Path('build/duplex/inputs')
root.mkdir(parents=True,exist_ok=True)
def synth(text,rate,fmt,wpm):
 audio=root/'synthetic.aiff'
 subprocess.run(['say','-v','Tingting','-r',str(wpm),'-o',str(audio),text],check=True)
 return subprocess.check_output(['ffmpeg','-loglevel','error','-i',str(audio),'-ar',str(rate),'-ac','1','-f',fmt,'pipe:1'])
for name,wpm,text in [('short',200,'请直接回答，七加八等于几？'),('ask',205,'请从一开始慢慢数到三十，每个数字都要念出来。'),('interrupt',210,'停一下，别数了。法国的首都是哪里？')]:
 path=root/(name+'.raw')
 if not path.exists():path.write_bytes(synth(text,16000,'s16le',wpm))
speaker=root/'speaker.f32'
if not speaker.exists():speaker.write_bytes(synth('一、二、三、四、五、六、七、八、九、十。',24000,'f32le',200))
def emit(name,n,utterances):
 d=root/name
 d.mkdir(exist_ok=True)
 pcm=np.zeros(16000*n,dtype='<i2')
 cuts={}
 for id,offset in utterances:
  a=np.fromfile(root/(id+'.raw'),dtype='<i2')
  idx,=np.where(abs(a.astype('i4'))>330)
  a=a[idx[0]:idx[-1]+1]
  s=round(offset*16000)
  pcm[s:s+len(a)]=a
  cuts[id]=[s/16,(s+len(a))/16]
 for i,block in enumerate(pcm.reshape(n,-1)):
  with wave.open(str(d/f'{i}.wav'),'wb') as w:
   w.setparams((1,2,16000,0,'NONE',''))
   w.writeframes(block.tobytes())
 print(name,cuts)
 (d/'cuts.json').write_text(json.dumps(cuts))
emit('short',10,[('short',0.28)])
emit('barge',20,[('ask',0.24),('interrupt',9.20)])
for d in ('short','barge','av'):
 folder=root/d
 folder.mkdir(exist_ok=True)
 files=sorted(P for P in (Path('tools/omni/assets/test_case/duplex_omni_test_case') if d=='av' else folder).glob('*.wav'))
 for p in files:
  with wave.open(str(p),'rb') as w:
   assert w.getparams()[:4]==(1,2,16000,16000)
   raw=np.frombuffer(w.readframes(16000),dtype='<i2')
   (raw.astype('<f4')/32768).tofile(folder/(str(int(p.stem.split('_')[-1]))+'.f32'))
