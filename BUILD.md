# Building HrenOvium from Source (Windows x64)

## Prerequisites
- Windows 10/11 x64 with **LongPathsEnabled = 1**
- Visual Studio 2022 (Desktop development with C++)
- Windows SDK `10.0.28000.0`
- Git, Python 3.11+ (with `httplib2` in a `.venv`), Node.js 20+, 7-Zip (`7z.exe`)

## Workspace Layout
Place this repository next to your Chromium build workspace (or set `HRENOVIUM_BUILD_ROOT`):
- `<workspace>/hrenovium` (this repository)
- `<workspace>/chromium-base` (ungoogled-chromium-windows checkout and `build/src`)

## Build Steps
1. Check the environment:
   ```powershell
   pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\check-env.ps1
   ```
2. Prepare sources and apply HrenOvium patches (`patches/custom/series`):
   ```powershell
   pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\prepare-sources.ps1
   ```
3. Build release binaries, installer, and ZIP package:
   ```powershell
   pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-and-verify.ps1 -PersonalNewTab -OutputDirectory dist/hrenovium -Jobs 24
   ```

## Signing a Release Manifest
Release manifests are signed with an Ed25519 private key kept outside the repository (`~/.hrenovium/release-ed25519.key` or `HRENOVIUM_SIGNING_KEY`):
```powershell
python .\scripts\sign-release-manifest.py path\to\release-manifest.json
```
