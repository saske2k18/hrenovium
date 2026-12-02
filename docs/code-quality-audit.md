# Сквозной аудит качества и достижимости кода (Windows x64)

Документ фиксирует инвентаризацию дерева исходников `<build-root>\ungoogled-chromium-windows\build\src` (`Chromium 158.0.8127.88`, упаковка `ungoogled-chromium-windows 158.0.8127.88-1.1`), разделение на слои, карту зависимостей и конкретные подтвержденные находки для персональной сборки Windows x64.

Правила аудита:
1. Карта исходников, флагов и целей GN является указателем для ручной проверки, а не доказательством ненужности кода.
2. Заявления об ускорении, снижении памяти или уменьшении размера подтверждаются сопоставимыми измерениями до и после изменения.
3. Vendored-зависимости и код других платформ без доказанного дефекта не переписываются и не удаляются.
4. Песочница, защита профильных секретов (DPAPI / OSCrypt), совместимость сайтов и базовые проверки сохраняются.

## 1. Инвентаризация дерева (фаза чтения)

Источник данных: `scripts/audit-inventory.py --with-gn` (`tracked_total = 509287` файлов в `build/src`, плюс `gn ls out/Default //chrome/*` и `gn desc out/Default //chrome:chrome_dll deps` в простое `ninja`).

### Слои кодовой базы

1. **Наш локальный слой (`<repo-root>`)**:
   - Серия пользовательских патчей [patches/custom/series](../patches/custom/series): `6` патчей (`personal-new-tab.patch`, `windows-search-settings.patch`, `personal-saved-groups.patch`, `personal-top-bar-and-tabs.patch`, `personal-split-and-sidebar.patch`, `personal-omnibox-and-shortcuts.patch`).
   - Скрипты сборки, обновления, проверки и инвентаризации в `scripts/`: `check-env.ps1`, `prepare-sources.ps1`, `install-offline-toolchains.ps1`, `build-and-verify.ps1`, `update-and-rebuild.ps1`, `install-verified-update.ps1`, `apply-personal-patches.py`, `verify-personal-new-tab.mjs`, `verify-stage1-saved-groups.mjs`, `audit-inventory.py`.
   - Сборка GN (Windows x64, `out/Default`): `chrome_targets_count = 8720` целей в `//chrome/*`, у `//chrome:chrome_dll` ровно `32` прямые зависимости (`//chrome/browser:*`, `//chrome/chrome_elf:chrome_elf`, `//components/crash/core/app:app`, `//components/memory_system:memory_system`, `//components/policy:generated`, `//content/public/app:app`, `//sandbox/win:sandbox`, `//ui/views:views`, `//ui/compositor:compositor` и др.).
2. **Слой upstream `ungoogled-chromium` и адаптация Windows**:
   - Базовая серия `ungoogled-chromium\patches\series`: `110` патчей (удаление телеметрии, отключенные сервисы Google, блокировка `trk:`, флаги приватности/UI).
   - Платформенная серия `patches\series`: `25` Windows-патчей.
   - Активные GN-флаги (`flags.gn` + `flags.windows.gn`): `is_official_build=true`, `is_debug=false`, `is_component_build=false`, `target_cpu="x64"`, `is_clang=true`, `clang_version="23"`, `chrome_pgo_phase=2`, `symbol_level=0`, `blink_symbol_level=0`, `v8_symbol_level=0`, `enable_rust=true`, `safe_browsing_mode=0`, `enable_reporting=false`, `enable_remoting=false`, `enable_mdns=false`, `enable_service_discovery=false`, `proprietary_codecs=true`, `ffmpeg_branding="Chrome"`, `enable_widevine=true`.
3. **Upstream Chromium (первосторонний код)**:
   - Основные каталоги: `chrome/` (`90381` файлов, `2460` BUILD.gn/.gni, `236` `.mojom`), `components/` (`42084`, `1298` GN, `201` `.mojom`), `content/` (`16834`), `ui/` (`10903`), `net/` (`5734`), `media/` (`4174`), `base/` (`4170`), `services/` (`3882`, `336` `.mojom`), `extensions/` (`2980`), `mojo/` (`1714`).
   - Платформенно-исключаемые каталоги в checkout (не компилируются для `target_os="win"`, присутствуют как часть общего монорепозитория Chromium): `ios/` (`22629`), `ash/` (`12559`), `chromeos/` (`9005`), `remoting/` (`2125`), `android_webview/` (`1750`), `chromecast/` (`1441`), `fuchsia_web/` (`374`), а также платформенные подкаталоги/файлы с маркерами `ios` (`28062`), `android` (`26698`), `ash` (`22797`), `chromeos` (`14178`), `mac` (`8980`), `linux` (`7615`), `ozone` (`1009`).
4. **Vendored-зависимости (`third_party/`, всего `255874` файлов, `337` подкаталогов)**:
   - Крупнейшие поддеревья: `blink` (`213199`), `rust` (`13786`), `protobuf` (`3518`), `grpc` (`2942`), `google-closure-library` (`2388`), `mediapipe` (`2176`), `abseil-cpp` (`1655`), `tflite_support` (`1213`), `crashpad` (`1172`), `libxml` (`1156`), `libzip` (`912`), `material_web_components` (`766`), `opus` (`715`). Переписывание vendored-кода исключено без доказанной необходимости.

