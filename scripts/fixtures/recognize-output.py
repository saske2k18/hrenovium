"""Evaluate the captured translation, after the gain node. Never reads a device."""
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
    trace=json.loads((path/'dialogue.json').read_text('utf8'))
    signal=np.fromfile(path/'rendered.pcm','<i2').astype('float32')/32768
    starts=trace['trace']['starts']
    assert len(starts)==7 and trace['trace']['interrupted']==0
    phrases=[]
    for i,rec in enumerate(starts):
        pos=rec['time']-starts[0]['time']
        part=signal[max(0,round((pos-.10)*16000)):round((pos+rec['duration']+.12)*16000)]
        assert part.size>3200 and np.abs(part).max()>.02,'No signal'
        pieces,_=model.transcribe(part/max(np.max(np.abs(part)),.01),language='ru',beam_size=5,
            temperature=0,condition_on_previous_text=False)
        text=' '.join(s.text.lower().strip() for s in pieces)
        item={'phrase':i+1,'caption':trace['transcript'][i][1],'recognized':text,
              'skewMs':round((rec['time']-float(trace['transcript'][i][0]))*1000,2),
              'duration':rec['duration'],'peak':round(float(np.max(np.abs(part))),4)}
        print(item['phrase'],item['skewMs'],text,flush=True)
        phrases.append(item)
    assert all(v['recognized'] for v in phrases)
    (path/'web-audio.json').write_text(json.dumps(phrases,ensure_ascii=False,indent=2)+'\n','utf8')
