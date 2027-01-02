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

def read_packet(limit):
    header = sys.stdin.buffer.read(4)
    if len(header) != 4:
        return None
    length = struct.unpack('<I',header)[0]
    if not 0 < length < limit:
        return None
    raw = sys.stdin.buffer.read(length)
    if len(raw) != length:
        return None
    data = json.loads(raw)
    if isinstance(data,dict) and isinstance(data.get('action'),str):
        return data


def reader(first, limit):
    try:
        data = first
        while data is not None:
            act=data['action']
            if act=='cancel':CANCEL.set()
            elif act=='pause':PAUSE.set()
            elif act=='resume':PAUSE.clear()
            else:
                try:jobs.put_nowait(data)
                except queue.Full:send(id=data.get('id'),error='Занято. Повторите позже.')
            data = read_packet(limit)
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
        # Translate a standalone reply, not the beginning of a greeting
        # or an invitation. Explicit glossary matches still take priority.
        if a=='en' and b=='ru' and src=='en' and not terms:
            reply=re.fullmatch(r"you(?:\s+are|['’]re)\s+(?:(?:very|most)\s+)?welcome([.!…]?)",s.strip(),re.I)
            if reply:return 'Пожалуйста'+reply[1]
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

VOCA=('ru-voca-f','ru-voca-m')

def compact_voices():
    return list(VOCA) if all((VOICES/'voca'/name).is_file()
        for name in ('model.json','model.onnx','omograph.onnx')) else []

@functools.lru_cache(maxsize=1)
def compact_tts():
    # Both speakers share one network. tiny-voca-ru 0.2.3 constructs an ORT
    # session without a thread budget. Set one here without changing global
    # ORT defaults, other models or the installed Python package.
    import onnxruntime as ort
    from tiny_voca_ru.infer import OnnxSynthesizer
    from tiny_voca_ru.frontend.symbols import SYMBOLS
    from tiny_voca_ru.frontend.stress import FullStress
    root=VOICES/'voca'
    class LocalSynthesizer(OnnxSynthesizer):
        def __init__(self):
            meta=json.loads((root/'model.json').read_text('utf8'))
            if list(meta.get('symbols',()))!=list(SYMBOLS):
                raise ValueError('Обновите компонент «Голоса для озвучки».')
            self.sample_rate=int(meta['sample_rate'])
            self.hop=int(meta['hop'])
            self.voices=tuple(meta['voices'])
            self.max_tokens=int(meta['max_tokens'])
            self.max_frames=int(meta['max_frames'])
            options=ort.SessionOptions()
            options.intra_op_num_threads=2
            options.inter_op_num_threads=1
            for pool in ('intra_op','inter_op'):
                options.add_session_config_entry('session.'+pool+'.allow_spinning','0')
            self.session=ort.InferenceSession(str(root/'model.onnx'),options,providers=['CPUExecutionProvider'])
            self._input_names={i.name for i in self.session.get_inputs()}
    return LocalSynthesizer(),FullStress(root/'omograph.onnx',local_files_only=True)

# Compact two-voice casting. All statistics are transient for one native
# connection. Do not retain waveforms, infer identity or persist voiceprints.
actors=[]
last_cast=0
def speech_shape(pcm):
    import numpy as np
    if len(pcm)>320000 or len(pcm)%2 or len(pcm)<6400:return
    src=np.frombuffer(pcm,'<i2').astype('float32')/32768
    # Short overlapping windows. Measure the period after smoothing the
    # spectrum and compensate for the autocorrelation of the Hann window.
    width=768
    frames=np.lib.stride_tricks.sliding_window_view(src,width)[::320]
    power=np.mean(frames**2,axis=1)
    frames=frames[power>max(1.6e-5,float(np.quantile(power,.90))*.04)]
    if len(frames)<7:return
    window=np.hanning(width).astype('float32')
    frames=(frames-frames.mean(axis=1,keepdims=True))*window
    freq=np.fft.rfftfreq(2048,d=1/16000.)
    shape=np.abs(np.fft.rfft(frames,n=2048,axis=1))**2
    low=shape*np.exp(-((freq/910.)**2))[None,:]
    ac=np.fft.irfft(low,n=2048,axis=1)[:,:240].copy()
    norm=np.correlate(window,window,'full')[width-1:width+239]
    ac/=np.maximum(ac[:,:1]*norm[None,:]/norm[0],1.e-9)
    q=ac[:,45:230]
    candidate=np.where((q>=ac[:,44:229])&(q>ac[:,46:231])&(q>.51),q,-2.)
    # Prefer the fundamental when a similarly strong subharmonic exists.
    best=(candidate-np.arange(185)[None,:]*.00065).argmax(axis=1)
    keep=candidate[np.arange(len(frames)),best]>.51
    if int(keep.sum())<6 or keep.mean()<.14:return
    pitch=16000./(best[keep]+45)
    hz=float(np.median(pitch))
    notes=12*np.log2(pitch/hz)
    if np.median(np.abs(notes))>5.5:return
    # Average broad, level-independent bands for a second cue when
    # similar speakers differ in timbre. No waveform leaves this process.
    bands=np.array([shape[keep,a:b].sum(axis=1) for a,b in
        ((13,42),(42,90),(90,157),(157,240),(240,340),(340,480))])
    spectrum=np.log(bands+1e-5)
    color=np.median(spectrum-spectrum.mean(axis=0),axis=1)
    return hz,color

