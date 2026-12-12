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
   pwsh -NoProfile -ExecutionPolicy Bypass -File .\scripts\build-and-verify.ps1 -PersonalNewTab -OutputDirectory dist/hr15-review -Jobs 8 -SkipRunTest
   ```

## Local Preview on Windows

Use a fresh output directory for each candidate. Verify the archive before installation. The regular Chromium installer is reserved for an isolated VM. The Preview installer has its own browser directory and profile.

1. Follow the [component guide](tools/studio/README.md). Pass the intended ZIP via -Installer.
2. Run the [UI checks](scripts/verify-preview.ps1) against the unpacked executable, then against the installed Preview executable with disposable profiles. The build switch -SkipRunTest defers these checks.
3. Check both exit codes and screenshots. Keep the existing component selection, previous installer and stable update channel intact.

### Preview design checks

Use the extracted or installed executable as `$browser` and an empty directory as `$evidence`. Run the pointer test while the isolated window can take focus. It controls the real mouse. The other checks below run offscreen.

```powershell
node scripts/verify-design-r13.mjs $browser "$evidence/actions"
node scripts/capture-start.mjs $browser "$evidence/start"
node scripts/audit-design.mjs $browser "$evidence/pages" all
node scripts/audit-hosted.mjs $browser "$evidence/pages"
python scripts/inventory-surfaces.py $src "$evidence/pages"
node scripts/verify-native-navigation.mjs $browser --edge-only
```

Hosted dialogs may require a parent window, an account or a device. Check each outcome and its final URL before counting a view as rendered. Keep diagnostic pages and local machine information out of public artifacts.

## Public Windows packages

Use PowerShell 7 and install the Windows SDK with WinRT metadata for the OCR host. Set `$previous` to the previous public browser executable and `$sample` to a test WebM at least 21 seconds long. Point `$src` at the prepared Chromium source tree. Make both installer variants from the same revision header, WebUI and native build. Check the browser ZIP and the installed Preview in isolated profiles. The standard installer contains mini_installer.exe and the Preview installer contains the ZIP. Their embedded browser payloads should match the respective input files byte for byte.

```powershell
$rev = 15
$dist = "dist/hrenovium-r$rev"
$work = Join-Path $env:TEMP "hr-build-$rev"
.\tools\studio\Build.ps1 -Source $src -Work $work -Installer "$src\out\Default\mini_installer.exe" -Output "$dist\HrenOvium-setup-x64.exe"
.\tools\studio\Build.ps1 -Source $src -Work $work -Preview -Installer "$dist\HrenOvium-windows-x64.zip" -Output "$dist\HrenOvium-Preview-setup-x64.exe"
node scripts/verify-preview-identity.mjs $browser "$evidence/identity" $rev ru
node scripts/verify-home-r15.mjs $browser "$evidence/quick-links"
node scripts/verify-library-r14.mjs $browser "$evidence/library"
node scripts/verify-hosted-layout.mjs $browser "$evidence/hosted"
python scripts/verify-release-docs.py $rev
.\scripts\verify-desktop.ps1 -Browser $browser -OutputDirectory "$evidence/desktop" -PreviousBrowser $previous -SampleVideo $sample -LongTransfers
node scripts/verify-efficiency.mjs "$evidence/performance" 4 $previous $browser
```

Include the media ZIP with the hash from `tools/studio/catalog.json`. Use a clean, committed public checkout for `$releaseRepo`. The regression table must come from the matching build. For an isolated update test, make and sign a candidate manifest before the installation check. Repeat after successful stable installation in a separate Windows VM with `--installed`. The flag sets `install_test_passed` while keeping the legacy `installed` field false for compatibility. Validate updates in both manual and signed-feed modes before release.

```powershell
python scripts/prepare-release.py --source $src --repo $releaseRepo --dist $dist --regression $regressionCsv
```

## Signing a Release Manifest
Release manifests are signed with an Ed25519 private key kept outside the repository (`~/.hrenovium/release-ed25519.key` or `HRENOVIUM_SIGNING_KEY`):
```powershell
python .\scripts\sign-release-manifest.py path\to\release-manifest.json
```

The signature covers the product identifier, tag, build revision and the installer name, digest and URL. It does not replace a Windows code-signing certificate. Run `node scripts/verify-release-manifest.mjs MANIFEST_PATH TAG_WITH_REVISION`. Test the prior public version both through manual installation and through the browser's verified update feed. Check the installed revision and a test bookmark after reopening.

For the project maintainer, `scripts/publish-desktop.ps1 -Dist $dist -Commit $sha -PreviousBrowser $previous -CandidateBrowser $browser -Channel Draft` checks the pushed commit and five assets. Use `-Channel Publish` only after review. Provide the GitHub token in the current process environment. Never store it with the release. Fetch the public assets without authentication, compare all five digests, verify the downloaded manifest and run `scripts/verify-public-update.mjs` with `available` for the older version and `current` for the new one. The local Preview executable and all test profiles stay off GitHub.
