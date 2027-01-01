"""Exercise the production file transition in a disposable tree. No registry or network."""
import hashlib
import importlib.util
import json
import shutil
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

source=Path(__file__).resolve().parent
cache=Path(sys.argv[1]).resolve()
spec=importlib.util.spec_from_file_location('components',source/'components.py')
job=importlib.util.module_from_spec(spec)
spec.loader.exec_module(job)
voices=[p for p in job.catalog if p['name'].startswith('voices/')]
all_choices=['voices','irina','dmitri','lessac']
assert len(voices)==14 and {p['group'] for p in voices}==set(all_choices)
assert 31000000<sum(p['size'] for p in voices if p['group']=='voices')<33000000
for p in voices:
    assert job.digest(cache/p['name'])==p['hash']
def no_network(*a,**kw):
    raise AssertionError('Network access attempted')
with tempfile.TemporaryDirectory(prefix='hr-local-voices-') as name,patch.object(job.urllib.request,'urlopen',no_network):
    target=Path(name)
    job.ROOT=target
    job.CORE=target/'core'
    job.CORE.mkdir()
    (job.CORE/'OcrHost.exe').touch()
    job.state=target/'selected.json'
    registry={}
    job.reg=registry.get
    job.setreg=registry.__setitem__
    job.info=lambda message:None
    job.current={}
    copied=[]
    verified_fetch=job.fetch
    def track(p,dst,cache):
        copied.append(p['name'])
        verified_fetch(p,dst,cache)
    job.fetch=track
    def check(groups,expected_count):
        copied.clear()
        with tempfile.TemporaryDirectory(dir=name) as stage:
            job.install(groups,cache,Path(stage))
        job.current=json.loads(job.state.read_text('utf8'))
        assert job.current['groups']==groups and len(copied)==expected_count
        selected=[]
        for p in voices:
            file=target/p['name']
            if p['group'] in groups:
                assert job.digest(file)==p['hash']
                selected.append(p['hash'])
            else:
                assert not file.exists()
        assert sorted(selected)==sorted(job.current['hashes'])
        print('PASS',','.join(groups) or 'empty','files fetched',len(copied))
    check(['voices'],5)
    check(all_choices,9)
    job.current['groups']=['voices']  # Previous version, all 14 files.
    check(all_choices,0)
    check(['dmitri'],0)
    check(['lessac'],3)
    check(['irina'],3)
    check(['voices','lessac'],8)
    (target/'voices/voca/model.json').write_bytes(b'broken')
    check(['voices','lessac'],1)
    check([],0)
