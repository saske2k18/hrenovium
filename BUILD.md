# Сборка HrenOvium 1.31 для Windows x64

Для сборки нужны Windows 10 или 11 x64 с поддержкой длинных путей (`LongPathsEnabled = 1`), PowerShell 7, Visual Studio 2022 с компонентом «Разработка классических приложений на C++», Windows SDK `10.0.28000.0` с метаданными WinRT для распознавания текста, Git, Python 3.11 или новее с `httplib2` в окружении `.venv`, Node.js и 7-Zip (`7z.exe`). Для проверок используйте Node.js 22 или новее со встроенным WebSocket. Дополнительные требования к установщику перечислены в [руководстве по компонентам](tools/studio/README.md).

Расположите репозиторий `hrenovium` и каталог `chromium-base` в одной папке или укажите путь к `chromium-base` в переменной `HRENOVIUM_BUILD_ROOT`. Внутри него находится `ungoogled-chromium-windows` с деревом `build/src`. Ниже `$src` обозначает полный путь к этому дереву. Запускайте команды из корня репозитория HrenOvium.

## Исходники и сборка

В [versions.lock.json](versions.lock.json) закреплён тег ungoogled-chromium-windows `158.0.8127.88-1.1`. Скрипт подготовки применяет [патчи HrenOvium](patches/custom/series) по порядку. После применения всей серии проверьте, что в `hrenovium_build_version.h` номер ревизии равен 31. Его используют браузер, установщики и средство подготовки выпуска. В интерфейсе видны **HrenOvium Stable 1.31** и **HrenOvium Preview 1.31**. Тег выпуска Stable на GitHub — `158.0.8127.88-1.1-r31`. В манифесте `tag` равен `158.0.8127.88-1.1`, а `build_revision` равен `31`. При одинаковой версии движка обновление с 1.30 определяется по ревизии.

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\check-env.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\prepare-sources.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-and-verify.ps1 -PersonalNewTab -OutputDirectory dist/hr31-review -Jobs 8 -SkipRunTest
```

Для каждой сборки используйте новый каталог. Флаг `-SkipRunTest` откладывает проверку запуска. До установки проверьте содержимое архива и запустите проверки с распакованным браузером. Для обычной установки Stable используйте отдельную виртуальную машину Windows.

Для проверки первого фона запустите `node scripts/check-new-tab-art.mjs $exe dist/art graphite`. Проверьте меню в обеих темах через `node scripts/check-menu-paint.mjs $exe dist/menu graphite`, затем выполните `node scripts/check-site-tints.mjs $exe dist/sites` на свободном рабочем столе. Последняя проверка обращается к шести внешним сайтам. Пропуски при потере фокуса обозначены в журнале.

Для проверки правил сайта и ручных интервалов запустите `node scripts/verify-shield.mjs "$browser" "$output/shield"`. Для исходного состояния на контрольной версии 1.24 добавьте `--before`. Сценарий использует временный профиль, локальные страницы и подставные ответы двух списков. Проверьте также ошибки обновления, исключения и удаление правил командой `node scripts/verify-audit-filter-state.mjs "$src"`. Для проверки реальных списков и локальной подсказки по речи используйте [отчёт 1.25](docs/audit-r25/README.md).

Плеер проверяется на исходном видеоряде с белым квадратом, двумя чёрными полями по 30 пикселей и тремя тонами. Команда ниже создаёт его локально с помощью FFmpeg. Передайте путь к предыдущей Stable в `$previous` и к проверяемому экземпляру в `$browser`. Используйте по отдельной папке для ZIP, установленной Preview и Stable.

```powershell
$ffmpeg = Join-Path $env:LOCALAPPDATA 'HrenOvium/Video/media-downloader/ffmpeg.exe'
py -3.13 scripts/fixtures/player-chart.py $ffmpeg "$output/chart.webm"
node scripts/verify-player-tools.mjs "$previous" "$output/previous-player" "$output/chart.webm"
node scripts/verify-player-tools.mjs "$browser" "$output/player" "$output/chart.webm"
node scripts/verify-player-public.mjs "$browser" "$output/public-tools" example audio lesson rutube vk
```

Сценарий запрашивает доступ к аудиографу только внутри временного профиля, измеряет отклик на трёх частотах, проверяет смену источника и считывает размеры сохранённого PNG. В отдельном окне проверяются строки текста и скорость. Сравните результаты с [проверками плеера](docs/audit-r26/README.md).

Для повторения проверки производительности откройте проект с выбранной страницей в середине, с закреплением, свёрнутыми группами и парой. Сверьте сетевые запросы и состояния вкладок с [программой проверок](docs/audit-r24/README.md). Запустите отдельные тесты ручного и автоматического сна, проверки восстановления плеера и счётчиков. В синтетических сценариях используйте только предоставленные локальные данные. Включение игрового режима проверяется отдельным тестом без записи экрана.

Проверьте переходы между всеми подборками новой вкладки в узком и широком окнах. Повторите проверку при отключённых анимациях. Проверьте выбор Liquid Glass при первом запуске, ползунок в разделе оформления, сохранение выбора после перезапуска и независимость обычных страниц от настройки браузера. Для сравнения карусели запустите capture-native-satin.mjs с одинаковыми параметрами на предыдущей версии и кандидате. Файл draw-intervals.json содержит интервалы между вызовами Display::DrawAndSwap в миллисекундах. Эти данные характеризуют отрисовку, но по ним нельзя определить время вывода каждого кадра монитором.

Патч `hr18-home-cleanup.patch` переносит возврат скрытых сайтов с главной в **Настройки → Оформление** (`chrome://settings/#appearance-title`). В тестовом профиле 1.30 скройте с главной сайт из закладок и обновитесь до 1.31. Проверьте, что закладка сохранилась, сайт скрыт, а плашки возврата на главной нет. В разделе «Тема и карусель вкладок» рядом с настройками обоев проверьте число скрытых сайтов. Нажмите «Вернуть скрытые сайты». Проверьте сообщение «Сайты снова видны на главной». Убедитесь, что сайт снова доступен на главной, а кнопка в настройках исчезла.

