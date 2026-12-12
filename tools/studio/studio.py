"""Per-port native media service. No network listener, no startup task."""
from contextlib import contextmanager
import base64, ctypes, functools, hashlib, io, json, os, queue, re, sqlite3, struct
import subprocess as sp
import sys, tempfile, threading, time, urllib.request, urllib.parse, wave
from pathlib import Path
from uuid import UUID, uuid4

CORE = Path(__file__).resolve().parent
BASE = CORE.parent
MODELS, VOICES, BIN = BASE/'models', BASE/'voices', BASE/'media-downloader'
GPU = BASE/'cuda'
if GPU.is_dir():
    os.environ['PATH'] = str(GPU)+os.pathsep+os.environ['PATH']
    cuda = os.add_dll_directory(str(GPU))
LANG = {'de':'German','ru':'Russian','fr':'French','en':'English','es':'Spanish'}
CREATE = getattr(sp,'CREATE_NO_WINDOW',0)
CANCEL, PAUSE = threading.Event(), threading.Event()
OUT_LOCK = threading.Lock()
jobs = queue.Queue(8)
speakers = {}

def send(**result):
    data = json.dumps(result,ensure_ascii=False).encode()
    if len(data)>1000000:
        data=json.dumps(dict(id=result['id'],error='Слишком длинная реплика')).encode()
    with OUT_LOCK:
        sys.stdout.buffer.write(struct.pack('<I',len(data))+data)
        sys.stdout.buffer.flush()

def reader():
    try:
        while True:
            header=sys.stdin.buffer.read(4)
            if len(header)!=4: break
            length=struct.unpack('<I',header)[0]
            if not 0<length<4_000_000:break
            data=json.loads(sys.stdin.buffer.read(length))
            act=data['action']
            if act=='cancel':CANCEL.set()
            elif act=='pause':PAUSE.set()
            elif act=='resume':PAUSE.clear()
            else:
                try:jobs.put_nowait(data)
                except queue.Full:send(id=data.get('id'),error='Занято. Повторите позже.')
    finally:
        CANCEL.set()
        jobs.put(None)

def run(args,**kw):
    return sp.check_output(list(map(str,args)),creationflags=CREATE,stdin=sp.DEVNULL,
                           stderr=sp.PIPE,timeout=kw.pop('timeout',180),**kw)

def wav(samples,rate=16000):
    buf=io.BytesIO()
    with wave.open(buf,'wb') as f:
        f.setparams((1,2,rate,0,'NONE',''))
        f.writeframes(samples)
    return buf.getvalue()

def online(c,path,body,mime='application/json'):
    base=c.get('server','').rstrip('/')
    parsed=urllib.parse.urlparse(base)
    if parsed.scheme!='https' or not parsed.hostname or parsed.username or parsed.query or parsed.fragment:
        raise ValueError('Укажите доверенный HTTPS-сервер в настройках.')
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args):return None
    headers={'Content-Type':mime}
    if c.get('key'):headers['Authorization']='Bearer '+c['key']
    data=body if isinstance(body,bytes) else json.dumps(body).encode()
    req=urllib.request.Request(base+path,data,headers)
    try:
        with urllib.request.build_opener(NoRedirect).open(req,timeout=35) as res:
            data=res.read(5_000_000)
        return data if path.endswith('/speech') else json.loads(data)
    except Exception:
        raise ValueError('Сервис перевода не ответил. Проверьте адрес, ключ и название модели.') from None

@functools.lru_cache(maxsize=1)
def asr(device):
    from faster_whisper import WhisperModel
    return WhisperModel(str(MODELS/'whisper'),device=device,compute_type='float16' if device=='cuda' else 'int8',
                        cpu_threads=4,local_files_only=True)

def recognize(pcm,lang,c):
    if not pcm or len(pcm)>320000 or len(pcm)%2:raise ValueError('Некорректный звук')
    if c.get('mode')=='cloud':
        mark=uuid4().hex
        raw=('--'+mark+'\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n--'+mark+
             '\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n').encode()
        raw+=wav(pcm)+('\r\n--'+mark+'--\r\n').encode()
        return online(c,'/audio/transcriptions',raw,'multipart/form-data; boundary='+mark)['text'],lang
    if not (MODELS/'whisper/model.bin').is_file():raise ValueError('Добавьте распознавание речи в настройках видео.')
    import numpy as np
    x=np.frombuffer(pcm,'<i2').astype('float32')/32768
    if np.max(np.abs(x))<0.003: return '',lang
    use=c.get('device','auto')
    def transcribe(device):
        segments,info=asr(device).transcribe(x,language=lang if lang in LANG else None,
            beam_size=2,condition_on_previous_text=False,without_timestamps=True,temperature=0)
        return ' '.join(s.text.strip() for s in segments),info.language
    if use=='cpu' or (use=='auto' and not GPU.is_dir()):return transcribe('cpu')
    try:return transcribe('cuda')
    except (RuntimeError,OSError):
        if use=='cuda':raise ValueError('CUDA недоступна. Выберите процессор или установите ускорение NVIDIA.')
        return transcribe('cpu')

