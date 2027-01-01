# <img src="docs/assets/brand.svg" alt="" width="38"> OpenCord for Android

<p align="center"><strong>Private conversations. Calls. Communities. Yours to control.</strong></p>
<p align="center"><img src="docs/screenshots/en/showcase.png" alt="OpenCord for Android product preview" width="100%"></p>
<p align="center">
  <a href="https://github.com/akimxree/OpenCord-Android/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/akimxree/OpenCord-Android?style=for-the-badge&amp;label=release&amp;color=82a7ff"></a>
  <a href="https://github.com/akimxree/OpenCord-Android/actions/workflows/validate.yml"><img alt="Validation workflow" src="https://github.com/akimxree/OpenCord-Android/actions/workflows/validate.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/github/license/akimxree/OpenCord-Android?style=for-the-badge&amp;color=293447"></a>
  <img alt="Android 8.0+ documented support; APK minSdk 24, targetSdk 36; distributed outside Google Play." src="https://img.shields.io/badge/platform-Android%208%2B-171d29?style=for-the-badge">
  <img alt="Tauri 2 · Rust · React" src="https://img.shields.io/badge/Tauri%202-Rust%20%2B%20React-293447?style=for-the-badge">
</p>
<p align="center"><a href="https://github.com/akimxree/OpenCord-Android/releases/latest"><strong>Download latest</strong></a> · <a href="https://akimxree.github.io/OpenCord-Android/">Website (EN)</a> · <a href="https://akimxree.github.io/OpenCord-Android/ru/" lang="ru">Сайт (RU)</a> · <a href="docs/INSTALL.md">Install</a> · <a href="#english">English</a> · <a href="#русский">Русский</a> · <a href="https://github.com/akimxree/OpenCord-Windows">Windows client</a></p>

---

<a id="english"></a>
## OpenCord for Android

OpenCord is an open-source messenger with device-encrypted direct-message text and attachment contents, real-time presence, WebRTC calls, screen sharing and persistent peer-to-peer communities. Windows and Android are separate native clients built with Tauri 2, Rust, React and TypeScript; both connect to the same OpenCord backend. The backend can be self-hosted.

### Features

| Private messaging | People and calls | Communities |
| --- | --- | --- |
| Replies, reactions, editing, search, pins and personal or mutual chat deletion | Friend requests by QR or search, blocking, presence and profile privacy | Encrypted invitation cards in direct chats, explicit acceptance and verified reconnect |
| Encrypted attachments, shared-media gallery and voice/video messages | Voice/video calls, call chat and device controls while connected | Local registry/history, roles, encrypted text and small files, voice and screen sharing |

**Built for Android**

- Native Android MediaProjection in calls and communities, per-attempt permission and scoped cleanup; receive screen presentations from Windows and Android.
- Speaker, earpiece and available headset selection in direct calls and community voice, actual-route status and proximity sensing for audio-only sessions. Direct calls retain priority over community audio.
- Front/rear camera switching in calls and video messages; swipe replies, compact recorder and attachments on mobile.
- Can request consent-based control of a Windows host. Android cannot be controlled remotely by OpenCord.

**0.6.0 highlights:** the Midnight visual system unifies both clients and repository sites with a cold graphite and silver-blue palette, a refreshed brand mark, and consistent messaging, call, profile and community controls. Live messages, calls and section/profile transitions now animate; tap a contact avatar or name to view their profile. Android keeps the message composer focused during sends and emoji selection, and Jump to latest stays above the composer. Invisible automatically hides account last-seen without changing the saved privacy preference; Do not disturb remains visible and now correctly suppresses new-message push. Earlier 0.5.4 changes introduced persistent community admission/retry and improved media ownership, device routing and session boundaries. See [release history](CHANGELOG.md); the download link always points to the latest published build.

**0.6.1 highlights:**

- Disappearing text with a user-selected timer; one-view photo, voice and video messages use dedicated protected paths. Protected content cannot be copied or forwarded in the supported client, and supported OS capture controls are used during protected views. Modified clients and external cameras cannot be prevented.
- One-time and recurring scheduled text messages use an encrypted local queue and send when an eligible connection is available; community delivery requires the connected host's acknowledgement.
- Copy and select multiple ordinary messages; forward ordinary text to available chat targets with optional informational sender display attribution. Direct recorded attachments can be forwarded between direct chats, and ordinary community recordings between eligible community rooms. Community recording ↔ direct-chat forwarding is not supported.
- Voice recordings up to 10 minutes, video recordings up to 90 seconds; configurable automatic playback of subsequent recorded messages and refreshed in-app message, notification and call cues. Android system notification-channel audio is managed separately by the OS.
- Camera zoom is available only on supported camera hardware; front/back camera switching and screen presentation remain device-dependent.

