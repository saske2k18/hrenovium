"""Exercise the implementation shipped by the local studio with original speech."""
from importlib.util import module_from_spec,spec_from_file_location
from pathlib import Path
import numpy as np,sys,json
from time import perf_counter

root=Path(sys.argv[1])
samples=Path(sys.argv[2])
spec=spec_from_file_location('studio',root/'studio.py')
studio=module_from_spec(spec)
spec.loader.exec_module(studio)
actors=studio.actors
speech_shape=studio.speech_shape
cast_voice=studio.cast_voice
rows=[]
for i in [0,1,2,3,2,0,1,3]:
    pcm=(samples/f'{i}.pcm').read_bytes()
    start=perf_counter()
    x=speech_shape(pcm)
    v,n=cast_voice(pcm)
    rows.append([i, int(round(x[0])) if x else None,v,n,round(500*(perf_counter()-start),1)])
print(rows)
assert [r[2] for r in rows]==[1,0,1,0,1,1,0,0]
assert [r[3] for r in rows]==[1,2,1,2,1,1,2,2]
for seed in range(3):
    actors.clear()
    for i in [1,0,3,2]:
        ref=np.fromfile(samples/f'{i}.pcm','<i2')
        mix=ref*.47+np.random.default_rng(seed).normal(scale=120,size=ref.shape)
        v,n=cast_voice(np.clip(mix,-32767,32767).astype('<i2').tobytes())
        assert (v,n)==((0,1) if i%2 else (1,2)),(v,n,i)
actors.clear()
assert speech_shape(bytes(32000)) is None and speech_shape(bytes(2000)) is None
assert cast_voice(bytes(32000))[1]==0 and not actors
print('PASS two roles, reversed order, noise, silence')

for reply,out in [
    ('You are welcome.','Пожалуйста.'),("You're welcome!",'Пожалуйста!'),
    ('You’re very welcome','Пожалуйста'),('You are most welcome.','Пожалуйста.'),
]:
    assert studio.convert(reply,'en','ru',{})==out
assert studio.convert('You are welcome','en','ru',{'glossary':'You are welcome=Не за что'})=='Не за что'
class UnexpectedModel(Exception):pass
def requested_model(*args):raise UnexpectedModel
studio.translator=requested_model
for text in ['Welcome to London.', 'You are welcome to come along.', 'You are welcome here!', 'You are welcome?']:
    try:studio.convert(text,'en','ru',{})
    except UnexpectedModel:continue
    raise AssertionError(text)
print('PASS standalone replies, unchanged invitations and glossary priority')

for source,masculine,feminine in [
    ('I saw it on the kitchen table.','Я видел это на кухонном столе.','Я видела это на кухонном столе.'),
    ('I found them yesterday!','Я нашёл их вчера!','Я нашла их вчера!'),
    ('I read it.','Я прочитал это.','Я прочитала это.'),
    ('I opened that earlier.','Я открыл это раньше.','Я открыла это раньше.'),
    ('I sent it to the office.','Я отправил это в офис.','Я отправила это в офис.'),
]:
    assert studio.agree_role(source,masculine,'ru-voca-f')==feminine
    assert studio.agree_role(source,feminine,'ru-voca-m')==masculine
    assert studio.agree_role(source,feminine,'ru-voca-f')==feminine
for source,target in [
    ('You saw it.','Ты видел это.'),
    ('He saw it.','Он видел это.'),
    ('I saw it and left.','Я видел это и ушёл.'),
    ('I saw it. I was alone.','Я видел это. Я был один.'),
    ('I said I saw it.','Я сказал, что видел это.'),
    ('I saw it as a boy.','Я видел это мальчиком.'),
    ('I saw it.','Мне это показали.'),
    ('I saw it.','Я это видел.'),
    ('I saw it.','Я показывал это.'),
]:
    assert studio.agree_role(source,target,'ru-voca-f')==target
print('PASS first-person role agreement and preserved meaning outside the supported clauses')
