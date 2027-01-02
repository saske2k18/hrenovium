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
- The original extension code uses this repository’s BSD-3-Clause terms (`LICENSE`). The derived domain dataset has its own license below.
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

The downloader, translation models, recognition data, voices and optional GPU libraries are separate downloads. [Component catalog](tools/studio/catalog.json) lists their sources and checksums. Piper voice model cards and Tiny Voca RU notices are downloaded with their respective voices.


## 8. Offline website marks

The fallback symbols in the desktop browser are rasterized from the SVG paths in
[Simple Icons 13.21.0](https://github.com/simple-icons/simple-icons/tree/13.21.0)
using @resvg/resvg-js 2.6.2 at build time. The collection is distributed under
[CC0 1.0](https://github.com/simple-icons/simple-icons/blob/13.21.0/LICENSE.md).
Brand marks remain the property of their respective owners. Their presence identifies
the destination and does not imply affiliation or endorsement.


## 9. Advertising and tracking domain data

The separate file `chrome/browser/resources/hrenovium_sites/ad_domains.txt` in
[the media protection patch](patches/custom/hr22-media-guard.patch) contains
an adapted subset of EasyList and EasyPrivacy by their contributors.
[Upstream source at 4c68e52](https://github.com/easylist/easylist/tree/4c68e527bd86a59c16234a42c19a05516aabf9e9)
is available under the [EasyList licensing terms](https://easylist.to/pages/licence.html).
This dataset is distributed under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/).
[The generator](scripts/build-ad-domains.py) retains plain host rules, removes
hosts with known exceptions and redundant subdomains, and restricts the result
to third-party requests. It does not import executable scripts.
The optional YouTube integration uses the [SponsorBlock API](https://wiki.sponsor.ajay.app/w/API_Docs).
No SponsorBlock database is bundled.

## 10. Local Russian voice synthesis

[Tiny Voca RU 0.2.3](https://pypi.org/project/tiny-voca-ru/0.2.3/) by Evgeniy
Chetvertkov is based on Tiny Voca by Muhammed Nazeem. The interpreter package
and [optional model files](https://huggingface.co/vlapky/tiny-voca-ru/tree/932c7067d651b3fbe828d888c6c2f329fde34c83)
are used under Apache 2.0. HrenOvium adapts the ONNX session setup to cap worker
threads and disable spinning. The installed model includes LICENSE and NOTICE.
The accent dictionary and accent models use ruaccent under the MIT license.
See [component notices](tools/studio/NOTICES.txt) and the pinned
[Python dependencies](tools/studio/windows.lock).

## 11. Local PDF reading

[Mozilla PDF.js](https://github.com/mozilla/pdf.js) is distributed under the
[Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0).
The release includes the unmodified prebuilt modules `build/pdf.min.mjs`
and `build/pdf.worker.min.mjs` from
[pdfjs-dist 6.5.438](https://www.npmjs.com/package/pdfjs-dist/v/6.5.438).
The package license is included as `pdfjs-license.txt` in the built-in
component and linked from the local index. No remote PDF service is used.

## 12. Local PDF assembly

[pdf-lib 1.17.1](https://www.npmjs.com/package/pdf-lib/v/1.17.1) is distributed under the MIT license.
The built-in component bundles the unmodified UMD file `dist/pdf-lib.min.js`
and its copyright and permission notice in `pdf-lib-license.txt`. It runs
locally in a worker to assemble selected pages. The PDF reader remains
[PDF.js](https://github.com/mozilla/pdf.js).

## 13. Streaming checksums

The file checker uses [@noble/hashes 2.5.1](https://www.npmjs.com/package/@noble/hashes/v/2.5.1)
for SHA-256 on files above 4 MiB. The built-in component includes the tree-shaken ESM
bundle `noble-sha256.js` and the [MIT license](https://github.com/paulmillr/noble-hashes/blob/main/LICENSE)
in `noble-license.txt`. Copyright (c) 2022 Paul Miller (https://paulmillr.com).
Bundle instructions appear in [BUILD.md](BUILD.md#загрузки-файлы-и-снимки).
