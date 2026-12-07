# Changelog

## 158.0.8127.88-1.1 (Revision 8)

- При восстановлении сеанса временный предпросмотр исчезает. Браузер открывает исходную страницу без повторного запроса временного адреса.
- Команда «Оставить в разделённом виде» сохраняет обе страницы и порядок панелей после перезапуска.
- Если открыть временную третью панель поверх закреплённой пары и закрыть окно, браузер завершится штатно и восстановит пару.

## 158.0.8127.88-1.1 (Revision 7)

- Мастер первого запуска запоминает закрытие сразу. При быстром переходе к другой странице или импорту CSV он больше не появляется повторно.
- В контекстном меню ссылки появился предпросмотр рядом с исходной страницей. Его можно закрыть клавишей Esc или оставить как обычную разделённую вкладку.
- Палитра команд и меню щита открывают поиск по тексту загруженных веб-страниц. У результатов есть отрывок и переход к найденной вкладке.
- Через контекстное меню выделенного текста можно создать закладку с цитатой и ссылкой на фрагмент страницы.
- В системном диалоге выбора файла Windows доступны недавние завершённые загрузки текущего профиля. Прикрепление требует подтверждения «Открыть».
- «Открыть второй аккаунт рядом» открывает сайт в отдельном постоянном профиле и располагает два окна рядом. Адрес для второго аккаунта начинается с корня сайта.
- Верхняя панель использует цвет активной страницы. Исправлен переход панели закладок в режим «только на новой вкладке». Закладка занимает пустую вкладку или открывает новую, если текущая уже занята.
- Быстрые переходы в настройках ведут к разделу общей страницы. Менеджер паролей и другие внутренние инструменты открываются в текущей вкладке с возможностью вернуться.

## 158.0.8127.88-1.1 (Revision 6)

- Новая вкладка, мастер первого запуска и личные настройки используют язык интерфейса браузера. Добавлены русская и английская версии.
- Из раздела «Загрузки» новой вкладки можно открыть готовый файл и отдельно перейти к источнику. Проверки Chromium продолжают действовать.
- После подтверждённого завершения приложения служебный сеанс DevTools отпускает процесс, поэтому он не задерживает установку обновления.
- Перевод страницы доступен из адресной строки и контекстного меню. Начальный язык перевода выбирается по языку интерфейса.
- Исправлены перезапись параметров приватности при смене темы, резервное копирование, доступность карусели и оформление встроенных страниц и предпросмотра печати.

## 158.0.8127.88-1.1 (Revision 5)

- При обновлении сборки с той же версией Chromium установщик сохраняет существующий каталог версии и заменяет его содержимое с возможностью отката. Это устраняет зависимость от удаления каталога, открытого другим процессом.
- Новая вкладка, настройки и окно обновления показывают количество скачанных данных и процент при известном размере. Проверка манифеста и контрольной суммы отображается отдельным этапом.
- Индикаторы установщика и панели задач показывают продвижение по этапам, а при ошибке останавливаются на проблемном этапе.

## 158.0.8127.88-1.1 (Revision 4)

- Обновление дожидается закрытия процессов HrenOvium перед запуском установщика. При кратковременной блокировке каталога Windows установщик повторяет операцию.
- При первом запуске импорт выполняется по кнопке «Готово» для выбранного браузера и профиля. Пароли из CSV требуют отдельного согласия.
- Карусель получила поиск по названию и адресу вкладки, превью посещённых страниц и обработку повторных событий колеса.
- Параллельные раскладки можно сохранять и открывать через палитру команд.
- В автозаполнении контактов появились имена профилей. Для карт включено подтверждение Windows по умолчанию, сохранение CVC по умолчанию выключено.
- На новой вкладке виден выбранный поисковик. Панель закладок по умолчанию доступна на сайтах.
- Скрытые новые вкладки останавливают таймеры часов и напоминаний об обновлении. Видимые часы обновляются при смене минуты.

## 158.0.8127.88-1.1 (Revision 3)

- Объединены личные и стандартные настройки, быстрые переходы и поиск по обеим группам.
- Исправлено наложение карточек в общей прокрутке и сжатие настроек в узких окнах.
- Встроенные страницы используют акцент текущей темы. Предпросмотр печати применяет активную тему при открытии.
- Доработаны карусель вкладок, раскладки параллельного просмотра и оформление стандартных страниц и диалогов.

## 158.0.8127.88-1.1 (Revision 2)
### Added
- Twenty redesigned built-in wallpapers and four science themes with matching browser palettes. All wallpapers are packaged at 6144×3456.
- Automatic update notice on new tabs, with a 24-hour snooze and installation on confirmation.
- Public stable update channel (`personal_local_updater.cc`) with Ed25519 manifest signature verification, SHA-256 package verification, HrenOvium build-revision comparison, and rollback protection.
- Release manifest signing helper (`scripts/sign-release-manifest.py`).
- Public repository licensing and notices (`LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md`, `BUILD.md`, `.gitignore`).

### Fixed
- **Windowed mode top bar**: Keep the top bar and window caption buttons (`Minimize`, `Maximize`, `Close`) always visible when the browser window is not maximized (`!IsMaximized() && !IsFullscreen()`).
- **Split View (3 and 4 panes)**: Fixed `NOTREACHED()` crash in `tab_accessibility.cc` for 3rd/4th split panes and `CHECK(!tab->IsSplit())` crash when adding a 3rd/4th tab via context menu; fixed `TabStrip::GetTabsInSplit`, `SplitTabView::CalculateVerticalLayout`, `MultiContentsView::SwapContentsInSplitView`, and session restore for 2-4 panes.
- **New Tab bookmark grid**: Expanded the bookmarks grid to the bottom of the screen and dynamically scaled columns, tile height, icons, and font sizes down without ever showing a scrollbar.
- **Unified Liquid Glass theme**: Applied HrenOvium theme colors and glass surfaces consistently to `chrome://settings`, `chrome://extensions`, `chrome://password-manager`, `chrome://personal-settings`, `PersonalCommandPalette`, `PersonalTabCarousel`, `PersonalUpdateConfirmBubble`, and adaptive menu borders.
- **Toolbar icons**: Unified custom HrenOvium vector icons (`hrenovium_*.icon`) across all toolbar buttons and states, and fixed `ReloadButton::SetDevToolsStatus`.
- **Tab Carousel**: Added pseudo-3D perspective tilt (`SkM44`), perspective-aware hit-testing, `OnBlur()` auto-close, and theme-adaptive card colors.

## 158.0.8127.88-1.1 (Revision 1)
- Initial HrenOvium release based on ungoogled-chromium 158.0.8127.88-1.1.
