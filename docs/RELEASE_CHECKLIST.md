# OpenCord Android 0.6.0 release validation

Release date: **2027-01-01**. Runtime candidate baseline: `3d9bda7950114b16a0c974f6701493439c299029` (documentation-only commits may follow). The release owner must record and verify the actual final published commit and artifact hashes separately; this checklist is not proof of CI success, production signing, deployment or publication.

## Package and distribution requirements

- VersionName `0.6.0`; expected generated versionCode `6000` (strictly higher than the preceding public release); application ID `com.opencord.desktop`, minSdk 24, targetSdk/compileSdk 36.
- Universal APK with `arm64-v8a`, `armeabi-v7a`, `x86`, `x86_64`; public assets `app-universal-release.apk`, signed `manifest.json`, `SHA256SUMS` at the [Android releases](https://github.com/akimxree/OpenCord-Android/releases/latest). GitHub Pages: [Android site](https://akimxree.github.io/OpenCord-Android/); [Windows client](https://github.com/akimxree/OpenCord-Windows).
- Release build uses the original Android certificate and genuine Firebase client configuration; update manifest uses the original Ed25519 key. CI debug/synthetic-Firebase and unsigned artifacts are **not** release packages. No keys, service-account credentials or populated environment files belong in Git, release assets or the app.

## Recorded validation before publication

- Earlier 0.6.0 redesign candidate: TypeScript, optimized frontend build, legacy and versioned UI suites (`test:ui`, `test:ui:050` through `:054`, `:060`) and remote-session gate completed successfully. Final IME runtime follow-up: fresh typecheck and optimized build succeeded; 32 focused keyboard checks passed (actual Chrome touch input, delayed acknowledgements, send/Enter, pending/reply, emoji, file chooser, recorder, system-hidden keyboard, in-call and community composers).
- On the final IME follow-up, all ten targeted Chromium suites exited successfully: v3 (19), v051 (26), composer geometry and connected-call input (158), media recording (21), front/rear video camera (31), live message motion (32), real browser P2P (51), community invitation and reconnect, community/native-inset geometry (217), and Jump to latest (182). Earlier focused redesign checks: login/register/recovery and viewport (348), presence privacy (15), active-section/profile transitions (120). These results describe the source tested at each step, not a claim that every CI job ran against the final release tag.
- Isolated OnePlus 15 Android QA reproduced and verified the login horizontal-scroll and floating Jump to latest corrections. Native viewport/IME telemetry also identified the send-button focus handoff and resulting keyboard hide/reopen; focused Chromium tests verify its prevention and the related inline-action behavior. Physical QA is limited to the tested device and setup, not every Android version, keyboard, camera or network. Record the final exact-device result separately before publishing.
- Browser tests use synthetic accounts and a Tauri IPC fixture; multiple-browser community flows use actual WebRTC data/media channels. The FCM signer has an offline synthetic RSA signature verification test, plus canonical DND suppression coverage; live delivery, production rollout and signed packages require their own checks. Community media remains direct/STUN-dependent; no claim of universal connectivity or full anonymity.

## Publication gates (complete and record independently)

- [ ] Verify a clean final source commit, version/metadata consistency, current validation workflow for that commit, Rust client/server results, real PostgreSQL/API tests and security/dependency review; ensure no secrets or real user data in the diff.
- [ ] Confirm exact final Android build, native/device smoke (login with IME, direct/community send, emoji, call UI, notifications), original certificate SHA-256 continuity, versionCode 6000, package identity, target SDK and all four ABIs using APK tooling.
- [ ] Verify release APK SHA-256 and update manifest signature with the existing public key. Include only approved release assets. Test installation over an older public APK with the matching certificate when a safe test profile is available.
- [ ] Verify authorized backend rollout, health and presence/FCM behavior; deploy in the documented order without losing existing user data. Confirm rollback plan separately.
- [ ] Publish approved GitHub version/tag/assets and site; download the public artifacts back onto a clean test path, verify SHA-256 and manifest signature, and confirm the latest version/URL and refreshed website. Record final CI, deployment, device and publication evidence with dates and exact digests.

See the [release runbook](RELEASING.md), [changelog](../CHANGELOG.md) and [installation instructions](INSTALL.md). Historical snapshots below are retained for context, not current validation.

---

# OpenCord Android 0.5.3 Android layout hotfix checklist

> **Historical snapshot:** this checklist records older release work and does not attest to the 0.6.0 candidate. For each new release verify the exact commit, CI results, real-device and backend integration checks, original signing continuity, SHA-256, signed update manifest and approved published assets independently. See [release engineering](RELEASING.md) and [release history](../CHANGELOG.md).

- Candidate: v0.5.3, versionCode 5003, package com.opencord.desktop, minSdk 24, targetSdk 36, universal four ABIs.
- Run all UI regressions including test:ui:051, test:ui:052 and test:ui:053, TypeScript, production build and native Rust tests. Verify original APK certificate and original update-manifest signing key before publishing. Do not publish compile-only CI artifacts.

---

# OpenCord release checklist — 0.4.8 (переключение вкладок во время звонка, аудиообработка, удалённое управление, E2EE-синхронизация и оптимизация демонстрации)

Дата: 2026-12-30. Версия 0.4.8 (поднята с 0.4.7). Установленные клиенты 0.4.7 получат обновление по manifest.json соответствующей платформы.

Каналы обновлений:
- Windows: https://github.com/akimxree/OpenCord-Windows/releases/tag/v0.4.8 — manifest.json, OpenCord_0.4.8_x64-setup.exe, OpenCord_0.4.8_x64_en-US.msi, SHA256SUMS.
- Android: https://github.com/akimxree/OpenCord-Android/releases/tag/v0.4.8 — manifest.json, app-universal-release.apk, SHA256SUMS.

Схема базы данных и миграции не менялись. Серверный код изменён: лимит `remote_input` теперь считается по отправителю (3000 событий за 10 с), рассылка вложений всем участникам переписки (включая собственные устройства отправителя), алиас `conversationId` для истории сообщений. Сервер пересобран и перезапущен на VPS 2026-12-30 (образ opencord-backend, контейнер healthy, `/health/ready` → ready).

## Что вошло в 0.4.8

1. **Звонок не завершается при переключении вкладки или переписки (Windows и Android).** Обработчики сигналов вынесены из пересоздаваемых эффектов, звонок привязан к диалогу, в котором начат; при уходе на другую вкладку показывается подсказка, соединение сохраняется.
2. **Шумоподавление, эхоподавление и автоусиление (Windows и Android).** Ограничения микрофона задаются как `ideal`, поэтому WebView не отбрасывает весь набор; изменение настроек на ходу применяется через `applyConstraints` с пересозданием дорожки без разрыва; в P2P-голосе микрофон также запрашивается с `echoCancellation`, `noiseSuppression`, `autoGainControl`.
3. **Удалённое управление.** Серверный лимит `remote_input` — один счётчик на отправителя, 3000 событий за 10 с (ключ по клиентскому `call_id` позволял обходить лимит и раздувать карту лимитера). Контроллер отправляет ввод с темпом ~60 событий/с, при 429 повторяет то же событие с тем же номером последовательности и экспоненциальной паузой; подсказка про клавишу Delete показывается при выдаче доступа и во время соединения обоим участникам.
4. **E2EE-синхронизация ПК и смартфона.** Double Ratchet-сессии размечены ролью (инициатор/ответчик), расшифровка перебирает всех кандидатов, ответная сессия создаётся отдельно; общий мьютекс на все чтения-записи хранилища сессий (отправка, расшифровка, сброс, импорт истории); старые конверты OCE2E1 перебирают все сессии устройства; запросы roster/identity/bundle ограничены таймаутом 10 с; при смене сервера очищаются кэши в памяти.
5. **Вложения.** Рассылка события вложения и метаданных OCATT1 своим другим устройствам отправителя; проверка магии OCF1 при предпросмотре и скачивании с накоплением первых 4 байт; журнал расшифрованных сообщений стал LRU и помечается на запись при повторном касании; заглушка никогда не заменяет уже видимый текст.
6. **Локализация.** Заглушки шифрования и серверные ошибки переводятся в английской версии.
7. **Демонстрация экрана и оптимизация.** Адаптация качества по двум подряд плохим замерам (каждые 2 с), ступени 30→24→20→15 FPS, лимит битрейта камеры по качеству, P2P-демонстрация 1280×720@15 с лимитом 2.5 Мбит/с на каждого участника (применяется после согласования соединения); кэш ключа подписи и идентификатора устройства, условный опрос 250 мс, ping раз в 2.5 с и не в фоне, троттлинг диагностики.
8. **Версия и документация.** Версия 0.4.8 проставлена в package.json, package-lock.json, src-tauri/Cargo.toml, src-tauri/Cargo.lock, src-tauri/tauri.conf.json, README и docs обоих клиентов. В Android-сборке: versionName=0.4.8, versionCode=4008.

## Версии и проверки

- Windows-репозиторий: `npm run typecheck` — ok; `npm run build` — ok; `cargo test --lib --locked --manifest-path src-tauri/Cargo.toml` — 56 тестов, ok; `npm run test:ui` — 172 проверки в Chromium, ok; `npm run tauri build` — ok.
- Android-репозиторий: `npm run typecheck` — ok; `npm run build` — ok; `cargo test --lib --locked --manifest-path src-tauri/Cargo.toml` — 56 тестов, ok; `npm run test:ui` — 166 проверок в Chromium, ok; `tauri android build --apk` — ok.
- Сервер: `cargo test --manifest-path server/Cargo.toml` — 31 lib + 2 bin, ok (один git-тест пропущен из-за ограничения длины пути Windows в среде сборки).
- `tests/ui-e2ee-sync.mjs` (новая, обе платформы) — 5 проверок: восстановление открытого текста из истории, заглушка не заменяет текст при редактировании, расшифрованное редактирование заменяет текст, обновление списка вложений по метаданным, нет ошибок страницы.
- `tests/ui-call-share.mjs` (Windows) — 33 проверки, `tests/ui-call-mobile.mjs` (Android) — 20 проверок, включая адаптацию к CPU-лимиту кодировщика (снижение до 24 FPS / 8 Мбит/с), подсказку Delete и повтор при 429.
- Chromium UI-проверки используют заглушки Tauri IPC и WebRTC. Сквозной пользовательский путь в браузере пройден; ручная установка на физическое Android-устройство и живой звонок между физическими устройствами не выполнялись.

## Сборка Windows

- `npm run tauri build` завершён успешно 2026-12-30.
- OpenCord_0.4.8_x64-setup.exe — 3 405 636 Б.
- OpenCord_0.4.8_x64_en-US.msi — 4 575 232 Б.
- opencord.exe — 9 235 968 Б; FileVersion 0.4.8, ProductVersion 0.4.8.
- `Get-AuthenticodeSignature` для setup.exe, msi и opencord.exe — NotSigned: сертификата подписи кода в среде нет.
- SHA-256: setup.exe — df0c8952cb227a0a5d3a2b3788d3e283e2dd0d84b662f8505c98f6a2c923a976; msi — 5bb56be1e2e6f0c118fd7fc68212fd83693bc576f90cb6bf19012fc8f8ddf4ec.
- manifest.json подписан ключом C:\secure\opencord-update-key.pem, подпись проверена публичным ключом H0iUuVe+rVwp4X7du12sdqHpiUrJgcyi3g8A0OVCayY= — SIGNATURE_OK; manifest.json — 3ad4d3e3832eb856c9204c557ff950fc315fdca334b4e890c234400855d6a5fc; SHA256SUMS — 302c1e051e00c1480f6cf5fab971cb048001074f7ef1e48c01240b1d76c66ba2.

## Сборка Android

- `tauri android build --apk` — успешно, универсальный APK с четырьмя ABI: arm64-v8a, armeabi-v7a, x86, x86_64.
- `apksigner verify --verbose --print-certs` — Verifies, APK Signature Scheme v2: true, один подписант CN=akimxree.
- SHA-256 сертификата подписи: 90c8db7fc180249fdba50ec51f4abf4b8f8ade03cdb59c80ce50e8cfec9f8047 (тот же релизный сертификат, что у предыдущих версий).
- `aapt2 dump badging`: package com.opencord.desktop, versionCode 4008, versionName 0.4.8, minSdkVersion 24, targetSdkVersion 37, application-label OpenCord, нативные коды arm64-v8a, armeabi-v7a, x86, x86_64.
- `src-tauri/gen/android/app/tauri.properties`: tauri.android.versionName=0.4.8, tauri.android.versionCode=4008.
- app-universal-release.apk — 42 627 134 Б; SHA-256 — 34ee5ad2adfe4e6d90d566423cac5bcc00785e6128a27fdd10cbf2b0bd8616ef.
- manifest.json подписан, подпись проверена — SIGNATURE_OK; manifest.json — 36e47ed15e056c19a3d6020fb358d964864e1b9381b65057ca65156cf5e81c01; SHA256SUMS — e92f6213b0f594e386642143de484ac7844b682be431845b3a367aed11074d58.

## Публикация и проверка после выпуска

- Исходники на `stable` (Windows `1e4e7b7`, Android `80ff8f3`) и аннотированные теги `v0.4.8` отправлены на GitHub; релизы помечены как Latest: https://github.com/akimxree/OpenCord-Windows/releases/tag/v0.4.8 и https://github.com/akimxree/OpenCord-Android/releases/tag/v0.4.8.
- Ассеты скачаны обратно с публичных URL в пустой каталог и сверены: `SHA256SUMS` проходит `sha256sum -c` для setup.exe, msi и APK; SHA-256 manifest.json и SHA256SUMS совпадают с записанными выше.
- `releases/latest/download/manifest.json` обеих платформ возвращает версию 0.4.8 с URL и sha256 0.4.8.
- Подпись обоих manifest.json проверена публичным ключом H0iUuVe+rVwp4X7du12sdqHpiUrJgcyi3g8A0OVCayY= — SIGNATURE_OK.
- Публикация выполнена через GitHub REST API (токен из системного менеджера учётных данных), `gh auth` в среде сборки содержал недействительный токен.
- Ручная установка на чистом профиле Windows и на физическое Android-устройство не выполнялась.
