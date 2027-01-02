"""Launch just the disposable full-page screenshot regression on an unswitched Win32 desktop."""
import ctypes as ct
from ctypes import wintypes as wt
from pathlib import Path
import subprocess,sys,secrets,os,shutil,tempfile
qa=Path(__file__).resolve().parents[2]
root=Path(tempfile.gettempdir()).resolve()
node=qa/'node.exe'
if not node.is_file():
    node=Path(shutil.which('node.exe') or 'node.exe').resolve(strict=True)
exe=Path(sys.argv[1]).resolve(strict=True)
out=Path(sys.argv[2]).resolve()
if (exe.name!='chrome.exe' or not out.is_relative_to(root) or out == root or
        not exe.is_file() or exe.parent.name=='Default' or (out/'isolated.log').exists()):
    raise ValueError('test browser required')
args=sys.argv[3:]
if not all(x in ('--baseline','--dark','--clear') for x in args):
    raise ValueError('unexpected parameter')
class Startup(ct.Structure):
    _fields_=[('cb',wt.DWORD),('lpReserved',wt.LPWSTR),('desktop',wt.LPWSTR),('title',wt.LPWSTR),
        *[(x,wt.DWORD) for x in ('x','y','width','height','columns','lines','fill','flags')],
        ('show',wt.WORD),('count',wt.WORD),('data',ct.c_void_p),('input',wt.HANDLE),('output',wt.HANDLE),('error',wt.HANDLE)]
class Process(ct.Structure):
    _fields_=[('process',wt.HANDLE),('thread',wt.HANDLE),('pid',wt.DWORD),('tid',wt.DWORD)]
u=ct.WinDLL('user32',use_last_error=True)
k=ct.WinDLL('kernel32',use_last_error=True)
def bind(fn,rt,*params):
    fn.restype=rt;fn.argtypes=list(params)
    return fn
ptr=ct.c_void_p
create=bind(u.CreateDesktopW,wt.HANDLE,wt.LPCWSTR,ptr,ptr,wt.DWORD,wt.DWORD,ptr)
close=bind(u.CloseDesktop,wt.BOOL,wt.HANDLE)
start=bind(k.CreateProcessW,wt.BOOL,wt.LPCWSTR,wt.LPWSTR,ptr,ptr,wt.BOOL,wt.DWORD,ptr,wt.LPCWSTR,ct.POINTER(Startup),ct.POINTER(Process))
free=bind(k.CloseHandle,wt.BOOL,wt.HANDLE)
wait=bind(k.WaitForSingleObject,wt.DWORD,wt.HANDLE,wt.DWORD)
exitcode=bind(k.GetExitCodeProcess,wt.BOOL,wt.HANDLE,ct.POINTER(wt.DWORD))
name='HrenOviumTest'+secrets.token_hex(8)
h=create(name,None,None,0,0x01ff,None)
if not h:raise ct.WinError(ct.get_last_error())
try:
    si=Startup(cb=ct.sizeof(Startup),desktop=name)
    pi=Process()
    out.mkdir(exist_ok=True,parents=True)
    js=qa/'scripts/verify-article.mjs'
    if not js.exists() or not node.exists():raise FileNotFoundError('scripts')
    # No inherited handles, shell, or switching the interactive desktop.
    os.environ['HRENOVIUM_NATIVE_TEST_LOG']=str(out/'isolated.log')
    cmd=ct.create_unicode_buffer(subprocess.list2cmdline([str(node),str(js),str(exe),str(out),*args]))
    if not start(str(node),cmd,None,None,False,0x08000000,None,str(qa),ct.byref(si),ct.byref(pi)):
        raise ct.WinError(ct.get_last_error())
    free(pi.thread)
    try:
        if wait(pi.process,360000)!=0:raise TimeoutError('no completion')
        code=wt.DWORD()
        if not exitcode(pi.process,ct.byref(code)):raise ct.WinError(ct.get_last_error())
    finally:free(pi.process)
finally:close(h)
log=out/'isolated.log'
if log.is_file():print(log.read_text(encoding='utf-8')[-520:].encode('ascii','replace').decode())
sys.exit(code.value)
