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
parts=['This video is sponsored by our test partner.','And now back to the video.']
trace=[]
for i,phrase in enumerate(parts):
    # The source voice is used for the input fixture only.
    data,voice=studio.speak(phrase,'en','en_US-lessac-medium',{'mode':'local'})
    pcm=subprocess.run([ff,'-v','error','-i','-','-ac','1','-ar','16000','-f','s16le','-'],input=data,capture_output=True,check=True).stdout
    text,lang=studio.recognize(pcm,'en',{'mode':'local','device':'cpu'})
    trace.append({'input':phrase,'asr':text,'lang':lang,'seconds':round(len(pcm)/32000,3)})
    print(trace[-1])
    (dest/('phrase%d.wav'%i)).write_bytes(data)
(dest/'input.json').write_text(json.dumps(trace,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
subprocess.run([ff,'-y','-loglevel','error','-f','lavfi','-i','color=c=0x203449:size=840x472:rate=15:d=45',
    '-i',dest/'phrase0.wav','-i',dest/'phrase1.wav','-filter_complex',
    '[1:a]adelay=16300:all=1[a];[2:a]adelay=23800:all=1[b];[a][b]amix=inputs=2:normalize=0,apad=whole_dur=45[c]',
    '-map','0:v','-map','[c]','-c:v','libvpx','-deadline','realtime','-threads','2','-b:v','175k',
    '-c:a','libopus','-t','45','-metadata','title=HrenOvium speech test',dest/'speech-ad.webm'],check=True)
