"""Run HrenOvium update tests in a private, offline Windows/QEMU overlay.

Requires an existing, disposable Windows QA guest with a CD drive as D:,
English keyboard and automatic login. Verify its desktop in screen.png and
create desktop.ready in --work before the guest command is typed. The host
never receives mouse or keyboard input. Keep all disk images outside Git.
"""
from pathlib import Path
import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import time

def digest(file):
    h = hashlib.sha256()
    with file.open('rb') as src:
        for chunk in iter(lambda: src.read(1048576), b''):
            h.update(chunk)
    return h.hexdigest()

class Guest:
    def __init__(self, process):
        self.process = process
        if 'QMP' not in self.read():
            raise ValueError('Missing QMP greeting')
        self.request('qmp_capabilities')

    def read(self):
        data = self.process.stdout.readline()
        if not data:
            raise RuntimeError('Guest stopped. Check qemu.log')
        return json.loads(data)

    def request(self, name, **args):
        data = json.dumps({'execute': name, 'arguments': args}) + '\n'
        self.process.stdin.write(data.encode())
        self.process.stdin.flush()
        while True:
            result = self.read()
            if 'event' in result:
                continue
            if 'error' in result:
                raise RuntimeError(result['error'])
            return result.get('return')

    def keys(self, *keys):
        self.request('send-key', **{'hold-time': 50,
            'keys': [{'type': 'qcode', 'data': k} for k in keys]})
        time.sleep(.105)

    def run(self):
        self.keys('meta_l', 'r')
        time.sleep(1.5)
        names = {' ': ('spc',), '-': ('minus',), '.': ('dot',), ':': ('shift', 'semicolon'), '\\': ('backslash',)}
        for c in r'powershell -nop -ep bypass -file d:\qa.ps1':
            self.keys(*names.get(c, (c,)))
        self.keys('ret')

    def screen(self, name):
        self.request('screendump', filename=name + '.png', format='png')

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=['prepare', 'manual', 'feed'])
    for name in ['qemu','disk','vars','work','installer','package','media','manifest','pycdlib']:
        parser.add_argument('--' + name, type=Path, required=name not in ('manifest','pycdlib'))
    parser.add_argument('--revision', type=int, required=True)
    parser.add_argument('--engine', default='158.0.8127.88')
    args = parser.parse_args()
    if args.pycdlib:
        sys.path.insert(0, str(args.pycdlib.resolve()))
    import pycdlib
    work = args.work.resolve()
    work.mkdir(parents=True, exist_ok=False)
    qemu = args.qemu.resolve()
    if not args.disk.is_file() or not args.vars.is_file():
        raise FileNotFoundError('Missing QA base')
    exe = args.installer.resolve()
    setup = digest(exe)
    print('QA', args.phase, '1.' + str(args.revision), setup, flush=True)
    settings = {'phase': args.phase, 'revision': args.revision, 'engine': args.engine,
                'setup': setup, 'media': digest(args.media), 'files': {}}
    for path in ['chrome.exe','chrome.dll','resources.pak','locales/ru.pak','locales/en-US.pak']:
        settings['files'][path] = digest(args.package / path)
    iso = pycdlib.PyCdlib()
    iso.new(vol_ident='HRENQA')
    if args.phase == 'feed':
        if not args.manifest:
            raise ValueError('The feed test requires a signed manifest')
        iso.add_file(str(args.manifest.resolve()), '/FEED.JSN;1')
    guest = Path(__file__).with_name('windows-qa-guest.ps1').read_text('utf-8-sig')
    (work / 'qa.ps1').write_text(guest, encoding='utf-8-sig')
    (work / 'meta.jsn').write_text(json.dumps(settings, indent=2), encoding='ascii')
    for local, filename in [(work/'meta.jsn','META.JSN'),(work/'qa.ps1','QA.PS1'),
                            (exe,'SETUP.EXE'),(args.media.resolve(),'MEDIA.ZIP')]:
        iso.add_file(str(local), '/' + filename + ';1')
    iso.write(str(work / 'qa.iso'))
    iso.close()
    shutil.copyfile(args.vars, work/'vars.fd')
    subprocess.run([qemu/'qemu-img.exe', 'create', '-q', '-f', 'qcow2', '-F', 'qcow2',
                    '-b', args.disk.resolve(), work/'guest.qcow2'], check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    command = [qemu/'qemu-system-x86_64.exe','-name','HrenOvium-QA-' + args.phase,
        '-machine','q35,pic=off','-accel','whpx','-cpu','Nehalem','-smp','cores=4','-m','4096',
        '-drive','if=pflash,unit=0,format=raw,readonly=on,file=' + str(qemu/'share/edk2-x86_64-code.fd'),
        '-drive','if=pflash,unit=1,format=raw,file=vars.fd',
        '-drive','file=guest.qcow2,format=qcow2,if=ide,index=0',
        '-vga','none','-device','VGA,xres=1600,yres=900','-usb','-device','usb-tablet',
        '-nic','none','-no-reboot','-display','none','-qmp','stdio','-serial','file:serial.txt','-boot','order=c',
        '-drive','file=qa.iso,if=ide,index=2,media=cdrom,readonly=on,id=qacd']
    with (work/'qemu.log').open('wb') as log:
        proc = subprocess.Popen(command, cwd=work, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=log, creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            guest = Guest(proc)
            start = time.monotonic()
            launched = False
            progress = ''
            snapshot = 0
            locked_overlay = args.phase == 'manual' and args.revision >= 31
            end_marker = 'SUCCESS manual r%d bookmark+media+startup' % args.revision
            final_state = 'Locked QA overlay complete with test browser closed'
            finished_locked = False
            while proc.poll() is None:
                if time.monotonic()-start > 1500:
                    raise TimeoutError('Guest test timeout')
                time.sleep(2)
                if proc.poll() is not None:
                    break
                serial = (work/'serial.txt').read_bytes().decode('ascii','replace').strip()
                serial = serial[serial.index('Offline Windows QA'):] if 'Offline Windows QA' in serial else ''
                if serial != progress:
                    print(serial[len(progress):].strip(), flush=True)
                    progress = serial
                    snapshot += 1
                    if 'SUCCESS' not in serial:
                        guest.screen('step-%02d' % snapshot)
                if 'FAILED' in serial:
                    raise RuntimeError('Guest checks failed')
                if 'SUCCESS' not in serial:
                    guest.screen('screen')
                if (work/'desktop.ready').exists() and not launched:
                    launched = True
                    guest.run()
                    print('Sent the guest-only QA command', flush=True)
                if (work/'stop.qa').exists():
                    raise RuntimeError('Operator discarded QA run')
                if locked_overlay and launched and serial.endswith(end_marker):
                    lines = serial.splitlines()
                    if (len(lines) < 2 or lines[-2] != final_state or
                            'WTSSessionInfoEx changed from unlocked to locked after ' not in serial):
                        raise RuntimeError('Incomplete guest lock evidence')
                    # Windows rejects a normal shutdown while locked (1271).
                    # Quit only this disposable QEMU child via its private QMP
                    # pipe. The base is read-only and this overlay is not reused.
                    # QMP may reach EOF before sending a reply to quit.
                    guest.screen('locked')
                    proc.stdin.write(b'{"execute":"quit"}\n')
                    proc.stdin.flush()
                    proc.wait(timeout=45)
                    finished_locked = True
            serial = (work/'serial.txt').read_text('ascii', errors='replace')
            if 'SUCCESS' not in serial or 'FAILED' in serial or proc.returncode:
                raise RuntimeError('Guest did not complete successfully')
            if locked_overlay and not finished_locked:
                raise RuntimeError('Missing terminal lock state')
            print('PASS', args.phase, flush=True)
        finally:
            if proc.poll() is None:
                try:
                    guest.request('system_powerdown')
                    proc.wait(timeout=55)
                except (Exception, KeyboardInterrupt):
                    # Only this disposable child and overlay are involved.
                    if proc.poll() is None:
                        proc.terminate()
                        proc.wait(timeout=15)

if __name__ == '__main__':
    main()