Exact features of the currently published installer are described in [release history](CHANGELOG.md); downloads always point to the latest published build. See the [English website](https://akimxree.github.io/OpenCord-Android/) or [Russian website](https://akimxree.github.io/OpenCord-Android/ru/).

### Screenshots

<p align="center">
  <img src="docs/screenshots/en/android-chat.png" alt="Encrypted chat on Android" width="24%">
  <img src="docs/screenshots/en/android-chats.png" alt="Chat list on Android" width="24%">
  <img src="docs/screenshots/en/android-friends.png" alt="Friends on Android" width="24%">
  <img src="docs/screenshots/en/android-settings.png" alt="Settings on Android" width="24%">
</p>

<p align="center">
  <img src="docs/screenshots/en/android-call.png" alt="Call workspace on Android" width="24%">
  <img src="docs/screenshots/en/android-community.png" alt="Private P2P community on Android" width="24%">
  <img src="docs/screenshots/en/android-video-message.png" alt="Video-message recorder on Android" width="24%">
  <img src="docs/screenshots/en/android-attachments.png" alt="Shared attachment gallery on Android" width="24%">
</p>
These English previews are rendered from the application with synthetic UI fixtures. The screenshot generator can be re-run against the final candidate; see the [English website](https://akimxree.github.io/OpenCord-Android/).

### Download and install

The APK declares `minSdk 24` (Android 7.0) and `targetSdk 36`; the documented supported baseline is Android 8.0 (API 26) or newer. Minimum install eligibility is not a guarantee of feature compatibility on older hardware or Android releases. The APK is distributed outside Google Play.

From [official GitHub Releases](https://github.com/akimxree/OpenCord-Android/releases/latest):

- `app-universal-release.apk` — universal APK with supported ABIs.
- `SHA256SUMS` — checksums for published artifacts.
- `manifest.json` — Ed25519-signed manifest used by the built-in updater.

The APK uses the OpenCord original release signing certificate. In-place updates require the same certificate; a build signed with a different key is not an update. Use the same repository and verify the checksum.

Read [installation and verification](docs/INSTALL.md).

### Privacy and limits

- Invisible mode presents the account as offline and automatically hides last-seen timestamps, independent of the profile setting. Leaving Invisible restores the original preference; Do not disturb remains visible. This does not erase previously disclosed information or hide communication/device metadata.

- Direct-message content uses X3DH key agreement (X25519), HKDF-SHA256, ChaCha20-Poly1305 and Double Ratchet. Decrypted history is cached in an encrypted local vault. The server stores ciphertext, not decrypted direct-message text or attachment contents.
- Accounts, public profile fields, relationship/routing metadata, timestamps, sizes, attachment names, reactions, delivery metadata and call signalling metadata remain server-visible. WebRTC media is protected by transport security; endpoint/device trust still matters.
- Communities use a shared room key, signed content and signed roster controls. Membership/history are scoped locally to the account and server. Up to 32 saved rooms and the latest 200 text entries per room; generic transient files are not retained as history. Dedicated recorded media uses bounded encrypted host storage. Only one room actively connects at a time.
- **The room owner must be online**, not necessarily in a voice channel. Joining and switching with active media require explicit confirmation. Offline owner deletion is processed after a verified notice arrives, not while a device is unreachable.
- P2P community connections use direct WebRTC with STUN only. VPNs, UDP filtering, restrictive NAT and firewalls may prevent connection or media exchange; connectivity is not guaranteed.

See the [security model](docs/SECURITY_MODEL.md), [persistent community design](docs/persistent-p2p-communities.md) and [security reporting policy](SECURITY.md).

### Self-host your own server

The repository includes Axum API, PostgreSQL, WebSocket signalling, Caddy and optional Coturn/FCM setup. Generate secrets locally using the supported Compose configuration:

~~~bash
docker compose up -d --wait
docker compose logs secrets-init
~~~

The first account uses the one-time bootstrap token printed by **secrets-init**. Clients resolve the backend through `OPENCORD_API_BASE`, stored `server.json`, then the compiled default. Release builds require HTTPS except localhost/127.0.0.1. Read [self-hosting](docs/SELF_HOST.md) before deploying for registration modes, HTTPS, TURN, backups and recovery.

### Build from source

**Requirements**

- Android SDK with platform 36 and build tools
- Android NDK matching the Tauri configuration
- Android platform-tools (adb)
- JDK 17 or newer
- Node.js 20 or newer and npm
- Rust stable with rustup and the required Android targets
- For ARM64 devices: aarch64-linux-android target

**Install and run**

~~~bash
npm ci
npm run tauri dev
~~~

**Production build**

~~~powershell
npm ci
pwsh ./scripts/android-preflight.ps1
npm run build
npx tauri android build --apk
~~~
For an ARM64-only package use:

~~~powershell
npm run tauri android build -- --apk --target aarch64
~~~
The preflight script can also build an APK with **-BuildApk**.

### Tests and validation

~~~bash
npm run typecheck
npm run build
npm run test:ui
npm run test:ui:054
npm run test:ui:060
node server/tests/qa_presence_privacy.mjs
cargo test --locked --manifest-path server/Cargo.toml
cargo test --lib --locked --manifest-path src-tauri/Cargo.toml
~~~

The deterministic presence SQL fixture uses Node.js 24 or newer (the CI runtime is Node.js 26); it is not a substitute for real PostgreSQL/API validation. GitHub Actions runs build, Rust tests and browser checks. The browser suite uses synthetic Tauri IPC, synthetic accounts and real WebRTC where applicable; native media/device behavior also needs real device testing. A successful synthetic test is not a guarantee about every device or network.

### Repository map

~~~text
server/                  Axum API, WebSocket gateway, PostgreSQL migrations, admin CLI
src-tauri/               Rust client core: E2EE, storage, sync, calls, attachments, updates
src/                     React + TypeScript user interface
src/features/p2p/        Persistent, encrypted peer-to-peer rooms
src/features/server/     Server selection utilities
scripts/                 Release signing, icon generation, load testing and helpers
tests/                   Chromium UI and P2P integration checks
docs/                    Installation, architecture, security, development and operations
deploy/                  Production reverse proxy, backup and migration helpers
public/                  Static icons and web assets
~~~

### Documentation

| Document | Purpose |
| --- | --- |
| [Installation guide](docs/INSTALL.md) | Install, update, verify checksums and troubleshoot |
| [Architecture](docs/ARCHITECTURE.md) | Components, data flow, storage, E2EE and deployment topology |
| [Security model](docs/SECURITY_MODEL.md) | Threat model, key handling, metadata exposure and limitations |
| [Development guide](docs/DEVELOPMENT.md) | Tooling, project layout, coding workflow, tests and debugging |
| [Midnight design system](docs/DESIGN_SYSTEM.md) | Shared palette, interaction, accessibility, assets and visual validation |
| [Self-hosting](docs/SELF_HOST.md) | One-command deployment, secrets, invites, HTTPS, TURN, FCM and backups |
| [Release engineering](docs/RELEASING.md) | Versioning, signing, update manifests, GitHub releases and verification |
| [FAQ](docs/FAQ.md) | Common product, privacy and operational questions |
| [ADR-0001](docs/ADR-0001-guilds-selfhost-p2p.md) | Guild configuration, self-host and P2P design record |
| [Release checklist](docs/RELEASE_CHECKLIST.md) | Historical release verification snapshot |
| [Security policy](SECURITY.md) | Responsible vulnerability reporting |
| [Contributing](CONTRIBUTING.md) | Feedback and contribution policy |
| [Support](SUPPORT.md) | Where to ask for help |
| [Support the project](docs/FUNDING.md) | Ways to support the project financially |
| [Changelog](CHANGELOG.md) | Version history |
| [Persistent P2P communities](docs/persistent-p2p-communities.md) | Saved rooms, admission, reconnect, role and media limits |

Bug reports and feature requests are welcome via [GitHub Issues](https://github.com/akimxree/OpenCord-Android/issues). External pull requests are not accepted at this time. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Released under the [MIT License](LICENSE).

### Support the project

OpenCord is free and open source under MIT. Financial support is voluntary, does not unlock features and helps cover infrastructure and maintenance.

<p align="center">
  <a href="https://boosty.to/opencord"><img alt="Support on Boosty" src="https://img.shields.io/badge/Boosty-support-293447?style=for-the-badge&amp;logo=boosty&amp;logoColor=white"></a>
  <a href="https://www.donationalerts.com/r/opencord"><img alt="Support on DonationAlerts" src="https://img.shields.io/badge/DonationAlerts-support-293447?style=for-the-badge"></a>
  <a href="https://yoomoney.ru/to/4100119721392632"><img alt="Support via YooMoney" src="https://img.shields.io/badge/YooMoney-support-293447?style=for-the-badge"></a>
  <a href="docs/FUNDING.md#cryptocurrency"><img alt="Cryptocurrency addresses" src="https://img.shields.io/badge/Crypto-addresses-293447?style=for-the-badge&amp;logo=bitcoin&amp;logoColor=white"></a>
</p>

All funding methods: [funding documentation](docs/FUNDING.md).

---

<a id="russian"></a>
<a id="русский"></a>
## OpenCord для Android

<p align="center"><a href="https://akimxree.github.io/OpenCord-Android/ru/"><img src="docs/screenshots/ru/showcase.png" alt="Предпросмотр интерфейса OpenCord для Android" width="100%"></a></p>

[Сайт на русском](https://akimxree.github.io/OpenCord-Android/ru/) · [Скачать последнюю версию](https://github.com/akimxree/OpenCord-Android/releases/latest) · [Инструкция по установке](docs/INSTALL.md)

OpenCord — мессенджер с открытым исходным кодом, шифрованием текста личных сообщений и содержимого вложений на устройстве, статусами пользователей, голосовыми и видеозвонками, демонстрацией экрана и постоянными P2P-сообществами. Клиенты для Windows и Android подключаются к одному серверу; сервер можно развернуть самостоятельно.

**Новое в 0.6.0:** общая дизайн-система Midnight (холодный графит, серебристо-синие акценты и обновлённый знак), единые элементы переписки, звонков, профиля и сообществ, а также оформление обоих сайтов. Плавные анимации новых сообщений, звонков, разделов и профиля; профиль собеседника открывается по аватару или имени. При отправке и выборе эмодзи сохраняется фокус поля ввода, кнопка перехода к последним сообщениям не перекрывает его. «Невидимка» скрывает последнее посещение независимо от сохранённой настройки, а видимый режим «Не беспокоить» корректно подавляет push новых сообщений. Ссылка на скачивание всегда ведёт к последней опубликованной сборке.

### Возможности

- Личные чаты: поиск, ответы, реакции, редактирование, закрепления, удаление переписки у себя или у обоих после подтверждения.
- Галерея вложений, голосовые и видеосообщения с компактными элементами управления.
- Друзья и заявки через поиск или QR, статусы, уведомления, настройки приватности и блокировки.
- В сообществах: приглашения в защищённой личной переписке, явное принятие, повторное подключение проверенного устройства, отдельная история и роли, текст, небольшие файлы, голос и демонстрация экрана.

**Особенности Android**

- Нативный показ экрана в звонках и сообществах через Android MediaProjection с системным подтверждением.
- Выбор громкоговорителя, разговорного динамика и доступной гарнитуры, фактическое состояние аудиовыхода и датчик приближения в аудиорежиме; приоритет личного звонка.
- Переключение фронтальной и основной камер в звонках и видеосообщениях, свайп для ответа и компактные элементы записи.
- Можно управлять компьютером Windows с разрешения собеседника; дистанционное управление самим Android не поддерживается.

**Новое в 0.6.1:**

- Исчезающие текстовые сообщения с выбранным таймером; одноразовые фото, голосовые и видеосообщения используют отдельные защищённые механизмы. Защищённое содержимое нельзя копировать или пересылать в поддерживаемом клиенте, а для просмотра используются доступные системные средства блокировки захвата. Нельзя защититься от изменённых клиентов или внешней камеры.
- Разовые и повторяющиеся запланированные текстовые сообщения используют зашифрованную локальную очередь и отправляются при доступном подключении; доставка в сообщество требует подтверждения подключённого владельца.
- Копирование и выбор нескольких обычных сообщений; пересылка обычного текста в доступные чаты с необязательной информационной пометкой имени отправителя. Обычные записанные вложения можно пересылать между личными чатами, а записи сообществ — между доступными комнатами. Пересылка записей между сообществами и личными чатами пока не поддерживается.
- Голосовые сообщения до 10 минут, видеосообщения до 90 секунд; настройки автоматического воспроизведения следующих записей и обновлённые звуки сообщений, уведомлений и звонков внутри приложения. Звук системного канала уведомлений Android управляется отдельно операционной системой.
- Приближение камеры доступно только на поддерживаемом оборудовании; переключение камер и демонстрация экрана зависят от устройства.

Возможности опубликованного установщика уточняйте в [истории версий](CHANGELOG.md). Ссылка на скачивание ведёт к последней опубликованной сборке. Подробности — на [русской версии сайта](https://akimxree.github.io/OpenCord-Android/ru/).

### Скриншоты

<p align="center">
  <img src="docs/screenshots/ru/android-chat.png" alt="Личная переписка на Android" width="24%">
  <img src="docs/screenshots/ru/android-chats.png" alt="Список диалогов на Android" width="24%">
  <img src="docs/screenshots/ru/android-friends.png" alt="Друзья на Android" width="24%">
  <img src="docs/screenshots/ru/android-settings.png" alt="Настройки звука и видео на Android" width="24%">
</p>
<p align="center">
  <img src="docs/screenshots/ru/android-call.png" alt="Окно звонка на Android" width="24%">
  <img src="docs/screenshots/ru/android-community.png" alt="P2P-сообщество на Android" width="24%">
  <img src="docs/screenshots/ru/android-video-message.png" alt="Запись видеосообщения на Android" width="24%">
  <img src="docs/screenshots/ru/android-attachments.png" alt="Галерея вложений на Android" width="24%">
</p>

Предпросмотры реального интерфейса с демонстрационными данными на русском языке. Генератор скриншотов можно повторно запустить на финальной сборке; см. [русский сайт](https://akimxree.github.io/OpenCord-Android/ru/).

### Установка

APK объявляет `minSdk 24` (Android 7.0) и `targetSdk 36`; документированная поддержка — Android 8.0 (API 26) и новее. Возможность установки не гарантирует работу всех функций на старых версиях и устройствах. APK распространяется вне Google Play. Скачайте актуальную сборку из [GitHub Releases](https://github.com/akimxree/OpenCord-Android/releases/latest), а инструкции по установке и проверке смотрите в [руководстве](docs/INSTALL.md).

APK подписан оригинальным сертификатом релизов. Для обновления поверх установленного приложения требуется тот же сертификат. Сверяйте SHA-256 и скачивайте из официального репозитория.

### Приватность и ограничения

Режим «Невидимка» показывает аккаунт как офлайн и автоматически скрывает время последней активности независимо от настройки профиля. При выходе прежняя настройка сохраняется, «Не беспокоить» остаётся видимым. Это не удаляет уже раскрытую информацию и не скрывает метаданные общения или устройств.

Содержимое личных сообщений и файлов шифруется на устройстве, но серверу доступны данные аккаунтов и публичных профилей, метаданные маршрутизации, времени, размеров, названия вложений, реакции и сигналы звонков. WebRTC обеспечивает защиту транспорта, но не исключает риски конечных устройств. Для P2P-комнат используется общий ключ и подписанные сообщения/состав участников. Сохраняются до 32 комнат и 200 последних текстовых записей в каждой; обычные временные файлы в историю не входят. Записанные медиа используют ограниченное зашифрованное хранилище владельца.

Для активного подключения **владелец сообщества должен быть онлайн**, но ему не обязательно входить в голосовой канал. Активна одна комната; переключение с работающим голосом или демонстрацией требует подтверждения. Удаление комнаты у офлайн-участника применяется после получения проверенного уведомления. P2P-связь зависит от сети, встроенный TURN для сообществ отсутствует; видео с камеры в сообществах и серверные групповые сообщения пока не поддерживаются.

**Важно:** VPN, фильтрация UDP, ограничивающий NAT и межсетевые экраны могут препятствовать прямому подключению P2P-сообществ и обмену медиа. Соединение через STUN зависит от сети и не гарантируется.

Подробнее: [модель безопасности](docs/SECURITY_MODEL.md), [устройство P2P-сообществ](docs/persistent-p2p-communities.md), [самостоятельное развёртывание](docs/SELF_HOST.md), [разработка](docs/DEVELOPMENT.md) и [история версий](CHANGELOG.md).

### Поддержка проекта

OpenCord бесплатный и распространяется по лицензии MIT. Финансовая поддержка добровольна, не влияет на доступ к функциям и помогает оплачивать инфраструктуру и разработку.

[Boosty](https://boosty.to/opencord) · [DonationAlerts](https://www.donationalerts.com/r/opencord) · [ЮMoney](https://yoomoney.ru/to/4100119721392632) · [Адреса криптовалют](docs/FUNDING.md#cryptocurrency).

Все способы поддержки: [финансирование проекта](docs/FUNDING.md). Об ошибках и предложениях сообщайте через [Issues](https://github.com/akimxree/OpenCord-Android/issues); об уязвимостях — приватно по [политике безопасности](SECURITY.md).
