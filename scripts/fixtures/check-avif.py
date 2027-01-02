"""Synthetic native messages through a stdio subprocess, no registry writes."""
from pathlib import Path
import base64, json, os, struct, subprocess as sp, sys, tempfile
from uuid import uuid4

source=Path(sys.argv[1]).resolve()
media=Path(sys.argv[2]).resolve()
encoder=media/'media-downloader'/'ffmpeg.exe'
assert encoder.is_file()
flags=getattr(sp,'CREATE_NO_WINDOW',0)
def trial(w,h,quality,mode='good'):
    header=dict(action='image.avif',id=str(uuid4()),width=w,height=h,quality=quality)
    bootstrap="import pathlib,sys;sys.path.insert(0,sys.argv[1]);import studio;studio.BIN=pathlib.Path(sys.argv[2]);studio.main()"
    proc=sp.Popen([sys.executable,'-B','-c',bootstrap,str(source),str(encoder.parent)],
                  stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.PIPE,creationflags=flags)
    def write(data):
        packet=json.dumps(data).encode()
        proc.stdin.write(struct.pack('<I',len(packet))+packet)
        proc.stdin.flush()
    def read():
        raw=proc.stdout.read(4)
        assert len(raw)==4
        size=struct.unpack('<I',raw)[0]
        assert size < 1_000_000
        return json.loads(proc.stdout.read(size))
    try:
        write(header)
        size=w*h*4
        raw=bytearray()
        if mode=='good':
            for j in range(h):
                raw.extend(bytes([240,32,14,255])*(w//2)+bytes([26,78,228,255])*(w-w//2))
        out=bytearray()
        expected=0
        while True:
            msg=read()
            assert msg['id']==header['id']
            if 'error' in msg:
                assert mode!='good', msg['error']
                print('PASS reject',mode)
                break
            if msg['kind']=='next':
                assert msg['offset']==expected
                chunk=raw[expected:expected+393216]
                send=dict(id=header['id'],action='image.chunk',offset=expected,data=base64.b64encode(chunk).decode('ascii'))
                if mode=='wrong-offset':
                    send.update(offset=1,data='MTIz')
                if mode=='wrong-type':
                    send['action']='clip.begin'
                if mode=='bad-base64':
                    send['data']='***'
                if mode=='short':
                    send['data']='YWJj'
                write(send)
                expected+=len(chunk)
                continue
            assert mode=='good'
            if msg['kind']=='part':
                assert msg['offset']==len(out)
                out.extend(base64.b64decode(msg['data'],validate=True))
                continue
            assert msg['kind']=='complete' and msg['size']==len(out) and expected==size
            assert out[4:12]==b'ftypavif'
            with tempfile.TemporaryDirectory(prefix='hr-avif-check-') as folder:
                path=Path(folder)/'probe.avif'
                path.write_bytes(out)
                frame=sp.check_output([str(encoder),'-v','error','-i',str(path),'-frames:v','1',
                         '-f','rawvideo','-pix_fmt','rgba','pipe:1'],timeout=20,creationflags=flags)
            assert len(frame)==size
            first=frame[(w//4)*4:][:3]
            last=frame[(w*3//4)*4:][:3]
            assert first[0]>first[2]+100 and last[2]>last[0]+100,(first,last)
            print('PASS AVIF',w,h,quality,len(out),tuple(first),tuple(last))
            break
    finally:
        proc.stdin.close()
        assert proc.wait(timeout=10)==0,proc.stderr.read(180)

trial(0,100,95,'empty')
trial(8193,2,85,'width')
trial(4096,4096,90,'pixels')
trial(32,32,101,'quality')
for issue in ('wrong-offset','wrong-type','bad-base64','short'):
    trial(64,64,70,issue)
trial(151,137,86)
trial(512,512,100)
trial(1920,1080,86)
