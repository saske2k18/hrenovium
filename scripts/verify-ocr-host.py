"""Synthetic local tests for OcrHost.exe on Windows. Pillow is only a test dependency."""
import base64
import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import time
from PIL import Image, ImageDraw, ImageFont

EXE = Path(sys.argv[1]).resolve()
ORIGIN = 'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/'
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
FONT = str(Path(os.environ['WINDIR']) / 'Fonts/segoeui.ttf')


def frame(obj):
    data = json.dumps(obj, separators=(',', ':')).encode('utf-8')
    return struct.pack('<I', len(data)) + data


def call(message, raw=False, origin=ORIGIN):
    result = subprocess.run([EXE, origin, '--parent-window=0'], capture_output=True,
                            input=message if raw else frame(message),
                            creationflags=NO_WINDOW, timeout=30)
    assert not result.stderr
    if origin != ORIGIN:
        assert result.returncode == 2 and not result.stdout
        return
    assert result.returncode == 0, result.returncode
    size, = struct.unpack('<I', result.stdout[:4])
    assert size == len(result.stdout)-4 and size < 1024*1024
    return json.loads(result.stdout[4:])


def encode(image, lang):
    return ['read', lang, *image.size, base64.b64encode(image.tobytes()).decode('ascii')]


def scan(tag, rows, tilt=0):
    image = Image.new('L', (1180, 360), 255)
    pen = ImageDraw.Draw(image)
    for i, line in enumerate(rows):
        pen.text((64, 34+84*i), line, font=ImageFont.truetype(FONT, 48), fill=0)
    if tilt:
        image = image.rotate(tilt, resample=Image.Resampling.BICUBIC, fillcolor=255)
    start = time.monotonic()
    answer = call(encode(image, tag))
    assert answer['ok'], answer
    text = answer['text']
    assert len(text.splitlines()) == len(answer['boxes'])
    assert all(0 <= l < r <= image.width and 0 <= t < b <= image.height
               for l, t, r, b in answer['boxes'])
    print(tag, tilt, 'degrees', round(time.monotonic()-start, 2), 's',
          repr(text), 'angle', answer['angle'])
    return text


print('SHA256', hashlib.sha256(EXE.read_bytes()).hexdigest())
for origin in ['', ORIGIN[:-1], ORIGIN+'evil', 'https://example.invalid/']:
    call(['languages'], origin=origin)
assert call(struct.pack('<I', 0xffffffff), raw=True)['error'] == 'size'
assert call(struct.pack('<I', 32) + b'[]', raw=True)['error'] == 'request'
assert call(struct.pack('<I', 0), raw=True)['error'] == 'size'
for bad in ({'path':r'C:\invalid'}, ['read', 'en', 1, 1, 'file://'], ['languages', 'extra'],
            ['read', 'ru', 80000, 80000, 'AA=='], ['read', 'ru', 4096, 4096, 'AA=='],
            ['read', 'ru', 2, 1, 'AA=='], ['read', 'ru', 1, 1, '!!!!'],
            ['read', 'ru', -1, 1, 'AA=='], ['read', 'ru', 0, 1, 'AA=='],
            ['read', 'ru', 1, 1, 'AA==', 'extra'], ['read', '../../file', 1, 1, 'AA==']):
    assert call(bad)['error'] in ('request', 'size', 'pixels')
assert call(['read', 'zz-XX', 1, 1, 'AA=='])['error'] == 'language'
print('PASS origin, message framing, size bounds, unsupported language and malformed requests')
info = call(['languages'])
assert info['ok'] and 0 < info['maxSide'] <= 4096
tags = [x['tag'] for x in info['languages']]
print('Windows OCR:', tags)
for lang, rows in [('ru', ['Доставка готова', 'Номер заказа 48271', 'Москва   Казань   Самара']),
                   ('en', ['Delivery ready', 'Order number 48271', 'London   Denver   Sydney'])]:
    tag = next((t for t in tags if t.split('-')[0] == lang), None)
    if not tag:
        print('SKIP missing Windows language:', lang)
        continue
    text = scan(tag, rows)
    assert rows[0].lower() in text.lower() and '48271' in text
    # Observe the behavior of separate columns and rotation. OCR is not exact.
    scan(tag, rows, 4)
    blank = call(encode(Image.new('L', (1024, 256), 255), tag))
    assert blank['ok'] and not blank['text'] and not blank['boxes']
print('PASS synthetic Gray8, line boxes, blank input')

