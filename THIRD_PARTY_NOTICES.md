# Third-Party Notices

HrenOvium is built on top of Chromium and ungoogled-chromium. Below are the notices for third-party components and bundled assets included in or referenced by this repository.

## 1. Chromium
- Copyright 2015 The Chromium Authors. All rights reserved.
- License: BSD-3-Clause (see `LICENSE` in the upstream Chromium source tree).

## 2. ungoogled-chromium & ungoogled-chromium-windows
- Copyright 2022 The ungoogled-chromium Authors. All rights reserved.
- License: BSD-3-Clause.

## 3. Built-in Extension (`hrenovium_sites`)
- Located in the patched Chromium tree (`chrome/browser/resources/hrenovium_sites`).
- Licensed under the same BSD-3-Clause terms as this repository (`LICENSE`).
- Note: `manifest.json` contains a public RSA key (`"key"`) solely to pin the extension ID across builds; no private key is included.

## 4. Bundled Root and Intermediate Certificates (`certs/`)
- `russian_trusted_root_ca_pem.crt`, `russian_trusted_sub_ca.cer`, `russian_trusted_sub_ca_2024.cer`: public root and intermediate CA certificates issued by the Ministry of Digital Development of the Russian Federation (Минцифры РФ), available for explicit installation in the Windows trust store via `certs/install-russian-certs.cmd`.
- No private keys are stored or distributed.

## 5. Cryptography (Release Manifest Verification)
- Manifest verification uses BoringSSL's Ed25519 (`ED25519_verify`) included in Chromium's `third_party/boringssl`.
- Only the 32-byte Ed25519 public key is embedded in the browser binary.

## 6. Optional media module

The optional media module and the portable Media Preview include yt-dlp 2026.12.06, Deno 2.9.8 and the Gyan Windows FFmpeg 9.1 essentials build. The individual license and attribution files are included in `media-downloader/licenses`.

- yt-dlp source and release artifacts. [yt-dlp 2026.12.06](https://github.com/yt-dlp/yt-dlp/tree/2026.12.06)
- Deno source and release artifacts. [Deno 2.9.8](https://github.com/denoland/deno/tree/v2.9.8)
- FFmpeg GPLv3 build, source revision and build configuration. [Gyan FFmpeg 9.1](https://github.com/GyanD/codexffmpeg/releases/tag/9.1) · [FFmpeg source](https://github.com/FFmpeg/FFmpeg/commit/74e4393595)

## 7. Local video and translation tools

The Windows installer includes a separate CPython 3.13.3 runtime. The [dependency list](tools/studio/windows.lock) records the package versions and hashes. The installed runtime contains the license files supplied with the packages. See [additional notices and source links](tools/studio/NOTICES.txt) and the [host and installer source](tools/studio).

The downloader, translation models, recognition data, voices and optional GPU libraries are separate downloads. [Component catalog](tools/studio/catalog.json) lists their sources and checksums. Voice model cards are downloaded with the corresponding voices.


## 8. Offline website marks

The fallback symbols in the desktop browser are rasterized from the SVG paths in
[Simple Icons 13.21.0](https://github.com/simple-icons/simple-icons/tree/13.21.0)
using @resvg/resvg-js 2.6.2 at build time. The collection is distributed under
[CC0 1.0](https://github.com/simple-icons/simple-icons/blob/13.21.0/LICENSE.md).
Brand marks remain the property of their respective owners. Their presence identifies
the destination and does not imply affiliation or endorsement.
