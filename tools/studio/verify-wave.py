from pathlib import Path
import sys
import numpy as np
from faster_whisper import WhisperModel
root=Path(sys.executable).parent.parent.parent
sys.stdout.reconfigure(encoding='utf8')
pcm=Path(sys.argv[1]).read_bytes()
x=np.frombuffer(pcm,'<i2').astype('float32')/32768
if not len(x):raise RuntimeError('Empty capture')
print('WebAudio seconds',len(x)/16000,'peak',round(float(np.max(abs(x))),4),'RMS',round(float(np.mean(x*x)**.5),4),flush=True)
if np.max(abs(x))<0.0005:raise RuntimeError('WebAudio silent')
model=WhisperModel(str(root/'models/whisper'),device='cpu',compute_type='int8',cpu_threads=4,local_files_only=True)
segments,info=model.transcribe(x/max(np.max(abs(x)),.01),language=None,beam_size=4,condition_on_previous_text=False,temperature=0)
words=' '.join(s.text.lower() for s in segments)
known=[w for w in ['здравств','привет','добро','пожаловать','мир','наук'] if w in words]
print('WebAudio transcript:',words,info.language)
if len(known)<4 or info.language!='ru':sys.exit(1)