def cast_voice(pcm):
    import numpy as np
    global last_cast
    measured=speech_shape(pcm)
    if measured is None:return (last_cast,0)
    hz,color=measured
    # Allocate one of two presentation voices. These are roles, never
    # claims about the original speaker's identity, age or sex.
    distances=[abs(12*np.log2(hz/base))+.8*min(3.,float(np.mean(abs(color-timbre))))
               for base,timbre,_,_ in actors]
    best=int(np.argmin(distances)) if actors else 0
    if not actors or (len(actors)==1 and distances[best]>4.35):
        index=1-int(actors[0][2]) if actors else int(hz<161)
        actors.append([hz,color,index,1])
        last_cast=index
        return index,len(actors)
    base,timbre,index,count=actors[best]
    if distances[best]<3.8:
        part=1/min(8,count+1)
        actors[best]=[base+(hz-base)*part,timbre+(color-timbre)*part,index,count+1]
    last_cast=index
    return index,best+1

def compact_speech(text,voice):
    # Keep one utterance for normal phrases. Use stronger boundaries only
    # when there is a complete sentence followed by a new phrase.
    parts=re.split(r'(?<=[?!.…])\s+(?=[А-ЯЁA-Z])',text,maxsplit=4)
    if len(parts)==1 or len(text)>350 or any(len(p)<4 for p in parts):
        return compact_phrase(text,voice)
    rate=compact_tts()[0].sample_rate
    body=bytearray()
    last=''
    for part in parts:
        data=compact_phrase(part,voice)
        if not data:continue
        if body:body.extend(bytes(2*int(rate*(.155 if last in '?!' else .115))))
        with wave.open(io.BytesIO(data),'rb') as current:
            body.extend(current.readframes(current.getnframes()))
        last=part[-1]
    return wav(bytes(body),rate) if body else b''

