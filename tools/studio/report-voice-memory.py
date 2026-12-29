"""Write a paired report for local English→Russian voice sessions."""
from argparse import ArgumentParser
from pathlib import Path
import json
from statistics import median

p=ArgumentParser(description=__doc__)
p.add_argument('folder',type=Path)
p.add_argument('older')
p.add_argument('newer')
args=p.parse_args()
parts=[]
def value(r,field):
    for k in field.split('.'):r=r[k]
    return r
def fmt(number):
    return f'{number:.1f}'.replace('.',',')
keys=('options.commitMiB','options.setMiB','optionsMs','steady.commitMiB','steady.setMiB',
      'steady.peakSetMiB','firstMs','wallMs','meanCpuMs')
title=('Список голосов, выделено, МиБ','Список голосов, рабочий набор, МиБ','Готовность списка, мс',
       'После фраз, выделено, МиБ','После фраз, рабочий набор, МиБ','Максимальный рабочий набор, МиБ',
       'Подготовка с первой фразой, мс','Одна следующая фраза, мс','Время CPU за реплику с паузой, мс')
sizes=set()
for device,label in [('subtitles','Готовые субтитры'),('cpu','Распознавание на CPU'),('cuda','Распознавание на GPU')]:
    rows=json.loads((args.folder/f'{device}.json').read_text('utf-8-sig'))
    assert all(r['device']==device and set(r['audioMs'])=={'ru-voca-f','ru-voca-m'}
               and r['translation'] and all('наук' in t for t in r['translation']) for r in rows)
    first,second=([r for r in rows if r['config']==name] for name in ('reference','installed'))
    assert len(first)==len(second)>=2 and len(rows)==len(first)*2
    assert {t for r in first for t in r['translation']}=={t for r in second for t in r['translation']}
    sizes.add(len(first))
    parts.extend([f'## {label}', '',f'| Измерение | {args.older} | {args.newer} | Разница |',
                  '|---|---:|---:|---:|'])
    for k,name in zip(keys,title):
        a,b=[median(value(r,k) for r in group) for group in (first,second)]
        delta=100*(b-a)/a
        parts.append(f'| {name} | {fmt(a)} | {fmt(b)} | {fmt(delta)} % |')
    parts.extend(['',f'[Записи прогонов]({device}.json)',''])
assert len(sizes)==1
count=sizes.pop()
report=f"""# Локальная озвучка в HrenOvium {args.older} и {args.newer}

Каждый режим запускали в каждой версии отдельно. Число запусков на вариант — {count}. Для каждого создавали новый процесс. Порядок версий чередовали. Использован один комплект моделей и библиотек на одном компьютере с Windows x64. В каждом процессе запрашивался список голосов, затем восемь раз переводилась тестовая фраза с чередованием женского и мужского голоса. Для субтитров использован английский текст, для распознавания — [та же фраза в WAV](../../../audit-r11/English.wav). Скорость 1,25×. Сохранение перевода и обращение к сетевому синтезу отключены.

Приведены медианы по процессам. Время следующей фразы — медиана для последних шести запросов. Время CPU — среднее по этим шести запросам с учётом паузы 240 мс после каждой реплики. Оно суммируется по потокам и может превышать реальное время. Подготовка с первой фразой включает запуск Python, список голосов и инициализацию моделей. Это время до получения звуковых данных, задержка воспроизведения проверяется отдельно.

Показатели относятся только к процессу Python. В столбцах выделенной памяти указаны частные подтверждённые байты Windows. Рабочий набор учитывает также общие страницы, находящиеся в физической памяти. Видеопамять, оболочка запуска и процессы самого браузера сюда не входят. Изменения на доли процента чувствительны к фоновым задачам.

"""+'\n'.join(parts)
(args.folder/'README.md').write_text(report,'utf-8',newline='\n')
print(f'PASS {count} x 2 versions x 3 modes, identical translations and both voices')
