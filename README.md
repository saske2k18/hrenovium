# Личный браузер на базе чистого Chromium (ungoogled-chromium-windows)

HrenOvium — открытый браузер для Windows x64 на базе ungoogled-chromium. Встроенные темы меняют цвета интерфейса и обои новой вкладки. Исходный код проекта поставляется как серия патчей Chromium.

В установленном браузере новая вкладка предлагает обновление, когда в канале появляется свежий подписанный релиз. Установка начинается по кнопке «Обновить и перезапустить». Для первого перехода со старого адреса канала используйте установщик из Releases.

## Структура каталогов
- Корень репозитория: `<repo-root>` (документация, `versions.lock.json`, пользовательские патчи `patches/custom`, скрипты `scripts/` и ассеты `branding/`, `certs/`).
- Отдельный ASCII-каталог для исходников и сборки (`HRENOVIUM_BUILD_ROOT`, по умолчанию `<workspace>/chromium-base`, требуется из-за несовместимости сборочных инструментов Windows SDK / GN / Ninja / Rust с кириллицей в пути).
- Офлайн-инструменты и макеты: `<build-root>/toolchains/` и переносимый `7-Zip` в `<build-root>/tools/7zip/Files/7-Zip/7z.exe`.

## Зафиксированная база (Этап 1)
- Upstream репозиторий: `https://github.com/ungoogled-software/ungoogled-chromium-windows.git`
- Стабильный тег: `158.0.8127.88-1.1` (коммит `6661c751b20f9f8a75732e2818a430d6e7a30286`)
- Подмодуль `ungoogled-chromium`: коммит `9746a5fe28e389b35ab1e2e2b258c802a8b4c117`
- Версия Chromium: `158.0.8127.88` (ревизия `1`, упаковка `1`, архитектура `Windows x64`)
- Требуемый Windows SDK по официальному CI тега (`.github/actions/prepare/action.yml`): `10.0.28000.0`

Полный перечень версий и контрольных сумм зафиксирован в `versions.lock.json`.

## Скрипты
- `scripts/check-env.ps1` - проверка готовности окружения (диск, `LongPathsEnabled`, Python 3.13 `.venv`, переносимый 7-Zip, офлайн-макеты, VS 2022 + ATL/MFC, Windows SDK `10.0.28000.0`).
- `scripts/prepare-sources.ps1` - воспроизводимый checkout, загрузка архивов `downloads.ini` с проверкой хешей и клонирование исходников Chromium `158.0.8127.88`.
- `scripts/build-and-verify.ps1` — сборка Windows x64 release и проверка запуска с изолированным профилем. Ключ `-PersonalNewTab` применяет локальную серию и сохраняет пакеты hrenovium в `dist/hrenovium`.
- `scripts/update-and-rebuild.ps1` - автоматизированный цикл для новых стабильных выпусков upstream: проверка нового стабильного тега, dry-run проверка совместимости патчей (`ungoogled-chromium\patches`, `patches` и `patches\custom`), сборка, тестовый запуск и сохранение проверенного пакета + `SHA256SUMS.txt` в `updates\<tag>\` без автоустановки.
- `scripts/install-verified-update.ps1` - ручная установка проверенного обновления после явного подтверждения пользователя (`-ConfirmInstallation`).

## Новая вкладка

В обычном профиле Windows открывается локальная страница с поиском через выбранный в Chromium поисковик и сеткой 4×3. Нажмите «+» в нужной ячейке, чтобы добавить сайт. Ярлык можно перетащить в пустую ячейку или поменять местами с другим. Кнопки на плитке позволяют удалить или переместить её с клавиатуры. Раскладка хранится локально в профиле.

Из подготовленного дерева сборка запускается инкрементально. Для свежего дерева сначала выполните `scripts/prepare-sources.ps1`.

```powershell
.\scripts\build-and-verify.ps1 -PersonalNewTab
node .\scripts\verify-personal-new-tab.mjs "<build-root>\ungoogled-chromium-windows\build\src\out\Default\chrome.exe"
```

Проверка взаимодействия требует Node.js 24 и создаёт временный изолированный профиль. Добавьте `--windowed` после пути к браузеру для оконного прогона. Согласованные дальнейшие функции описаны в `docs/custom-browser-plan.md`.
