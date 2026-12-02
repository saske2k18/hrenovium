# Установка системных компонентов (требует повышения прав / UAC)

Офлайн-пакеты и переносимый 7-Zip уже скачаны и проверены на диске `D:`:
- Переносимый `7-Zip 26.06 (x64)` уже извлечен в `<build-root>\tools\7zip\Files\7-Zip\7z.exe` (общесистемная установка 7-Zip не обязательна, скрипты передают `--7z-path`).
- Локальное окружение `Python 3.13.3` настроено в `<build-root>\.venv` с `httplib2==0.22.0` и `clang==21.1.7`.
- Загрузчик и офлайн-макет `VS 2022 Build Tools (17.14.45)`: `<build-root>\toolchains\vs2022-layout`
- Загрузчик и офлайн-макет `Windows SDK 10.0.28000.0`: `<build-root>\toolchains\winsdk-28000-layout`

Для завершения установки компилятора и SDK выполни следующие команды **в PowerShell от имени администратора**:

## 1. Visual Studio 2022 Build Tools (из локального офлайн-макета)
```powershell
& "<build-root>\toolchains\vs2022-layout\vs_BuildTools.exe" --noWeb --add Microsoft.VisualStudio.Workload.VCTools --add Microsoft.VisualStudio.Component.VC.Tools.x86.x64 --add Microsoft.VisualStudio.Component.VC.ATLMFC --includeRecommended --passive --norestart --wait
```

## 2. Windows 11 SDK 10.0.28000.0 (из локального офлайн-макета)
```powershell
Start-Process -FilePath "<build-root>\toolchains\winsdk-28000-layout\winsdksetup.exe" -ArgumentList "/features OptionId.DesktopCPPx64 OptionId.DesktopCPPx86 OptionId.DesktopCPPArm64 OptionId.WindowsDesktopDebuggers OptionId.UWPCPP OptionId.SigningTools /q /norestart /ceip off" -Wait
```

## 3. (Опционально) Системная установка 7-Zip 26.06
```powershell
Start-Process -FilePath "msiexec.exe" -ArgumentList '/i "<build-root>\toolchains\7zip\7z2606-x64.msi" /qn' -Wait
```

## 4. Проверка готовности и запуск сборки
```powershell
pwsh -NoProfile -File "<repo-root>\scripts\check-env.ps1"
pwsh -NoProfile -File "<repo-root>\scripts\build-and-verify.ps1"
```