def make_scan():
    from io import BytesIO
    import random
    imgs=[]
    for i,lines in enumerate([['Доставка готова','Номер заказа 48271','Москва   Казань   Самара'],['Delivery ready','Order number 75310','London   Denver   Sydney']]):
        im=Image.new('RGB',(1400,1750),'white')
        d=ImageDraw.Draw(im)
        d.rectangle((95,110,1305,124), fill='#1f4454')
        for n,line in enumerate(lines):
            font=ImageFont.truetype(FONT,75 if not n else 54)
            d.text((96,210+n*124),line,fill='#1d3043',font=font)
        d.text((96,855),str(i+1),fill='#567085',font=ImageFont.truetype(FONT,40))
        d.line((96,660,1305,660),fill='#737f89',width=2)
        for n in range(3):
            cells = [('Москва','Казань','Самара'), ('London','Denver','Sydney')][i]
            col=96+n*420
            d.text((col,714),cells[n],fill='#1d3043',font=ImageFont.truetype(FONT,40))
            d.text((col,786),['12:40','16:00','18:35'][n],fill='#1d3043',font=ImageFont.truetype(FONT,40))
        d.rectangle((95,844,125,920),fill='white')
        d.text((96,1600),str(i+1),fill='#567085',font=ImageFont.truetype(FONT,40))
        if i == 1:
            # Simulated paper texture forces multi-frame transfer in both directions.
            grain = Image.frombytes('L',im.size,random.Random(43).randbytes(im.width*im.height)).convert('RGB')
            im = Image.blend(im,grain,0.04)
        imgs.append(im)
    output = BytesIO()
    imgs[0].save(output,format='PDF',append_images=imgs[1:],save_all=True,resolution=160,quality=95,title='Raster only')
    p=output.getvalue()
    assert p.count(b'/Subtype /Image') == 2
    assert all(x not in p for x in [b'/Font',b'48271',b'75310',b'/URI',b'/JavaScript'])
    return p

PART = 384 * 1024

def pdf_reply(pdf, page):
    with subprocess.Popen([EXE, ORIGIN], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          creationflags=NO_WINDOW) as child:
        child.stdin.write(frame(['pdf', page, len(pdf)]))
        child.stdin.flush()
        data = bytearray()
        sent = 0
        while True:
            size, = struct.unpack('<I', child.stdout.read(4))
            assert 0 < size < 768 * 1024
            response = json.loads(child.stdout.read(size))
            if not response['ok']:
                return response, bytes(data)
            if 'next' in response:
                index = response['next']
                assert index * PART == sent and sent < len(pdf)
                block = pdf[sent:sent+PART]
                child.stdin.write(frame(['part', index, base64.b64encode(block).decode('ascii')]))
                child.stdin.flush()
                sent += len(block)
                continue
            assert sent == len(pdf)
            if 'part' in response:
                assert response['index'] * PART == len(data)
                block = base64.b64decode(response['part'], validate=True)
                assert 0 < len(block) <= PART
                data.extend(block)
                continue
            assert len(data) == response['length']
            return response, bytes(data)


def pdf_tests():
    from io import BytesIO
    pdf = make_scan()
    for arg in sys.argv[2:]:
        if arg.startswith('--save-pdf='):
            Path(arg.split('=',1)[1]).write_bytes(pdf)
            print('Saved synthetic PDF, bytes:',len(pdf))
    for page in [1,2]:
        response, raster = pdf_reply(pdf, page)
        print(page, response)
        assert response['ok'] and response['pages']==2 and response['page']==page
        img=Image.open(BytesIO(raster))
        assert img.format=='PNG' and img.size==(response['width'],response['height'])
        assert max(img.size)<=4096 and img.width*img.height<=6*1024*1024
        lang = 'ru' if page == 1 else 'en'
        tag = next((t for t in tags if t.split('-')[0] == lang), None)
        if not tag:
            print('SKIP missing language', lang)
            continue
        result=call(encode(img.convert('L'),tag))
        print('PDF',page,'OCR',result['text'].splitlines()[:3])
        assert ('48271' if page==1 else '75310') in result['text']
    assert pdf_reply(pdf,3)[0].get('error')=='pdfPage'
    assert pdf_reply(b'not a PDF'+bytes(256),1)[0].get('error')=='pdfOpen'
    assert call(['pdf',1,33554433]).get('error')=='pdfSize'
    assert call(['pdf',81,128]).get('error')=='pdfSize'
    assert call(['pdf',1,'local.pdf']).get('error')=='request'
    assert call(['pdf',1,128,'extra']).get('error')=='request'
    assert call(['part',0,'AAAA']).get('error')=='request'
    bad = frame(['pdf', 1, 128]) + frame(['part', 1, base64.b64encode(bytes(128)).decode('ascii')])
    process = subprocess.run([EXE,ORIGIN],input=bad,capture_output=True,creationflags=NO_WINDOW,timeout=30)
    assert process.returncode == 0 and b'pdfPart' in process.stdout
    tiny = Image.new('RGB',(16,16),'white')
    many = BytesIO()
    tiny.save(many,format='PDF',append_images=[tiny]*80,save_all=True)
    assert pdf_reply(many.getvalue(),1)[0].get('error') == 'pdfSize'
    print('PASS two pages, file bounds, count, malformed/no path, chunk sequence')
    if '--large' in sys.argv:
        import random
        raw=random.Random(741).randbytes(1400*1750*3)
        photo=Image.frombytes('RGB',(1400,1750),raw)
        paper=Image.new('RGB',(1400,1750),'white')
        ImageDraw.Draw(paper).text((90,175),'SAMPLE 456',font=ImageFont.truetype(FONT,80),fill='#404040')
        large=BytesIO()
        paper.save(large,format='PDF',append_images=[photo]*10,save_all=True,resolution=160,quality=95)
        assert 24*1024*1024 < len(large.getvalue()) <= 32*1024*1024, len(large.getvalue())
        start=time.monotonic()
        answer, raster=pdf_reply(large.getvalue(),1)
        assert answer.get('ok') and answer['pages']==11,answer
        print('PASS large raster PDF',len(large.getvalue()),'bytes in',round(time.monotonic()-start,2),'s')


pdf_tests()