## 2. Карта высокоэффективных зон Windows x64 (первичные метрики)

| Зона | Путь в `build/src` | Файлов | `BASE_FEATURE` | Windows-маркеры | Mojom-интерфейсы | Статус аудита |
| --- | --- | --- | --- | --- | --- | --- |
| Запуск и восстановление сеанса | `chrome/browser/sessions` | 93 | 0 | 21 | 0 | Начальный обзор |
| Жизненный цикл и память вкладок | `chrome/browser/resource_coordinator` | 53 | 0 | 3 | 0 | Обзор + `performance_manager/policies` |
| WebUI новой вкладки | `chrome/browser/ui/webui/new_tab_page_third_party` | 8 | 0 | 11 | 3 | Проверен (Этап 1) |
| Нативный Views UI / рамка | `chrome/browser/ui/views/frame` | 241 | 0 | 126 | 0 | Проверен (Этап 2) |
| Сохранённые группы вкладок | `chrome/browser/ui/tabs/saved_tab_groups` | 53 | 0 | 0 | 0 | Глубокий обзор (Этап 1) |
| Омнибокс и локальный поиск | `components/omnibox/browser` | 548 | 20 | 8 | 4 | Проверен (Этап 2) |
| Сеть и приватность | `chrome/browser/net` | 162 | 9 | 94 | 0 | Запланирован (Этап 5) |
| Локальный импорт профилей | `chrome/browser/importer` | 27 | 0 | 13 | 0 | Начальный обзор (Этап 6) |
| Хранилище паролей | `components/password_manager/core/browser` | 702 | 52 | 106 | 0 | Запланирован (Этапы 5-6) |
| Шифрование Windows DPAPI | `components/os_crypt` | 52 | 0 | 22 | 0 | Проверен по патчам |
| Фоновые сервисы / updater | `chrome/updater` | 654 | 0 | 641 | 11 | Запланирован (Этап 7) |
| Метрики и телеметрия | `components/metrics` | 480 | 27 | 81 | 11 | Углубленный анализ в работе |

*Примечание по GN-графу (снято в простое `ninja` по `out/Default`):* `//chrome/*` насчитывает `8720` целей GN для Windows x64, `//chrome:chrome_dll` имеет `32` прямых зависимости (полный JSON сохранен в `inventory-with-gn.json`).

## 3. Предварительные и подтвержденные находки

### AUD-001 (Открыта, на проверке достижимости): Активный сервис телеметрии сценариев `CriticalUserJourneyService` и триггеры HaTS

- **Путь и доказательства:**
  - `chrome/browser/metrics/critical_user_journeys/features.cc` (строки 13-53)
  - `chrome/browser/metrics/critical_user_journeys/critical_user_journey_service_factory.cc` (строки 36-51)
  - Локальный фикс `<repo-root>\patches\custom\windows-search-settings.patch`
- **Суть и достижимость:**
  `CriticalUserJourneyServiceFactory::ServiceIsCreatedWithBrowserContext()` возвращает `true` для любого обычного профиля; базовый флаг `kCriticalUserJourneyService` и еще 12 флагов сценариев, а также 3 триггера опросов `kHappinessTrackingSurveysFor*` (`DownloadJourney`, `PinExtensionJourney`, `ClearBrowsingHistory`) включены по умолчанию (`FEATURE_ENABLED_BY_DEFAULT`). При отсутствии отслеживаемых элементов Google UI это уже вызвало падение в настройках поисковика Windows (из-за чего ранее пришлось точечно отключить `kSettingsGlowupJourneys` в `windows-search-settings.patch`).
- **Влияние:** лишняя фоновая работа наблюдателей UI на каждый обычный профиль и риск аналогичных падений при отключенных или кастомизированных элементах интерфейса, а также присутствие отключенных в релизе опросов обратной связи HaTS.
- **Следующий шаг проверки:** завершить проверку всех вызовов `CriticalUserJourneyServiceFactory::GetForProfile` перед отключением `kCriticalUserJourneyService` по умолчанию, затем проверить переходом в `chrome://settings/*`, загрузками и закреплением вкладок.

### AUD-002 (Зафиксировано ограничение для Этапа 6): Патч upstream принудительно включает запрос папки загрузок

- **Путь и доказательства:**
  - `<build-root>\ungoogled-chromium-windows\ungoogled-chromium\patches\extra\iridium-browser\prefs-always-prompt-for-download-directory-by-defaul.patch` (строка 35: `prefs::kPromptForDownload` изменен с `false` на `true`).
- **Суть и достижимость:** базовый патч `iridium-browser` в составе `ungoogled-chromium` меняет значение по умолчанию `prefs::kPromptForDownload` на `true`, что противоречит согласованному требованию Этапа 6 («Загрузки сразу без запроса папки, правила по типу файлов, стандартная папка Загрузки»).
- **Предлагаемое решение:** в локальном патче Этапа 6 поверх серии `ungoogled-chromium` (в `patches/custom/`) переопределить `prefs::kPromptForDownload` в `false` и проверить загрузку файла без диалога «Сохранить как».

