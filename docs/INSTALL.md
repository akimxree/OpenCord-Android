# Installing and updating OpenCord for Android

This guide covers the universal APK, signature continuity, first launch, updates, removal and troubleshooting.

## Requirements

- Android 8.0 (API 24) or newer.
- ARM64, ARMv7 or x86_64 device/emulator supported by the universal APK.
- An OpenCord account on `https://akimx.duckdns.org` or a compatible self-hosted server.
- Network access to the server. Calls also require microphone, camera and, where used, screen-capture consent.

## Download a release

Open the [latest GitHub release](https://github.com/akimxree/OpenCord-Android/releases/latest) and download:

| Asset | Purpose |
| --- | --- |
| `app-universal-release.apk` | Installable Android package containing the supported ABIs. |
| `SHA256SUMS` | Verify the APK before installation when it was copied through another channel. |
| `manifest.json` | Signed metadata used by the in-app update check. Do not install it as an app. |

## Verify the APK

On a computer, run one of these commands in the download directory:

```powershell
Get-FileHash .\app-universal-release.apk -Algorithm SHA256
Get-Content .\SHA256SUMS
```

```bash
sha256sum app-universal-release.apk
cat SHA256SUMS
```

The values must match. The in-app updater separately checks the Ed25519 signature of `manifest.json` and the SHA-256 value of the APK it downloads.

## Install on a phone or tablet

1. Download the APK on the device, or copy the verified file from a computer.
2. Open it with the device's file manager.
3. If Android blocks installation from this source, allow installs from that file manager or browser in the system settings, then return to the installer.
4. Confirm installation and open OpenCord.

Android may show the standard warning for apps distributed outside Google Play. The package is signed by the OpenCord release certificate. Android verifies that certificate whenever an existing installation is updated.

### Install with ADB

Enable Developer options and USB debugging, connect the device, then run:

```bash
adb devices
adb install -r app-universal-release.apk
```

If an older test build was signed with a different key, Android reports `INSTALL_FAILED_UPDATE_INCOMPATIBLE`. Uninstall the old test build only after confirming that it has no local data you need; a different signing key cannot update it in place.

## Release signature and updates

Every public APK must be signed with the same OpenCord release keystore. Losing that keystore means existing installations cannot receive an in-place update from builds signed with a new key. Back up the keystore and its passwords securely outside the repository.

Never commit `*.jks`, `*.keystore`, `keystore.properties`, password files, signing environment dumps or `google-services.json`. The build reads signing material from these environment variables:

- `OPENCORD_KEYSTORE` — path to the JKS file;
- `OPENCORD_STORE_PASSWORD` — store password;
- `OPENCORD_KEY_PASSWORD` — key password;
- key alias — `opencord`.

Update through the latest GitHub release or the in-app updater. If Android reports a package or signature conflict, do not delete application data merely to bypass it. Download the asset again from the official repository and verify its checksum.

## Server selection

The Android release resolves the backend from `OPENCORD_API_BASE`, `server.json` in the application's private data directory, or the address compiled into the build. The normal signed APK currently uses the compiled default server; the server picker is not shown on the sign-in screen.

For a self-hosted deployment, use a managed build or provision the application data before first launch. The supported source change is to set `DEFAULT_API_BASE` in `src-tauri/src/lib.rs` to the deployment's HTTPS origin and build an APK signed with your own Android key. For local development, `OPENCORD_API_BASE` can be supplied to a debuggable build launched under developer tooling. HTTP is allowed only for `localhost` and `127.0.0.1`; all other release endpoints require HTTPS.

Changing the server clears the stored session and encrypted local cache so that accounts, messages and E2EE state do not mix.

## Update

Keep the package installed and install the newer APK from the same GitHub repository. Android checks that the package name and signing certificate match. A successful update preserves application data, including the encrypted local history.

For a manual update:

```bash
adb install -r app-universal-release.apk
```

Confirm the new version in Android's App info screen or inside OpenCord after launch.

## Uninstall

Long-press the OpenCord icon and choose **Uninstall**, or use **Settings → Apps → OpenCord → Uninstall**. Uninstalling removes the application's private data, local session and encrypted message cache. Export anything you need before uninstalling.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| App will not install | Verify Android 8.0+, free storage and permission to install from the selected source. |
| Update rejected | Compare the package with the official release and confirm it uses the OpenCord signing certificate. Do not uninstall existing data until it has been backed up. |
| Server unreachable | This signed build connects to the compiled default server. For another host, use a managed build with the correct HTTPS origin. |
| Calls have no sound or camera | Grant Microphone and Camera permissions in Android settings, check the network and let a self-hoster configure Coturn. |
| No push notification | Grant notification permission, disable battery optimization only if appropriate and confirm that the self-host server has valid FCM credentials. |
| Decryption warning persists | Keep the device's application data intact and report the version, device model and sanitized diagnostics. Never send recovery codes, tokens or decrypted messages. |

Useful diagnostics while a device is connected:

```bash
adb devices
adb shell dumpsys package com.opencord.desktop | Select-String versionName,versionCode
adb logcat | Select-String -Pattern 'OpenCord|RustStdoutStderr|AndroidRuntime'
```

The package identifier is `com.opencord.desktop`. Review logs before sharing them and remove tokens, message text, user identifiers and other personal data.

## Русская памятка

Скачайте `app-universal-release.apk` со страницы GitHub Releases и при передаче файла иным способом сверьте SHA-256 с `SHA256SUMS`. Нужен Android 8.0 или новее. Обновления устанавливайте только из того же репозитория: APK должен быть подписан тем же сертификатом. Удаление приложения стирает его локальные данные, включая зашифрованную историю. В обычной публичной сборке адрес сервера встроен; для собственного сервера требуется управляемая сборка с корректным HTTPS-адресом.
