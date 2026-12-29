"""Run with the installed embedded Python, a synthetic EN WAV and a test output path."""
import base64, json, os, struct, subprocess, sys, tempfile, time
from pathlib import Path
sys.stdout.reconfigure(encoding='utf8')
core=Path(sys.executable).resolve().parent.parent
sys.path.insert(0,str(core))
import studio as s
if hasattr(s,'configure_inference'):s.configure_inference()
import numpy, ctranslate2
source,output=map(Path,sys.argv[1:3])
pcm=s.run([s.BIN/'ffmpeg.exe','-loglevel','error','-i',source,'-ar','16000','-ac','1','-f','s16le','-'])
for text,src,dst in [('The green chair is empty.','en','ru'),('Как дела?','ru','en'),
                      ('Hola, buenos días.','es','ru'),('Hello','en','es'),('Guten Morgen','de','ru'),
                      ('Bonjour le monde','fr','ru'),('Good morning','en','fr'),('Good morning','en','de')]:
    result=s.convert(text,src,dst,{})
    assert result.strip() and result!=text
    print('PASS',src,dst,result,flush=True)
assert s.convert("Hello","en","ru",{'glossary':'Hello=Проверка'})=='Проверка'
with tempfile.TemporaryDirectory() as test:
    original=s.BASE
    s.BASE=Path(test)
    try:
        phrase=dict(action='translate',source='en',target='ru',options={'cache':True},text='Hello!',voice='multi',speaker='A')
        one=s.phrase(phrase)
        assert s.phrase(phrase)==one
        assert s.phrase(dict(phrase,speaker='B'))['voice']!=one['voice']
        s.process(dict(action='clear'))
        with s.db() as con:assert con.execute('select count(*) from clips').fetchone()[0]==0
        print('PASS glossary, cached phrases, tagged voices, clear')
    finally:
        s.BASE=original
        import gc
        con=None
        gc.collect()
proc=subprocess.Popen([core/'StudioHost.exe','chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/'],
                      stdin=subprocess.PIPE,stdout=subprocess.PIPE,creationflags=s.CREATE)
def send(**req):
    raw=json.dumps(dict(id=1,**req)).encode()
    proc.stdin.write(struct.pack('<I',len(raw))+raw)
    proc.stdin.flush()
    n=struct.unpack('<I',proc.stdout.read(4))[0]
    assert 0<n<1000000
    data=json.loads(proc.stdout.read(n))
    if data.get('error'):raise RuntimeError(data['error'])
    return data
try:
    print('Host',send(action='status')['summary'],flush=True)
    for device in sys.argv[3:] or ['cpu']:
        for _ in range(2):
            start=time.monotonic()
            data=send(action='listen',source='auto',target='ru',voice='auto',options={'device':device},pcm=base64.b64encode(pcm).decode())
            print(device,round(time.monotonic()-start,2),data['text'],data['translation'],data['voice'],flush=True)
            wav=base64.b64decode(data['audio'])
            assert wav.startswith(b'RIFF') and len(wav)>32000 and 'наук' in data['translation'].lower()
            output.write_bytes(wav)
finally:
    proc.stdin.close()
    try:proc.wait(12)
    except subprocess.TimeoutExpired:proc.kill()
