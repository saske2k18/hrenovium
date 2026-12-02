# Локальные пользовательские патчи

Файл `series` определяет порядок наложения пользовательских патчей поверх `ungoogled-chromium` и Windows-патчей. `personal-new-tab.patch` добавляет страницу новой вкладки для обычных профилей Windows. `windows-search-settings.patch` отключает в Windows метрики взаимодействия с настройками, из-за которых базовая сборка завершалась при смене поисковика.

Скрипт `scripts/build-and-verify.ps1 -PersonalNewTab` проверяет и накладывает серию после подготовки базы. Повторный запуск распознаёт уже применённые патчи. Сценарий обновления тоже передаёт эту серию на проверку совместимости и сборку.

`hrenovium-navigation.patch` содержит выбор поисковика по умолчанию, раскладку новой вкладки, изменения рамки Windows, имена продукта и диалоги установщика. `hrenovium-icons.patch` содержит готовые PNG и ICO в формате Git binary patch. Их источник — `branding/hrenovium.svg`. Для повторного рендеринга используйте `node scripts/generate-branding-assets.mjs PATH_TO_CHROME_EXE branding/hrenovium.svg OUTPUT_DIR`. Обычная сборка использует ресурсы из патча.
