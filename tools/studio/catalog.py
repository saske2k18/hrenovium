"""Pin the source bytes used in the tested setup. Run explicitly on dependency changes."""
from pathlib import Path
import hashlib,sys,json
root=Path(__file__).parent
q=Path(sys.argv[1])
def digest(file):
    with file.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
catalog=[]
def add(group,name,file,url):
    catalog.append(dict(group=group,name=name,url=url,hash=digest(file),size=file.stat().st_size))
media='HrenOvium-Media-Module-x64.zip'
add('media','media.zip',root.parents[1]/'dist/hrenovium-r10'/media,'https://github.com/saske2k18/hrenovium/releases/download/158.0.8127.88-1.1-r10/'+media)
for name,url in json.loads((q/'urls.json').read_text('utf-8-sig')).items():
    group='asr' if '/' in name else 'local' if 'ru' in name else 'languages'
    add(group,'models/'+name,q/'models'/name,url)
for voice in ['ru/ru_RU/irina/medium/ru_RU-irina-medium','ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium','en/en_US/lessac/medium/en_US-lessac-medium']:
    name=voice.split('/')[-1]
    for ext in ('.onnx.json','.onnx','.txt'):
        tail=voice+ext if ext!='.txt' else voice.rsplit('/',1)[0]+'/MODEL_CARD'
        add(name.split('-')[1],'voices/'+name+ext,q/'voices'/(name+ext),'https://huggingface.co/rhasspy/piper-voices/resolve/main/'+tail)
voca='https://huggingface.co/vlapky/tiny-voca-ru/resolve/932c7067d651b3fbe828d888c6c2f329fde34c83/'
for name in ['model.json','model.onnx','omograph.onnx','NOTICE','LICENSE']:
    add('voices','voices/voca/'+name,q/'voices/voca'/name,voca+('onnx/' if name.endswith(('.json','.onnx')) else '')+name)
item=json.loads((q/'gpu.json').read_text('utf-8-sig'))
catalog.append(dict(group='gpu',name='gpu.zip',hash=item['digests']['sha256'],size=item['size'],url=item['url']))
(root/'catalog.json').write_text(json.dumps(catalog,indent=2)+'\n','utf8')
requirements={}
for key in ['pip','extra','path','bpe','pickle']:
    for row in json.loads((q/(key+'.json')).read_text())['install']:
        meta=row['metadata']; dl=row['download_info']
        requirements[meta['name']]=meta['name']+'=='+meta['version']+' --hash=sha256:'+dl['archive_info']['hashes']['sha256']
requirements['tiny-voca-ru']='tiny-voca-ru==0.2.3 --hash=sha256:d4ccb9bee32ef77a90bcc87ccbb8ea1feb827349b48623545d496216163349c2'
(root/'windows.lock').write_text('\n'.join(sorted(requirements.values()))+'\n','utf8')
