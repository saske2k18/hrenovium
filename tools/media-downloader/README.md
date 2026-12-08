# Загрузка медиа в HrenOvium для Windows x64

В подготовленной переносимой сборке запустите `Start HrenOvium Media.cmd`. Он подключает помощник для текущего пользователя и открывает браузер с отдельным профилем. Для сборки комплекта разработчики могут запустить `Prepare-Portable.ps1 -BrowserDirectory <папка>` поверх собранного из исходников браузера с патчем `hrenovium-media-downloads.patch`.

Распакуйте сборку в постоянную папку. Для подключения готового помощника выполните из папки `media-downloader`

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Register.ps1
```

Регистрация действует для текущего пользователя Windows. После переноса папки запустите команду ещё раз. Для отключения этой копии добавьте параметр `-Unregister`.

Видео сохраняется в исходном контейнере. При объединении раздельных потоков предпочтителен MP4, для несовместимых кодеков используется MKV. Режим «Аудио» создаёт MP3. Готовые файлы появляются в папке `HrenOvium` в системной папке «Загрузки». При совпадении имён создаётся нумерованная копия.

Помощник принимает адрес публичной страницы, поддерживаемой yt-dlp, или прямую ссылку HTTP(S) на медиа. Доступность зависит от платформы, региона, конкретной публикации и версии экстрактора. Вход в аккаунт, DRM и запись прямых эфиров не поддерживаются.

## Сборка из исходников

В корне репозитория выполните

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tools\media-downloader\Build.ps1 -OutputDirectory .\dist\media-downloader
```

Скрипт собирает небольшой хост средствами .NET Framework из Windows и проверяет SHA-256 всех загружаемых компонентов по `dependencies.json`. Параметр `-CacheDirectory` задаёт папку для повторной или офлайн-сборки из уже загруженных компонентов. Исходники и лицензии компонентов доступны у их разработчиков. [yt-dlp 2026.12.06](https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.06) · [FFmpeg 9.1 Windows essentials](https://github.com/GyanD/codexffmpeg/releases/tag/9.1) · [Deno 2.9.8](https://github.com/denoland/deno/releases/tag/v2.9.8)

## Интерфейс расширения

Имя хоста — `org.hrenovium.media`. Манифест разрешает подключение расширению `ndhjhjmpgogamhnpmmbofookpjppfdln`. HrenOvium r9 использует ветку `HKCU\Software\Chromium\NativeMessagingHosts`. Регистрация создаёт в ней отдельный подраздел с именем хоста.

Хост обрабатывает один запрос на соединение. Запрос `{"action":"ping"}` возвращает `{"ok":true,"version":1}`. Запрос `{"action":"download","url":"https://…","mode":"video"}` или вариант с `"mode":"audio"` возвращает `ok`, `filename` и абсолютный `path` после проверки потока через ffprobe и сохранения файла. При ошибке возвращаются `ok:false` и `error`.