В 1.17 изменилось размещение кнопки загрузки под видео YouTube. На тестовой странице `/watch` проверьте два варианта строки действий, со штатной кнопкой «Скачать» и без неё. В обоих случаях должна быть видна одна кнопка загрузки HrenOvium. Сузьте окно и откройте панель. Убедитесь, что границы строки не обрезают панель и все команды доступны. Для защищённого видео проверьте, что штатные элементы остались без изменений.

В `hr16-site-marks.patch` уже включены логотипы из [Simple Icons 13.21.0](https://github.com/simple-icons/simple-icons/tree/13.21.0) (CC0). Логотипы и товарные знаки принадлежат владельцам соответствующих брендов. Для пересоздания таблицы нужны `simple-icons@13.21.0` и `@resvg/resvg-js@2.6.2`. Команда `node scripts/build-site-logos.cjs ПУТЬ_К_ФАЙЛУ.inc` создаёт файл для сравнения с `chrome/browser/ui/webui/hrenovium_site_marks.inc`. При показе страницы браузер ищет точное совпадение имени хоста в локальной таблице. Начальное `www.` отбрасывается. Другие поддомены учитываются только при наличии собственной записи. Для выбора логотипа браузер не отправляет адреса закладок внешним сервисам.

Патч `hr16-bookmark-logos.patch` подключает ту же таблицу к панели закладок, меню папок и перетаскиванию ссылок. Браузер выбирает светлый или тёмный вариант по цвету фона. Подставленные логотипы не записываются в данные закладки.

Патч `hr16-home-tiles.patch` объединяет значок и подпись в плашку с фоном активной вкладки нижней панели. Для групп используется отдельный знак. Главная запрашивает у `chrome://favicon2` исходный размер локального изображения. Маленькие значки сохраняют свой размер. Если в кеше и во встроенной таблице нет значка, появляется глобус. Если старый кеш содержит только маленький значок, более крупный вариант можно получить при следующей загрузке значка с сайта.

## Синхронизация и голоса

Синтезируйте контрольный диалог на своём ПК. Для входа нужны женский и мужской английские голоса Windows SAPI. Для перевода установите локальные компоненты английского и русского языков, распознавание, компактную русскую озвучку и модуль видео. В `$python` укажите `runtime/python.exe` из рабочего каталога сборки компонентов. Для проверки всех вариантов голосов используйте отдельное тестовое окружение с полным набором из каталога, включая Ирину, Дмитрия и Lessac.

```powershell
$media = Join-Path $env:LOCALAPPDATA 'HrenOvium/Video'
& $python -B scripts/fixtures/dialogue.py tools/studio $media "$output/input"
& $python -B scripts/fixtures/check-roles.py tools/studio "$output/input"
& $python -B tools/studio/verify-voice-choices.py $media
node scripts/verify-dialogue.mjs "$browser" "$output/input/dialogue.webm" "$output/dialogue" --library
& $python -B scripts/fixtures/recognize-output.py $media "$output/dialogue"
& $python -B scripts/fixtures/check-voices.py tools/studio "$output/dialogue"
node scripts/verify-dialogue.mjs "$browser" "$output/input/dialogue.webm" "$output/no-range" --no-range
node scripts/verify-studio.mjs "$browser" docs/audit-r11/english-fixture.webm "$output/hold" --timing --hold --voice=ru-voca-m
foreach ($action in 'stop','play','seek','paused') {
  node scripts/verify-studio.mjs "$browser" docs/audit-r11/english-fixture.webm "$output/hold-$action" --timing "--hold-action=$action" --voice=ru-voca-m
}
```

У Preview и Stable общая локальная служба. Проверяйте её версию перед измерениями. Ключ `--legacy` для `verify-dialogue.mjs` нужен лишь для сравнения со службой 1.26. В текущей сборке проверьте обе роли, фактически поданный в Web Audio звук, время начала каждой фразы и остановку при перемотке. Для сравнения режимов на одной записи запускайте `verify-studio.mjs` с `--ahead --origin` и отдельно с `--ahead --hold`. [Результаты](docs/audit-r31/README.md).

## Фильтры и локальный перевод

Выпуск 1.31 использует снимок EasyList и EasyPrivacy. В каталоге исходников EasyList переключитесь на коммит `4c68e527bd86a59c16234a42c19a05516aabf9e9`. При проверке передайте путь к этому каталогу в `$easylist`. Список уже включён в серию, для сборки не нужно скачивать его повторно.

```powershell
py -3.13 scripts/build-ad-domains.py $easylist "$env:TEMP/ad_domains.txt"
if ((Get-FileHash "$env:TEMP/ad_domains.txt").Hash -ne (Get-FileHash "$src/chrome/browser/resources/hrenovium_sites/ad_domains.txt").Hash) {throw 'Domain list differs'}
node scripts/verify-audit-filter-state.mjs $src
node scripts/verify-voice-queue.mjs "$src/chrome/browser/resources/hrenovium_sites/content.js"
node scripts/verify-studio-queue.mjs "$src/chrome/browser/resources/hrenovium_sites/worker.js"
```

[Тестовый профиль, звук, синтетические и настоящие страницы](docs/audit-r31/README.md). Для офлайн-сценариев укажите исполняемый файл OpenSSL в переменной окружения `OPENSSL`. По умолчанию используется `C:/Program Files/Git/usr/bin/openssl.exe`. Сертификат действует только для локального теста. Для сборки установщика создайте чистый рабочий каталог с зависимостями из текущего `windows.lock`.

## Группы, проекты и разделение экрана

Сначала проверьте отдельный профиль. Пути к EXE и каталогу результатов обозначены `$browser` и `$out`. Для проверки нативных окон на отдельном рабочем столе нужен установленный Node.js в PATH или `node.exe` в корне копии со сценариями. Расположите `$out` внутри временного каталога пользователя. Каждый прогон сетки требует новый подкаталог.

```powershell
py -3.13 scripts/fixtures/isolated-profiles.py $browser "$out/profiles"
node scripts/verify-tab-organizer.mjs $browser "$out/organizer"
node scripts/verify-project-history.mjs $browser "$out/history"
py -3.13 scripts/fixtures/isolated-grid.py $browser "$out/grid" 3 4 2
py -3.13 scripts/fixtures/isolated-grid.py $browser "$out/grid-dark" 3 4 2 --dark
```

Сценарий вкладок отключает отладчик от страниц, предназначенных для закрытия. Окно с открытыми инструментами разработчика защищено. Не подменяйте встроенный модуль распакованным в итоговой проверке. Для сравнения с предыдущим выпуском у сетки есть ключ `--baseline`, у сохранения прокрутки — `--before`.

В ручном сценарии `scripts/windows-qa.py manual` гостевая Windows дополнительно открывает два, три и четыре тестовых документа. Проверка двигает разделители внутри отключённой от сети гостевой системы, затем сопоставляет размеры областей до и после. Операции мышью разрешены лишь в проверенном окне этой машины. К проверке подписанного источника обновлений в `scripts/verify-public-update.mjs` добавьте `--repeat`, чтобы проверить время ручного запроса при двух открытых страницах настроек.

## Поиск и локальный индекс

В серии используются `hr29-local-unified-library.patch`, `hr29-keep-index-drafts.patch` и `hr29-transcript-save-focus.patch`. Сборка включает готовые модули [PDF.js](https://github.com/mozilla/pdf.js) из `pdfjs-dist@6.5.438`, сохранённые в первом патче вместе с лицензией. Обращение к npm при сборке не требуется.

```powershell
node scripts/verify-unified-library.mjs $browser "$out/unified" docs/audit-r11/english-fixture.webm
```

Запускайте эту проверку на распакованном ZIP, установленной Preview и установленной Stable с новыми каталогами результатов. Временный профиль читает страницы собственного сервера на 127.0.0.1. PDF из двух страниц создаётся внутри браузера. Проверьте переход на вторую страницу, переход из найденной реплики в плеер, открытие нужной заметки и проекта. Для исключений тест принудительно повторяет асинхронное чтение индекса во время ввода, затем проверяет отказ при опечатке, удаление статьи, очистку связанных записей и сохранность исходников.

Ключ `--library` в проверке диалога дополнительно даёт тестовому материалу адрес HTTPS с временным сертификатом на локальном сервере. Скрипт нажимает «Сохранить для поиска», проверяет фокус и число реплик, ищет слово из перевода и сверяет остановку на исходной секунде. Закрытая гостевая Windows при ручной установке также проверяет Ctrl + Enter в палитре, выдачу по собственной странице и отсутствие текста фразы в адресе результатов.

## Загрузки, файлы и снимки

Патч `hr30-files-and-full-page-capture.patch` добавляет вкладку «Файлы» и съёмку документа с прокруткой. В него входят готовый модуль `dist/pdf-lib.min.js` из [pdf-lib 1.17.1](https://www.npmjs.com/package/pdf-lib/v/1.17.1) и лицензия. SHA-256 исходного модуля до применения патча равен `0f9a5cad07941f0826586c94e089d89b918c46e5c17cf2d5a3c6f666e3bc694f`. Для сборки не требуется подключение к npm.

Патч `hr30-recording-names-and-streamed-checks.patch` сохраняет имена записей и выносит проверку файлов больше 4 МиБ в отдельный Worker. Маленькие файлы проверяет [Web Crypto](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/digest), которому нужен весь буфер. Для больших файлов используется `sha256` из [@noble/hashes 2.5.1](https://www.npmjs.com/package/@noble/hashes/v/2.5.1). Лицензия MIT входит в компонент. Патч уже содержит собранный модуль. Если нужно сверить исходники с модулем, запустите в отдельной пустой папке на Windows x64 следующие команды.

```powershell
npm.cmd install --ignore-scripts --no-audit --fund=false --save-exact '@noble/hashes@2.5.1' '@esbuild/win32-x64@0.25.12'
npm.cmd audit signatures
Set-Content -LiteralPath integrity.js -Encoding utf8NoBOM -Value "export { sha256 } from '@noble/hashes/sha2.js';"
& ./node_modules/@esbuild/win32-x64/esbuild.exe ./integrity.js --bundle --platform=browser --target=chrome158 --format=esm --minify --legal-comments=none --outfile=noble-sha256.js
Get-FileHash noble-sha256.js
```

Контрольная сумма модуля с окончаниями строк LF равна `2cdae220a296ea4b67e16d010d48cc9c31dd20ab3d86601383323ab064293a45`. Оригинал уведомления об авторских правах лежит в `node_modules/@noble/hashes/LICENSE`.

На ZIP сначала проверьте очередь, документы и снимки без замены локальной службы. После установки Preview с медиамодулем повторите весь сценарий с ключом `--avif`. Задайте разные каталоги вывода. Проверка книги использует стандартную библиотеку Python. Для дополнительного независимого чтения установите в тестовую среду `openpyxl` и передайте `--openpyxl`. В этом выпуске использовалась версия 3.1.5.

```powershell
node scripts/verify-files.mjs "$browser" "$output/files"
node scripts/verify-files.mjs "$browser" "$output/limits" --tools-only --limits --installer "$dist/HrenOvium-Preview-setup-x64.exe"
py -3.13 scripts/fixtures/check-workbooks.py "$output/files"
py -3.13 scripts/fixtures/isolated-article.py "$browser" "$output/article"
py -3.13 scripts/fixtures/isolated-article.py "$browser" "$output/article-dark" --dark
node scripts/verify-files.mjs "$preview" "$output/files-preview" --avif
py -3.13 scripts/fixtures/check-workbooks.py "$output/files-preview" --openpyxl
py -3.13 scripts/fixtures/check-avif.py tools/studio "$env:LOCALAPPDATA/HrenOvium/Video"
```

Для ключа `--limits` оставьте не менее двух свободных гигабайт во временной папке. Тест сравнит SHA-256 установщика и файла в 1 ГиБ с независимым расчётом, а затем проверит реакцию на лишний байт. Укажите в `$dist` каталог установщика. Без `--installer` тест пропустит проверку установщика. Размещайте `$output` внутри `$env:TEMP`. Сценарий снимка использует собственный рабочий стол Windows без его активации. Через интерфейс браузера он открывает щит на синтетической статье. Проверьте восстановление прокрутки после отмены и съёмки, границы цветных полос и единственный экземпляр шапки. Для теста очереди требуются Python, Node.js и OpenSSL. Временный профиль загружает файлы с сервера на локальной машине.

## Разрешения сайтов и блокировка Windows

Патч `hr31-site-privacy-and-lock.patch` использует одноразовый провайдер Chromium для разрешений камеры, микрофона и геолокации. Локальная страница проверяет возможность разового доступа до применения. Запрещено подменять отсутствие поддержки постоянным разрешением. Дополнительные сведения о типе разрешения и границе домена доступны только встроенной странице управления.

```powershell
node scripts/verify-site-privacy.mjs "$browser" "$output/privacy"
node scripts/verify-idle-lock.mjs "$browser" "$output/idle"
& "$src/third_party/llvm-build/Release+Asserts/bin/clang-cl.exe" /nologo /std:c++20 /Zs /I"$src" scripts/fixtures/idle-lock.cc
```

Для проверки `hr31-clear-confirmation.patch` откройте щит в отдельной тестовой Windows или через эти сценарии на изолированном рабочем столе. Папку результата создавайте под `TEMP`. Сценарий работает на собственном тестовом адресе.

```powershell
py -3.13 scripts/fixtures/isolated-article.py "$browser" "$env:TEMP/clear-$([guid]::NewGuid())" --clear
py -3.13 scripts/fixtures/isolated-article.py "$browser" "$env:TEMP/clear-$([guid]::NewGuid())" --clear --dark
```

Эти проверки запускаются с отдельными профилями. `hr31-short-visits.patch` сохраняет в памяти только факт посещения выбранного источника до проверки оставшихся вкладок. Тест охватывает краткие посещения, переход на другой сайт, исходные данные в IndexedDB и Cache Storage и регистрацию Service Worker на двух независимых источниках. Тест доступа создаёт временные адреса HTTPS и собственный прокси, который отказывает в подключении. Реальные устройства и координаты не используются. Сценарий проверяет отзыв разрешения, вкладки одного источника, отдельный сайт, правила хранения, отчёт и отсутствие перехода на прямое соединение при отказе прокси. Запись об удалении данных фиксирует ответ API браузера. Для приёмки нужно также проверить сами данные после повторного открытия.

В тесте интерфейса на основном компьютере нажимается только «Отмена». Условия блокировки проверяются статическими тестами C++. Начиная с 1.31, ручной сценарий `windows-qa.py manual` **в отключённой от сети гостевой Windows QEMU** отдельно запускает свежеустановленный браузер с новым профилем. Он выбирает пять минут, проверяет окно и щёлкает по кнопке подтверждения в гостевой системе. До и после паузы он проверяет [состояние сеанса Windows](https://learn.microsoft.com/en-us/windows/win32/api/wtsapi32/ns-wtsapi32-wtsinfoex_level1_w). Закладывайте дополнительные семь минут. Гостевой сценарий не запускается на основном компьютере.

Дополнительные материалы по поведению браузера доступны в документации [Chrome Content Settings](https://developer.chrome.com/docs/extensions/reference/api/contentSettings), [Browsing Data](https://developer.chrome.com/docs/extensions/reference/api/browsingData), [Proxy](https://developer.chrome.com/docs/extensions/reference/api/proxy), [GetLastInputInfo](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getlastinputinfo) и [LockWorkStation](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-lockworkstation).

## Проверка на Windows

Для проверки формы используйте каталог с доверенной локальной сборкой. Укажите доступные для записи пути на месте `$out` и `$dist`. Прогон открывает форму за пределами рабочего стола и не запускает установку. Он проверяет две темы, четыре масштаба, небольшую рабочую область, клавиатурный фокус и прежние наборы голосов.

```powershell
powershell.exe -NoProfile -File scripts/verify-setup-form.ps1 -Path "$dist/HrenOvium-setup-x64.exe" -Out "$out/manual.png" -Revision 31 -Stable -ManualUpgrade -Matrix
powershell.exe -NoProfile -File scripts/verify-setup-form.ps1 -Path "$dist/HrenOvium-setup-x64.exe" -Out "$out/browser.png" -Revision 31 -Stable -FromBrowser -Matrix
```

Для публичного пакета соберите файлы браузера из архива в папку `HrenOvium-windows-x64` и упакуйте её в `dist/hrenovium-r31/HrenOvium-windows-x64.zip`. В корне этой папки должны лежать `chrome.exe`, `chrome.dll`, `resources.pak` и каталог `locales`. Проверьте, что файлы соответствуют сборке из `out/Default`. Установщик Stable включает `mini_installer.exe`, локальный установщик Preview включает ZIP этой же сборки. Сверьте содержимое каждого установщика с исходным пакетом.

Упаковка проверяет каждый файл. Путь назначения должен быть свободен.

```powershell
$archive = Get-ChildItem dist/hr31-review -Filter *.zip
if ($archive.Count -ne 1) {throw 'Expected one Windows archive'}
py -3.13 scripts/package-desktop-zip.py $archive.FullName dist/hrenovium-r31/HrenOvium-windows-x64.zip
```

Задайте в `$browser` путь к распакованному `chrome.exe`, в `$previous` путь к исполняемому файлу предыдущего публичного выпуска, в `$sample` путь к тестовому WebM длительностью от 21 секунды, в `$evidence` путь к пустой папке. Проверьте главную и значки отдельно командами `node scripts/verify-home-r15.mjs CHROME_EXE OUT_DIR` и `node scripts/verify-site-marks.mjs CHROME_EXE OUT_DIR`. Название сценария главной сохранилось с 1.15.

```powershell
$rev = 31
$dist = "dist/hrenovium-r$rev"
$work = Join-Path $env:TEMP "hr-build-$rev"
.\tools\studio\Build.ps1 -Source $src -Work $work -Installer "$src\out\Default\mini_installer.exe" -Output "$dist\HrenOvium-setup-x64.exe"
.\tools\studio\Build.ps1 -Source $src -Work $work -Preview -Installer "$dist\HrenOvium-windows-x64.zip" -Output "$dist\HrenOvium-Preview-setup-x64.exe"
node scripts/verify-preview-identity.mjs $browser "$evidence/identity" $rev ru
node scripts/verify-home-r15.mjs $browser "$evidence/quick-links" --liquid-glass
node scripts/verify-home-r15.mjs $browser "$evidence/filters" --liquid-glass --filters
node scripts/verify-glass-choice.mjs $browser "$evidence/choice"
node scripts/verify-native-navigation.mjs $browser --liquid-glass --carousel-only --wheel-checks "--capture-dir=$evidence/wheel"
node scripts/capture-native-satin.mjs $browser "$evidence/motion" --liquid-glass --trace-motion
node scripts/verify-site-marks.mjs $browser "$evidence/site-marks"
node scripts/verify-media-downloads.mjs $browser --capture "$evidence/media"
node scripts/verify-library-r14.mjs $browser "$evidence/library"
node scripts/verify-hosted-layout.mjs $browser "$evidence/hosted"
python scripts/verify-release-docs.py $rev
.\scripts\verify-desktop.ps1 -Browser $browser -OutputDirectory "$evidence/desktop" -PreviousBrowser $previous -SampleVideo $sample -LongTransfers
node scripts/verify-efficiency.mjs "$evidence/performance" 4 $previous $browser
```

Для проверки установки Preview используйте отдельный профиль. Сохраните прежний установщик, выбор компонентов и действующий канал Stable. Выполните [проверки интерфейса](scripts/verify-preview.ps1) с параметрами `-Browser $browser -OutputDirectory "$evidence/regression"` сначала для распакованной сборки, затем для установленной Preview с новым каталогом результатов. Для каждого прогона используйте одноразовые профили. Проверьте коды завершения и снимки интерфейса.

Последняя команда в следующем блоке управляет настоящим указателем. Запускайте её отдельно, когда тестовое окно может получить фокус. Для диалогов с родительским окном, учётной записью или устройством отмечайте фактически открытый экран и конечный адрес. Исключите из публичных материалов местные пути, данные компьютера и профилей.

```powershell
node scripts/verify-design-r13.mjs $browser "$evidence/actions"
node scripts/capture-start.mjs $browser "$evidence/start"
node scripts/audit-design.mjs $browser "$evidence/pages" all
node scripts/audit-hosted.mjs $browser "$evidence/pages"
python scripts/inventory-surfaces.py $src "$evidence/pages"
node scripts/verify-native-navigation.mjs $browser --edge-only
```

Перед публикацией повторите ручное обновление и обновление через меню на двух независимых копиях предыдущей Stable. [Стенд Windows](scripts/windows-qa.py) рассчитан на заранее подготовленный изолированный образ QEMU. Команда `py -3.13 scripts/windows-qa.py --help` перечисляет параметры. В гостевой системе нужны английская раскладка, автологин, пользователь для тестов и дисковод D. Режимы manual и feed проверяют отдельные копии одного снимка с контрольной закладкой. Не подключайте к стенду личные диски и профили.

Сначала запустите `prepare` с публичным установщиком предыдущей версии, его медиамодулем и распакованным ZIP. Дождитесь сообщения `SUCCESS prepare` и завершения работы гостевой системы. Используйте `guest.qcow2` и `vars.fd` этого прогона как общую основу двух новых проверок `manual` и `feed`. Только `prepare` записывает номер исходной сборки и контрольную сумму DLL в `baseline.json`. В снимках после `manual` и `feed` эта запись относится к состоянию перед обновлением. Повторное использование таких снимков для проверки следующего выпуска остановится перед вызовом установщика.

## Подготовка выпуска

Положите в `$dist` файл `HrenOvium-Media-Module-x64.zip` из [каталога компонентов](tools/studio/catalog.json) и описание выпуска `release-notes.md`. В `$releaseRepo` укажите путь к чистой копии публичного репозитория с зафиксированными изменениями. В `$regressionCsv` укажите путь к таблице регрессионной проверки этой сборки.

```powershell
python scripts/prepare-release.py --source $src --repo $releaseRepo --dist $dist --regression $regressionCsv
```

Подпишите манифест кандидата для изолированной проверки обновления. Закрытый ключ Ed25519 храните за пределами репозитория в `~/.hrenovium/release-ed25519.key` или укажите его путь в `HRENOVIUM_SIGNING_KEY`. Подпись манифеста охватывает продукт, тег, ревизию, имя, контрольную сумму и адрес установщика. Подпись самого EXE в Windows оформляется отдельно.

```powershell
python .\scripts\sign-release-manifest.py path\to\release-manifest.json
```

Проверьте обновление предыдущей Stable вручную и через подписанный манифест. После перезапуска проверьте версию и сохранность тестовой закладки. После успешной установки Stable в отдельной виртуальной машине повторите подготовку с флагом `--installed` и снова подпишите манифест. Поле `install_test_passed` получает значение `true`. Для совместимости с прежними загрузчиками поле `installed` сохраняет значение `false`. Проверьте итоговый файл командой `node scripts/verify-release-manifest.mjs MANIFEST_PATH 158.0.8127.88-1.1-r31`.

Для черновика выпуска сопровождающий запускает `scripts/publish-desktop.ps1 -Dist $dist -Commit $sha -PreviousBrowser $previous -CandidateBrowser $browser -Channel Draft`. Скрипт проверяет отправленный коммит и файлы выпуска. Передайте токен GitHub только в окружении текущего процесса. После проверки черновика используйте `-Channel Publish -DraftId $draftId`. Загрузите опубликованные файлы без авторизации, сверьте контрольные суммы и подпись манифеста. В `scripts/verify-public-update.mjs` ожидайте состояние `available` для прежней версии и `current` для новой. Установщик Preview и тестовые профили остаются локально.

На нестабильном соединении можно проверить файлы командой `py -3.13 scripts/verify-public-files.py "$dist" "$output/public" --ranges 4`. Этот способ требует curl 7.84 или новее и поддержки байтовых диапазонов сервером. Каждая часть заново загружается по HTTPS в отдельный каталог. Скрипт проверяет диапазон, размер и совпадение с исходным пакетом, затем сверяет весь файл. Обычная проверка `--jobs 3` по-прежнему скачивает три файла целиком.
