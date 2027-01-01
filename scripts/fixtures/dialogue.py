"""Generate original test speech on this PC. No account data or network access."""
from pathlib import Path
from importlib.util import module_from_spec,spec_from_file_location
import sys,os,subprocess,base64,json,wave,io
sys.stdout.reconfigure(encoding='utf8')
root=Path(sys.argv[1])
media=Path(sys.argv[2])
dest=Path(sys.argv[3])
dest.mkdir(exist_ok=True,parents=True)
spec=spec_from_file_location('studio',root/'studio.py')
studio=module_from_spec(spec)
spec.loader.exec_module(studio)
studio.configure_inference()
studio.VOICES=media/'voices'
studio.MODELS=media/'models'
studio.BIN=media/'media-downloader'
ff=studio.BIN/'ffmpeg.exe'
# Alternate two installed English SAPI voices. Neither is used for the output.
parts=[
  ('Male','Good morning. Have you seen my blue notebook?'),
  ('Female','I saw it on the kitchen table.'),
  ('Male','Thank you very much. I need it for work.'),
  ('Female','You are welcome. Have a great day!')
]
choices={t.GetAttribute('Gender'):n for n,t in studio.system_voices().items()
         if t.GetAttribute('Language').split(';')[0]=='409'}
assert all(v in choices for v in ('Male','Female')),'Two English SAPI voices required'
options={'mode':'local','device':'cpu','cache':False}
times=[6.5,13,19.5,26]
shots=[]
for i,(speaker,text) in enumerate(parts):
    data,_=studio.speak(text,'en',choices[speaker],options)
    (dest/f'{i}.wav').write_bytes(data)
    pcm=subprocess.run([ff,'-v','error','-i','-','-ac','1','-ar','16000','-f','s16le','-'],
                       input=data,capture_output=True,check=True).stdout
    (dest/f'{i}.pcm').write_bytes(pcm)
    result=studio.phrase({'action':'listen','voice':'multi','source':'en','target':'ru','options':options,
                          'pcm':base64.b64encode(pcm).decode(),'span':5.0})
    audio=base64.b64decode(result.pop('audio'))
    (dest/f'{i}-ru.wav').write_bytes(audio)
    info={'source':text,'sourceRole':speaker,'time':times[i],'length':len(pcm)/32000,**result}
    print(json.dumps(info,ensure_ascii=False),flush=True)
    shots.append(info)
(dest/'input.json').write_text(json.dumps(shots,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
files=[arg for i in range(len(parts)) for arg in ('-i',dest/f'{i}.wav')]
graph=''.join(f'[{i+1}:a]adelay={int(t*1000)}:all=1[s{i}];' for i,t in enumerate(times))
graph+=''.join(f'[s{i}]' for i in range(4))+'amix=inputs=4:normalize=0,apad=whole_dur=38[c]'
subprocess.run([ff,'-y','-loglevel','error','-f','lavfi','-i','color=c=0x203449:size=840x472:rate=15:d=38',
    *files,'-filter_complex',graph,'-map','0:v','-map','[c]','-c:v','libvpx','-deadline','realtime',
    '-threads','2','-b:v','175k','-c:a','libopus','-t','38','-metadata',
    'title=HrenOvium dialogue test',dest/'dialogue.webm'],check=True)