@functools.lru_cache(maxsize=3)
def translator(pair):
    import ctranslate2 as ct
    folder=next((MODELS/pair).glob('*/model/model.bin'),None)
    if not folder:raise ValueError('Добавьте языковой пакет '+pair+' через настройки видео.')
    folder=folder.parent.parent
    model=ct.Translator(str(folder/'model'),compute_type='int8',intra_threads=4)
    if (folder/'sentencepiece.model').is_file():
        import sentencepiece as spm
        tok=spm.SentencePieceProcessor(model_file=str(folder/'sentencepiece.model'))
        return model,lambda s:tok.encode(s,out_type=str),lambda t:''.join(t).replace('▁',' ').strip()
    from subword_nmt.apply_bpe import BPE
    from sacremoses import MosesTokenizer,MosesDetokenizer
    tok=MosesTokenizer(lang=pair[:2])
    detok=MosesDetokenizer(lang=pair[-2:])
    with open(folder/'bpe.model',encoding='utf8') as f:bpe=BPE(f)
    return model,lambda s:bpe.process_line(tok.tokenize(s,return_str=True)).split(),lambda t:detok.detokenize(' '.join(t).replace('@@ ','').split())

def convert(text,src,dst,c):
    if dst not in LANG:raise ValueError('Укажите язык перевода.')
    glossary=c.get('glossary','')[:8000]
    if c.get('mode') in ('cloud','hybrid') and src!=dst:
        res=online(c,'/chat/completions',{'model':c['engine'],'messages':[
            {'role':'system','content':'Translate to '+LANG[dst]+'. Only return the translation. Glossary:\n'+glossary},
            {'role':'user','content':text}]})
        return res['choices'][0]['message']['content'][:2000]
    if src=='auto':src='ru' if re.search('[а-яё]',text,re.I) else 'en'
    if src not in LANG:raise ValueError('Язык не поддерживается локально. Выберите язык вручную.')
    if src==dst:return text
    def translate(s,a,b):
        if not s.strip():return ''
        if a!='en' and b!='en':return translate(translate(s,a,'en'),'en',b)
        model,encode,decode=translator(a+'-'+b)
        return decode(model.translate_batch([encode(s)],beam_size=2,max_decoding_length=512)[0].hypotheses[0])
    terms={}
    for entry in glossary.splitlines()[:100]:
        x,sep,y=entry.partition('=')
        if sep and x.strip() and y.strip():terms[x.strip().casefold()]=y.strip()
    if not terms:return ' '.join(translate(s,src,dst) for s in re.split(r'(?<=[.!?])\s+',text))
    pieces=re.split('('+ '|'.join(map(re.escape,sorted(terms,key=len,reverse=True)))+')',text,flags=re.I)
    return ' '.join(terms[s.casefold()] if i%2 else translate(s,src,dst) for i,s in enumerate(pieces) if s.strip())

@functools.lru_cache(maxsize=1)
def sapi():
    from comtypes.client import CreateObject
    return CreateObject('SAPI.SpVoice',dynamic=True)

def system_voices():
    try:
        voices=sapi().GetVoices()
        return {voices.Item(i).GetDescription():voices.Item(i) for i in range(voices.Count)}
    except Exception:return {}

def neural():
    return {f.stem:f for f in VOICES.glob('*.onnx') if f.with_suffix('.onnx.json').exists()}

@functools.lru_cache(maxsize=2)
def piper(path):
    from piper_tts import PiperVoice
    return PiperVoice.load(path)

def voice_for(voice,dst,speaker=''):
    if voice not in ('auto','multi'):return voice
    choices=[n for n in neural() if n.startswith(dst+'_')]
    import locale
    for name,v in system_voices().items():
        code=int(v.GetAttribute('Language').split(';')[0],16)
        if locale.windows_locale.get(code,'').startswith(dst):choices.append(name)
    if not choices:raise ValueError('Нет голоса для этого языка. Добавьте голос или выберите «Только субтитры».')
    index=speakers.setdefault(speaker,len(speakers)) if voice=='multi' and speaker else 0
    return choices[index%len(choices)]