def compact_phrase(text,voice):
    import numpy as np
    from tiny_voca_ru.frontend import NothingToPronounce
    synth,stress=compact_tts()
    try:
        result=synth.synthesize(text,voice='M' if voice==VOCA[1] else 'F',stress=stress,
            pitch_range=1.20 if '?' in text else 1.16 if '!' in text else 1.08,
            speed=.975 if text.endswith(('?', '…')) else 1.0,
            pause_seconds=.12 if any(ch in text for ch in ',—;:') else .09,peak=.94)
    except NothingToPronounce:
        return b''
    samples=result.audio
    # Keep consonants and breaths, discard only the model's blank margins.
    sound=np.flatnonzero(np.abs(samples)>.002)
    if not len(sound):return b''
    rate=result.sample_rate
    samples=samples[max(0,sound[0]-rate//30):sound[-1]+rate//12]
    return wav((np.clip(samples,-1,1)*32767).astype('<i2').tobytes(),rate)

def fit_tempo(data,rate,span):
    """Time-stretch 16-bit mono PCM, retaining pitch and natural short pauses."""
    if not data or data[:4]!=b'RIFF':return data
    try:
        with wave.open(io.BytesIO(data),'rb') as f:
            if f.getnchannels()!=1 or f.getsampwidth()!=2:return data
            hz=f.getframerate()
            duration=f.getnframes()/hz
            # A small headroom makes the tail independent of the UI update interval.
            target=max(.35,span/rate-.055) if span else duration/rate
            tempo=min(1.7,max(.8,min(1.5,rate),duration/target))
            if duration<.24 or abs(tempo-1)<.025:return data
            raw=f.readframes(f.getnframes())
    except (wave.Error,EOFError):
        return data
    import av,numpy as np
    from fractions import Fraction
    frame=av.AudioFrame.from_ndarray(np.frombuffer(raw,dtype='<i2').reshape((1,-1)),format='s16',layout='mono')
    frame.sample_rate=hz
    frame.time_base=Fraction(1,hz)
    frame.pts=0
    graph=av.filter.Graph()
    src=graph.add_abuffer(sample_rate=hz,format='s16',layout='mono',time_base=frame.time_base)
    change=graph.add('atempo',f'{tempo:.5f}')
    sink=graph.add('abuffersink')
    src.link_to(change)
    change.link_to(sink)
    graph.configure()
    src.push(frame)
    src.push(None)
    chunks=[]
    try:
        while True:
            chunks.append(sink.pull().to_ndarray().tobytes())
    except (av.error.EOFError,av.error.BlockingIOError):
        pass
    return wav(b''.join(chunks),hz) if chunks else data

@functools.lru_cache(maxsize=2)
def piper(path):
    from piper_tts import PiperVoice
    return PiperVoice.load(path)

def voice_for(voice,dst,speaker=''):
    if voice not in ('auto','multi'):return voice
    choices=compact_voices() if dst=='ru' else []
    if choices:
        index=speakers.setdefault(speaker,len(speakers)) if voice=='multi' and speaker else 0
        return choices[index%len(choices)]
    choices=sorted(n for n in neural() if n.startswith(dst+'_'))
    import locale
    for name,v in system_voices().items():
        code=int(v.GetAttribute('Language').split(';')[0],16)
        if locale.windows_locale.get(code,'').startswith(dst):choices.append(name)
    if not choices:raise ValueError('Нет голоса для этого языка. Добавьте голос или выберите «Только субтитры».')
    index=speakers.setdefault(speaker,len(speakers)) if voice=='multi' and speaker else 0
    return choices[index%len(choices)]

def speak(text,dst,voice,c,speaker=''):
    if voice=='none':return b'',voice
    if c.get('mode')=='cloud' and voice not in VOCA:
        return online(c,'/audio/speech',{'model':'tts-1','input':text,'voice':'alloy','response_format':'wav'}),'alloy'
    voice=voice_for(voice,dst,speaker)
    if voice in VOCA:
        if dst!='ru':raise ValueError('Этот голос доступен для русского перевода.')
        if not compact_voices():raise ValueError('Обновите компонент «Голоса для озвучки».')
        return compact_speech(text,voice),voice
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

# Local two-person narration only. An English first-person past tense
# often lacks agreement cues present in Russian. Limit the adjustment to
# short unambiguous clauses and the role already selected for narration.
_FIRST_PERSON_PAST={
    'saw':('видел','увидел','заметил'),
    'found':('нашёл','нашел','обнаружил'),
    'heard':('слышал','услышал'),
    'took':('взял','забрал'),
    'bought':('купил','приобрёл','приобрел'),
    'left':('оставил','забыл'),
    'lost':('потерял','утратил'),
    'made':('сделал','изготовил','создал'),
    'read':('прочитал','читал'),
    'wrote':('написал','писал'),
    'sent':('послал','отправил','прислал'),
    'opened':('открыл','открывал'),
    'closed':('закрыл','закрывал'),
    'checked':('проверил','проверял'),
    'finished':('закончил','завершил'),
    'tried':('пробовал','попробовал'),
    'forgot':('забыл',),
    'remembered':('вспомнил','помнил'),
    'understood':('понял','понимал'),
}

def agree_role(text,translation,voice):
    if voice not in VOCA:return translation
    # Restrict the subject, object, optional location and sentence boundary.
    # Preserve reported speech, self-descriptions, other subjects, multiple
    # predicates and verbs without a known corresponding English form.
    src=re.fullmatch(r"I ([a-z]+) (?:it|them|this|that)(?: (?:at|in|on|under|near|by|from|to|behind|before|after) (?:the |a |my |your )?[a-z]+(?: [a-z]+){0,2}| (?:earlier|here|there|today|yesterday|already))?[.!…]?",text.strip(),re.I)
    if not src or re.search(r'\b(and|or|but|as|when|who|that I|while|if|because|so)\b',text,re.I):return translation
    verbs=_FIRST_PERSON_PAST.get(src[1].lower(),())
    target=re.fullmatch(r"(Я )([а-яё]+)( (?:это|его|её|ее|их)(?: [а-яёА-ЯЁ-]+){0,6}[.!…]?)",translation)
    if not target or re.search(r'\b(?:и|или|но|а|как|когда|если|затем|потом)\b',translation,re.I):return translation
    for stem in verbs:
        # Some verbs also change the stem vowel or stress (нашёл/нашла).
        feminine='нашла' if stem in ('нашёл','нашел') else (
            'приобрела' if stem in ('приобрёл','приобрел') else stem+'а')
        if target[2] in (stem,feminine):
            return target[1]+(feminine if voice==VOCA[0] else stem)+target[3]
    return translation

def phrase(req):
    c=req.get('options',{})
    src=req.get('source','auto')
    dst=req['target']
    rate=max(.25,min(4.,float(req.get('rate') or 1.)))
    span=max(0.,min(120.,float(req.get('span') or 0.)))
    choice=req.get('voice','auto')
    role=0
    pcm=base64.b64decode(req['pcm'],validate=True) if req['action']=='listen' else None
    if c.get('mode')!='cloud' and choice in ('auto','multi'):
        if choice=='multi' and dst=='ru' and compact_voices() and pcm and not req.get('speaker'):
            index,role=cast_voice(pcm)
            choice=VOCA[index]
        else:
            multi=choice=='multi'
            choice=voice_for(choice,dst,req.get('speaker',''))
            if multi and req.get('speaker') in speakers:role=speakers[req['speaker']]+1
    key=hashlib.sha256(json.dumps(['v27c',choice,rate,span,role]+[req.get(k) for k in ('pcm','text','target','source','speaker','voice')]+
        [c.get(k) for k in ('mode','engine','server','glossary')],ensure_ascii=False).encode()).hexdigest()
    if c.get('cache'):
        with db() as con:
            row=con.execute('select value from clips where id=?',(key,)).fetchone()
            if row:return json.loads(row[0])
    if req['action']=='listen':
        text,src=recognize(pcm,src,c)
    else:text=req['text']
    text=text[:2000].strip()
    if not text:return {'text':''}
    translation=convert(text,src,dst,c)
    if (pcm and src=='en' and dst=='ru' and role and req.get('voice')=='multi'
            and not req.get('speaker') and not c.get('glossary','').strip()
            and c.get('mode','local')=='local'):
        translation=agree_role(text,translation,choice)
    audio,voice=speak(translation,dst,choice,c,req.get('speaker',''))
    if audio and (span or rate!=1):
        audio=fit_tempo(audio,rate,span)
    if len(audio)>680000:raise ValueError('Слишком длинная реплика. Выберите режим субтитров.')
    result=dict(text=text,translation=translation,voice=voice,role=role,audio=base64.b64encode(audio).decode(),timed=True)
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

@functools.lru_cache(maxsize=4)
def prepare_speech(device,source,target,voice,local_translation):
    use_gpu=device=='cuda' or (device=='auto' and GPU.is_dir())
    if (MODELS/'whisper/model.bin').is_file():
        try:
            model=asr('cuda' if use_gpu else 'cpu')
            # On the GPU the first inference pays the driver/kernel setup.
            # Do not keep a CPU busy transcribing silence just to warm it up.
            if use_gpu:
                import numpy as np
                list(model.transcribe(np.zeros(16000,dtype=np.float32),language='en',beam_size=1,
                      without_timestamps=True,temperature=0,max_new_tokens=2)[0])
        except (RuntimeError,OSError):
            if device=='auto':asr('cpu')
    if local_translation and target in LANG and source!=target:
        pairs=[]
        if source in LANG and source!='en':pairs.append(source+'-en')
        if target!='en':pairs.append('en-'+target)
        for pair in pairs:
            if (MODELS/pair).is_dir():translator(pair)
    if target=='ru' and voice in (*VOCA,'auto','multi') and compact_voices():
        compact_speech('Привет.',voice if voice in VOCA else VOCA[0])

def process(req):
    action=req['action']
    if action=='status':
        local=(MODELS/'en-ru').exists()
        parts=[s for s,p in [('Загрузка',BIN/'yt-dlp.exe'),('Распознавание',MODELS/'whisper/model.bin'),
                              ('Перевод',MODELS/'en-ru'),('CUDA',GPU/'cublas64_12.dll')] if p.exists()]
        return dict(summary=' · '.join(parts) or 'Дополнительные компоненты не выбраны.',local=local,
                    voices=compact_voices()+list(neural())+list(system_voices()),timed=True)
    if action=='prepare':
        global last_cast
        last_cast=0
        actors.clear()
        speakers.clear()
        # Called only within an explicitly started translation. The short
        # synthetic inputs initialise lazy kernels locally and are discarded.
        cfg=req.get('options',{})
        if cfg.get('mode')!='cloud':
            prepare_speech(cfg.get('device','auto'),req.get('source','auto'),req.get('target'),
                           req.get('voice','auto'),cfg.get('mode')!='hybrid')
        return dict(ready=True)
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

# Record.html opens a dedicated native port. One transfer, one outstanding
# packet, no file names, URLs, preset strings or command fragments from JS.
CLIP_CHUNK = 192 * 1024
CLIP_INPUT_MAX = 512 * 1024**2
CLIP_SAMPLE_MAX = 8_000_000
CLIP_MAX_MS = 30 * 60 * 1000


class ClipCancelled(Exception):
    pass


class ClipSession:
    def __init__(self, request):
        self.id = request['id']
        if not isinstance(self.id, str) or not re.fullmatch(r'[0-9a-f-]{36}', self.id):
            raise ValueError('Не удалось начать обработку.')
        self.validate(request, 'clip.begin', 'bytes', 'start', 'end', 'limit', 'sample', 'sampleMs')
        if any(type(request[k]) is not int for k in ('bytes','start','end','limit','sample','sampleMs')):
            raise ValueError('Проверьте границы и размер файла.')
        self.size = request['bytes']
        self.start, self.end = request['start'], request['end']
        self.limit, self.sample = request['limit'], request['sample']
        if not 0 < self.size <= CLIP_INPUT_MAX:
            raise ValueError('Выберите видео до 512 МиБ.')
        if not (0 <= self.start < self.end <= CLIP_MAX_MS and self.end-self.start >= 250):
            raise ValueError('Выделите от 0,25 секунды до 30 минут.')
        if not 0 <= self.limit <= 500:
            raise ValueError('Задайте размер от 1 до 500 МБ.')
        sample_ms = request['sampleMs']
        if ((self.sample == -1 and sample_ms != 0) or (self.sample != -1 and
                (sample_ms not in (1000,2000,4000) or not self.start <= self.sample <= self.end-250))):
            raise ValueError('Выберите точку просмотра внутри отрывка.')
        self.preview = self.sample != -1
        self.offset = self.sample if self.preview else self.start
        self.length = min(sample_ms, self.end-self.offset) if self.preview else self.end-self.start
        self.cap = CLIP_SAMPLE_MAX if self.preview else self.limit*1_000_000 or CLIP_INPUT_MAX

    def validate(self, req, action, *fields):
        if (set(req) != {'action','id',*fields} or req['action'] != action or
                req['id'] != self.id):
            raise ValueError('Передача прервана. Попробуйте ещё раз.')

    def reply(self, **kw):
        send(id=self.id, **kw)

    @staticmethod
    def check():
        if CANCEL.is_set():
            raise ClipCancelled()

    def receive(self, action, *fields):
        deadline = time.monotonic()+60
        while time.monotonic() < deadline:
            self.check()
            try:
                req = jobs.get(timeout=0.2)
            except queue.Empty:
                continue
            if req is None:
                jobs.put_nowait(None)
                raise ClipCancelled()
            self.validate(req, action, *fields)
            return req
        raise ValueError('Передача приостановилась. Повторите сохранение.')

    def upload(self):
        count = 0
        with self.source.open('xb') as f:
            self.reply(kind='ready', chunk=CLIP_CHUNK)
            while count < self.size:
                req = self.receive('clip.chunk', 'offset', 'data')
                block = req['data']
                want = min(CLIP_CHUNK, self.size-count)
                if (type(req['offset']) is not int or req['offset'] != count or
                        not isinstance(block, str) or len(block) != 4*((want+2)//3)):
                    raise ValueError('Нарушена последовательность частей видео.')
                data = base64.b64decode(block, validate=True)
                if len(data) != want:
                    raise ValueError('Часть видео повреждена.')
                f.write(data)
                count += want
                self.reply(kind='ack', received=count)
        self.receive('clip.finish')
        with self.source.open('rb') as f:
            header = f.read(12)
        if header.startswith(b'\x1aE\xdf\xa3'):
            self.fmt = 'matroska'
        elif header[4:8] == b'ftyp':
            self.fmt = 'mov'
        else:
            raise ValueError('Откройте видео в формате MP4 или WebM.')

    def invoke(self, name, path, fmt, args, timeout, report=False):
        self.check()
        # stdin is a seekable file. Restrict demuxing to that descriptor, even
        # for containers with external references. The only output is our own.
        command = [str(BIN/(name+'.exe')), '-hide_banner','-v','error',
                   '-max_alloc','134217728', '-max_streams','8',
                   '-probesize','12000000','-analyzeduration','5000000',
                   '-protocol_whitelist','fd','-codec_whitelist',
                   'h264,vp8,vp9,opus,aac,vorbis,libdav1d,av1,hevc',
                   '-max_pixels','9437184','-threads','2','-f',fmt,*args]
        log = self.work/'report'
        with path.open('rb') as src, log.open('wb') as out:
            p = sp.Popen(command, cwd=self.work, stdin=src, stdout=out,
                         stderr=sp.DEVNULL, creationflags=CREATE)
            deadline = time.monotonic()+timeout
            last = -1
            heartbeat = time.monotonic()
            try:
                while p.poll() is None:
                    self.check()
                    if time.monotonic() >= deadline:
                        raise ValueError('Обработка заняла слишком много времени. Сократите отрывок.')
                    written = log.stat().st_size
                    if written > 1_000_000:
                        raise ValueError('Не удалось проверить видео.')
                    if report:
                        if self.output.exists() and self.output.stat().st_size > self.cap+2_000_000:
                            raise OverflowError()
                        with log.open('rb') as current:
                            current.seek(max(0,written-2048))
                            position = re.findall(rb'out_time_us=(\d+)',current.read(2048))
                        if time.monotonic() - heartbeat >= 15:
                            self.reply(progress='Кодируем видео',percent=max(0,last))
                            heartbeat = time.monotonic()
                        if position:
                            percent = min(99, int(position[-1])//(self.length*10))
                            if percent != last:
                                self.reply(progress='Кодируем видео', percent=percent)
                                last = percent
                    CANCEL.wait(0.18)
            finally:
                if p.poll() is None:
                    p.kill()
                p.wait()
            self.check()
            if p.returncode:
                raise ValueError('Не удалось обработать дорожки. Попробуйте другой MP4 или WebM.')
        if log.stat().st_size > 1_000_000:
            raise ValueError('Не удалось проверить видео.')
        return log.read_bytes()

    def probe(self, path, fmt):
        raw = self.invoke('ffprobe', path, fmt, [
            '-show_entries','format=duration:stream=codec_name,codec_type,width,height,duration:stream_disposition=attached_pic',
            '-of','json','-i','fd:'], 25)
        info = json.loads(raw)
        streams = info.get('streams', [])
        video = next((s for s in streams if s.get('codec_type') == 'video'
                      and not s.get('disposition',{}).get('attached_pic')), None)
        audio = next((s for s in streams if s.get('codec_type') == 'audio'), None)
        if not video or video.get('codec_name') not in ('h264','vp8','vp9','av1','hevc'):
            raise ValueError('В этом файле нет поддерживаемой видеодорожки.')
        if audio and audio.get('codec_name') not in ('opus','aac','vorbis'):
            raise ValueError('Звуковая дорожка не поддерживается. Откройте видео с AAC, Opus или Vorbis.')
        width, height = video.get('width',0), video.get('height',0)
        if (min(width,height) < 16 or max(width,height) > 4096 or
                width*height > 9437184):
            raise ValueError('Откройте видео с разрешением до 4096 × 2304.')
        duration = round(float(info.get('format',{}).get('duration',0))*1000)
        if not 0 < duration <= CLIP_MAX_MS+200:
            raise ValueError('Откройте видео до 30 минут с известной длительностью.')
        return video, audio, duration

    def encode(self, rate, sound_rate, height):
        # Seek after opening WebM. Live MediaRecorder output has no cue index.
        start = '%.3f' % (self.offset/1000)
        args = ['-nostdin','-xerror','-nostats','-progress','pipe:1']
        if self.fmt == 'mov':
            args += ['-enable_drefs','0','-use_absolute_path','0','-ss',start]
        args += ['-i','fd:']
        if self.fmt != 'mov':
            args += ['-ss',start]
        # Keep portrait and landscape in the same pixel budget. Never upscale.
        width = height*16//9
        scale = ("scale=w='min(iw,if(gte(iw,ih),%d,%d))':"
                 "h='min(ih,if(gte(iw,ih),%d,%d))':"
                 "force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1"
                 % (width,height,height,width))
        args += ['-t','%.3f' % (self.length/1000),'-map','0:V:0','-map','0:a:0?',
                 '-sn','-dn','-map_metadata','-1','-map_chapters','-1',
                 '-filter_threads','2','-vf',scale+',fps=30',
                 '-c:v','libx264','-preset','veryfast','-threads','2',
                 '-pix_fmt','yuv420p','-crf','20' if rate else '18']
        if rate:
            args += ['-maxrate',str(rate),'-bufsize',str(rate)]
        if sound_rate:
            args += ['-c:a','aac','-b:a',str(sound_rate),'-ac','2','-ar','48000']
        args += ['-movflags','+faststart','-f','mp4','-n',str(self.output)]
        self.invoke('ffmpeg',self.source,self.fmt,args,1200,True)

    def convert(self):
        self.reply(progress='Проверяем дорожки')
        video, audio, duration = self.probe(self.source,self.fmt)
        if self.end > duration+200:
            raise ValueError('Граница выходит за конец видео. Сдвиньте её влево.')
        seconds = (self.end-self.start)/1000
        total = int((self.limit*1_000_000-16000)*8*0.94/seconds)-8000
        sound_rate = (64000 if self.limit and total < 800000 else 128000) if audio else 0
        rate = min(8_000_000,total-sound_rate) if self.limit else 0
        for attempt in range(3):
            if self.limit and rate < 170000:
                raise ValueError('При таком размере детали будут неразличимы. Увеличьте лимит или сократите отрывок.')
            height = (2160 if not rate else 1080 if rate >= 3600000 else
                      720 if rate >= 1700000 else 540 if rate >= 850000 else
                      480 if rate >= 450000 else 360)
            self.output.unlink(missing_ok=True)
            self.reply(progress='Подбираем меньший размер' if attempt else 'Кодируем видео')
            try:
                self.encode(rate, sound_rate, height)
                size = self.output.stat().st_size
            except OverflowError:
                size = self.cap+2_000_000
            if 0 < size <= self.cap:
                break
            if not self.limit or self.preview:
                raise ValueError('Слишком большой пример. Выберите 1 секунду или задайте лимит.' if self.preview else
                                 'Слишком большой результат. Сократите отрывок или задайте лимит.')
            rate = int(rate*0.87*self.cap/size)
        else:
            raise ValueError('Не удалось уложиться в лимит. Увеличьте его или сократите отрывок.')
        self.reply(progress='Проверяем готовый файл')
        result, soundtrack, ms = self.probe(self.output,'mov')
        if (result['codec_name'] != 'h264' or abs(ms-self.length)>120 or
                abs(round(float(result.get('duration',0))*1000)-self.length)>120 or
                bool(soundtrack) != bool(audio)):
            raise ValueError('Длина или состав дорожек изменились. Копия не сохранена.')
        return dict(bytes=size, ms=ms, width=result['width'], height=result['height'],
                    audio=bool(soundtrack))

    def run(self):
        if not all((BIN/file).is_file() for file in ('ffmpeg.exe','ffprobe.exe')):
            self.reply(error='Нажмите «Выбрать компоненты» и включите «Видео и музыка».', components=True)
            return
        dest = BASE if self.preview else downloads()
        dest.mkdir(parents=True,exist_ok=True)
        with tempfile.TemporaryDirectory(dir=BASE,prefix='.clip-in-') as name, \
             tempfile.TemporaryDirectory(dir=dest,prefix='.clip-out-') as output:
            self.work = Path(name)
            self.source = self.work/'input'
            self.output = Path(output)/'copy.mp4'
            self.upload()
            meta = self.convert()
            self.check()
            if self.preview:
                self.reply(kind='sample', **meta)
                count = 0
                with self.output.open('rb') as src:
                    while count < meta['bytes']:
                        req = self.receive('clip.pull','offset')
                        if type(req['offset']) is not int or req['offset'] != count:
                            raise ValueError('Передача примера прервана.')
                        block = src.read(CLIP_CHUNK)
                        if not block:
                            raise ValueError('Не удалось прочитать пример.')
                        self.reply(kind='block',offset=count,data=base64.b64encode(block).decode('ascii'))
                        count += len(block)
                return
            self.reply(kind='verified', **meta)
            self.receive('clip.save')
            self.check()
            if self.output.stat().st_size != meta['bytes']:
                raise ValueError('Не удалось подтвердить размер файла. Повторите сохранение.')
            # Same volume, unique name. Path.rename on Windows will not replace
            # an existing file, even if another instance wins a naming race.
            title = time.strftime('Отрывок %Y-%m-%d %H-%M-%S')
            for n in range(1000):
                target = dest/(title+(' (%s)'%n if n else '')+'.mp4')
                try:
                    self.output.rename(target)
                    break
                except FileExistsError:
                    continue
            else:
                raise ValueError('Не удалось выбрать свободное имя файла.')
            self.reply(kind='saved',file=target.name,**meta)


def clip_port(request):
    try:
        ClipSession(request).run()
    except ClipCancelled:
        send(id=request['id'],cancelled=True)
    except ValueError as ex:
        msg = str(ex)
        send(id=request['id'],error=msg if re.match('[А-ЯЁ]',msg) else 'Не удалось прочитать видео.')
    except OSError:
        send(id=request['id'],error='Проверьте место на диске и доступ к папке загрузок.')
    except Exception:
        send(id=request['id'],error='Не удалось создать видео. Проверьте файл и компоненты.')


def image_avif(first):
    """One bounded frame from the local Files page. No input file or URL."""
    token = first.get('id')
    if not isinstance(token, str) or not re.fullmatch('[a-f0-9-]{36}', token):
        return
    try:
        width, height, quality = (first.get(k) for k in ('width', 'height', 'quality'))
        if (any(type(n) is not int for n in (width, height, quality)) or
                not 1 <= quality <= 100 or not 1 <= width <= 8192 or
                not 1 <= height <= 8192 or width * height > 16_000_000):
            raise ValueError()
        encoder = BIN / 'ffmpeg.exe'
        if not encoder.is_file():
            send(id=token, error='Установите медиамодуль для сохранения AVIF.')
            return
        size = width * height * 4
        raw = bytearray()
        while len(raw) < size:
            send(id=token, kind='next', offset=len(raw))
            packet = read_packet(900_000)
            if packet is None:
                return
            if (packet.get('id') != token or packet['action'] != 'image.chunk'
                    or packet.get('offset') != len(raw) or not isinstance(packet.get('data'), str)):
                raise ValueError()
            chunk = base64.b64decode(packet['data'], validate=True)
            if len(chunk) != min(393216, size - len(raw)):
                raise ValueError()
            raw.extend(chunk)
        with tempfile.TemporaryDirectory(prefix='hr-avif-') as folder:
            output = Path(folder) / 'frame.avif'
            result = sp.run([str(encoder), '-nostdin', '-loglevel', 'error', '-nostats',
                '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s:v', f'{width}x{height}', '-i', 'pipe:0',
                '-frames:v', '1', '-an', '-c:v', 'libaom-av1', '-still-picture', '1',
                '-cpu-used', '7', '-row-mt', '1', '-threads', '2', '-pix_fmt', 'yuv444p',
                '-crf', str(round((100-quality)*0.63)), '-f', 'avif', str(output)],
                input=raw, stdout=sp.DEVNULL, stderr=sp.DEVNULL, timeout=100, creationflags=CREATE)
            del raw
            if result.returncode or not output.is_file() or not 32 < output.stat().st_size <= 32_000_000:
                raise ValueError()
            with output.open('rb') as stream:
                if stream.read(12)[4:] != b'ftypavif':
                    raise ValueError()
                stream.seek(0)
                offset = 0
                while part := stream.read(393216):
                    send(id=token, kind='part', offset=offset,
                         data=base64.b64encode(part).decode('ascii'))
                    offset += len(part)
        send(id=token, kind='complete', size=offset)
    except sp.TimeoutExpired:
        send(id=token, error='Не удалось закончить за 100 секунд. Попробуйте меньший размер.')
    except (ValueError, OSError, sp.SubprocessError, TypeError):
        send(id=token, error='Не удалось создать AVIF. Проверьте изображение и медиамодуль.')


def configure_inference():
    # This is a private, per-port Python worker. Configure its libraries
    # before the first import, never the browser or the user's environment.
    # NumPy handles short mono buffers. ONNX and CTranslate2 have their own
    # thread budgets. Avoid a second BLAS pool and its per-thread workspace.
    os.environ['OPENBLAS_NUM_THREADS']='1'
    # Keep the existing int8 backend. Don't prepack another copy of model
    # weights on Intel MKL, and let OpenMP workers sleep between phrases.
    os.environ['CT2_PACKED_GEMM']='0'
    os.environ['KMP_BLOCKTIME']='1'


def main():
    first = read_packet(4_000_000)
    if first is None:
        return
    if first['action'] == 'image.avif':
        image_avif(first)
        return
    editing = first['action'] == 'clip.begin'
    if editing:
        if not isinstance(first.get('id'), str) or len(first['id']) != 36:
            return
    else:
        # Keep initialization before COM and the blocking stdin reader.
        configure_inference()
        import numpy, ctranslate2
    threading.Thread(target=reader, args=(first, 300_000 if editing else 4_000_000),
                     daemon=True).start()
    if editing:
        req = jobs.get()
        if req is not None:
            clip_port(req)
            # Keep the transaction isolated until the page closes this port.
            while jobs.get() is not None:
                pass
        return
    while (req:=jobs.get()) is not None:
        try:send(id=req['id'],**process(req))
        except ValueError as ex:
            msg=str(ex)
            send(id=req.get('id'),error=msg[:170] if re.match('[А-ЯЁ]',msg) else 'Не удалось обработать запись.')
        except Exception as ex:
            send(id=req.get('id'),error='Ошибка обработки ('+type(ex).__name__+'). Проверьте выбранные компоненты.')
if __name__=='__main__':main()
