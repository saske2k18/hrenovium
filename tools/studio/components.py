"""Install a verified selection for the current Windows user. No elevation."""
from pathlib import Path
import os, sys, json, shutil, zipfile, time, urllib.request, hashlib, subprocess, tempfile, winreg, re
CORE=Path(__file__).resolve().parent
ROOT=CORE.parent
EXT='chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/'
KEY=r'Software\Chromium\NativeMessagingHosts'
catalog=json.loads((CORE/'catalog.json').read_text('utf8'))
state=ROOT/'selected.json'
current=json.loads(state.read_text('utf8')) if state.exists() else {}
def info(msg):
    print(msg,flush=True)
def digest(f):
    with f.open('rb') as src:return hashlib.file_digest(src,'sha256').hexdigest()
def fetch(p,dst,cache):
    dst.parent.mkdir(parents=True,exist_ok=True)
    file=cache/p['name']
    if file.is_file() and file.stat().st_size==p['size'] and digest(file)==p['hash']:
        shutil.copyfile(file,dst)
        return
    for attempt in range(3):
        try:
            offset=dst.stat().st_size if dst.exists() else 0
            req=urllib.request.Request(p['url'],headers={'User-Agent':'HrenOvium-Setup/11','Range':'bytes=%s-'%offset})
            with urllib.request.urlopen(req,timeout=80) as src:
                if not src.url.startswith('https://'):raise ValueError('Небезопасный адрес пакета')
                if src.status!=206:offset=0
                last=0
                with dst.open('ab' if offset else 'wb') as out:
                    while chunk:=src.read(256*1024):
                        out.write(chunk)
                        if out.tell()>p['size']:raise ValueError('Некорректный размер пакета')
                        if time.monotonic()-last>.5:
                            info('Загрузка · '+dst.name+' · '+str(round(100*out.tell()/p['size']))+'%')
                            last=time.monotonic()
            if dst.stat().st_size==p['size'] and digest(dst)==p['hash']:return
            dst.unlink()
        except (OSError,TimeoutError):time.sleep(attempt+1)
    raise ValueError('Не удалось получить или проверить '+dst.name+'. Проверьте подключение.')
def reg(host):
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,KEY+'\\'+host) as k:return winreg.QueryValueEx(k,'')[0]
    except FileNotFoundError:return None
def setreg(host,path):
    if path:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER,KEY+'\\'+host) as k:winreg.SetValueEx(k,'',0,winreg.REG_SZ,str(path))
    elif reg(host):
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,KEY+'\\'+host,0,winreg.KEY_SET_VALUE) as k:winreg.DeleteValue(k,'')
        try:winreg.DeleteKey(winreg.HKEY_CURRENT_USER,KEY+'\\'+host)
        except OSError:pass

def update(cache,stage):
    if not (ROOT/'media-downloader/yt-dlp.exe').is_file():raise ValueError('Сначала включите скачивание видео.')
    with urllib.request.urlopen('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest',timeout=30) as resp:
        data=json.load(resp)
    p=next(x for x in data['assets'] if x['name']=='yt-dlp.exe')
    url=p['browser_download_url']
    if not url.startswith('https://github.com/yt-dlp/yt-dlp/releases/download/') or not re.fullmatch('sha256:[a-f0-9]{64}',p.get('digest') or ''):
        raise ValueError('Не удалось подтвердить источник обновления.')
    f=stage/'yt-dlp.exe'
    fetch(dict(url=url,hash=p['digest'][7:],size=p['size'],name='yt-dlp.exe'),f,cache)
    os.replace(f,ROOT/'media-downloader/yt-dlp.exe')
    info('Загрузчик обновлён · '+data['tag_name'])

