"""Use the packaged runtime. Local, synthetic speech only. Never read a profile."""
import argparse, base64, io, json, os, sys, time, wave
from pathlib import Path
from importlib.util import module_from_spec,spec_from_file_location
sys.stdout.reconfigure(encoding='utf8')
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('input',type=Path)
parser.add_argument('output',type=Path)
parser.add_argument('--core',type=Path,default=Path(sys.executable).parent.parent)
parser.add_argument('--media',type=Path)
parser.add_argument('--cuda',action='store_true')
args=parser.parse_args()
spec=spec_from_file_location('studio',args.core/'studio.py')
studio=module_from_spec(spec)
spec.loader.exec_module(studio)
if hasattr(studio,'configure_inference'):studio.configure_inference()
if args.media:
    studio.MODELS=args.media/'models'
    studio.VOICES=args.media/'voices'
    studio.BIN=args.media/'media-downloader'
    studio.GPU=args.media/'cuda'
    if studio.GPU.is_dir():
        os.environ['PATH']=str(studio.GPU)+os.pathsep+os.environ['PATH']
        gpu=os.add_dll_directory(str(studio.GPU))
args.output.mkdir(parents=True,exist_ok=True)
def pcm(file):
    return studio.run([studio.BIN/'ffmpeg.exe','-loglevel','error','-i',file,'-ac','1','-ar','16000','-f','s16le','-'])
def seconds(data):
    with wave.open(io.BytesIO(data)) as file:
        assert file.getframerate()==24000 and file.getnchannels()==1
        return file.getnframes()/file.getframerate()
def offline(*args,**kwargs):
    raise AssertionError('The test must remain offline')
studio.online=offline
assert all(v in studio.process(dict(action='status'))['voices'] for v in studio.VOCA)
sample=pcm(args.input)
rows=[]
for device in (['cpu','cuda'] if args.cuda else ['cpu']):
    begin=time.monotonic()
    studio.process(dict(action='prepare',target='ru',options={'device':device}))
    print(device,'preparation',round(time.monotonic()-begin,3),flush=True)
    for voice in studio.VOCA:
        t=time.monotonic()
        result=studio.phrase(dict(action='listen',target='ru',source='en',voice=voice,
            pcm=base64.b64encode(sample).decode(),options={'device':device},rate=1,span=2.7))
        elapsed=time.monotonic()-t
        assert 'science' in result['text'].lower() and 'наук' in result['translation'] and result['voice']==voice
        data=base64.b64decode(result['audio'])
        f=args.output/(voice+'-'+device+'.wav')
        f.write_bytes(data)
        transcript=studio.recognize(pcm(f),'ru',{'device':device})[0]
        row=dict(device=device,voice=voice,input=result['text'],translation=result['translation'],
                 output=transcript,seconds=round(seconds(data),3),compute=round(elapsed,3))
        print(json.dumps(row,ensure_ascii=False),flush=True)
        assert sum(part in transcript.lower() for part in ('здравств','добро','пожаловать','мир','наук'))>=4
        rows.append(row)
for v in studio.VOCA:
    example=studio.speak('А ты знал, что в этом замке есть ещё одна дверь? Давай посмотрим, что за ней.','ru',v,{})[0]
    assert 3<seconds(example)<9
    (args.output/(v+'.wav')).write_bytes(example)
    fitted=studio.fit_tempo(example,1.25,seconds(example))
    assert abs(seconds(fitted)-seconds(example)/1.25)<.08
    assert studio.fit_tempo(example,1,seconds(example)+1)==example
assert studio.speak('Проверка','ru','none',{})[0]==b''
assert studio.voice_for('multi','ru','one')!=studio.voice_for('multi','ru','two')
assert studio.voice_for('multi','ru','one')==studio.voice_for('multi','ru','one')
assert (args.output/'ru-voca-f.wav').read_bytes()!=(args.output/'ru-voca-m.wav').read_bytes()
(args.output/'voices.json').write_text(json.dumps(rows,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print('PASS compact voices, local ASR, translation, timing, speaker selection and subtitles only')
