"""Check the pitch and amplitude of the synthetic two-person playback fixture.

These are two known synthesizer presets. This test makes no claims about
the identity or attributes of a real person.
"""
from importlib.util import module_from_spec,spec_from_file_location
from pathlib import Path
import numpy as np,sys,json
root=Path(sys.argv[1])
spec=spec_from_file_location('studio',root/'studio.py')
studio=module_from_spec(spec)
spec.loader.exec_module(studio)

def describe(path,start=0,duration=6):
    signal=np.fromfile(path,'<i2')
    a=signal[max(0,round(start*16000)):round((start+duration)*16000)]
    rms=float(np.sqrt(np.mean((a.astype(np.float32)/32768)**2)))
    shape=studio.speech_shape(a.tobytes())
    assert shape is not None and rms>.002,'No voiced audio in '+path.name
    return {'medianHz':round(shape[0],1),'rms':round(rms,4)}

for path in map(Path,sys.argv[2:]):
    trace=json.loads((path/'dialogue.json').read_text('utf8'))
    signal=path/'rendered.pcm'
    starts=trace['trace']['starts']
    assert len(starts)==7 and trace['trace']['interrupted']==0
    phrases=[]
    for i,rec in enumerate(starts):
        pos=rec['time']-starts[0]['time']
        measure=describe(signal,pos-.06,rec['duration']+.12)
        item={'phrase':i+1,**measure,'caption':trace['transcript'][i][1].splitlines()[0]}
        print(json.dumps(item),flush=True)
        phrases.append(item)
    (path/'voices.json').write_text(json.dumps(phrases,ensure_ascii=False,indent=2)+'\n','utf8')