def speak(text,dst,voice,c,speaker=''):
    if voice=='none':return b'',voice
    if c.get('mode')=='cloud':
        return online(c,'/audio/speech',{'model':'tts-1','input':text,'voice':'alloy','response_format':'wav'}),'alloy'
    voice=voice_for(voice,dst,speaker)
    if voice in neural():
        buf=io.BytesIO()
        with wave.open(buf,'wb') as f:piper(neural()[voice]).synthesize_wav(text,f)
        return buf.getvalue(),voice
    available=system_voices()
    if voice not in available:raise ValueError('Выберите установленный голос.')
    from comtypes.client import CreateObject
    engine=sapi()
    with tempfile.TemporaryDirectory() as temp:
        file=Path(temp)/'speech.wav'
        stream=CreateObject('SAPI.SpFileStream',dynamic=True)
        stream.Open(str(file),3,False)
        try:
            engine.Voice=available[voice]
            engine.AudioOutputStream=stream
            engine.Speak(text,16) # SVSFIsNotXML
        finally:stream.Close()
        return file.read_bytes(),voice

def phrase(req):
    c=req.get('options',{})
    src=req.get('source','auto')
    dst=req['target']
    key=hashlib.sha256(json.dumps([req.get(k) for k in ('pcm','text','target','source','speaker','voice')]+
        [c.get(k) for k in ('mode','engine','server','glossary')],ensure_ascii=False).encode()).hexdigest()
    if c.get('cache'):
        with db() as con:
            row=con.execute('select value from clips where id=?',(key,)).fetchone()
            if row:return json.loads(row[0])
    if req['action']=='listen':
        text,src=recognize(base64.b64decode(req['pcm'],validate=True),src,c)
    else:text=req['text']
    text=text[:2000].strip()
    if not text:return {'text':''}
    translation=convert(text,src,dst,c)
    audio,voice=speak(translation,dst,req.get('voice','auto'),c,req.get('speaker',''))
    if len(audio)>680000:raise ValueError('Слишком длинная реплика. Выберите режим субтитров.')
    result=dict(text=text,translation=translation,voice=voice,audio=base64.b64encode(audio).decode())
    if c.get('cache'):
        with db() as con:
            con.execute('insert or replace into clips values (?,?)',(key,json.dumps(result)))
            con.execute('delete from clips where rowid not in (select rowid from clips order by rowid desc limit 400)')
    return result

@contextmanager
def db():
    con=sqlite3.connect(BASE/'phrases.db')
    con.execute('create table if not exists clips(id text primary key,value text)')
    try:
        with con:yield con
    finally:con.close()

def downloads():
    dest=ctypes.c_wchar_p()
    folder=UUID('374DE290-123F-4565-9164-39C4925E467B').bytes_le
    if ctypes.windll.shell32.SHGetKnownFolderPath(folder,0,0,ctypes.byref(dest))!=0:
        raise IOError('Downloads')
    try:return Path(dest.value)/'HrenOvium'
    finally:ctypes.windll.ole32.CoTaskMemFree(dest)

def tool():
    if not (BIN/'yt-dlp.exe').is_file():raise ValueError('Установите «Скачивание видео и музыки».')
    return [BIN/'yt-dlp.exe','--ignore-config','--no-plugin-dirs','--no-cache-dir','--no-remote-components',
            '--windows-filenames','--no-warnings','--no-color','--encoding','utf-8','--socket-timeout','20',
            '--retries','2','--match-filters','!is_live','--ffmpeg-location',BIN,'--js-runtimes','deno:'+str(BIN/'deno.exe')]

def source(req):
    url=req['url']
    u=urllib.parse.urlsplit(url)
    if not u.hostname or u.scheme not in ('http','https') or u.username or re.search(r'[\x00-\x20]',url) or len(url)>16384:
        raise ValueError('Недопустимый адрес записи.')
    return url

def inspect(req):
    playlist=req.get('playlist')
    args=['--flat-playlist','--yes-playlist','--playlist-end','100'] if playlist else ['--no-playlist']
    info=json.loads(run(tool()+args+['-J','--',source(req)],timeout=70))
    if playlist:
        items=[dict(index=i+1,title=str(x.get('title','Запись'))[:110]) for i,x in enumerate(info.get('entries',[])[:100]) if x]
        if not items:raise ValueError('По этому адресу нет списка воспроизведения.')
        return dict(items=items)
    v,a=[],[]
    for f in reversed(info.get('formats',[])):
        code=str(f.get('format_id',''))
        if f.get('has_drm') or not re.fullmatch(r'[\w.-]{1,60}',code):continue
        size=f.get('filesize') or f.get('filesize_approx')
        suffix=' · ≈%.1f МБ'%(size/1048576) if size else ''
        height=f.get('height') or 0
        codec=f.get('vcodec') or ''
        if codec!='none' and (height or codec):
            label='%sp · %s FPS · %s'%(height or '?',f.get('fps') or '?',codec.split('.')[0])
            v.append(dict(id=code,label=label+suffix,height=height))
        if f.get('acodec') not in ('none',None) and not height:
            label='%s · %s · %d кбит/с'%(f.get('language') or 'Аудио',f['acodec'],f.get('abr') or 0)
            a.append(dict(id=code,label=label+suffix))
    return dict(video=v[:120],audio=a[:100])

