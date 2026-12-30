"""Confirm the actual 16 kHz PCM captured from the test WebAudio output."""
from pathlib import Path
import json,sys,os
os.environ['OPENBLAS_NUM_THREADS']='1'
os.environ['KMP_BLOCKTIME']='1'
os.environ['CT2_PACKED_GEMM']='0'
import numpy as np
from faster_whisper import WhisperModel

sys.stdout.reconfigure(encoding='utf8')
model=WhisperModel(str(Path(sys.argv[1])/'models/whisper'),device='cpu',compute_type='int8',cpu_threads=2,local_files_only=True)
for path in map(Path,sys.argv[2:]):
    trace=json.loads((path/'rendered-live.json').read_text('utf8'))
    pcm=(path/'rendered-live.pcm').read_bytes()
    audio=np.frombuffer(pcm,'<i2').astype('float32')/32768
    if not len(audio) or np.max(np.abs(audio))<.003: raise RuntimeError('No audible signal')
    segments,_=model.transcribe(audio/max(np.max(np.abs(audio)),.01),language='ru',beam_size=5,temperature=0,condition_on_previous_text=False)
    text=' '.join(s.text.lower().strip() for s in segments)
    print(text)
    result={'translation':trace['result'],'recognizedWebAudio':text,'start':trace['starts'][0]['time'],
        'duration':len(audio)/16000,'interrupted':trace['interrupted']}
    (path/'web-audio.json').write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
    if 'видео' not in text or not ('спонс' in text or 'партн' in text) or trace['interrupted']:raise RuntimeError('Check actual output')