def install(groups,cache,stage):
    packages=stage/'ready'
    selected=set(groups)
    entries=[]
    for p in catalog:
        if p['name']=='media.zip':part='media-downloader'
        elif p['name']=='gpu.zip':part='cuda'
        else:part=p['name'].removesuffix('.zip')
        if part not in entries:entries.append(part)
        if p['group'] not in selected:continue
        previous_groups=current.get('groups',[])
        legacy=p['group'] in ('irina','dmitri','lessac') and 'voices' in previous_groups
        retained=(p['group'] in previous_groups or legacy) and (ROOT/part).exists() and p['hash'] in current.get('hashes',[])
        if retained and p['name'].startswith('voices/'):
            retained=(ROOT/part).is_file() and (ROOT/part).stat().st_size==p['size'] and digest(ROOT/part)==p['hash']
        if retained:
            entries.remove(part)
            continue
        file=stage/'packages'/p['name']
        info('Проверка · '+file.name)
        fetch(p,file,cache)
        out=packages/part
        out.parent.mkdir(parents=True,exist_ok=True)
        if file.suffix!='.zip':shutil.move(file,out);continue
        with zipfile.ZipFile(file) as z:
            if part=='cuda':
                out.mkdir()
                for path in z.namelist():
                    name=Path(path).name
                    if name in ('cublas64_12.dll','cublasLt64_12.dll','License.txt','LICENSE.txt','LICENSE'):
                        with z.open(path) as a,(out/name).open('wb') as b:shutil.copyfileobj(a,b)
                if not (out/'cublas64_12.dll').exists():raise ValueError('Нет библиотеки CUDA')
            else:z.extractall(packages if part=='media-downloader' else out)
    # Fetch and verify all packages before replacing any existing component.
    old=stage/'old'
    history=[]
    media='org.hrenovium.media'
    studio='org.hrenovium.studio'
    ocr='org.hrenovium.ocr'
    before={n:reg(n) for n in (media,studio,ocr)}
    mediaPath=str(ROOT/'media-downloader'/ (media+'.json'))
    previous=current.get('previous')
    if before[media]!=mediaPath:previous=before[media]
    nextState=dict(groups=groups,hashes=[p['hash'] for p in catalog if p['group'] in selected],previous=previous)
    manifest=CORE/(studio+'.json')
    manifest.write_text(json.dumps(dict(name=studio,description='HrenOvium video',type='stdio',
                           path='StudioHost.exe',allowed_origins=[EXT])),encoding='utf8')
    ocr_manifest=CORE/(ocr+'.json')
    if not (CORE/'OcrHost.exe').is_file():raise RuntimeError('Не найден модуль распознавания текста.')
    ocr_manifest.write_text(json.dumps(dict(name=ocr,description='HrenOvium local OCR',type='stdio',
                               path='OcrHost.exe',allowed_origins=[EXT])),encoding='utf8')
    try:
        for part in entries:
            dest=ROOT/part
            backup=old/part
            if dest.exists():
                backup.parent.mkdir(parents=True,exist_ok=True)
                dest.rename(backup)
            history.append(part)
            if (packages/part).exists():
                dest.parent.mkdir(parents=True,exist_ok=True)
                (packages/part).rename(dest)
        setreg(studio,manifest)
        setreg(ocr,ocr_manifest)
        if 'media' in selected:setreg(media,mediaPath)
        elif before[media]==mediaPath:setreg(media,previous)
        new=stage/'selected.json'
        new.write_text(json.dumps(nextState),'utf8')
        os.replace(new,state)
    except Exception:
        for part in reversed(history):
            dest=ROOT/part
            new=packages/part
            if dest.exists():dest.rename(new)
            if (old/part).exists():(old/part).rename(dest)
        for host,path in before.items():setreg(host,path)
        raise
    info('Выбранные компоненты готовы')
if __name__=='__main__':
    sys.stdout.reconfigure(encoding='utf8')
    try:
        cache=Path(sys.argv[2])
        with tempfile.TemporaryDirectory(dir=ROOT,prefix='.setup-',ignore_cleanup_errors=True) as tmp:
            if sys.argv[1]=='update':update(cache,Path(tmp))
            else:install([x for x in sys.argv[1].split(',') if x],cache,Path(tmp))
    except Exception as ex:
        info(str(ex) if isinstance(ex,ValueError) else 'Не удалось применить изменения. Закройте плеер и повторите. '+type(ex).__name__)
        sys.exit(1)
