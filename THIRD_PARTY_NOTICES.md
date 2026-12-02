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
- `russian_trusted_root_ca_pem.crt`, `russian_trusted_sub_ca.cer`, `russian_trusted_sub_ca_2024.cer`: public root and intermediate CA certificates issued by the Ministry of Digital Development of the Russian Federation (Минцифры РФ), embedded into the browser's certificate trust path and optionally installable via `certs/install-russian-certs.cmd`.
- No private keys are stored or distributed.

## 5. Cryptography (Release Manifest Verification)
- Manifest verification uses BoringSSL's Ed25519 (`ED25519_verify`) included in Chromium's `third_party/boringssl`.
- Only the 32-byte Ed25519 public key is embedded in the browser binary.