### AUD-003 (Проверено, регрессия не требуется к откату): Флаг `--disable-encryption` не активен по умолчанию

- **Путь и доказательства:**
  - `<build-root>\ungoogled-chromium-windows\patches\ungoogled-chromium\windows\windows-disable-encryption.patch` (строки 30, 50, 62).
- **Суть и достижимость:** отключение Windows DPAPI в `os_crypt_win.cc` и `dpapi_key_provider.cc` срабатывает только при явной передаче ключа командной строки или флага `--disable-encryption`. При штатном запуске шифрование DPAPI включено.
- **Вывод:** удалять патч не нужно; для персональной сборки важно лишь не включать `--disable-encryption` по умолчанию и проверить сохранение защищенного профиля ключей DPAPI в Этапе 5 и 6.

### AUD-004 (Недостающий тест совместимости): Наличие `personal_new_tab` TS/CSS ошибок в незавершенном `personal-saved-groups.patch`

- **Путь и доказательства:**
  - `personal_new_tab.ts` (обработчики `click` и `dragstart` на объединении типов `HTMLAnchorElement|HTMLButtonElement`, вызвавшие `TS2339: Property 'ctrlKey'/'dataTransfer' does not exist on type 'Event'`)
  - `personal_new_tab.css` (селектор `[role="status"]` с двойными кавычками, не прошедший `stylelint`)
- **Статус:** исправлено до сборки Этапа 1, патч `personal-saved-groups.patch` пересобран и проверен через `apply-personal-patches.py`.

### AUD-005 (Проверено и исправлено в Этапе 2): Автоматическая передача контекста страницы и телеметрии в подсказках Омнибокса

- **Путь и доказательства:**
  - `components/omnibox/browser/search_provider.cc` (`SearchProvider::CreateSuggestLoader`, `can_add_location_signaling_suggestion`)
  - `components/omnibox/browser/zero_suggest_provider.cc` (`ResultTypeForInput`, `StartPrefetch`)
  - `components/omnibox/browser/remote_suggestions_service.cc` (`StartSuggestionsRequest` / `AddVariationHeaders`)
- **Суть и достижимость:** при активных поисковых подсказках `SearchProvider::CreateSuggestLoader` по умолчанию заполняет `cursor_position` (`cp`), `page_classification` (`pgcl`), `session_token` (`psi`), `input_type` (`oit`), `request_source` и `current_page_url` (`url`), отправляет прогревочные zero-suggest запросы, а `RemoteSuggestionsService` добавляет `X-Client-Data`. Аналогично `ZeroSuggestProvider` способен отправлять URL текущей страницы и prefetch-запросы при фокусе в адресной строке.
- **Предпринятое решение:** в патче Этапа 2 (`personal-omnibox-and-shortcuts.patch`) очищены все контекстные поля `SearchTermsArgs` в `SearchProvider`, отключены zero-suggest сетевые запросы и геосигнализация, а в `RemoteSuggestionsService::StartSuggestionsRequest` убрано добавление `AddVariationHeaders` и явно очищены контекстные query-параметры.

### AUD-006 (Проверено и учтено в Этапе 2): Две независимые реализации горизонтальной панели вкладок (`kTabStripUnification`)

- **Путь и доказательства:**
  - `chrome/browser/ui/tabs/features.cc` (`tabs::kTabStripUnification`)
  - `chrome/browser/ui/views/frame/horizontal_tab_strip_region_view.cc` и `chrome/browser/ui/views/tabs/common/tab_strip_view.cc`
- **Суть и достижимость:** в upstream 158 параллельно сосуществуют устаревшая `HorizontalTabStripRegionViewOld` (без встроенной горизонтальной прокрутки `ScrollView`) и новая унифицированная `TabStripView` (`TabStripViewLayout` + `views::ScrollView` + `EnsureViewsVisibleInViewportPostLayout`), но флаг `kTabStripUnification` был выключен по умолчанию.
- **Решение и оценка:** включение `kTabStripUnification` по умолчанию позволяет использовать нативное сжатие до `min_width`, горизонтальную прокрутку и сохранение видимости активной вкладки без дублирования кастомного менеджера прокрутки.

## 4. Области с неполным / обзорным покрытием (открытая карта)

Глубокий аудит еще не завершен для следующих подсистем:
- `chrome/browser/sessions/` и `chrome/browser/performance_manager/policies/` (вход в Этап 4).
- `chrome/browser/net/`, `components/privacy_sandbox/`, `services/network/` (вход в Этап 5).
- `chrome/browser/importer/`, `chrome/utility/importer/`, `chrome/browser/download/` (вход в Этап 6).
- `chrome/updater/`, `chrome/browser/upgrade_detector/` и фоновые сервисы (вход в Этап 7).
- Финальный граф `gn desc //chrome:chrome_initial deps` (после окончания активной сборки).
