"""Summarise the paired clean-profile landing page checks without page contents."""
import argparse
import json
from pathlib import Path
from collections import Counter
p=argparse.ArgumentParser(description=__doc__)
p.add_argument('out',type=Path)
p.add_argument('inputs',type=Path,nargs='+')
p.add_argument('--revision',type=int,default=23)
args=p.parse_args()
by_site={}
for file in args.inputs:
    for row in json.loads(file.read_text('utf-8')):
        h=row['host']
        # A retry may replace an incomplete pair, not a site's error response.
        if h in by_site:
            assert not by_site[h]['with']['status'] or not by_site[h]['without']['status']
        by_site[h]=row
categories={
 'arts-and-entertainment/tv-movies-and-streaming/':'Видео',
 'arts-and-entertainment/music/':'Музыка',
 'news-and-media/':'Новости',
 'e-commerce-and-shopping/':'Покупки',
 'reference-materials/':'Справочные сайты',
 '':'Все сайты',
}
regions={
    "russian-federation": "Россия",
    "united-states": "США",
    "brazil": "Бразилия",
    "germany": "Германия",
    "japan": "Япония",
    "spain": "Испания",
    "france": "Франция",
    "india": "Индия",
    "united-kingdom": "Великобритания",
    "canada": "Канада",
    "mexico": "Мексика",
    "turkey": "Турция"
}
def category(group):
    name,_,suffix=group.partition('/')
    return categories[suffix]+' · '+regions[name] if name in regions else categories[group]+' · Мир'
def status(a,b):
    if a.get('error') or b.get('error'):return 'Нет результата'
    if a['status']!=200 or b['status']!=200:return 'Другой HTTP-ответ'
    if a.get('documentOnly'):return 'Только HTML'
    if not (a['sameDomain'] and b['sameDomain']):return 'Переход на другой домен'
    if not (a['body'] and a['content'] and b['body'] and b['content']):return 'Недостаточно текста'
    if not a['guard'] or b['guard'] or b['blockedDomains']:return 'Проверить фильтр'
    return 'Есть блокировки' if a['blockedDomains'] else 'Без блокировок'
types=Counter()
lines=[]
groups={}
for i,(host,row) in enumerate(by_site.items(),1):
    a,b=row['with'],row['without']
    assert a['blockAds'] and not b['blockAds']
    label=status(a,b)
    types[label]+=1
    for r in row['ranks']:groups[r['group']]=True
    ranks=', '.join(f"{category(r['group'])} №{r['rank']}" for r in row['ranks']) or 'Дополнительно'
    numbers=f"{a['blockedDomains']} / {b['blockedDomains']}" if label in ('Есть блокировки','Без блокировок') else '—'
    lines.append(f"| {i} | {host} | {ranks} | {a['status']} / {b['status']} | {numbers} | {label} |")
ok=types['Есть блокировки']+types['Без блокировок']
s=f"""# HrenOvium Stable 1.{args.revision} · загрузка общедоступных страниц

По два открытия для каждого из {len(lines)} доменов в отдельных тестовых профилях. Порядок с включённым и выключенным блокировщиком чередовался. Запросы к самим медиапотокам ограничены стендом. Для отдельных сайтов дополнительно отключена загрузка скриптов, изображений и внешних данных. Такие результаты отмечаются отдельно и не входят в число подтверждённых пар. Контрольные ограничения стенда не засчитываются в блокировку рекламы.

**{ok} из {len(lines)}** пар прошли полный контроль и вернули HTTP 200 на исходном домене или его поддомене. В обоих случаях было содержимое, при включении появилась таблица стилей защиты, при отключении она исчезла. У {types['Есть блокировки']} из этих {ok} пар наблюдались блокировки сетевых запросов только с включённым фильтром. У остальных {types['Без блокировок']} за время наблюдения таких запросов не было. Это не доля удалённых объявлений. В счётчик входят трекеры. Без отдельных проверок нельзя судить о воспроизведении, содержании рекламы, пропуске интеграций и доступе по подписке.

### Как читать таблицу

Первая цифра в паре получена с включённой защитой. Вторая получена с отключённой. Число доменов показывает количество разных хостов с отменой запроса браузером. Если хотя бы одна страница вернула другой код, перенаправила на посторонний домен или дала недостаточно сигналов, пара не подтверждает результат. Страница входа тоже может вернуть HTTP 200.

| № | Сайт | Выборка | HTTP | Заблокированные хосты | Наблюдение |
|---|---|---|---|---|---|
"""+'\n'.join(lines)+"""

### Источники и повторение

Выборка составлена из первых пяти мест в категориях Similarweb за ноябрь 2026 года. Одинаковые домены объединены. Дополнительно включены видеоплощадки, каталоги подкастов и аудиосервисы. Состав и порядок сохранены [в сценарии](../../scripts/verify-ranked-pages.mjs). По ссылкам ниже открываются обновляемые таблицы.

"""+'\n'.join('- ['+category(k)+'](https://www.similarweb.com/top-websites/'+k+')' for k in groups)+'\n'
args.out.write_text(s.replace('\n \n','\n\n'),'utf-8',newline='\n')
print(len(lines),ok,types)
