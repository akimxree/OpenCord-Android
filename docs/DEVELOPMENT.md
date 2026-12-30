# OpenCord Developer Guide (Android)

This guide describes Android development, the shared Rust/React core, device testing and local validation for OpenCord 0.4.8.

## Toolchain

| Tool | Requirement |
| --- | --- |
| Host | Windows or another host supported by Tauri 2 Android |
| Node.js | 20 or newer; CI uses Node.js 26 |
| Rust | Stable toolchain with Android Rust targets |
| JDK | 17 or newer |
| Android Studio / SDK | Android SDK, Platform Tools, Command-line tools and an NDK (side by side) |
| Target | Android 8.0 (API 24) or newer for runtime testing |
| Docker | Compose v2 for the local backend stack |

For an ARM64 physical device:

```powershell
rustup target add aarch64-linux-android
```

Install platform/build tools matching the project's compile and target SDK through Android Studio SDK Manager. Verify the host:

```powershell
node --version
npm --version
rustc --version
java -version
adb devices
pwsh ./scripts/android-preflight.ps1
```

`android-preflight.ps1` checks Node, Rust, JDK, Android SDK/NDK, the ARM64 Rust target, npm dependencies and the generated Android project. Its output is safe to paste after checking that it contains no usernames or secrets. The script does not change system settings.

## First setup

```powershell
npm ci
rustup component add rustfmt clippy
pwsh ./scripts/android-preflight.ps1 -InitializeAndroidProject
```

The generated Tauri Android project is tracked so that Android-specific permissions, notification handling and release signing configuration remain reviewable. Build tools may rewrite generated values; inspect `git status` and never commit local keystores, passwords, service-account JSON or APK outputs.

Start the local backend when exercising real account, message and call flows:

```powershell
docker compose -f docker-compose.dev.yml up -d --wait
docker compose -f docker-compose.dev.yml logs -f backend
```

## Run on a device

Enable Developer options and USB debugging, connect the device and accept the RSA prompt:

```powershell
adb devices
npm run tauri android dev
```

For a specific target or emulator, pass the Tauri Android target option supported by the installed CLI. Keep debug builds separate from the release-signed application when testing signing and upgrade behavior.

The signed release APK currently uses the compiled default backend. To test a local server, use a development build and provision the API origin through the runtime configuration supported by the Rust core, or create a disposable test build with the intended local HTTPS/localhost origin. Release builds permit HTTP only for `localhost` and `127.0.0.1`.

## Build an unsigned/local APK

```powershell
npm run build
npx tauri android build --apk
```

For ARM64 only:

```powershell
npm run tauri android build -- --apk --target aarch64
```

`pwsh ./scripts/android-preflight.ps1 -BuildApk` runs the preflight and the ARM64 build together. A release build needs the signing environment described in [RELEASING.md](RELEASING.md#android-release-signing).

## Repository layout

```text
src/                              React + TypeScript interface
  features/p2p/                   Manual-signalling P2P rooms
  features/server/                Server configuration utilities
  localization/                   English/Russian localization
  styles/                         Tokens, mobile shell and feature styles
src-tauri/                        Tauri shell and Rust client core
  src/e2ee.rs                     Device keys and Double Ratchet integration
  src/storage.rs                  Encrypted history and local state
  src/updates.rs                  Signed manifest verification and updater
  src/lib.rs                      IPC, WebSocket bridge and orchestration
  gen/android/                    Android project, Gradle config and native plugins
server/                           Axum + SQLx backend and migrations
scripts/                          Preflight, signing, migration and load-test tools
tests/                            Chromium UI and P2P integration checks
deploy/                           Caddy, backups and migration helpers
docs/                             Architecture, security, install and operations
```

Keep private keys, decrypted history, session tokens and push credentials in Rust-owned storage or Android Keystore-backed mechanisms. WebView code should receive only the minimum data needed to render a screen.

## Frontend workflow

```powershell
npm run typecheck
npm run build
npm run test:ui
```

The Chromium suite uses a seeded Tauri IPC mock and covers phone and desktop viewport widths in addition to platform-specific screens. Start Vite when running an individual browser test:

```powershell
Start-Process npm.cmd -ArgumentList 'run','dev','--','--host','127.0.0.1','--port','1420'
npm run test:ui
```

For UI work, verify:

- 390 px phone layout and relevant larger viewports;
- system back behavior and modal/sheet dismissal;
- safe areas, keyboard overlap and scroll containment;
- English and Russian strings;
- empty, loading, error and long-list states;
- that a chat list grows and scrolls without replacing its existing items.

Generated screenshots belong below ignored subdirectories. Only curated images referenced by documentation should be committed.

## Rust and backend workflow

```powershell
cargo test --lib --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path server/Cargo.toml
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo fmt --manifest-path server/Cargo.toml -- --check
```

Android-specific Kotlin/Java code should be kept small and covered by a debug-device flow. Check notification permissions, deep links and background behavior on a physical device when the change touches platform code.

Migrations are ordered forward/rollback pairs under `server/migrations/`. Never edit an already published migration. Add authorization tests for route changes and unit tests for malformed keys, failed decrypts and manifest/signature errors.

## Debugging on Android

```powershell
adb logcat | Select-String -Pattern 'OpenCord|RustStdoutStderr|AndroidRuntime'
adb shell dumpsys package com.opencord.desktop | Select-String versionName,versionCode
adb shell am force-stop com.opencord.desktop
```

Useful checks:

- **Blank or stalled WebView:** inspect logcat for JavaScript and Rust bridge errors, then restart the development process.
- **Backend unavailable:** confirm HTTPS/WebSocket reachability from the device and a valid certificate chain.
- **Calls:** grant runtime permissions, test Wi-Fi and mobile data, and confirm TURN configuration on self-hosted servers.
- **Push:** verify notification permission, FCM configuration on the server and the device's battery policy. Do not commit `google-services.json`.
- **Encryption:** reproduce with a disposable account. Do not clear app data until logs have been captured, because encrypted history and device keys may be removed.

Logs and screenshots must be reviewed for tokens, phone numbers, message text, user identifiers and private file names before they are shared.

## Continuous integration and pre-push checks

The GitHub Actions workflow validates the TypeScript build, Chromium UI suite, Rust server and Rust client library. Android packaging is validated locally by the preflight and a device install because Gradle/SDK and signing material are environment-specific.

Before publishing a change:

```powershell
npm run typecheck
npm run build
npm run test:ui
cargo test --locked --manifest-path server/Cargo.toml
cargo test --lib --locked --manifest-path src-tauri/Cargo.toml
git diff --check
git status --short --ignored
```

Confirm that no `.jks`, keystore, `.pem`, `.env`, `google-services.json`, password file, APK or decrypted export is staged.

OpenCord is maintained under the policy in [CONTRIBUTING.md](../CONTRIBUTING.md). External pull requests are not accepted at this time. Use the GitHub issue forms for reproducible bugs and feature proposals.