def progress(req,text):
    send(id=req['id'],progress=text[:150])

def download(req,work):
    args=tool()+['--newline','--progress','--progress-template','download:PROG %(progress._percent_str)s · %(progress._speed_str)s',
                 '--print','after_move:FILE %(filepath)j','--no-simulate','--continue','-o','%(title).65B [%(id).32B].%(ext)s']
    mode=req.get('mode')
    fmt,track=req.get('format') or 'best',req.get('track') or 'best'
    if any(not re.fullmatch(r'[\w.-]{1,60}',x) for x in (fmt,track)):raise ValueError('Неизвестный формат.')
    aud='ba' if track=='best' else track
    if mode=='video':
        spec='bv*' if fmt=='best' and track=='best' else 'bv' if fmt=='best' else fmt
        expr=spec+'+'+aud
        if track=='best':expr+='/'+('b/bv' if fmt=='best' else fmt)
        args+=['-f',expr,'-S','res,ext:mp4:m4a','--merge-output-format','mp4/mkv']
    elif mode in ('mp3','m4a','source'):
        args+=['-f',aud+('/b' if track=='best' else ''),'-x','--audio-format',mode if mode!='source' else 'best','--audio-quality','2']
    else:raise ValueError('Выберите формат.')
    if req.get('playlist'):
        indices=req.get('indices',[])
        if not indices or not all(type(x)==int and 1<=x<=100 for x in indices):raise ValueError('Выберите записи.')
        args+=['--yes-playlist','--playlist-items',','.join(map(str,indices))]
    else:args+=['--no-playlist']
    args+=['--',source(req)]
    files=[]
    while True:
        if CANCEL.is_set():raise ValueError('Отменено')
        if PAUSE.is_set():time.sleep(.25);continue
        proc=sp.Popen(list(map(str,args)),cwd=work,creationflags=CREATE,stdin=sp.DEVNULL,stderr=sp.STDOUT,
                      stdout=sp.PIPE,text=True,encoding='utf8',errors='replace')
        def read(pipe):
            for line in pipe:
                if line.startswith('PROG '):progress(req,line[5:].strip())
                if line.startswith('FILE '):
                    f=Path(json.loads(line[5:].strip())).resolve()
                    if f.parent==work.resolve() and f.is_file() and f not in files:files.append(f)
        t=threading.Thread(target=read,args=(proc.stdout,),daemon=True)
        t.start()
        interrupted=False
        while proc.poll() is None:
            if CANCEL.is_set() or PAUSE.is_set():
                interrupted=True
                sp.run(['taskkill.exe','/PID',str(proc.pid),'/T','/F'],creationflags=CREATE,
                       stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
                proc.wait(timeout=10)
                break
            time.sleep(.15)
        t.join(timeout=3)
        if CANCEL.is_set():raise ValueError('Отменено')
        if interrupted:
            progress(req,'На паузе')
            continue
        if proc.returncode or not files:raise ValueError('Источник не отдал запись в выбранном формате.')
        for file in files:
            if file.suffix.lower() not in {'.mp4','.webm','.mkv','.mp3','.m4a','.opus','.ogg','.flac','.wav','.mov','.aac','.ts','.m4v','.avi','.mka'}:
                raise ValueError('Неподдерживаемый тип файла.')
            if not run([BIN/'ffprobe.exe','-v','error','-select_streams','V:0' if mode=='video' else 'a:0',
                        '-show_entries','stream=index','-of','csv=p=0',file]).strip():
                raise ValueError('В записи нет нужной дорожки.')
        return files

def render(req,source,work):
    cues=req['captions']
    if not cues or len(cues)>6000:raise ValueError('Нет реплик или запись слишком длинная.')
    progress(req,'Подготовка звуковой дорожки')
    path=work/'mix.wav'
    pos=0
    with wave.open(str(path),'wb') as out:
        out.setparams((1,2,22050,0,'NONE',''))
        for i,cue in enumerate(cues):
            if CANCEL.is_set():raise ValueError('Отменено')
            while PAUSE.is_set() and not CANCEL.is_set():time.sleep(.2)
            start=int(cue['start']*22050)
            if start<0 or start>22050*36000:raise ValueError('Недопустимое время реплики.')
            end=min(cue['end'],cues[i+1]['start'] if i+1<len(cues) else cue['end'])
            target=int(end*22050)-start
            if target<100:continue
            selected=cue.get('voice') or req['voice']
            if selected=='none':selected='auto'
            data,_=speak(cue['translation'][:2000],req['target'],selected,req['options'])
            f=work/'line.wav';f.write_bytes(data)
            raw=run([BIN/'ffmpeg.exe','-v','error','-i',f,'-ar','22050','-ac','1','-f','s16le','-'])
            if len(raw)//2>target:
                raw=run([BIN/'ffmpeg.exe','-v','error','-i',f,'-af','atempo=%.5f'%(len(raw)/2/target),
                         '-ar','22050','-ac','1','-f','s16le','-'])[:target*2]
            while pos<start:
                n=min(start-pos,22050*10);out.writeframesraw(bytes(n*2));pos+=n
            out.writeframesraw(raw);pos+=len(raw)//2
            progress(req,'Озвучено %s из %s'%(i+1,len(cues)))
    result=work/(source.stem+' — '+req['target']+'.mkv')
    v=max(0,min(1,float(req['volume'])))
    # Duck the underlying mix only during voiced passages.
    mix='[1:a]asplit[side][voice];[0:a][side]sidechaincompress=threshold=0.01:ratio=10:release=450[duck];[duck][voice]amix=inputs=2:duration=first:normalize=0:weights=1 1[m]'
    mix=mix.replace('[1:a]asplit','[1:a]apad,asplit').replace('ratio=10','ratio=%.2f'%(1+(1-v)*15))
    run([BIN/'ffmpeg.exe','-v','error','-i',source,'-i',path,'-filter_complex',mix,'-map','0:v:0','-map','[m]',
         '-map','0:a:0','-c:v','copy','-c:a:0','aac','-c:a:1','copy','-metadata:s:a:0','title=HrenOvium',
         '-metadata:s:a:1','title=Original','-disposition:a:0','default','-disposition:a:1','0','-shortest',result],timeout=7200)
    return result

def process(req):
    action=req['action']
    if action=='status':
        local=(MODELS/'en-ru').exists()
        parts=[s for s,p in [('Загрузка',BIN/'yt-dlp.exe'),('Распознавание',MODELS/'whisper/model.bin'),
                              ('Перевод',MODELS/'en-ru'),('CUDA',GPU/'cublas64_12.dll')] if p.exists()]
        return dict(summary=' · '.join(parts) or 'Дополнительные компоненты не выбраны.',local=local,
                    voices=list(neural())+list(system_voices()))
    if action in ('manage','update'):
        sp.Popen([str(CORE/'Components.exe'),'--manage' if action=='manage' else '--update'],cwd=BASE,
                 stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
        return dict(message='Открыто окно компонентов.')
    if action=='clear':
        with db() as con:con.execute('delete from clips')
        return dict(message='Кеш очищен.')
    if action in ('translate','listen'):return phrase(req)
    if action=='probe':return inspect(req)
    if action in ('save','render'):
        dest=downloads()
        dest.mkdir(exist_ok=True,parents=True)
        try:
            with tempfile.TemporaryDirectory(dir=dest,prefix='.media-') as name:
                work=Path(name)
                files=download(req,work)
                if action=='render':files=[render(req,files[0],work)]
                for file in files:
                    for i in range(10000):
                        target=dest/(file.stem+(' (%s)'%i if i else '')+file.suffix)
                        try:file.rename(target);break
                        except FileExistsError:continue
                    else:raise IOError('Name collision')
                return dict(file=target.name if len(files)==1 else str(len(files))+' файлов')
        finally:
            CANCEL.clear();PAUSE.clear()
    raise ValueError('Команда не поддерживается.')

def main():
    # Initialize the numerical runtime before COM and the blocking stdin reader.
    import numpy, ctranslate2
    threading.Thread(target=reader,daemon=True).start()
    while (req:=jobs.get()) is not None:
        try:send(id=req['id'],**process(req))
        except ValueError as ex:
            msg=str(ex)
            send(id=req.get('id'),error=msg[:170] if re.match('[А-ЯЁ]',msg) else 'Не удалось обработать запись.')
        except Exception as ex:
            send(id=req.get('id'),error='Ошибка обработки ('+type(ex).__name__+'). Проверьте выбранные компоненты.')
if __name__=='__main__':main()
