"""Report medians from alternating HrenOvium desktop benchmark runs."""
import argparse
import json
import math
from pathlib import Path
from statistics import median

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("samples", type=Path)
parser.add_argument("labels", nargs=2)
args = parser.parse_args()
samples = json.loads(args.samples.read_text("utf-8-sig"))
reopened = {r.get("reopened", False) for r in samples}
if len(reopened) != 1:
    raise SystemExit("Measure initial startup and relaunch in separate runs")
scenario = "Повторный запуск" if reopened.pop() else "Первый запуск"
groups = [[row for row in samples if row["index"] == n] for n in range(2)]
passes = len(groups[0])
if (not passes or len(samples) != 2 * passes or
        any(sorted(r["pass"] for r in rows) != list(range(passes)) for rows in groups)):
    raise SystemExit("Expected two complete builds with matching pass IDs")

print(f"Число проходов для каждой версии — {passes}. В таблице приведены медианы.")
print()
print("| Сценарий | " + " | ".join(args.labels) + " |")
print("| --- | ---: | ---: |")
metrics = {
    "startupMs": scenario + " до готовности первой страницы, мс",
    "one.privateMiB": "Одна вкладка, частная память процессов, МиБ",
    "eight.privateMiB": "Восемь вкладок, частная память процессов, МиБ",
    "idleCorePct": "Шесть секунд простоя, % одного логического ядра",
    "scriptMs": "Сценарии при изменении 180 кадров, мс",
    "taskMs": "Все задачи основного потока страницы за 180 кадров, мс",
    "framesOver25ms": "Кадры дольше 25 мс из 180",
    "inputRoundTripMs": "Ввод и подтверждение изменения текста через CDP, мс",
    "switchFrameMs": "Переключение до первого вызова requestAnimationFrame, мс",
    "feed.privateMiB": "Восемь вкладок после добавления 20 видео, частная память, МиБ",
    "feedNodes": "Дополнительные узлы при появлении 20 видео",
    "feedListeners": "Дополнительные обработчики событий при появлении 20 видео",
}


def value(row, key):
    for part in key.split("."):
        row = row[part]
    if not math.isfinite(row):
        raise ValueError(f"Invalid value in {key}")
    return row


for metric, title in metrics.items():
    values = (median(value(row, metric) for row in rows) for rows in groups)
    cells = [f"{v:.2f}".rstrip("0").rstrip(".").replace(".", ",") for v in values]
    print(f"| {title} | " + " | ".join(cells) + " |")

print("""
Один ПК с Windows, отдельные временные профили, без видимого окна, размер 1280 × 800.
Порядок запуска версий чередуется. В каждой вкладке открыта локальная страница
с 3000 строками на отдельном поддомене. Видео добавлены без воспроизведения
и предварительной загрузки. Учитываются и элементы тестовой страницы.

Память измерена по PrivateMemorySize64 процессов браузера. Это объём
частной выделенной памяти. Он отличается от занятой физической ОЗУ.
Замеры ввода и переключения включают обмен с тестовым инструментом.
Они не измеряют время до появления пикселей на мониторе. Короткий тест
не показывает расход батареи или поведение вкладок за целый день.""")
