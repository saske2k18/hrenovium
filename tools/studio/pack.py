from pathlib import Path
import sys,zipfile
q,root=map(Path,sys.argv[1:])
with zipfile.ZipFile(q/'core.zip','w',zipfile.ZIP_DEFLATED,compresslevel=2) as z:
 for name in ['Components.exe','StudioHost.exe','OcrHost.exe']:z.write(q/name,name)
 for name in ['catalog.json','studio.py','components.py','windows.lock','NOTICES.txt']:z.write(root/name,name)
 for f in (q/'runtime').rglob('*'):
    if f.is_file() and '__pycache__' not in f.parts and f.suffix not in ('.pyc','.pdb') and 'site-packages/bin/' not in f.as_posix():
        z.write(f,f.relative_to(q))
