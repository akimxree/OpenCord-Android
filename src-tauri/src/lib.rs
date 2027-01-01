#[cfg(target_os = "android")]
use keyring_core::{Entry, Error as KeyringError};
#[cfg(not(target_os = "android"))]
use keyring::{Entry, Error as KeyringError};
use serde::{Deserialize, Serialize};
use futures_util::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_fs::FsExt;
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;
mod storage;
mod e2ee;
mod updates;
mod remote_control;
mod p2p;
mod schedule;
mod protected_capture;
mod protected_lifecycle;
mod protected_ipc;
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    http::header::{AUTHORIZATION, HeaderValue},
};

const DEFAULT_API_BASE: &str = "https://akimx.duckdns.org";

/// Reads the API endpoint from the process environment so one build can target
/// local development or a remote installation.
fn validate_api_base(raw: &str, require_https: bool) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/').to_string();
    let parsed = reqwest::Url::parse(&trimmed)
        .map_err(|_| "OPENCORD_API_BASE must be a valid absolute URL.".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "" && parsed.path() != "/")
    {
        return Err("OPENCORD_API_BASE must be an http:// or https:// origin without credentials, path, query, or fragment.".to_string());
    }
    if require_https
        && parsed.scheme() != "https"
        && parsed.host_str() != Some("127.0.0.1")
        && parsed.host_str() != Some("localhost")
    {
        return Err("Release builds require HTTPS for non-local OpenCord servers.".to_string());
    }
    Ok(trimmed)
}

fn api_base() -> Result<String, String> {
    let raw = std::env::var("OPENCORD_API_BASE")
        .unwrap_or_else(|_| DEFAULT_API_BASE.to_string());
    validate_api_base(&raw, !cfg!(debug_assertions))
}

/// This is only an official-role presentation flag, not cryptographic
/// identity verification. Self-hosted or development origins are ineligible.
fn official_origin_matches(raw: &str) -> bool {
    let candidate = validate_api_base(raw, true).ok()
        .and_then(|value| reqwest::Url::parse(&value).ok());
    let bundled = reqwest::Url::parse(DEFAULT_API_BASE).ok();
    matches!((candidate, bundled), (Some(current), Some(official)) if current.origin() == official.origin())
}

#[tauri::command]
fn official_role_origin() -> bool {
    api_base().ok().is_some_and(|origin| official_origin_matches(&origin))
}

#[cfg(test)]
mod official_role_origin_tests {
    use super::*;
    #[test]
    fn only_the_bundled_https_origin_qualifies() {
        assert!(official_origin_matches(DEFAULT_API_BASE));
        assert!(official_origin_matches("https://AKIMX.duckdns.org:443/"));
        for other in ["http://akimx.duckdns.org", "https://akimx.duckdns.org:444", "https://akimx.duckdns.org.example", "https://akimx.duckdns.org@another.example", "https://akimx.duckdns.org/path", "http://localhost:3000"] {
            assert!(!official_origin_matches(other), "{other}");
        }
    }
}
/// Shared HTTP client with a bounded TCP/TLS connect timeout. Individual
/// requests (large uploads/downloads) keep their own streaming duration.
fn http_client() -> reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())).clone()
}
const KEYRING_SERVICE: &str = "com.opencord.desktop";
const KEYRING_USER: &str = "session-token";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserDto {
    id: String,
    username: String,
    #[serde(alias = "display_name")]
    display_name: String,
    status: String,
    #[serde(default)]
    bio: String,
    #[serde(default)]
    show_bio: bool,
    #[serde(default)]
    show_avatar: bool,
    #[serde(default)]
    show_banner: bool,
    #[serde(default)]
    show_last_seen: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerProfileDto {
    id: String,
    username: String,
    display_name: String,
    status: String,
    #[serde(default)]
    bio: String,
    #[serde(default)]
    last_seen_at: Option<String>,
}

#[derive(Deserialize)]
struct LoginResponse {
    token: String,
    user: UserDto,
}

fn token_entry() -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|error| format!("Защищённое хранилище учётных данных недоступно: {error}"))
}

fn is_malformed_credential(error: &KeyringError) -> bool {
    matches!(error, KeyringError::BadDataFormat(..))
}

static SESSION_TOKEN_CACHE: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn remember_session_token(token: &str) {
    let mut changed=false;
    if let Ok(mut cache) = SESSION_TOKEN_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        changed=cache.as_deref()!=Some(token);
        *cache = Some(token.to_string());
    }
    if changed { protected_ipc::abort_all_media_uploads(); }
}

fn forget_session_token() {
    if let Ok(mut cache) = SESSION_TOKEN_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        *cache = None;
    }
    protected_ipc::abort_all_media_uploads();
}

fn auth_retry_after(response: &reqwest::Response) -> String {
    let seconds = response.headers().get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok()).and_then(|value| value.parse::<u64>().ok());
    match seconds {
        Some(seconds) => format!("OPENCORD_RETRY_AFTER:{}", seconds.clamp(1, 86400)),
        None => "Слишком много попыток. Попробуйте позже.".to_string(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct ScopedCacheAccount {
    origin: String,
    user_id: String,
    token_sha256: String,
}

fn protected_account_scope(origin:&str, user_id:&str)->Result<String,String>{
    let normalized=reqwest::Url::parse(origin).map_err(|_|"Invalid protected account origin.")?.origin().ascii_serialization();
    Ok(transfer_sha256_hex(format!("{normalized}\n{user_id}").as_bytes()))
}
fn verify_protected_scope(scope:&ScopedCacheAccount)->Result<(),String>{
    let token=read_session_token()?;let origin=api_base()?;
    if !scope.matches_session(&token,&origin){return Err("Current account changed.".into());}Ok(())
}
fn ensure_session_current(token: &str, origin: &str) -> Result<(), String> {
    if read_session_token().ok().as_deref() != Some(token) || api_base().ok().as_deref() != Some(origin) {
        return Err("Current account changed.".into());
    }
    Ok(())
}

impl ScopedCacheAccount {
    fn matches_session(&self, token: &str, origin: &str) -> bool {
        self.origin == origin && self.token_sha256 == transfer_sha256_hex(token.as_bytes())
    }
}
#[cfg(test)]
mod scoped_account_cache_tests {
    use super::*;
    #[test]
    fn same_account_scope_is_stable_and_different_accounts_or_origins_are_isolated() {
        let a=scoped_cache_name("https://server.example","alice","outbox");
        let again=scoped_cache_name("https://server.example","alice","outbox");
        assert_eq!(a,again);
        assert_ne!(a,scoped_cache_name("https://server.example","bob","outbox"));
        assert_ne!(a,scoped_cache_name("https://different.example","alice","outbox"));
        assert_ne!(a,scoped_cache_name("https://server.example","alice","history-cache"));
        assert_ne!(a,"outbox.json");
    }
    #[test]
    fn cache_marker_rejects_changed_token_or_origin_and_never_stores_plain_token() {
        let token="synthetic-old-session";
        let marker=ScopedCacheAccount{origin:"https://server.example".into(),user_id:"alice".into(),token_sha256:transfer_sha256_hex(token.as_bytes())};
        assert!(marker.matches_session(token,"https://server.example"));
        assert!(!marker.matches_session("synthetic-new-session","https://server.example"));
        assert!(!marker.matches_session(token,"https://different.example"));
        assert!(!serde_json::to_string(&marker).unwrap().contains(token));
    }
}
fn scoped_cache_name(origin: &str, user_id: &str, kind: &str) -> String {
    format!("{kind}-{}.json", transfer_sha256_hex(format!("{origin}\n{user_id}").as_bytes()))
}

async fn remember_cache_account(app: &tauri::AppHandle, user: &UserDto, token: &str, origin: &str) -> Result<(), String> {
    ensure_session_current(token, origin)?;
    let scope = ScopedCacheAccount { origin: origin.to_string(), user_id: user.id.clone(), token_sha256: transfer_sha256_hex(token.as_bytes()) };
    storage::save_json(app, "account-cache-session.json", &scope).await
}

async fn current_cache_account(app: &tauri::AppHandle) -> Result<Option<ScopedCacheAccount>, String> {
    let Ok(token) = read_session_token() else { return Ok(None); };
    let origin = api_base()?;
    let scope = storage::load_json::<ScopedCacheAccount>(app, "account-cache-session.json").await?;
    ensure_session_current(&token, &origin)?;
    Ok(scope.filter(|scope| scope.matches_session(&token,&origin)))
}

async fn require_cache_account(app: &tauri::AppHandle, owner_id: Option<&str>) -> Result<ScopedCacheAccount, String> {
    let scope = current_cache_account(app).await?.ok_or("Authenticated cache account unavailable.")?;
    if owner_id != Some(scope.user_id.as_str()) { return Err("Current account changed.".into()); }
    Ok(scope)
}
#[tauri::command]
async fn auth_login(app: tauri::AppHandle, username: String, password: String) -> Result<UserDto, String> {
    let api_base = api_base()?;
    let pending_recovery=recovery_intent(&app).await?;
    if let Some(intent)=&pending_recovery{validate_recovery_login(intent,&api_base,&username)?;}
    let identity = device_identity(&app).await?;
    if pending_recovery.as_ref().is_some_and(|intent|intent.selected.id!=identity.id){return Err("OPENCORD_DEVICE_RECOVERY_PENDING".into());}
    let public_key = device_public_key(&app).await?;
    let client = http_client();
    let response = client
        .post(format!("{api_base}/auth/login"))
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-public-key", &public_key)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .json(&serde_json::json!({ "username": username, "password": password }))
        .send()
        .await
        .map_err(|_| "Не удалось подключиться к серверу OpenCord.".to_string())?;

    if !response.status().is_success() {
        return Err(if response.status() == reqwest::StatusCode::UNAUTHORIZED {
            "Неверный логин или пароль.".to_string()
        } else if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            auth_retry_after(&response)
        } else {
            format!("Сервер вернул ошибку: HTTP {}", response.status())
        });
    }

    let login: LoginResponse = response
        .json()
        .await
        .map_err(|_| "Сервер вернул некорректный ответ.".to_string())?;

    if pending_recovery.as_ref().is_some_and(|intent|intent.account_id!=login.user.id){return Err("Recovery account mismatch.".into());}
    let auth_guard = E2EE_SESSION_SERIAL.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    flush_e2ee_sessions(&app).await?;
    token_entry()?
        .set_password(&login.token)
        .map_err(|error| format!("Не удалось сохранить сессию в защищённом хранилище: {error}"))?;
    remember_session_token(&login.token);
    history_cache_clear(); sessions_cache_clear(); decrypted_plaintext_clear(); roster_cache_clear();
    let _ = storage::save_json(&app, "user-cache.json", &login.user).await;
    let _ = remember_cache_account(&app, &login.user, &login.token, &api_base).await;
    let _ = migrate_local_cache(&app).await;
    drop(auth_guard);
    if pending_recovery.is_some(){storage::clear_cache(&app,&[RECOVERY_INTENT_FILE]).await?;}
    let _ = prekeys_publish_inner(&app).await;
    Ok(login.user)
}

#[tauri::command]
async fn auth_register(app: tauri::AppHandle, username: String, password: String, display_name: String) -> Result<UserDto, String> {
    let api_base = api_base()?;
    if recovery_intent(&app).await?.is_some(){return Err("OPENCORD_DEVICE_RECOVERY_PENDING".into());}
    let identity = device_identity(&app).await?;
    let public_key = device_public_key(&app).await?;
    let url = format!("{api_base}/auth/register");
    let body = serde_json::json!({ "username": username, "password": password, "displayName": display_name });
    let mut response = None;
    let mut last_error: Option<reqwest::Error> = None;
    for attempt in 0..3u64 {
        let attempt_response = http_client().post(&url)
            .header("x-opencord-device-id", &identity.id)
            .header("x-opencord-device-public-key", &public_key)
            .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
            .json(&body)
            .send().await;
        match attempt_response {
            Ok(value) => { response = Some(value); break; }
            Err(error) => {
                let retryable = error.is_connect() || error.is_timeout() || error.is_request();
                last_error = Some(error);
                if !retryable || attempt == 2 { break; }
                tokio::time::sleep(Duration::from_millis(400 * (attempt + 1))).await;
            }
        }
    }
    let response = match response {
        Some(value) => value,
        None => return Err(format!("Не удалось подключиться к серверу OpenCord ({url}): {}.", last_error.map(|error| error.to_string()).unwrap_or_else(|| "нет ответа".to_string()))),
    };
    if !response.status().is_success() {
        return Err(if response.status() == reqwest::StatusCode::BAD_REQUEST {
            "Не удалось зарегистрироваться: имя пользователя занято или данные не соответствуют требованиям.".to_string()
        } else if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            auth_retry_after(&response)
        } else {
            format!("Сервер вернул ошибку: HTTP {}", response.status())
        });
    }
    let login: LoginResponse = response.json().await.map_err(|_| "Сервер вернул некорректный ответ.".to_string())?;
    let auth_guard = E2EE_SESSION_SERIAL.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    flush_e2ee_sessions(&app).await?;
    token_entry()?
        .set_password(&login.token)
        .map_err(|error| format!("Не удалось сохранить сессию в защищённом хранилище: {error}"))?;
    remember_session_token(&login.token);
    history_cache_clear(); sessions_cache_clear(); decrypted_plaintext_clear(); roster_cache_clear();
    let _ = storage::save_json(&app, "user-cache.json", &login.user).await;
    let _ = remember_cache_account(&app, &login.user, &login.token, &api_base).await;
    let _ = migrate_local_cache(&app).await;
    drop(auth_guard);
    let _ = prekeys_publish_inner(&app).await;
    Ok(login.user)
}

#[tauri::command]
async fn recovery_codes_generate() -> Result<Vec<String>, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().post(format!("{api_base}/auth/recovery-codes")).bearer_auth(token).send().await
        .map_err(|_| "Не удалось создать коды восстановления.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let value: serde_json::Value = response.json().await.map_err(|_| "Сервер вернул некорректные коды восстановления.".to_string())?;
    Ok(value.get("codes").and_then(|codes| codes.as_array()).map(|codes| codes.iter().filter_map(|code| code.as_str().map(ToString::to_string)).collect()).unwrap_or_default())
}

#[tauri::command]
async fn auth_recover(username: String, code: String, new_password: String) -> Result<(), String> {
    let api_base = api_base()?;
    let response = http_client().post(format!("{api_base}/auth/recover"))
        .json(&serde_json::json!({ "username": username, "code": code, "newPassword": new_password }))
        .send().await
        .map_err(|_| "Не удалось выполнить восстановление доступа.".to_string())?;
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS { return Err(auth_retry_after(&response)); }
    if !response.status().is_success() { return Err("Неверный логин или код восстановления.".to_string()); }
    Ok(())
}

#[tauri::command]
async fn auth_restore(app: tauri::AppHandle) -> Result<Option<UserDto>, String> {
    let api_base = api_base()?;
    if let Some(intent)=recovery_intent(&app).await?{return Err(format!("OPENCORD_DEVICE_RECOVERY_PENDING:{}",intent.username));}
    let identity = device_identity(&app).await?;
    let public_key = device_public_key(&app).await?;
    let restore_guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    if crate::api_base()?!=api_base{return Err("Current server changed.".into());}
    let entry = token_entry()?;
    let token = match entry.get_password() {
        Ok(token) => token,
        Err(KeyringError::NoEntry) => return Ok(None),
        Err(error) if is_malformed_credential(&error) => {
            // Android backup can restore this ciphertext without the Keystore
            // key that protects it. Drop only the unreadable session locally.
            let _ = entry.delete_credential();
            forget_session_token();
            return Ok(None);
        }
        Err(error) => return Err(format!("Не удалось прочитать сохранённую сессию: {error}")),
    };
    remember_session_token(&token);
    drop(restore_guard);

    let response = http_client()
        .get(format!("{api_base}/auth/me"))
        .bearer_auth(&token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-public-key", &public_key)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .send()
        .await;
    let response = match response {
        Ok(response) => response,
        Err(_) => {
            // Offline start: the session token exists in Windows Credential
            // Manager, so fall back to the last cached profile. Server-side
            // data (history/outbox) comes from the local caches separately.
            let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
            ensure_session_current(&token,&api_base)?;
            return match storage::load_json::<UserDto>(&app, "user-cache.json").await {
                Ok(Some(cached)) if current_cache_account(&app).await.ok().flatten().is_some_and(|scope|scope.user_id == cached.id) => Ok(Some(cached)),
                _ => Err("Сервер OpenCord недоступен. Проверь, запущен ли сервер.".to_string()),
            };
        }
    };

    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        // /auth/me with device headers can itself reject an otherwise valid
        // token when installation metadata is detached. Verify account-only
        // authentication before treating the credential as expired.
        let account_only=http_client().get(format!("{api_base}/auth/me"))
            .bearer_auth(&token).timeout(Duration::from_secs(10)).send().await
            .map_err(|_|"Не удалось проверить сохранённую сессию. Данные не изменены.")?;
        if account_only.status()!=reqwest::StatusCode::UNAUTHORIZED{
            if account_only.status().is_success(){return Err("OPENCORD_DEVICE_BINDING_REQUIRED".into());}
            return Err(api_error(account_only.status()));
        }
        let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
        let memory=SESSION_TOKEN_CACHE.get_or_init(||Mutex::new(None)).lock().ok().and_then(|v|v.clone());
        let stored=entry.get_password().ok();
        let current_origin=crate::api_base().ok();
        if !auth_me_rejection_current(&token,&api_base,memory.as_deref(),stored.as_deref(),current_origin.as_deref()){
            return Err("Current account changed.".into());
        }
        // Confirmed exact credential rejection; preserve all E2EE files and
        // dirty ratchets. Only the invalid session credential is removed.
        entry.delete_credential().map_err(|_|"Unable to remove the rejected session credential.")?;
        forget_session_token();
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(format!("Сервер вернул ошибку: HTTP {}", response.status()));
    }

    let user = response
        .json::<UserDto>()
        .await
        .map_err(|_| "Сервер вернул некорректный профиль.".to_string())?;
    let auth_guard = E2EE_SESSION_SERIAL.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    ensure_session_current(&token, &api_base)?;
    let _ = storage::save_json(&app, "user-cache.json", &user).await;
    let _ = remember_cache_account(&app, &user, &token, &api_base).await;
    let _ = migrate_local_cache(&app).await;
    drop(auth_guard);
    let _ = prekeys_publish_inner(&app).await;
    Ok(Some(user))
}

#[tauri::command]
async fn profile_update(app: tauri::AppHandle, display_name: String, bio: Option<String>, show_bio: Option<bool>, show_avatar: Option<bool>, show_banner: Option<bool>, show_last_seen: Option<bool>) -> Result<UserDto, String> {
    let name = display_name.trim().to_string();
    if name.is_empty() || name.chars().count() > 64 || name.chars().any(|ch| ch.is_control()) {
        return Err("Имя должно содержать от 1 до 64 символов.".to_string());
    }
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().patch(format!("{api_base}/auth/profile"))
        .bearer_auth(&token)
        .json(&serde_json::json!({ "displayName": name, "bio": bio, "showBio": show_bio, "showAvatar": show_avatar, "showBanner": show_banner, "showLastSeen": show_last_seen }))
        .send().await
        .map_err(|_| "Не удалось обновить профиль. Проверьте соединение.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let user: UserDto = response.json().await.map_err(|_| "Сервер вернул некорректный профиль.".to_string())?;
    let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    ensure_session_current(&token,&api_base)?;
    let _ = storage::save_json(&app, "user-cache.json", &user).await;
    Ok(user)
}

#[tauri::command]
async fn profile_get(user_id: String) -> Result<PeerProfileDto, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().get(format!("{api_base}/users/{user_id}/profile"))
        .bearer_auth(token).send().await
        .map_err(|_| "Не удалось загрузить профиль собеседника.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    response.json().await.map_err(|_| "Сервер вернул некорректный профиль.".to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn profile_avatar_upload(app: tauri::AppHandle) -> Result<bool, String> {
    let Some(path) = rfd::FileDialog::new().set_title("Выберите аватар").add_filter("Images", &["png", "jpg", "jpeg", "webp"]).pick_file() else { return Ok(false); };
    let metadata = tokio::fs::metadata(&path).await.map_err(|_| "Не удалось прочитать выбранный файл.".to_string())?;
    if metadata.len() == 0 || metadata.len() > 2 * 1024 * 1024 { return Err("Аватар должен быть файлом до 2 MiB.".to_string()); }
    let bytes = tokio::fs::read(&path).await.map_err(|_| "Не удалось прочитать выбранный файл.".to_string())?;
    let mime = mime_guess::from_path(&path).first_or_octet_stream().to_string();
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().post(format!("{api_base}/auth/avatar"))
        .bearer_auth(token).header(reqwest::header::CONTENT_TYPE, mime).body(bytes).send().await
        .map_err(|_| "Не удалось загрузить аватар. Проверьте соединение.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(true)
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn profile_avatar_upload(_app: tauri::AppHandle) -> Result<bool, String> {
    Err("Android использует системный выбор изображения и команду profile_avatar_upload_bytes.".to_string())
}

/// Uploads profile image bytes selected through Android's system document picker.
/// The frontend reads the selected content:// URI through the WebView file input,
/// so Rust never attempts to treat a content URI as a filesystem path.
async fn profile_image_upload_bytes(
    bytes: Vec<u8>,
    mime_type: String,
    max_bytes: usize,
    endpoint: &str,
    kind: &str,
) -> Result<bool, String> {
    if bytes.is_empty() || bytes.len() > max_bytes {
        return Err(format!("{kind} должен быть файлом допустимого размера."));
    }
    let allowed = ["image/png", "image/jpeg", "image/webp"];
    if !allowed.contains(&mime_type.as_str()) {
        return Err("Поддерживаются только PNG, JPEG и WebP.".to_string());
    }
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client()
        .post(format!("{api_base}{endpoint}"))
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, mime_type)
        .body(bytes)
        .send().await
        .map_err(|_| format!("Не удалось загрузить {kind}. Проверьте соединение."))?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(true)
}

#[tauri::command]
async fn profile_avatar_upload_bytes(bytes: Vec<u8>, mime_type: String) -> Result<bool, String> {
    profile_image_upload_bytes(bytes, mime_type, 2 * 1024 * 1024, "/auth/avatar", "Аватар").await
}

#[tauri::command]
async fn profile_banner_upload_bytes(bytes: Vec<u8>, mime_type: String) -> Result<bool, String> {
    profile_image_upload_bytes(bytes, mime_type, 4 * 1024 * 1024, "/auth/banner", "Баннер").await
}

#[tauri::command]
async fn profile_avatar_get(user_id: String) -> Result<Option<String>, String> {
    use base64::Engine;
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().get(format!("{api_base}/users/{user_id}/avatar")).bearer_auth(token).send().await
        .map_err(|_| "Не удалось загрузить аватар.".to_string())?;
    if response.status() == reqwest::StatusCode::NOT_FOUND { return Ok(None); }
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let mime = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or("image/png").to_string();
    let bytes = response.bytes().await.map_err(|_| "Не удалось прочитать аватар.".to_string())?;
    Ok(Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))))
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn profile_banner_upload(app: tauri::AppHandle) -> Result<bool, String> {
    let Some(path) = rfd::FileDialog::new().set_title("Выберите баннер").add_filter("Images", &["png", "jpg", "jpeg", "webp"]).pick_file() else { return Ok(false); };
    let metadata = tokio::fs::metadata(&path).await.map_err(|_| "Не удалось прочитать выбранный файл.".to_string())?;
    if metadata.len() == 0 || metadata.len() > 4 * 1024 * 1024 { return Err("Баннер должен быть файлом до 4 MiB.".to_string()); }
    let bytes = tokio::fs::read(&path).await.map_err(|_| "Не удалось прочитать выбранный файл.".to_string())?;
    let mime = mime_guess::from_path(&path).first_or_octet_stream().to_string();
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().post(format!("{api_base}/auth/banner"))
        .bearer_auth(token).header(reqwest::header::CONTENT_TYPE, mime).body(bytes).send().await
        .map_err(|_| "Не удалось загрузить баннер. Проверьте соединение.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(true)
}

#[cfg(target_os = "android")]
#[tauri::command]
async fn profile_banner_upload(_app: tauri::AppHandle) -> Result<bool, String> {
    Err("Android использует системный выбор изображения и команду profile_banner_upload_bytes.".to_string())
}

#[tauri::command]
async fn profile_banner_get(user_id: String) -> Result<Option<String>, String> {
    use base64::Engine;
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().get(format!("{api_base}/users/{user_id}/banner")).bearer_auth(token).send().await
        .map_err(|_| "Не удалось загрузить баннер.".to_string())?;
    if response.status() == reqwest::StatusCode::NOT_FOUND { return Ok(None); }
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let mime = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or("image/png").to_string();
    let bytes = response.bytes().await.map_err(|_| "Не удалось прочитать баннер.".to_string())?;
    Ok(Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FriendUserDto { id: String, username: String, display_name: String, status: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FriendsOverviewDto { friends: Vec<FriendUserDto>, incoming: Vec<FriendUserDto>, outgoing: Vec<FriendUserDto>, #[serde(default)] blocked: Vec<FriendUserDto> }

async fn friend_post(app: &tauri::AppHandle, owner_id: Option<&str>, path: String, body: Option<serde_json::Value>) -> Result<(), String> {
    let api_base = api_base()?;
    let token = read_session_token()?; let _scope=require_cache_account(app,owner_id).await?; ensure_session_current(&token,&api_base)?;
    let mut request = http_client().post(format!("{api_base}{path}")).bearer_auth(&token);
    if let Some(body) = body { request = request.json(&body); }
    let response = request.send().await.map_err(|_| "Не удалось отправить запрос дружбы. Проверьте соединение.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(())
}

#[tauri::command]
async fn friends_overview() -> Result<FriendsOverviewDto, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().get(format!("{api_base}/friends")).bearer_auth(&token).send().await
        .map_err(|_| "Не удалось получить список друзей.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let value=response.json().await.map_err(|_| "Сервер вернул некорректный список друзей.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    Ok(value)
}

#[tauri::command]
async fn friends_search(query: String) -> Result<Vec<FriendUserDto>, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().get(format!("{api_base}/users/search")).query(&[("q", query)]).bearer_auth(&token).send().await
        .map_err(|_| "Не удалось выполнить поиск пользователей.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let value=response.json().await.map_err(|_| "Сервер вернул некорректные результаты поиска.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    Ok(value)
}

#[tauri::command] async fn friends_request(app: tauri::AppHandle, user_id: String, account_id: Option<String>) -> Result<(), String> { friend_post(&app,account_id.as_deref(),"/friends/request".to_string(), Some(serde_json::json!({ "user_id": user_id }))).await }
#[tauri::command] async fn friends_accept(app: tauri::AppHandle, user_id: String, account_id: Option<String>) -> Result<(), String> { friend_post(&app,account_id.as_deref(),format!("/friends/{user_id}/accept"), None).await }
#[tauri::command] async fn friends_decline(app: tauri::AppHandle, user_id: String, account_id: Option<String>) -> Result<(), String> { friend_post(&app,account_id.as_deref(),format!("/friends/{user_id}/decline"), None).await }
#[tauri::command] async fn friends_cancel(app: tauri::AppHandle, user_id: String, account_id: Option<String>) -> Result<(), String> { friend_post(&app,account_id.as_deref(),format!("/friends/{user_id}/cancel"), None).await }
#[tauri::command] async fn friends_remove(app: tauri::AppHandle, user_id: String, account_id: Option<String>) -> Result<(), String> { friend_post(&app,account_id.as_deref(),format!("/friends/{user_id}/remove"), None).await }
#[tauri::command] async fn friends_block(app: tauri::AppHandle, user_id: String, account_id: Option<String>) -> Result<(), String> { friend_post(&app,account_id.as_deref(),format!("/friends/{user_id}/block"), None).await }
#[tauri::command] async fn friends_unblock(app: tauri::AppHandle, user_id: String, account_id: Option<String>) -> Result<(), String> { friend_post(&app,account_id.as_deref(),format!("/friends/{user_id}/unblock"), None).await }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteAuditEntry { id: String, actor_id: String, peer_id: String, call_id: String, conversation_id: String, signal_type: String, payload: String, created_at: String }

#[tauri::command]
async fn remote_audit_list() -> Result<Vec<RemoteAuditEntry>, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().get(format!("{api_base}/calls/remote-audit")).bearer_auth(token).send().await
        .map_err(|_| "Не удалось загрузить журнал удалённого управления.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    response.json().await.map_err(|_| "Сервер вернул некорректный журнал.".to_string())
}

#[tauri::command]
async fn password_change(current_password: String, new_password: String) -> Result<(), String> {
    if new_password.chars().count() < 8 || new_password.chars().count() > 128 {
        return Err("Новый пароль должен содержать от 8 до 128 символов.".to_string());
    }
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().post(format!("{api_base}/auth/password"))
        .bearer_auth(token)
        .json(&serde_json::json!({ "currentPassword": current_password, "newPassword": new_password }))
        .send().await
        .map_err(|_| "Не удалось изменить пароль. Проверьте соединение.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(())
}

fn session_token_snapshot()->Result<Option<String>,String>{SESSION_TOKEN_CACHE.get_or_init(||Mutex::new(None)).lock().map(|cache|cache.clone()).map_err(|_|"Current account unavailable.".into())}
fn missing_credential_logout_current(same_origin:bool,before:Option<&str>,now:Option<&str>,still_missing:bool)->bool{same_origin&&before==now&&still_missing}
#[cfg(test)]
#[test]
fn missing_credential_logout_never_forgets_new_session(){
    assert!(missing_credential_logout_current(true,Some("synthetic-old"),Some("synthetic-old"),true));
    assert!(missing_credential_logout_current(true,None,None,true));
    assert!(!missing_credential_logout_current(true,Some("synthetic-old"),Some("synthetic-new"),true));
    assert!(!missing_credential_logout_current(true,None,Some("synthetic-new"),true));
    assert!(!missing_credential_logout_current(false,Some("synthetic-old"),Some("synthetic-old"),true));
    assert!(!missing_credential_logout_current(true,Some("synthetic-old"),Some("synthetic-old"),false));
}
#[tauri::command]
async fn auth_logout(app:tauri::AppHandle) -> Result<(), String> {
    let protected_scope=current_cache_account(&app).await.ok().flatten();
    let api_base = api_base()?;
    let entry = token_entry()?;
    let memory_before=session_token_snapshot()?;
    let token = match entry.get_password() {
        Ok(token) => token,
        Err(KeyringError::NoEntry) => {
            // No persisted credential does not mean the in-process session is
            // already gone. Under the same auth/ratchet guard, verify the exact
            // snapshot again before forgetting it. Never touch a newer login.
            let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
            let current=session_token_snapshot()?;
            if !missing_credential_logout_current(crate::api_base().ok().as_deref()==Some(api_base.as_str()),memory_before.as_deref(),current.as_deref(),matches!(entry.get_password(),Err(KeyringError::NoEntry))){return Err("Current account changed.".into());}
            flush_e2ee_sessions(&app).await?;flush_decrypted_plaintext(&app).await?;
            forget_session_token();roster_cache_clear();history_cache_clear();sessions_cache_clear();decrypted_plaintext_clear();
            return Ok(());
        },
        Err(error) if is_malformed_credential(&error) => {
            let _ = entry.delete_credential();
            forget_session_token();
            return Ok(());
        }
        Err(error) => return Err(format!("Не удалось прочитать сессию: {error}")),
    };

    let response = http_client()
        .post(format!("{api_base}/auth/logout"))
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|_| "Не удалось связаться с сервером для завершения сессии.".to_string())?;

    if !response.status().is_success() && response.status() != reqwest::StatusCode::UNAUTHORIZED {
        return Err(format!("Не удалось завершить сессию: HTTP {}", response.status()));
    }

    let _auth_guard = E2EE_SESSION_SERIAL.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    ensure_session_current(&token, &api_base)?;
    flush_e2ee_sessions(&app).await?;
    entry.delete_credential()
        .map_err(|error| format!("Сессия завершена на сервере, но не удалось удалить локальный токен: {error}"))?;
    forget_session_token();
    roster_cache_clear();
    history_cache_clear();
    sessions_cache_clear(); decrypted_plaintext_clear();
    drop(_auth_guard);
    if let Some(scope)=protected_scope.as_ref(){let _=protected_ipc::purge_cached_reads(&app,scope).await;}
    Ok(())
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageDto {
    id: String,
    #[serde(alias = "sender_id")]
    sender_id: String,
    content: String,
    #[serde(alias = "created_at")]
    created_at: String,
    #[serde(default)]
    edited_at: Option<String>,
    #[serde(default)]
    deleted_at: Option<String>,
    #[serde(default)]
    reply_to_message_id: Option<String>,
    #[serde(default)]
    reply_to_author: Option<String>,
    #[serde(default)]
    reply_to_content: Option<String>,
    #[serde(default)]
    reactions: Vec<ReactionDto>,
    #[serde(default)]
    receipts: Vec<ReceiptDto>,
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    community_control: Option<p2p::P2PControl>,
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    forwarded: Option<ForwardedMetadata>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    message_lifecycle: Option<protected_ipc::LifecycleDto>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    client_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerDto {
    id: String,
    username: String,
    #[serde(alias = "display_name")]
    display_name: String,
    status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DirectConversationDto {
    #[serde(alias = "conversation_id")]
    conversation_id: String,
    peer: PeerDto,
    messages: Vec<MessageDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationSummaryDto {
    #[serde(alias = "conversation_id")]
    conversation_id: String,
    peer: PeerDto,
    #[serde(default)]
    last_message: Option<MessageDto>,
    #[serde(default, alias = "updated_at")]
    updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cleared_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pinned_message_ids: Option<Vec<String>>,
    #[serde(default)]
    hidden_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ConversationPreferencesDto {
    pinned: bool,
    cleared_at: Option<String>,
    #[serde(default)]
    pinned_message_ids: Vec<String>,
    #[serde(default)]
    hidden_at: Option<String>,
}

fn message_after_boundary(created_at: &str, cleared_at: &str) -> bool {
    match (chrono::DateTime::parse_from_rfc3339(created_at), chrono::DateTime::parse_from_rfc3339(cleared_at)) {
        (Ok(created), Ok(cleared)) => created > cleared,
        // Missing/malformed legacy timestamps do not prove that a record
        // belongs before a confirmed cutoff.
        _ => true,
    }
}

async fn cutoff_key(app: &tauri::AppHandle, conversation_id: &str) -> Option<String> {
    storage::load_json::<UserDto>(app, "user-cache.json").await.ok().flatten()
        .map(|user| format!("{}:{}", user.id, conversation_id))
}

async fn history_clear_cutoff(app: &tauri::AppHandle, conversation_id: &str) -> Option<String> {
    let key = cutoff_key(app, conversation_id).await?;
    let cutoffs = storage::load_json::<HashMap<String, String>>(app, "history-clear-cutoffs.json").await.ok().flatten()?;
    cutoffs.get(&key).cloned()
}

async fn purge_cleared_history(app: &tauri::AppHandle, conversation_id: &str, prefs: &ConversationPreferencesDto, expected_token: &str, expected_origin: &str) -> Result<(), String> {
    let Some(cleared_at) = prefs.cleared_at.as_deref() else { return Ok(()); };
    if chrono::DateTime::parse_from_rfc3339(cleared_at).is_err() { return Err("Invalid history clear cutoff".into()); }
    // Serialize the confirmed boundary, local-history writes and plaintext
    // mutation. Keep the newer of any two server cutoffs that arrive out of order.
    let serial = E2EE_SESSION_SERIAL.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    ensure_session_current(expected_token,expected_origin)?;
    let mut cutoff = cleared_at.to_string();
    if let Some(key) = cutoff_key(app, conversation_id).await {
        let mut cutoffs = storage::load_json::<HashMap<String, String>>(app, "history-clear-cutoffs.json").await?.unwrap_or_default();
        if let Some(previous) = cutoffs.get(&key) {
            if message_after_boundary(previous, &cutoff) { cutoff = previous.clone(); }
        }
        if cutoffs.get(&key) != Some(&cutoff) {
            cutoffs.insert(key, cutoff.clone());
            storage::save_json(app, "history-clear-cutoffs.json", &cutoffs).await?;
        }
    }
    let mut known_removed = std::collections::HashSet::new();
    if let Some(mut history) = history_cache_get(app).await? {
        if history.conversation_id == conversation_id {
            for message in &history.messages {
                if !message_after_boundary(&message.created_at, &cutoff) { known_removed.insert(message.id.clone()); }
            }
            if !known_removed.is_empty() {
                history.messages.retain(|message| message_after_boundary(&message.created_at, &cutoff));
                if let Some(scope)=current_cache_account(app).await? { history_cache_save_scoped(app,&scope,&history).await?; }
            }
        }
    }
    let _ = load_decrypted_plaintext(app).await?;
    if let Ok(mut cache) = DECRYPTED_PLAINTEXT.get_or_init(|| Mutex::new(None)).lock() {
        if let Some(items) = cache.as_mut() {
            let previous = items.len();
            items.retain(|item| item.conversation_id != conversation_id || (
                !known_removed.contains(&item.message_id) && item.created_at.as_deref().is_none_or(|created| message_after_boundary(created, &cutoff))
            ));
            if items.len() != previous { DECRYPTED_PLAINTEXT_DIRTY.store(true, Ordering::SeqCst); }
        }
    }
    flush_decrypted_plaintext(app).await?;
    drop(serial);
    Ok(())
}

#[tauri::command]
async fn conversation_preferences_get(app: tauri::AppHandle, conversation_id: String) -> Result<Option<ConversationPreferencesDto>, String> {
    fetch_conversation_preferences(&app, &conversation_id).await
}

async fn fetch_conversation_preferences(app: &tauri::AppHandle, conversation_id: &str) -> Result<Option<ConversationPreferencesDto>, String> {
    let token=read_session_token()?; let origin=api_base()?;
    let id = uuid::Uuid::parse_str(&conversation_id).map_err(|_| "Некорректный ID переписки.".to_string())?;
    let response = http_client().get(format!("{}/messages/conversations/{id}/preferences", origin))
        .bearer_auth(&token).send().await.map_err(|_| "Не удалось получить настройки переписки.".to_string())?;
    // Older servers omit this endpoint. Do not silently fake a write operation.
    ensure_session_current(&token,&origin)?;
    if response.status() == reqwest::StatusCode::NOT_FOUND { return Ok(None); }
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let prefs: ConversationPreferencesDto = response.json().await.map_err(|_| "Некорректные настройки переписки.".to_string())?;
    purge_cleared_history(app, conversation_id, &prefs, &token, &origin).await?;
    ensure_session_current(&token,&origin)?;
    Ok(Some(prefs))
}

#[tauri::command]
async fn conversation_preferences_pin(conversation_id: String, pinned: bool) -> Result<ConversationPreferencesDto, String> {
    let token=read_session_token()?; let origin=api_base()?;
    let id = uuid::Uuid::parse_str(&conversation_id).map_err(|_| "Некорректный ID переписки.".to_string())?;
    let response = http_client().patch(format!("{}/messages/conversations/{id}/preferences", origin))
        .bearer_auth(&token).json(&serde_json::json!({ "pinned": pinned })).send().await
        .map_err(|_| "Не удалось закрепить переписку.".to_string())?;
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let prefs=response.json().await.map_err(|_| "Некорректные настройки переписки.".to_string())?;
    ensure_session_current(&token,&origin)?;
    Ok(prefs)
}

#[tauri::command]
async fn conversation_preferences_clear(app: tauri::AppHandle, conversation_id: String, hide_chat: Option<bool>) -> Result<ConversationPreferencesDto, String> {
    let token=read_session_token()?; let origin=api_base()?;
    let id = uuid::Uuid::parse_str(&conversation_id).map_err(|_| "Некорректный ID переписки.".to_string())?;
    let response = http_client().post(format!("{}/messages/conversations/{id}/clear", origin))
        .bearer_auth(&token).json(&serde_json::json!({"hideChat": hide_chat.unwrap_or(false)})).send().await.map_err(|_| "Не удалось очистить переписку.".to_string())?;
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let prefs: ConversationPreferencesDto = response.json().await.map_err(|_| "Некорректные настройки переписки.".to_string())?;
    purge_cleared_history(&app, &conversation_id, &prefs, &token, &origin).await?;
    if let (Ok(Some(scope)),Some(cutoff))=(current_cache_account(&app).await,prefs.cleared_at.as_deref()){if scope.matches_session(&token,&origin){let _=protected_ipc::purge_conversation_reads(&app,&scope,&conversation_id,cutoff).await;}}
    ensure_session_current(&token,&origin)?;
    Ok(prefs)
}

#[tauri::command]
async fn conversation_preferences_clear_both(app: tauri::AppHandle, conversation_id: String, confirm_both: bool, hide_chat: Option<bool>) -> Result<ConversationPreferencesDto, String> {
    if !confirm_both { return Err("Explicit two-party clear confirmation required".into()); }
    let token=read_session_token()?; let origin=api_base()?;
    let id = uuid::Uuid::parse_str(&conversation_id).map_err(|_| "Некорректный ID переписки.".to_string())?;
    let response = http_client().post(format!("{}/messages/conversations/{id}/clear-both", origin))
        .bearer_auth(&token).json(&serde_json::json!({"confirmBoth": true, "hideChat": hide_chat.unwrap_or(false)})).send().await.map_err(|_| "Не удалось очистить переписку.".to_string())?;
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let prefs: ConversationPreferencesDto = response.json().await.map_err(|_| "Некорректные настройки переписки.".to_string())?;
    purge_cleared_history(&app, &conversation_id, &prefs, &token, &origin).await?;
    if let (Ok(Some(scope)),Some(cutoff))=(current_cache_account(&app).await,prefs.cleared_at.as_deref()){if scope.matches_session(&token,&origin){let _=protected_ipc::purge_conversation_reads(&app,&scope,&conversation_id,cutoff).await;}}
    ensure_session_current(&token,&origin)?;
    Ok(prefs)
}

#[tauri::command]
async fn conversation_preferences_unhide(conversation_id: String) -> Result<ConversationPreferencesDto, String> {
    let token=read_session_token()?; let origin=api_base()?;
    let id = uuid::Uuid::parse_str(&conversation_id).map_err(|_| "Invalid conversation ID".to_string())?;
    let response = http_client().patch(format!("{}/messages/conversations/{id}/preferences", origin))
        .bearer_auth(&token).json(&serde_json::json!({"hidden": false})).send().await
        .map_err(|_| "Could not reopen conversation".to_string())?;
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let prefs=response.json().await.map_err(|_| "Invalid conversation preferences".to_string())?;
    ensure_session_current(&token,&origin)?;
    Ok(prefs)
}

#[tauri::command]
async fn conversation_message_pin(message_id: String, pinned: bool) -> Result<ConversationPreferencesDto, String> {
    let token=read_session_token()?; let origin=api_base()?;
    let id = uuid::Uuid::parse_str(&message_id).map_err(|_| "Некорректный ID сообщения.".to_string())?;
    let response = http_client().put(format!("{}/messages/{id}/pin", origin))
        .bearer_auth(&token).json(&serde_json::json!({ "pinned": pinned })).send().await
        .map_err(|_| "Не удалось закрепить сообщение.".to_string())?;
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let prefs=response.json().await.map_err(|_| "Некорректные настройки переписки.".to_string())?;
    ensure_session_current(&token,&origin)?;
    Ok(prefs)
}

#[tauri::command]
async fn local_history_save(app: tauri::AppHandle, mut cache: DirectConversationDto, account_id: Option<String>) -> Result<(), String> {
    let token=read_session_token()?; let origin=api_base()?;
    let _guard = E2EE_SESSION_SERIAL.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    ensure_session_current(&token,&origin)?;
    let scope=require_cache_account(&app,account_id.as_deref()).await?;
    if let Some(cutoff) = history_clear_cutoff(&app, &cache.conversation_id).await { cache.messages.retain(|message| message_after_boundary(&message.created_at, &cutoff)); }
    history_cache_save_scoped(&app,&scope,&cache).await
}

#[tauri::command]
async fn local_history_load(app: tauri::AppHandle, account_id: Option<String>) -> Result<Option<DirectConversationDto>, String> {
    let token=read_session_token()?; let origin=api_base()?;
    let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    ensure_session_current(&token,&origin)?;
    if require_cache_account(&app,account_id.as_deref()).await.is_err(){return Ok(None);}
    let mut conversation = history_cache_get(&app).await?;
    if let Some(cached) = conversation.as_mut() { if let Some(cutoff) = history_clear_cutoff(&app, &cached.conversation_id).await { cached.messages.retain(|message| message_after_boundary(&message.created_at, &cutoff)); } for message in &mut cached.messages {if let Some(raw)=cached_plaintext_record(&app,&cached.conversation_id,&message.id,message.edited_at.as_deref()).await {if let Some(value)=decode_forwarded(&raw){if value.text==message.content&&message.deleted_at.is_none(){message.forwarded=Some(ForwardedMetadata{sender_display_name:value.sender_display_name});}}}} sanitize_conversation_for_ui(cached); }
    Ok(conversation)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboxEntryDto {
    client_id: String,
    conversation_id: String,
    content: String,
    #[serde(default)]
    reply_to_message_id: Option<String>,
    #[serde(default)]
    reply_to_author: Option<String>,
    #[serde(default)]
    reply_to_content: Option<String>,
    created_at: String,
}

#[tauri::command]
async fn local_cache_clear(app: tauri::AppHandle) -> Result<(), String> {
    let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    if let Some(scope)=current_cache_account(&app).await? { let h=scoped_cache_name(&scope.origin,&scope.user_id,"history-cache");let o=scoped_cache_name(&scope.origin,&scope.user_id,"outbox");let m=scoped_cache_name(&scope.origin,&scope.user_id,"cache-schema");storage::clear_cache(&app,&[h.as_str(),o.as_str(),m.as_str()]).await?; }
    history_cache_clear(); roster_cache_clear();

    storage::clear_cache(&app, &["remote-control-log.json"]).await
}

/// Ensures the encrypted ratchet state and plaintext vault are durable before
/// the UI hands control to the installer or exits for an update.
#[tauri::command]
async fn local_cache_flush(app: tauri::AppHandle) -> Result<(), String> {
    flush_e2ee_sessions(&app).await
}

#[tauri::command]
async fn local_outbox_save(app: tauri::AppHandle, entries: Vec<OutboxEntryDto>, account_id: Option<String>) -> Result<(), String> {
    if entries.iter().any(|entry|entry.content.contains(protected_lifecycle::PREFIX)){return Err("Protected content cannot enter the ordinary outbox.".into());}
    let token=read_session_token()?; let origin=api_base()?;
    let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    ensure_session_current(&token,&origin)?;
    let scope=require_cache_account(&app,account_id.as_deref()).await?;
    storage::save_json(&app, &scoped_cache_name(&scope.origin,&scope.user_id,"outbox"), &entries).await
}

#[tauri::command]
async fn local_outbox_load(app: tauri::AppHandle, account_id: Option<String>) -> Result<Vec<OutboxEntryDto>, String> {
    let token=read_session_token()?; let origin=api_base()?;
    let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    ensure_session_current(&token,&origin)?;
    let Ok(scope)=require_cache_account(&app,account_id.as_deref()).await else {return Ok(Vec::new());};
    let mut entries = storage::load_json::<Vec<OutboxEntryDto>>(&app, &scoped_cache_name(&scope.origin,&scope.user_id,"outbox")).await?.unwrap_or_default();
    sanitize_outbox_for_ui(&mut entries);
    Ok(entries)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceIdentity { id: String, name: String, #[serde(default)] platform: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceSigningKey { pkcs8: String }

/// Base64 raw Ed25519 public key of this installation. The private key is
/// generated once by ring and stored only in the encrypted local cache; this
/// goes through the cached keypair so the cache and disk can never disagree.
async fn device_public_key(app: &tauri::AppHandle) -> Result<String, String> {
    use ring::signature::KeyPair;
    use base64::Engine;
    let pair = device_signing_keypair(app).await?;
    Ok(base64::engine::general_purpose::STANDARD.encode(pair.public_key().as_ref()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredOneTimePrekey { key_id: i32, private_key: String, public_key: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSignedPrekey { private_key: String, public_key: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DevicePrekeys {
    signed_private: String,
    signed_public: String,
    #[serde(default)]
    identity_private: String,
    #[serde(default)]
    identity_public: String,
    one_time: Vec<StoredOneTimePrekey>,
    #[serde(default = "prekeys_assumed_published")]
    published: bool,
    #[serde(default)]
    archived_one_time: Vec<StoredOneTimePrekey>,
    #[serde(default)]
    archived_signed: Vec<StoredSignedPrekey>,
    #[serde(default)]
    signed_created_at: Option<i64>,
}

fn prekeys_assumed_published() -> bool { true }

/// In-memory copy of the device signing key. `remote_sign_signal` is invoked
/// for every remote-input event (pointer moves arrive dozens of times per
/// second); decrypting and parsing the PKCS#8 key from the encrypted cache on
/// each event was pure overhead during a screen share. The key is immutable
/// for the lifetime of the install, so a process-wide cache is safe.
static DEVICE_SIGNING_KEY_CACHE: OnceLock<Mutex<Option<Vec<u8>>>> = OnceLock::new();

fn clear_device_signing_key_cache() {
    if let Ok(mut cached) = DEVICE_SIGNING_KEY_CACHE.get_or_init(|| Mutex::new(None)).lock() { *cached = None; }
}
/// Loads or creates the Ed25519 identity keypair from the encrypted cache.
async fn device_signing_keypair(app: &tauri::AppHandle) -> Result<ring::signature::Ed25519KeyPair, String> {
    static SERIAL:OnceLock<tokio::sync::Mutex<()>>=OnceLock::new();
    let _serial=SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    use ring::rand::SystemRandom;
    use ring::signature::Ed25519KeyPair;
    use base64::Engine;
    if let Some(pkcs8) = DEVICE_SIGNING_KEY_CACHE.get_or_init(|| Mutex::new(None)).lock().ok().and_then(|cached| cached.clone()) {
        return Ed25519KeyPair::from_pkcs8(&pkcs8).map_err(|_| "Ключ устройства непригоден.".to_string());
    }
    let stored: Option<DeviceSigningKey> = storage::load_json(app, "device-signing-key.json").await?;
    let pkcs8 = if let Some(stored) = stored {
        base64::engine::general_purpose::STANDARD.decode(stored.pkcs8.as_bytes()).map_err(|_| "Ключ устройства повреждён.".to_string())?
    } else {
        let document = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).map_err(|_| "Не удалось создать ключ устройства.".to_string())?;
        let value = DeviceSigningKey { pkcs8: base64::engine::general_purpose::STANDARD.encode(document.as_ref()) };
        storage::save_json(app, "device-signing-key.json", &value).await?;
        document.as_ref().to_vec()
    };
    let pair = Ed25519KeyPair::from_pkcs8(&pkcs8).map_err(|_| "Ключ устройства непригоден.".to_string())?;
    if let Ok(mut cached) = DEVICE_SIGNING_KEY_CACHE.get_or_init(|| Mutex::new(None)).lock() { *cached = Some(pkcs8); }
    Ok(pair)
}

/// Loads or generates X25519 signed prekey + 20 one-time prekeys. Private
/// parts are stored only in the encrypted local cache.
async fn ensure_device_prekeys(app: &tauri::AppHandle) -> Result<DevicePrekeys, String> {
    static SERIAL:OnceLock<tokio::sync::Mutex<()>>=OnceLock::new();
    let _serial=SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    use x25519_dalek::{PublicKey, StaticSecret};
    use base64::Engine;
    if let Some(mut stored) = storage::load_json::<DevicePrekeys>(app, "device-prekeys.json").await? {
        if !stored.signed_private.is_empty() {
            if stored.identity_private.is_empty() {
                let mut identity_bytes = [0u8; 32];
                ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut identity_bytes)
                    .map_err(|_| "Не удалось создать X25519 identity key.".to_string())?;
                let identity_secret = StaticSecret::from(identity_bytes);
                let identity_public = PublicKey::from(&identity_secret);
                stored.identity_private = base64::engine::general_purpose::STANDARD.encode(identity_bytes);
                stored.identity_public = base64::engine::general_purpose::STANDARD.encode(identity_public.as_bytes());
                storage::save_json(app, "device-prekeys.json", &stored).await?;
            }
            return Ok(stored);
        }
    }
    let rng = ring::rand::SystemRandom::new();
    let mut signed_bytes = [0u8; 32];
    ring::rand::SecureRandom::fill(&rng, &mut signed_bytes).map_err(|_| "Не удалось создать prekey.".to_string())?;
    let signed_secret = StaticSecret::from(signed_bytes);
    let signed_public = PublicKey::from(&signed_secret);
    let mut identity_bytes = [0u8; 32];
    ring::rand::SecureRandom::fill(&rng, &mut identity_bytes).map_err(|_| "Не удалось создать X25519 identity key.".to_string())?;
    let identity_secret = StaticSecret::from(identity_bytes);
    let identity_public = PublicKey::from(&identity_secret);
    let mut one_time = Vec::with_capacity(20);
    for key_id in 1..=20 {
        let mut bytes = [0u8; 32];
        ring::rand::SecureRandom::fill(&rng, &mut bytes).map_err(|_| "Не удалось создать one-time prekey.".to_string())?;
        let secret = StaticSecret::from(bytes);
        let public = PublicKey::from(&secret);
        one_time.push(StoredOneTimePrekey {
            key_id,
            private_key: base64::engine::general_purpose::STANDARD.encode(bytes),
            public_key: base64::engine::general_purpose::STANDARD.encode(public.as_bytes()),
        });
    }
    let stored = DevicePrekeys {
        signed_private: base64::engine::general_purpose::STANDARD.encode(signed_bytes),
        signed_public: base64::engine::general_purpose::STANDARD.encode(signed_public.as_bytes()),
        identity_private: base64::engine::general_purpose::STANDARD.encode(identity_bytes),
        identity_public: base64::engine::general_purpose::STANDARD.encode(identity_public.as_bytes()),
        one_time,
        archived_one_time: Vec::new(),
        archived_signed: Vec::new(),
        signed_created_at: Some(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_secs() as i64).unwrap_or(0)),
        published: false,
    };
    storage::save_json(app, "device-prekeys.json", &stored).await?;
    Ok(stored)
}

async fn prekeys_publish_inner(app: &tauri::AppHandle) -> Result<(), String> {
    let _serial=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    use base64::Engine;
    let api_base = api_base()?;
    let token = read_session_token()?;
    let identity = device_identity(app).await?;
    let keypair = device_signing_keypair(app).await?;
    let mut prekeys = ensure_device_prekeys(app).await?;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_secs() as i64).unwrap_or(0);
    if prekeys.signed_created_at.is_none() {
        prekeys.signed_created_at = Some(now);
        storage::save_json(app, "device-prekeys.json", &prekeys).await?;
    }
    if now.saturating_sub(prekeys.signed_created_at.unwrap_or(now)) >= 7 * 24 * 3600 {
        prekeys.archived_signed.push(StoredSignedPrekey { private_key: prekeys.signed_private.clone(), public_key: prekeys.signed_public.clone() });
        if prekeys.archived_signed.len() > 20 {
            let remove = prekeys.archived_signed.len() - 20;
            prekeys.archived_signed.drain(0..remove);
        }
        let mut signed_bytes = [0u8; 32];
        ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut signed_bytes)
            .map_err(|_| "Не удалось создать новый signed prekey.".to_string())?;
        let signed_secret = x25519_dalek::StaticSecret::from(signed_bytes);
        let signed_public = x25519_dalek::PublicKey::from(&signed_secret);
        prekeys.signed_private = base64::engine::general_purpose::STANDARD.encode(signed_bytes);
        prekeys.signed_public = base64::engine::general_purpose::STANDARD.encode(signed_public.as_bytes());
        prekeys.signed_created_at = Some(now);
        prekeys.published = false;
        storage::save_json(app, "device-prekeys.json", &prekeys).await?;
    }
    if prekeys.published {
        let status_response = http_client()
            .get(format!("{api_base}/devices/prekeys/status"))
            .bearer_auth(&token)
            .header("x-opencord-device-id", &identity.id)
            .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
            .send().await
            .map_err(|_| "Не удалось проверить остаток OTP.".to_string())?;
        if !status_response.status().is_success() { return Err(api_error(status_response.status())); }
        let status: serde_json::Value = status_response.json().await.map_err(|_| "Сервер вернул некорректный статус OTP.".to_string())?;
        let available = status.get("availableOtp").and_then(|value| value.as_i64()).unwrap_or(i64::MAX);
        if available >= 5 { return Ok(()); }
        let max_id = prekeys.one_time.iter().chain(prekeys.archived_one_time.iter()).map(|otp| otp.key_id).max().unwrap_or(0);
        let mut new_one_time = Vec::with_capacity(20);
        for offset in 1..=20i32 {
            let mut bytes = [0u8; 32];
            ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut bytes)
                .map_err(|_| "Не удалось создать one-time prekey.".to_string())?;
            let secret = x25519_dalek::StaticSecret::from(bytes);
            let public = x25519_dalek::PublicKey::from(&secret);
            new_one_time.push(StoredOneTimePrekey {
                key_id: max_id.saturating_add(offset),
                private_key: base64::engine::general_purpose::STANDARD.encode(bytes),
                public_key: base64::engine::general_purpose::STANDARD.encode(public.as_bytes()),
            });
        }
        prekeys.archived_one_time.extend(std::mem::take(&mut prekeys.one_time));
        if prekeys.archived_one_time.len() > 200 { let remove = prekeys.archived_one_time.len() - 200; prekeys.archived_one_time.drain(0..remove); }
        prekeys.one_time = new_one_time;
        prekeys.published = false;
        storage::save_json(app, "device-prekeys.json", &prekeys).await?;
    }
    let message = format!("opencord-prekey-v1|{}|{}", identity.id, prekeys.signed_public);
    let signature = base64::engine::general_purpose::STANDARD.encode(keypair.sign(message.as_bytes()).as_ref());
    let one_time: Vec<serde_json::Value> = prekeys.one_time.iter().map(|otp| serde_json::json!({"keyId": otp.key_id, "publicKey": otp.public_key})).collect();
    let body = serde_json::json!({
        "signedPrekeyPublic": prekeys.signed_public,
        "signedPrekeySignature": signature,
        "identityKeyPublic": prekeys.identity_public,
        "oneTimePrekeys": one_time,
    });
    let response = http_client()
        .post(format!("{api_base}/devices/prekeys"))
        .bearer_auth(token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .json(&body)
        .send().await
        .map_err(|_| "Не удалось опубликовать prekeys.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let mut published = prekeys;
    published.published = true;
    storage::save_json(app, "device-prekeys.json", &published).await?;
    Ok(())
}

#[tauri::command]
async fn prekeys_publish(app: tauri::AppHandle) -> Result<(), String> {
    prekeys_publish_inner(&app).await
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerOneTimePrekeyDto { key_id: i32, public_key: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerPrekeyBundleDto {
    device_id: String,
    device_key: String,
    user_id: String,
    public_key: String,
    #[serde(default)]
    identity_key_public: String,
    signed_prekey_public: String,
    signed_prekey_signature: String,
    #[serde(default)]
    signed_prekey_created_at: Option<String>,
    #[serde(default)]
    one_time_prekey: Option<PeerOneTimePrekeyDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SafetyNumberResult { code: String, peer_user_id: String, peer_device_id: String, peer_public_key: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerIdentityDto { user_id: String, device_id: String, device_key: String, public_key: String, identity_key_public: String }

/// Computes the 60-digit safety number for the current conversation peer.
/// Fetches a peer bundle (consumes one OTP on the server), verifies its
/// signature, and combines both users' Ed25519 identity keys and user ids.
#[tauri::command]
async fn conversation_safety_number(app: tauri::AppHandle, conversation_id: String) -> Result<SafetyNumberResult, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let identity = device_identity(&app).await?;
    let peer = fetch_conversation_identity(&api_base, &token, &identity, &conversation_id).await?;
    let me_response = http_client().get(format!("{api_base}/auth/me")).bearer_auth(&token).send().await
        .map_err(|_| "Не удалось получить свой профиль для safety number.".to_string())?;
    if !me_response.status().is_success() { return Err(api_error(me_response.status())); }
    let me: UserDto = me_response.json().await.map_err(|_| "Сервер вернул некорректный профиль.".to_string())?;
    let pair = device_signing_keypair(&app).await?;
    use ring::signature::KeyPair;
    use base64::Engine;
    let own_public = base64::engine::general_purpose::STANDARD.encode(pair.public_key().as_ref());
    let own_raw = decode_any_key(&own_public)?;
    let peer_raw = decode_any_key(&peer.public_key)?;
    let code = e2ee::safety_number(&me.id, &own_raw, &peer.user_id, &peer_raw);
    Ok(SafetyNumberResult { code, peer_user_id: peer.user_id, peer_device_id: peer.device_id, peer_public_key: peer.public_key })
}

#[tauri::command]
async fn e2ee_reset_session(app: tauri::AppHandle, conversation_id: String) -> Result<(), String> {
    let _session_guard = E2EE_SESSION_SERIAL.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    let mut sessions = load_e2ee_sessions(&app).await?;
    archive_conversation_sessions(&mut sessions,&conversation_id)?;
    save_e2ee_sessions(&app, &sessions).await?;
    flush_e2ee_sessions(&app).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct E2eeSessionStatus { protocol: String }

async fn e2ee_session_protocol(app: &tauri::AppHandle, conversation_id: &str) -> Result<String, String> {
    let sessions = load_e2ee_sessions(app).await?;
    // Multi-device: the conversation may hold several per-device sessions;
    // report the strongest protocol established with any peer device.
    let in_conversation = || sessions.iter().filter(|session| session.conversation_id == conversation_id && !session.archived);
    let protocol = if in_conversation().any(|session| session.double_ratchet.is_some()) { "double-ratchet" }
        else if in_conversation().any(|session| session.ratchet.is_some()) { "symmetric-ratchet" }
        else if in_conversation().any(|session| !session.shared_key.is_empty()) { "legacy-static" }
        else { "none" };
    Ok(protocol.to_string())
}

#[tauri::command]
fn verify_update_manifest(current_version: String, manifest_json: String, public_key_base64: String) -> Result<updates::UpdateCheck, String> {
    let manifest: updates::UpdateManifest = serde_json::from_str(&manifest_json)
        .map_err(|_| "Некорректный JSON манифеста обновления.".to_string())?;
    updates::verify_and_check(&current_version, &manifest, &public_key_base64)
}

#[tauri::command]
async fn remote_sign_signal(app: tauri::AppHandle, payload: String) -> Result<String, String> {
    use base64::Engine;
    let pair = device_signing_keypair(&app).await?;
    Ok(base64::engine::general_purpose::STANDARD.encode(pair.sign(payload.as_bytes()).as_ref()))
}

#[tauri::command]
async fn remote_verify_peer_signal(app: tauri::AppHandle, conversation_id: String, payload: String, signature: String) -> Result<bool, String> {
    use base64::Engine;
    use ring::signature::{UnparsedPublicKey, ED25519};
    let api_base = api_base()?;
    let token = read_session_token()?;
    let identity = device_identity(&app).await?;
    let signature = base64::engine::general_purpose::STANDARD.decode(signature.trim()).map_err(|_| "Некорректная подпись remote-сигнала.".to_string())?;
    if signature.len() != 64 { return Ok(false); }
    let keys_from = |devices: Option<&Vec<ConversationDeviceDto>>| -> Vec<String> { devices.map(|devices| {
        devices.iter()
            .filter(|device| !device.own && device.device_key != identity.id)
            .map(|device| device.public_key.clone())
            .collect()
    }).unwrap_or_default() };
    let verifies = |public_keys: &[String]| public_keys.iter().any(|public_key| {
        base64::engine::general_purpose::STANDARD.decode(public_key.trim()).ok()
            .filter(|key| key.len() == 32)
            .is_some_and(|key| UnparsedPublicKey::new(&ED25519, &key).verify(payload.as_bytes(), &signature).is_ok())
    });
    let sessions_match = |devices: &[ConversationDeviceDto], sessions: &[E2eeSessionRecord]| sessions.iter()
        .filter(|session| session.conversation_id == conversation_id && !session.peer_public_key.is_empty())
        .all(|session| {
            devices.iter().find(|device|
                (!session.peer_device_id.is_empty() && device.device_id == session.peer_device_id)
                || (!session.peer_device_key.is_empty() && device.device_key == session.peer_device_key))
                .is_none_or(|device| device.public_key == session.peer_public_key)
        });
    let sessions = load_e2ee_sessions(&app).await.unwrap_or_default();
    // Normal remote-control traffic uses the 30 second roster cache. Fetch the
    // roster again only when the signature does not match, so a newly added
    // device is discovered without making an HTTP request for every mouse move.
    let roster = fetch_conversation_roster(&api_base, &token, &identity, &conversation_id).await.ok();
    let mut public_keys = keys_from(roster.as_ref());
    if public_keys.is_empty() {
        // Older servers do not expose the conversation roster. Keep the legacy
        // single-device verification path as a fallback.
        let peer = fetch_conversation_identity(&api_base, &token, &identity, &conversation_id).await?;
        public_keys.push(peer.public_key);
        if verifies(&public_keys) { return Ok(true); }
        return Ok(false);
    }
    if let Some(devices) = roster.as_ref() {
        if sessions_match(devices, &sessions) && verifies(&public_keys) {
            return Ok(true);
        }
    }
    let Ok(fresh_roster) = fetch_conversation_roster_fresh(&api_base, &token, &identity, &conversation_id).await else { return Ok(false); };
    if !sessions_match(&fresh_roster, &sessions) { return Ok(false); }
    public_keys = keys_from(Some(&fresh_roster));
    Ok(verifies(&public_keys))
}

/// Holds one remote-control session per call id. Sessions from different
/// calls never share sequence numbers or permissions; ended calls are dropped.
#[derive(Default)]
struct RemoteInputManager {
    sessions: std::sync::Mutex<std::collections::HashMap<String, remote_control::RemoteControlSession>>,
    rate: std::sync::Mutex<std::collections::HashMap<String, (Option<std::time::Instant>, u32)>>,
}

impl RemoteInputManager {
    /// Returns the session for `call_id`, or the single session that currently
    /// exists when the caller did not name a call (older clients).
    fn session_for<'a>(
        sessions: &'a mut std::collections::HashMap<String, remote_control::RemoteControlSession>,
        call_id: Option<&str>,
    ) -> Option<&'a mut remote_control::RemoteControlSession> {
        match call_id {
            Some(id) if !id.is_empty() => sessions.get_mut(id),
            _ => {
                if sessions.len() == 1 { sessions.values_mut().next() } else { None }
            }
        }
    }
}

fn remote_input_rate_allows(state: &RemoteInputManager, call_id: &str) -> bool {
    let Ok(mut rates) = state.rate.lock() else { return false; };
    if rates.len() > 16 { rates.clear(); }
    const LIMIT_PER_SECOND: u32 = 400;
    let now = std::time::Instant::now();
    let bucket = rates.entry(call_id.to_string()).or_default();
    match bucket.0 {
        Some(started) if now.duration_since(started) < std::time::Duration::from_secs(1) => {
            if bucket.1 >= LIMIT_PER_SECOND { return false; }
            bucket.1 += 1;
            true
        }
        _ => { bucket.0 = Some(now); bucket.1 = 1; true }
    }
}

#[tauri::command]
fn remote_input_begin(state: tauri::State<'_, RemoteInputManager>, id: String, requester_id: String, permissions: remote_control::RemotePermissions, generation:Option<u64>) -> Result<(), String> {
    if id.is_empty() { return Err("Не указан идентификатор звонка.".to_string()); }
    let mut session = remote_control::RemoteControlSession::request(&id, &requester_id, permissions)?;
    session.generation=generation;
    let mut guard = state.sessions.lock().map_err(|_| "Состояние удалённого ввода недоступно.".to_string())?;
    if guard.get(&id).is_some_and(|existing| existing.is_active() || existing.state() == remote_control::RemoteState::Requested) {return Err("Remote assistance already pending or active.".into());}
    guard.insert(id, session);
    Ok(())
}

#[tauri::command]
fn remote_input_grant(state: tauri::State<'_, RemoteInputManager>, call_id: Option<String>, permissions: remote_control::RemotePermissions, generation:Option<u64>) -> Result<(), String> {
    let mut guard = state.sessions.lock().map_err(|_| "Состояние удалённого ввода недоступно.".to_string())?;
    let session = RemoteInputManager::session_for(&mut guard, call_id.as_deref())
        .ok_or_else(|| "Нет ожидающего запроса удалённого управления.".to_string())?;
    session.verify_generation(generation)?;
    session.grant(permissions)
}

#[tauri::command]
fn remote_input_deny(state: tauri::State<'_, RemoteInputManager>, call_id: Option<String>, generation:Option<u64>) -> Result<(), String> {
    let mut guard = state.sessions.lock().map_err(|_| "Состояние удалённого ввода недоступно.".to_string())?;
    let session = RemoteInputManager::session_for(&mut guard, call_id.as_deref())
        .ok_or_else(|| "Нет ожидающего запроса удалённого управления.".to_string())?;
    session.verify_generation(generation)?;
    session.deny()
}

#[tauri::command]
fn remote_input_stop(state: tauri::State<'_, RemoteInputManager>, call_id: Option<String>, generation:Option<u64>) -> Result<(), String> {
    let mut guard = state.sessions.lock().map_err(|_| "Состояние удалённого ввода недоступно.".to_string())?;
    let session = RemoteInputManager::session_for(&mut guard, call_id.as_deref())
        .ok_or_else(|| "Активный сеанс удалённого управления не найден.".to_string())?;
    session.verify_generation(generation)?;
    session.stop()
}

#[tauri::command]
fn remote_input_call_ended(state: tauri::State<'_, RemoteInputManager>, call_id: Option<String>) -> Result<(), String> {
    let mut guard = state.sessions.lock().map_err(|_| "Состояние удалённого ввода недоступно.".to_string())?;
    match call_id.as_deref() {
        Some(id) if !id.is_empty() => {
            if let Some(session) = guard.get_mut(id) { session.on_call_or_screen_ended(); }
            guard.remove(id);
        }
        _ => {
            for session in guard.values_mut() { session.on_call_or_screen_ended(); }
            guard.clear();
        }
    }
    state.rate.lock().map(|mut rates| rates.clear()).ok();
    Ok(())
}

#[tauri::command]
fn remote_input_execute(state: tauri::State<'_, RemoteInputManager>, call_id: Option<String>, seq: u64, action: remote_control::RemoteInputAction, generation:Option<u64>) -> Result<bool, String> {
    let mut guard = state.sessions.lock().map_err(|_| "Состояние удалённого ввода недоступно.".to_string())?;
    let session_id = match call_id.as_deref() {
        Some(id) if !id.is_empty() => id.to_string(),
        _ if guard.len() == 1 => guard.keys().next().cloned().unwrap_or_default(),
        _ => return Err("Активный сеанс удалённого управления не найден.".to_string()),
    };
    let session = RemoteInputManager::session_for(&mut guard, Some(&session_id))
        .ok_or_else(|| "Активный сеанс удалённого управления не найден.".to_string())?;
    session.verify_generation(generation)?;
    session.authorize_input(seq, action.area())?;
    // Sequence is consumed even if the event is dropped to keep the controller
    // and owner in sync under a flood.
    if !remote_input_rate_allows(&state, &session_id) { return Ok(false); }
    remote_control::execute_input_action(&action)?;
    Ok(true)
}

#[tauri::command]
async fn check_updates(app: tauri::AppHandle) -> Result<updates::UpdateCheck, String> {
    // GitHub Releases is the canonical channel; env vars only override it for dev builds.
    let manifest_url = updates::resolve_manifest_url(std::env::var("OPENCORD_UPDATE_MANIFEST_URL").ok());
    let public_key = updates::resolve_public_key(std::env::var("OPENCORD_UPDATE_PUBLIC_KEY").ok());
    if !manifest_url.starts_with("https://") && !manifest_url.starts_with("http://127.0.0.1") {
        return Err("Манифест обновлений должен быть доступен по HTTPS.".to_string());
    }
    let response = http_client().get(&manifest_url).send().await
        .map_err(|_| "Не удалось загрузить манифест обновлений.".to_string())?;
    if !response.status().is_success() {
        return Err(update_http_error(response.status()));
    }
    let body = response.text().await.map_err(|_| "Не удалось прочитать манифест обновлений.".to_string())?;
    let manifest: updates::UpdateManifest = serde_json::from_str(&body)
        .map_err(|_| "Некорректный JSON манифеста обновления.".to_string())?;
    let current_version = app.package_info().version.to_string();
    updates::verify_and_check(&current_version, &manifest, &public_key)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateDownload { path: String, version: String, sha256: String, size_bytes: usize }

/// Human-facing update network error: no raw status text leaks into the UI.
fn update_http_error(status: reqwest::StatusCode) -> String {
    if status == reqwest::StatusCode::NOT_FOUND {
        return "Обновление не найдено на сервере обновлений. Попробуйте позже.".to_string();
    }
    if status.is_server_error() {
        return "Сервер обновлений временно недоступен. Попробуйте позже.".to_string();
    }
    format!("Сервер обновлений вернул HTTP {}.", status.as_u16())
}

#[tauri::command]
async fn download_update(_app: tauri::AppHandle) -> Result<UpdateDownload, String> {
    // Android builds are updated by installing a release APK, never a Windows .exe.
    Err("Автоматическая загрузка установщика недоступна на Android. Откройте страницу релиза и установите APK вручную.".to_string())
}

#[tauri::command]
#[cfg(windows)]
fn launch_update_installer(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let updates_dir = app.path().app_data_dir().map_err(|_| "Не удалось определить каталог данных приложения.".to_string())?.join("updates");
    let candidate = std::path::PathBuf::from(&path).canonicalize().map_err(|_| "Установщик обновления не найден.".to_string())?;
    let expected = updates_dir.canonicalize().map_err(|_| "Каталог обновлений не найден.".to_string())?;
    if !candidate.starts_with(&expected) || candidate.extension().and_then(|value| value.to_str()).map(|value| !value.eq_ignore_ascii_case("exe")).unwrap_or(true) {
        return Err("Можно запустить только скачанный установщик OpenCord из каталога обновлений.".to_string());
    }
    std::process::Command::new(&candidate).spawn().map_err(|_| "Не удалось запустить установщик обновления.".to_string())?;
    Ok(())
}

/// Android and other non-Windows targets must never try to launch a Windows .exe installer.
#[tauri::command]
#[cfg(not(windows))]
fn launch_update_installer(_app: tauri::AppHandle, _path: String) -> Result<(), String> {
    Err("Установка обновлений этим способом доступна только в Windows-клиенте.".to_string())
}

#[tauri::command]
async fn quit_for_update(app: tauri::AppHandle) -> Result<(), String> {
    flush_e2ee_sessions(&app).await?;
    app.exit(0);
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteControlLogEntry {
    timestamp_secs: u64,
    event: String,
    peer_id: String,
    permissions: Vec<String>,
}

#[tauri::command]
async fn remote_control_log(app: tauri::AppHandle, event: String, peer_id: String, permissions: Vec<String>) -> Result<(), String> {
    if !matches!(event.as_str(), "request" | "consent_granted" | "consent_denied" | "stop" | "auto_stop" | "input_ignored") {
        return Err("Unknown remote-control log event.".to_string());
    }
    let mut log = storage::load_json::<Vec<RemoteControlLogEntry>>(&app, "remote-control-log.json").await?.unwrap_or_default();
    let timestamp_secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_secs()).unwrap_or(0);
    log.push(RemoteControlLogEntry { timestamp_secs, event, peer_id, permissions });
    if log.len() > 300 { let remove = log.len() - 300; log.drain(0..remove); }
    storage::save_json(&app, "remote-control-log.json", &log).await
}

#[tauri::command]
async fn e2ee_session_status(app: tauri::AppHandle, conversation_id: String) -> Result<E2eeSessionStatus, String> {
    Ok(E2eeSessionStatus { protocol: e2ee_session_protocol(&app, &conversation_id).await? })
}

fn decode_any_key(value: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(value.trim()).map_err(|_| "Некорректный ключ безопасности.".to_string())
}

/// Fetches a peer device's signed X25519 prekey bundle (consumes one OTP on
/// the server). Used by the upcoming X3DH session establishment (Stage 5.5).
#[tauri::command]
async fn peer_prekey_bundle(app: tauri::AppHandle, device_id: String) -> Result<PeerPrekeyBundleDto, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let identity = device_identity(&app).await?;
    let response = http_client()
        .get(format!("{api_base}/devices/{device_id}/prekey-bundle"))
        .timeout(Duration::from_secs(10))
        .bearer_auth(token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .send().await
        .map_err(|_| "Не удалось получить prekey bundle собеседника.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    response.json().await.map_err(|_| "Сервер вернул некорректный prekey bundle.".to_string())
}

/// Verifies the Ed25519 signature of a peer signed prekey before X3DH use.
#[tauri::command]
fn peer_prekey_verify(bundle: PeerPrekeyBundleDto) -> Result<bool, String> {
    use ring::signature::{UnparsedPublicKey, ED25519};
    use base64::Engine;
    let decode = |value: &str| base64::engine::general_purpose::STANDARD.decode(value.trim()).map_err(|_| "Некорректный base64 в prekey bundle.".to_string());
    let identity = decode(&bundle.public_key)?;
    let x25519_identity = decode(&bundle.identity_key_public)?;
    let signed = decode(&bundle.signed_prekey_public)?;
    let signature = decode(&bundle.signed_prekey_signature)?;
    if identity.len() != 32 || x25519_identity.len() != 32 || signed.len() != 32 || signature.len() != 64 { return Ok(false); }
    let message = format!("opencord-prekey-v1|{}|{}", bundle.device_key, bundle.signed_prekey_public);
    Ok(UnparsedPublicKey::new(&ED25519, &identity).verify(message.as_bytes(), &signature).is_ok())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceInfoDto {
    id: String,
    name: String,
    #[serde(default)]
    platform: String,
    created_at: String,
    last_seen_at: String,
    #[serde(default)]
    revoked_at: Option<String>,
    #[serde(default)]
    current: bool,
}

/// Stable per-installation device key stored in app data. It is an identifier,
/// not a secret; cryptographic device keys belong to Stage 5.
fn sanitize_device_name(raw: &str) -> String {
    let mut value = String::new();
    for ch in raw.chars() {
        if value.len() >= 80 { break; }
        if ch.is_ascii_graphic() || ch == ' ' {
            value.push(ch);
        } else if ch.is_whitespace() && !value.ends_with(' ') {
            value.push(' ');
        }
    }
    let value = value.trim().to_string();
    if value.is_empty() || value == "OpenCord" { "Unknown device".to_string() } else { value }
}

#[cfg(test)]
mod device_name_tests {
    use super::sanitize_device_name;
    #[test]
    fn device_names_are_ascii_header_safe() {
        let name = sanitize_device_name("ПК — OpenCord");
        assert!(name.is_ascii());
        assert!(!name.is_empty());
        assert!(name.len() <= 80);
        assert!(reqwest::header::HeaderValue::from_str(&name).is_ok());
    }
}

static DEVICE_IDENTITY_CACHE: OnceLock<Mutex<Option<DeviceIdentity>>> = OnceLock::new();


static DEVICE_IDENTITY_SERIAL:OnceLock<tokio::sync::Mutex<()>>=OnceLock::new();
const DEVICE_PRESERVE_ERROR:&str="Идентификатор устройства недоступен. Старые ключи сохранены; не очищайте данные и не переустанавливайте OpenCord.";
fn decode_device_identity(bytes:&[u8])->Result<DeviceIdentity,String>{
    let identity:DeviceIdentity=serde_json::from_slice(bytes).map_err(|_|DEVICE_PRESERVE_ERROR.to_string())?;
    if uuid::Uuid::parse_str(&identity.id).is_err(){return Err(DEVICE_PRESERVE_ERROR.into());}
    Ok(identity)
}
async fn read_device_identity_file(path:&std::path::Path)->Result<Option<DeviceIdentity>,String>{
    match tokio::fs::read(path).await{
        Ok(data)=>decode_device_identity(&data).map(Some),
        Err(e) if e.kind()==std::io::ErrorKind::NotFound=>Ok(None),
        Err(_)=>Err(DEVICE_PRESERVE_ERROR.into()),
    }
}
async fn read_device_identity_at(dir:&std::path::Path)->Result<Option<DeviceIdentity>,String>{
    let primary=read_device_identity_file(&dir.join("device.json")).await;
    if let Ok(Some(identity))=primary{return Ok(Some(identity));}
    let backup=read_device_identity_file(&dir.join("device.json.bak")).await?;
    if backup.is_some(){return Ok(backup);}
    // Recover a complete first-write temp if the process died before rename.
    if primary.is_ok(){return read_device_identity_file(&dir.join("device.json.tmp")).await;}
    Err(DEVICE_PRESERVE_ERROR.into())
}
fn lock_device_identity_at(dir:&std::path::Path)->Result<std::fs::File,String>{
    std::fs::create_dir_all(dir).map_err(|_|DEVICE_PRESERVE_ERROR.to_string())?;
    let handle=std::fs::OpenOptions::new().create(true).truncate(false).read(true).write(true)
        .open(dir.join("device.json.lock")).map_err(|_|DEVICE_PRESERVE_ERROR.to_string())?;
    handle.try_lock().map_err(|_|"Устройство инициализируется. Повторите попытку.".to_string())?;
    Ok(handle)
}
async fn save_device_identity_at(dir:&std::path::Path,identity:&DeviceIdentity)->Result<(),String>{
    let path=dir.join("device.json");let backup=dir.join("device.json.bak");let temp=dir.join("device.json.tmp");
    // Never change a valid existing UUID, even during concurrent label edits.
    if read_device_identity_at(dir).await?.is_some_and(|old|old.id!=identity.id){return Err(DEVICE_PRESERVE_ERROR.into());}
    let primary=read_device_identity_file(&path).await;
    // A corrupt primary is retained. A surviving backup can be used without
    // rewriting the damaged file, but destructive repair requires consent.
    if primary.is_err(){return Err(DEVICE_PRESERVE_ERROR.into());}
    let serialized=serde_json::to_vec(identity).map_err(|_|DEVICE_PRESERVE_ERROR.to_string())?;
    tokio::fs::write(&temp,&serialized).await.map_err(|_|DEVICE_PRESERVE_ERROR.to_string())?;
    let handle=tokio::fs::OpenOptions::new().write(true).open(&temp).await.map_err(|_|DEVICE_PRESERVE_ERROR.to_string())?;
    handle.sync_all().await.map_err(|_|DEVICE_PRESERVE_ERROR.to_string())?;drop(handle);
    if primary.ok().flatten().is_some(){
        match tokio::fs::remove_file(&backup).await{Ok(())=>{},Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},Err(_)=>return Err(DEVICE_PRESERVE_ERROR.into())}
        tokio::fs::rename(&path,&backup).await.map_err(|_|DEVICE_PRESERVE_ERROR.to_string())?;
    }
    tokio::fs::rename(&temp,&path).await.map_err(|_|DEVICE_PRESERVE_ERROR.to_string())?;
    // Keep the valid backup: it contains the same stable UUID and provides
    // non-destructive recovery if the primary is lost in a later update.
    Ok(())
}
#[cfg(test)]
mod device_identity_preservation_tests{
    use super::*;
    #[tokio::test]
    async fn fresh_identity_actual_path_completes_and_preserves_uuid(){
        let dir=std::env::temp_dir().join(format!("opencord-fresh-device-fixture-{}",uuid::Uuid::new_v4()));
        let serial=tokio::sync::Mutex::new(());let cache=Mutex::new(None);
        let first=tokio::time::timeout(Duration::from_secs(3),device_identity_at(&dir,&serial,&cache)).await.expect("fresh identity must not lock itself").unwrap();
        let second=tokio::time::timeout(Duration::from_secs(3),device_identity_at(&dir,&serial,&cache)).await.unwrap().unwrap();
        assert_eq!(first.id,second.id);assert_eq!(read_device_identity_at(&dir).await.unwrap().unwrap().id,first.id);
        tokio::fs::remove_file(dir.join("device.json")).await.unwrap();tokio::fs::remove_file(dir.join("device.json.lock")).await.unwrap();tokio::fs::remove_dir(&dir).await.unwrap();
    }
    #[tokio::test]
    async fn surviving_new_encrypted_store_blocks_fresh_device_identity(){
        for folder in ["protected","p2p-media","forward","schedule","p2p-scheduled"]{
            let dir=std::env::temp_dir().join(format!("opencord-preserve-new-vault-{}",uuid::Uuid::new_v4()));let sub=dir.join(folder);tokio::fs::create_dir_all(&sub).await.unwrap();let marker=sub.join("synthetic-encrypted-state");tokio::fs::write(&marker,b"OCP2fixture").await.unwrap();
            assert!(storage::protected_state_exists(&dir).unwrap());let serial=tokio::sync::Mutex::new(());let cache=Mutex::new(None);
            assert!(device_identity_at(&dir,&serial,&cache).await.is_err());assert!(!dir.join("device.json").exists());assert_eq!(tokio::fs::read(&marker).await.unwrap(),b"OCP2fixture");
            tokio::fs::remove_file(marker).await.unwrap();tokio::fs::remove_dir(sub).await.unwrap();tokio::fs::remove_file(dir.join("device.json.lock")).await.unwrap();tokio::fs::remove_dir(dir).await.unwrap();
        }
    }
    #[tokio::test]
    async fn concurrent_device_identity_initialization_and_corruption_never_rekey(){
        let dir=std::env::temp_dir().join(format!("opencord-device-fixture-{}",uuid::Uuid::new_v4()));
        let lock=lock_device_identity_at(&dir).unwrap();
        assert!(lock_device_identity_at(&dir).is_err());
        assert!(read_device_identity_at(&dir).await.unwrap().is_none());
        let original=DeviceIdentity{id:uuid::Uuid::new_v4().to_string(),name:"synthetic".into(),platform:"android".into()};
        save_device_identity_at(&dir,&original).await.unwrap();
        let other=DeviceIdentity{id:uuid::Uuid::new_v4().to_string(),..original.clone()};
        assert!(save_device_identity_at(&dir,&other).await.is_err());
        let renamed=DeviceIdentity{name:"synthetic rename".into(),..original.clone()};
        save_device_identity_at(&dir,&renamed).await.unwrap();
        tokio::fs::write(dir.join("device.json"),b"damaged").await.unwrap();
        assert_eq!(read_device_identity_at(&dir).await.unwrap().unwrap().id,original.id);
        assert!(save_device_identity_at(&dir,&other).await.is_err());
        assert_eq!(tokio::fs::read(dir.join("device.json")).await.unwrap(),b"damaged");
        tokio::fs::remove_file(dir.join("device.json.bak")).await.unwrap();
        assert!(read_device_identity_at(&dir).await.is_err());
        drop(lock);
        tokio::fs::remove_file(dir.join("device.json")).await.unwrap();
        tokio::fs::remove_file(dir.join("device.json.lock")).await.unwrap();
        tokio::fs::remove_dir(dir).await.unwrap();
    }
}

async fn device_identity_at(dir:&std::path::Path,serial:&tokio::sync::Mutex<()>,cache:&Mutex<Option<DeviceIdentity>>) -> Result<DeviceIdentity, String> {
    let _serial=serial.lock().await;
    if let Ok(cached) = cache.lock() {
        if let Some(identity) = cached.as_ref() { return Ok(identity.clone()); }
    }
    let _file_lock=lock_device_identity_at(&dir)?;
    let platform = if cfg!(target_os = "android") { "android" } else { "windows" };
    let default_prefix = if cfg!(target_os = "android") { "Android phone" } else { "Windows PC" };
    if let Some(mut identity)=read_device_identity_at(&dir).await?{
        let mut changed=false;
        let name=sanitize_device_name(&identity.name);
        if name!=identity.name{identity.name=name;changed=true;}
        if identity.platform!=platform{identity.platform=platform.into();changed=true;}
        if (platform=="android"&&(identity.name.trim().is_empty()||identity.name.contains("Windows PC")||identity.name.contains("OpenCord")&&!identity.name.contains("Android")))||identity.name=="Unknown device"{
            identity.name=format!("{default_prefix} - OpenCord");changed=true;
        }
        if changed{let _=save_device_identity_at(&dir,&identity).await;}
        if let Ok(mut cached)=cache.lock(){*cached=Some(identity.clone());}
        return Ok(identity);
    }
    // A reset UUID changes server routing. Never create one when existing
    // encrypted identity, session, attachment or legacy history survives.
    if storage::protected_state_exists(&dir)?{return Err(DEVICE_PRESERVE_ERROR.into());}
    let hostname = if cfg!(target_os = "android") {
        "Android phone".to_string()
    } else {
        std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows PC".to_string())
    };
    let identity = DeviceIdentity {
        id: uuid::Uuid::new_v4().to_string(),
        name: sanitize_device_name(&format!("{hostname} - OpenCord")),
        platform: platform.to_string(),
    };
    tokio::fs::create_dir_all(&dir).await.map_err(|_| "Не удалось создать каталог данных приложения.".to_string())?;
    save_device_identity_at(&dir,&identity).await?;
    if let Ok(mut cached) = cache.lock() { *cached = Some(identity.clone()); }
    Ok(identity)
}

async fn device_identity(app: &tauri::AppHandle) -> Result<DeviceIdentity, String> {
    let dir=app.path().app_data_dir().map_err(|_|DEVICE_PRESERVE_ERROR.to_string())?;
    device_identity_at(&dir,DEVICE_IDENTITY_SERIAL.get_or_init(||tokio::sync::Mutex::new(())),DEVICE_IDENTITY_CACHE.get_or_init(||Mutex::new(None))).await
}

#[tauri::command]
async fn device_identity_get(app: tauri::AppHandle) -> Result<DeviceIdentity, String> {
    device_identity(&app).await
}

#[tauri::command]
async fn device_identity_set_label(app: tauri::AppHandle, name: String) -> Result<DeviceIdentity, String> {
    let dir = app.path().app_data_dir().map_err(|_| "Не удалось определить каталог данных приложения.".to_string())?;
    tokio::fs::create_dir_all(&dir).await.map_err(|_| "Не удалось создать каталог данных приложения.".to_string())?;
    let mut identity = device_identity(&app).await?;
    let _serial=DEVICE_IDENTITY_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    let _file_lock=lock_device_identity_at(&dir)?;
    identity.name = sanitize_device_name(&name);
    if identity.name == "Unknown device" {
        identity.name = if cfg!(target_os = "android") { "Android phone - OpenCord".to_string() } else { "Windows PC - OpenCord".to_string() };
    }
    identity.platform = if cfg!(target_os = "android") { "android".to_string() } else { "windows".to_string() };
    save_device_identity_at(&dir,&identity).await?;
    if let Ok(mut cached) = DEVICE_IDENTITY_CACHE.get_or_init(|| Mutex::new(None)).lock() { *cached = Some(identity.clone()); }
    Ok(identity)
}

#[tauri::command]
async fn devices_list(app: tauri::AppHandle) -> Result<Vec<DeviceInfoDto>, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let identity = device_identity(&app).await?;
    let public_key = device_public_key(&app).await?;
    let response = http_client()
        .get(format!("{api_base}/devices"))
        .bearer_auth(token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-public-key", &public_key)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .send().await
        .map_err(|_| "Не удалось получить список устройств.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    response.json().await.map_err(|_| "Сервер вернул некорректный список устройств.".to_string())
}
async fn recovery_verify_account(app:&tauri::AppHandle,account_id:&str,token:&str,origin:&str)->Result<(),String>{
    ensure_session_current(token,origin)?;
    require_cache_account(app,Some(account_id)).await?;
    ensure_session_current(token,origin)
}

#[derive(Debug,Clone,Serialize)]
#[serde(rename_all="camelCase")]
struct DeviceRecoveryCandidate {candidate_id:String,name:String,platform:String,created_at:String,last_seen_at:String}
fn matching_recovery_row(row:&ConversationDeviceDto,meta:&DeviceInfoDto,account_id:&str,current:&DeviceIdentity,signing:&str,x25519:&str)->bool{
    row.own&&row.user_id==account_id&&row.device_id==meta.id&&!meta.current&&meta.revoked_at.is_none()
        &&meta.platform==current.platform&&row.device_key!=current.id&&uuid::Uuid::parse_str(&row.device_key).is_ok()
        &&uuid::Uuid::parse_str(&row.device_id).is_ok()&&row.public_key==signing&&row.identity_key_public==x25519
}
async fn stored_recovery_public_pair(app:&tauri::AppHandle)->Result<(String,String),String>{
    use base64::Engine;
    use ring::signature::KeyPair;
    // Do not call ensure_device_prekeys or device_signing_keypair: recovery
    // must use the exact retained keys, never initialize replacement keys.
    let stored=storage::load_json::<DeviceSigningKey>(app,"device-signing-key.json").await?.ok_or(DEVICE_PRESERVE_ERROR)?;
    let bytes=base64::engine::general_purpose::STANDARD.decode(stored.pkcs8.as_bytes()).map_err(|_|DEVICE_PRESERVE_ERROR)?;
    let pair=ring::signature::Ed25519KeyPair::from_pkcs8(&bytes).map_err(|_|DEVICE_PRESERVE_ERROR)?;
    let signing=base64::engine::general_purpose::STANDARD.encode(pair.public_key().as_ref());
    let keys=storage::load_json::<DevicePrekeys>(app,"device-prekeys.json").await?.ok_or(DEVICE_PRESERVE_ERROR)?;
    let private=decode_key_32(&keys.identity_private)?;
    let xpub=x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(private));
    let identity=base64::engine::general_purpose::STANDARD.encode(xpub.as_bytes());
    if identity!=keys.identity_public{return Err(DEVICE_PRESERVE_ERROR.into());}
    Ok((signing,identity))
}
async fn device_recovery_match_rows(app:&tauri::AppHandle,account_id:&str,conversation_id:&str,api:&str,token:&str)
    ->Result<(DeviceIdentity,Vec<(DeviceRecoveryCandidate,String)>),String>{
    if uuid::Uuid::parse_str(conversation_id).is_err(){return Err("Invalid recovery conversation.".into());}
    let current=device_identity(app).await?;
    let (signing,x25519)=stored_recovery_public_pair(app).await?;
    let roster=fetch_conversation_roster_fresh(api,token,&current,conversation_id).await?;
    // Ensure the currently registered row itself owns the same private key
    // pair before exposing any candidate from the authenticated conversation.
    if !roster.iter().any(|r|r.own&&r.user_id==account_id&&r.device_key==current.id&&r.public_key==signing&&r.identity_key_public==x25519){
        return Err("Current device key binding could not be verified.".into());
    }
    let devices=devices_list(app.clone()).await?;
    let mut candidates=Vec::new();
    for row in &roster{
        if let Some(meta)=devices.iter().find(|meta|matching_recovery_row(row,meta,account_id,&current,&signing,&x25519)){
            candidates.push((DeviceRecoveryCandidate{candidate_id:meta.id.clone(),name:meta.name.clone(),platform:meta.platform.clone(),
                created_at:meta.created_at.clone(),last_seen_at:meta.last_seen_at.clone()},row.device_key.clone()));
        }
    }
    candidates.sort_by(|a,b|a.0.created_at.cmp(&b.0.created_at).then_with(||a.0.candidate_id.cmp(&b.0.candidate_id)));
    Ok((current,candidates))
}
async fn replace_device_identity_for_recovery_at(dir:&std::path::Path,original:&DeviceIdentity,replacement:&DeviceIdentity)->Result<(),String>{
    let current=read_device_identity_at(dir).await?.ok_or(DEVICE_PRESERVE_ERROR)?;
    if current.id!=original.id||replacement.id==original.id||uuid::Uuid::parse_str(&replacement.id).is_err(){return Err(DEVICE_PRESERVE_ERROR.into());}
    let path=dir.join("device.json");let temp=dir.join("device.json.recovery.tmp");
    // Unique archival copy of the exact old stable UUID. Never delete or
    // overwrite it, including on an interrupted recovery.
    let archive=dir.join(format!("device.json.recovery-{}",uuid::Uuid::new_v4()));
    let mut archive_handle=tokio::fs::OpenOptions::new().create_new(true).write(true).open(&archive).await.map_err(|_|DEVICE_PRESERVE_ERROR)?;
    archive_handle.write_all(&serde_json::to_vec(&current).map_err(|_|DEVICE_PRESERVE_ERROR)?).await.map_err(|_|DEVICE_PRESERVE_ERROR)?;
    archive_handle.sync_all().await.map_err(|_|DEVICE_PRESERVE_ERROR)?;drop(archive_handle);
    let primary=read_device_identity_file(&path).await?.ok_or(DEVICE_PRESERVE_ERROR)?;
    if primary.id!=original.id{return Err(DEVICE_PRESERVE_ERROR.into());}
    let mut handle=tokio::fs::OpenOptions::new().create_new(true).write(true).open(&temp).await.map_err(|_|DEVICE_PRESERVE_ERROR)?;
    handle.write_all(&serde_json::to_vec(replacement).map_err(|_|DEVICE_PRESERVE_ERROR)?).await.map_err(|_|DEVICE_PRESERVE_ERROR)?;
    handle.sync_all().await.map_err(|_|DEVICE_PRESERVE_ERROR)?;drop(handle);
    let backup=dir.join("device.json.bak");
    match tokio::fs::remove_file(&backup).await{Ok(())=>{},Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},Err(_)=>return Err(DEVICE_PRESERVE_ERROR.into())}
    tokio::fs::rename(&path,&backup).await.map_err(|_|DEVICE_PRESERVE_ERROR)?;
    // If rename fails the original backup remains readable; no keys touched.
    tokio::fs::rename(&temp,&path).await.map_err(|_|DEVICE_PRESERVE_ERROR)?;
    Ok(())
}

#[derive(Clone,Debug,Serialize,Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
struct DeviceRecoveryIntent{account_id:String,origin:String,username:String,previous:DeviceIdentity,selected:DeviceIdentity}
const RECOVERY_INTENT_FILE:&str="device-recovery-intent.json";
async fn recovery_intent(app:&tauri::AppHandle)->Result<Option<DeviceRecoveryIntent>,String>{
    storage::load_json(app,RECOVERY_INTENT_FILE).await
}
fn validate_recovery_login(intent:&DeviceRecoveryIntent,origin:&str,username:&str)->Result<(),String>{
    if intent.origin!=origin||!intent.username.eq_ignore_ascii_case(username.trim()){
        return Err("OPENCORD_DEVICE_RECOVERY_PENDING".into());
    }
    Ok(())
}
#[tauri::command]
async fn device_recovery_cancel(app:tauri::AppHandle,confirm:bool)->Result<bool,String>{
    if !confirm{return Err("Explicit recovery cancellation confirmation required.".into());}
    let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    let Some(intent)=recovery_intent(&app).await?else{return Ok(false);};
    if api_base()?!=intent.origin{return Err("Recovery belongs to a different server.".into());}
    let _serial=DEVICE_IDENTITY_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    let dir=app.path().app_data_dir().map_err(|_|DEVICE_PRESERVE_ERROR)?;
    let _file_lock=lock_device_identity_at(&dir)?;
    let current=read_device_identity_at(&dir).await?.ok_or(DEVICE_PRESERVE_ERROR)?;
    if current.id==intent.selected.id{replace_device_identity_for_recovery_at(&dir,&current,&intent.previous).await?;}
    else if current.id!=intent.previous.id{return Err(DEVICE_PRESERVE_ERROR.into());}
    if let Ok(mut cache)=DEVICE_IDENTITY_CACHE.get_or_init(||Mutex::new(None)).lock(){*cache=Some(intent.previous);}
    storage::clear_cache(&app,&[RECOVERY_INTENT_FILE]).await?;
    forget_session_token();roster_cache_clear();
    Ok(true)
}

#[tauri::command]
async fn device_recovery_candidates(app:tauri::AppHandle,account_id:String,conversation_id:String)->Result<Vec<DeviceRecoveryCandidate>,String>{
    let api=api_base()?;let token=read_session_token()?;
    let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    recovery_verify_account(&app,&account_id,&token,&api).await?;
    let (_,rows)=device_recovery_match_rows(&app,&account_id,&conversation_id,&api,&token).await?;
    recovery_verify_account(&app,&account_id,&token,&api).await?;
    Ok(rows.into_iter().map(|(meta,_)|meta).collect())
}
#[tauri::command]
async fn device_recovery_prepare(app:tauri::AppHandle,account_id:String,conversation_id:String,candidate_id:String,confirm:bool)->Result<serde_json::Value,String>{
    if !confirm||uuid::Uuid::parse_str(&candidate_id).is_err(){return Err("Explicit device recovery confirmation required.".into());}
    let api=api_base()?;let token=read_session_token()?;
    let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    recovery_verify_account(&app,&account_id,&token,&api).await?;
    let (current,rows)=device_recovery_match_rows(&app,&account_id,&conversation_id,&api,&token).await?;
    let (candidate,old_uuid)=rows.into_iter().find(|(row,_)|row.candidate_id==candidate_id).ok_or("Selected device no longer matches retained keys.")?;
    recovery_verify_account(&app,&account_id,&token,&api).await?;
    flush_e2ee_sessions(&app).await?;
    let _identity_guard=DEVICE_IDENTITY_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    let dir=app.path().app_data_dir().map_err(|_|DEVICE_PRESERVE_ERROR)?;
    let _file_lock=lock_device_identity_at(&dir)?;
    let entry=token_entry()?;
    if entry.get_password().ok().as_deref()!=Some(&token){return Err("Current account changed.".into());}
    let target=DeviceIdentity{id:old_uuid,name:sanitize_device_name(&candidate.name),platform:current.platform.clone()};
    let user=storage::load_json::<UserDto>(&app,"user-cache.json").await?.ok_or("Verified profile unavailable for recovery.")?;
    if user.id!=account_id||user.username.trim().is_empty(){return Err("Current account changed.".into());}
    if recovery_intent(&app).await?.is_some(){return Err("A device recovery is already pending.".into());}
    let intent=DeviceRecoveryIntent{account_id:account_id.clone(),origin:api.clone(),username:user.username,previous:current.clone(),selected:target.clone()};
    storage::save_json(&app,RECOVERY_INTENT_FILE,&intent).await?;
    replace_device_identity_for_recovery_at(&dir,&current,&target).await?;
    if let Ok(mut cache)=DEVICE_IDENTITY_CACHE.get_or_init(||Mutex::new(None)).lock(){*cache=Some(target);}
    // This is preparation, not server login or revocation. Keep all protected
    // files and current ratchet history. The user manually signs in to the
    // preserved original registration.
    let removed=entry.delete_credential().is_ok();
    forget_session_token();roster_cache_clear();history_cache_clear();
    Ok(serde_json::json!({"prepared":true,"requiresLogin":true,"credentialRemoved":removed}))
}
#[cfg(test)]
mod device_recovery_tests{
    use super::*;
    #[test]
    fn only_exact_own_same_pair_nonrevoked_distinct_device_matches(){
        let own="account";let current=DeviceIdentity{id:uuid::Uuid::new_v4().to_string(),name:"Now".into(),platform:"android".into()};
        let mut row=ConversationDeviceDto{user_id:own.into(),device_id:uuid::Uuid::new_v4().to_string(),device_key:uuid::Uuid::new_v4().to_string(),
            public_key:"signing".into(),identity_key_public:"identity".into(),own:true,last_seen_at:String::new()};
        let mut meta=DeviceInfoDto{id:row.device_id.clone(),name:"Original".into(),platform:"android".into(),created_at:"2026-01-01".into(),last_seen_at:String::new(),revoked_at:None,current:false};
        assert!(matching_recovery_row(&row,&meta,own,&current,"signing","identity"));
        assert!(!matching_recovery_row(&row,&meta,own,&current,"other","identity"));
        assert!(!matching_recovery_row(&row,&meta,own,&current,"signing","other"));
        meta.revoked_at=Some("now".into());assert!(!matching_recovery_row(&row,&meta,own,&current,"signing","identity"));
        meta.revoked_at=None;row.own=false;assert!(!matching_recovery_row(&row,&meta,own,&current,"signing","identity"));
        row.own=true;row.device_key=current.id.clone();assert!(!matching_recovery_row(&row,&meta,own,&current,"signing","identity"));
    }
    #[tokio::test]
    async fn explicitly_selected_uuid_recovery_preserves_original_backup(){
        let dir=std::env::temp_dir().join(format!("opencord-device-recovery-fixture-{}",uuid::Uuid::new_v4()));
        let _lock=lock_device_identity_at(&dir).unwrap();
        let current=DeviceIdentity{id:uuid::Uuid::new_v4().to_string(),name:"Now".into(),platform:"android".into()};
        let selected=DeviceIdentity{id:uuid::Uuid::new_v4().to_string(),name:"Old".into(),platform:"android".into()};
        save_device_identity_at(&dir,&current).await.unwrap();
        replace_device_identity_for_recovery_at(&dir,&current,&selected).await.unwrap();
        assert_eq!(read_device_identity_at(&dir).await.unwrap().unwrap().id,selected.id);
        assert_eq!(read_device_identity_file(&dir.join("device.json.bak")).await.unwrap().unwrap().id,current.id);
        let mut archives=vec![];
        for item in std::fs::read_dir(&dir).unwrap(){let path=item.unwrap().path();if path.file_name().unwrap().to_string_lossy().starts_with("device.json.recovery-"){archives.push(path);}}
        assert_eq!(archives.len(),1);assert_eq!(read_device_identity_file(&archives[0]).await.unwrap().unwrap().id,current.id);
        drop(_lock);
        for path in archives{std::fs::remove_file(path).unwrap();}
        for file in ["device.json","device.json.bak","device.json.lock"]{std::fs::remove_file(dir.join(file)).unwrap();}
        std::fs::remove_dir(dir).unwrap();
    }
}


#[tauri::command]
async fn device_revoke(app: tauri::AppHandle, device_id: String) -> Result<(), String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let identity = device_identity(&app).await?;
    let public_key = device_public_key(&app).await?;
    let response = http_client()
        .delete(format!("{api_base}/devices/{device_id}"))
        .bearer_auth(token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-public-key", &public_key)
        .send().await
        .map_err(|_| "Не удалось отозвать устройство.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    roster_cache_clear();
    Ok(())
}


async fn device_request_headers(app: &tauri::AppHandle) -> Result<(DeviceIdentity, String), String> {
    let identity = device_identity(app).await?;
    let public_key = device_public_key(app).await?;
    Ok((identity, public_key))
}

/// Encrypts the currently decrypted history and ratchet sessions for one
/// explicitly confirmed target device, then stores only ciphertext server-side.
#[tauri::command]
async fn history_transfer_start(app: tauri::AppHandle, target_device_id: String) -> Result<HistoryTransferStartDto, String> {
    use base64::Engine;
    let api = api_base()?;
    let token = read_session_token()?;
    let (identity, public_key) = device_request_headers(&app).await?;
    let response = http_client().post(format!("{api}/devices/transfers/start"))
        .bearer_auth(&token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-public-key", &public_key)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .json(&serde_json::json!({ "target_device_id": target_device_id }))
        .send().await.map_err(|_| "Не удалось начать перенос истории.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let start: HistoryTransferStartDto = response.json().await
        .map_err(|_| "Сервер вернул некорректные данные переноса.".to_string())?;

    let mut history = history_cache_get(&app).await?;
    if let Some(cache) = history.as_mut() { sanitize_conversation_for_ui(cache);cache.messages.retain(|m|m.message_lifecycle.is_none()); }
    let payload = HistoryTransferPayload {
        schema_version: 1,
        exported_at: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|value| value.as_secs().to_string()).unwrap_or_default(),
        sender_device_id: identity.id.clone(),
        history,
        sessions: load_e2ee_sessions(&app).await?,
    };
    let plaintext = serde_json::to_vec(&payload).map_err(|_| "Не удалось подготовить пакет истории.".to_string())?;
    let target_public = decode_key_32(&start.target_identity_key_public)?;
    let mut ephemeral_private = [0u8; 32];
    let mut nonce = [0u8; 12];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut ephemeral_private)
        .map_err(|_| "Не удалось создать ключ переноса.".to_string())?;
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut nonce)
        .map_err(|_| "Не удалось создать nonce переноса.".to_string())?;
    let ephemeral = x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(ephemeral_private));
    let ephemeral_public = base64::engine::general_purpose::STANDARD.encode(ephemeral.as_bytes());
    let key = e2ee::history_transfer_key(&ephemeral_private, &target_public)?;
    let code_hash = transfer_code_hash(&start.code);
    let aad = transfer_aad(&start.id, &code_hash, &start.source_device_id, &start.target_device_id);
    let ciphertext = e2ee::encrypt_message(&key, &nonce, &aad, &plaintext)?;
    let nonce_b64 = base64::engine::general_purpose::STANDARD.encode(nonce);
    let ciphertext_b64 = base64::engine::general_purpose::STANDARD.encode(&ciphertext);
    let ciphertext_sha256 = transfer_sha256_hex(&ciphertext);
    let bundle = HistoryTransferBundleDto {
        id: start.id.clone(), source_device_id: start.source_device_id.clone(), target_device_id: start.target_device_id.clone(),
        source_public_key: public_key.clone(), code_hash: code_hash.clone(), ephemeral_public: ephemeral_public.clone(),
        nonce: nonce_b64.clone(), signature: String::new(), ciphertext: ciphertext_b64.clone(), ciphertext_sha256,
    };
    let signing_payload = transfer_signing_payload(&bundle, &code_hash);
    let signing_key = device_signing_keypair(&app).await?;
    let signature = base64::engine::general_purpose::STANDARD.encode(signing_key.sign(signing_payload.as_bytes()).as_ref());
    let upload_response = http_client().post(format!("{api}/devices/transfers/{}/bundle", start.id))
        .bearer_auth(&token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-public-key", &public_key)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .json(&serde_json::json!({
            "ephemeralPublic": ephemeral_public, "nonce": nonce_b64, "signature": signature, "ciphertext": ciphertext_b64,
        }))
        .send().await.map_err(|_| "Не удалось загрузить зашифрованный пакет истории.".to_string())?;
    if !upload_response.status().is_success() { return Err(api_error(upload_response.status())); }
    Ok(start)
}

#[tauri::command]
async fn history_transfer_claim(app: tauri::AppHandle, code: String) -> Result<HistoryTransferClaimDto, String> {
    let api = api_base()?;
    let token = read_session_token()?;
    let (identity, public_key) = device_request_headers(&app).await?;
    let response = http_client().post(format!("{api}/devices/transfers/claim"))
        .bearer_auth(token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-public-key", &public_key)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .json(&serde_json::json!({ "code": code }))
        .send().await.map_err(|_| "Не удалось подтвердить код переноса.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    response.json().await.map_err(|_| "Сервер вернул некорректные данные переноса.".to_string())
}

#[tauri::command]
async fn history_transfer_import(app: tauri::AppHandle, transfer_id: String, code: String, source_public_key: String) -> Result<HistoryTransferImportResult, String> {
    use base64::Engine;
    let api = api_base()?;
    let token = read_session_token()?;
    let (identity, public_key) = device_request_headers(&app).await?;
    let response = http_client().get(format!("{api}/devices/transfers/{transfer_id}/bundle"))
        .bearer_auth(&token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-public-key", &public_key)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .send().await.map_err(|_| "Не удалось получить зашифрованный пакет истории.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let bundle: HistoryTransferBundleDto = response.json().await
        .map_err(|_| "Сервер вернул некорректный пакет истории.".to_string())?;
    let expected_code_hash = transfer_code_hash(&code);
    if bundle.code_hash != expected_code_hash { return Err("Код переноса не совпадает с зашифрованным пакетом.".to_string()); }
    let ciphertext = base64::engine::general_purpose::STANDARD.decode(bundle.ciphertext.trim())
        .map_err(|_| "Пакет истории повреждён.".to_string())?;
    if transfer_sha256_hex(&ciphertext) != bundle.ciphertext_sha256 { return Err("Пакет истории повреждён или подменён.".to_string()); }
    let source_key = decode_key_32(&source_public_key)?;
    let signature = base64::engine::general_purpose::STANDARD.decode(bundle.signature.trim())
        .map_err(|_| "Подпись пакета истории повреждена.".to_string())?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &source_key)
        .verify(transfer_signing_payload(&bundle, &bundle.code_hash).as_bytes(), &signature)
        .map_err(|_| "Подпись исходного устройства недействительна.".to_string())?;
    let prekeys = ensure_device_prekeys(&app).await?;
    let identity_private = decode_key_32(&prekeys.identity_private)?;
    let ephemeral_public = decode_key_32(&bundle.ephemeral_public)?;
    let key = e2ee::history_transfer_key(&identity_private, &ephemeral_public)?;
    let nonce_bytes = base64::engine::general_purpose::STANDARD.decode(bundle.nonce.trim()).map_err(|_| "Пакет истории повреждён.".to_string())?;
    let nonce = <[u8; 12]>::try_from(nonce_bytes.as_slice()).map_err(|_| "Пакет истории повреждён.".to_string())?;
    let aad = transfer_aad(&bundle.id, &bundle.code_hash, &bundle.source_device_id, &bundle.target_device_id);
    let plaintext = e2ee::decrypt_message(&key, &nonce, &aad, &ciphertext)
        .map_err(|_| "Не удалось расшифровать пакет истории для этого устройства.".to_string())?;
    let mut payload: HistoryTransferPayload = serde_json::from_slice(&plaintext)
        .map_err(|_| "Формат пакета истории не поддерживается.".to_string())?;
    if payload.schema_version != 1 { return Err("Версия пакета истории не поддерживается.".to_string()); }

    let local_history = history_cache_get(&app).await?;
    let mut imported_messages = 0usize;
    if let Some(mut incoming) = payload.history.take() {
        sanitize_conversation_for_ui(&mut incoming);incoming.messages.retain(|m|m.message_lifecycle.is_none());
        let (merged, count) = merge_imported_history(local_history, incoming);
        let scope=current_cache_account(&app).await?.ok_or("Authenticated cache account unavailable.")?;
        history_cache_save_scoped(&app,&scope,&merged).await?;
        imported_messages = count;
    }

    let mut imported_sessions = 0usize;
    {
        let _session_guard = E2EE_SESSION_SERIAL.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
        let mut local_sessions = load_e2ee_sessions(&app).await?;
        for session in payload.sessions {
            let exists = local_sessions.iter().any(|item| item.conversation_id == session.conversation_id
                && item.dr_role == session.dr_role
                && ((!session.peer_device_id.is_empty() && item.peer_device_id == session.peer_device_id)
                    || (item.peer_device_key == session.peer_device_key)));
            if !exists { local_sessions.push(session); imported_sessions += 1; }
        }
        if imported_sessions > 0 {
            save_e2ee_sessions(&app, &local_sessions).await?;
            flush_e2ee_sessions(&app).await?;
        }
    }

    let complete = http_client().post(format!("{api}/devices/transfers/{transfer_id}/complete"))
        .bearer_auth(&token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-public-key", &public_key)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .send().await;
    let server_acknowledged = complete.is_ok_and(|value| value.status().is_success());
    Ok(HistoryTransferImportResult { imported_messages, imported_sessions, server_acknowledged })
}

#[tauri::command]
async fn history_transfer_revoke(app: tauri::AppHandle, transfer_id: String) -> Result<(), String> {
    let api = api_base()?;
    let token = read_session_token()?;
    let (identity, public_key) = device_request_headers(&app).await?;
    let response = http_client().delete(format!("{api}/devices/transfers/{transfer_id}"))
        .bearer_auth(token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-public-key", &public_key)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .send().await.map_err(|_| "Не удалось отозвать перенос истории.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(())
}

#[tauri::command]
async fn push_register_current_device(app: tauri::AppHandle, fcm_token: String, notify_messages: Option<bool>) -> Result<(), String> {
    let token = fcm_token.trim();
    if token.len() < 32 || token.len() > 4096 { return Err("Некорректный FCM-токен.".to_string()); }
    let api = api_base()?;
    let session = read_session_token()?;
    let identity = device_identity(&app).await?;
    let response = http_client().post(format!("{api}/push/token"))
        .bearer_auth(session)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-platform", &identity.platform)
        .json(&serde_json::json!({"token": token, "platform": "android", "deviceKey": identity.id, "notifyMessages": notify_messages}))
        .send().await.map_err(|_| "Не удалось зарегистрировать push-токен.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(())
}

#[tauri::command]
async fn push_set_notify_messages(app: tauri::AppHandle, notify_messages: bool) -> Result<(), String> {
    let api = api_base()?;
    let session = read_session_token()?;
    let identity = device_identity(&app).await?;
    let response = http_client().post(format!("{api}/push/preferences"))
        .bearer_auth(session)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-platform", &identity.platform)
        .json(&serde_json::json!({ "notifyMessages": notify_messages }))
        .send().await.map_err(|_| "Не удалось сохранить настройку push-уведомлений.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(())
}

#[tauri::command]
async fn push_unregister_current_device(fcm_token: String) -> Result<(), String> {
    let token = fcm_token.trim();
    if token.is_empty() { return Ok(()); }
    let api = api_base()?;
    let session = read_session_token()?;
    let response = http_client().delete(format!("{api}/push/token"))
        .bearer_auth(session)
        .json(&serde_json::json!({"token": token}))
        .send().await.map_err(|_| "Не удалось удалить push-токен.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(())
}

fn read_session_token() -> Result<String, String> {
    if let Ok(cache) = SESSION_TOKEN_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        if let Some(token) = cache.as_ref() { return Ok(token.clone()); }
    }
    let entry = token_entry()?;
    let token = match entry.get_password() {
        Ok(token) => token,
        Err(error) if is_malformed_credential(&error) => {
            let _ = entry.delete_credential();
            forget_session_token();
            return Err("Сессия истекла. Войдите в OpenCord снова.".to_string());
        }
        Err(error) => return Err(format!("Не удалось прочитать сохранённую сессию: {error}")),
    };
    remember_session_token(&token);
    Ok(token)
}

fn api_error(status: reqwest::StatusCode) -> String {
    // Endpoint authorization failures must not mutate authentication or E2EE storage.
    match status {
        reqwest::StatusCode::UNAUTHORIZED => "Сервер отклонил авторизацию для этого действия (HTTP 401).".to_string(),
        reqwest::StatusCode::FORBIDDEN => "У вас нет доступа к этой переписке.".to_string(),
        reqwest::StatusCode::BAD_REQUEST => "Сервер отклонил запрос. Проверьте данные и повторите.".to_string(),
        reqwest::StatusCode::NOT_FOUND => "Запрошенные данные не найдены на сервере OpenCord.".to_string(),
        reqwest::StatusCode::CONFLICT => "Конфликт состояния на сервере. Обновите экран и повторите.".to_string(),
        reqwest::StatusCode::PAYLOAD_TOO_LARGE => "Файл слишком большой для сервера.".to_string(),
        reqwest::StatusCode::TOO_MANY_REQUESTS => "Слишком много запросов. Попробуйте чуть позже.".to_string(),
        status if status.is_server_error() => "Сервер OpenCord временно недоступен. Попробуйте позже.".to_string(),
        _ => format!("Сервер OpenCord отклонил запрос (код {}).", status.as_u16()),
    }
}

// A request's 401 may mean endpoint/device/room authorization failed. Only
// a verified /auth/me rejection for the exact still-current credential and
// server may invalidate sign-in. Never apply an older response to a new login.
fn auth_me_rejection_current(expected_token:&str, expected_origin:&str,
    memory_token:Option<&str>, stored_token:Option<&str>, current_origin:Option<&str>)->bool {
    !expected_token.is_empty() && memory_token==Some(expected_token)
        &&stored_token==Some(expected_token)&&current_origin==Some(expected_origin)
}

#[cfg(test)]
mod session_invalidation_tests {
    use super::*;
    #[test]
    fn endpoint_unauthorized_is_pure_and_preserves_synthetic_current_session() {
        let cache=SESSION_TOKEN_CACHE.get_or_init(||Mutex::new(None));
        let old={let mut lock=cache.lock().unwrap();lock.replace("synthetic-current-token".into())};
        let error=api_error(reqwest::StatusCode::UNAUTHORIZED);
        let mut lock=cache.lock().unwrap();
        assert_eq!(lock.as_deref(),Some("synthetic-current-token"));
        *lock=old;
        assert!(error.contains("401"));
    }
    #[test]
    fn auth_me_rejection_requires_exact_token_and_server() {
        let origin="https://synthetic.example";
        assert!(auth_me_rejection_current("new",origin,Some("new"),Some("new"),Some(origin)));
        assert!(!auth_me_rejection_current("old",origin,Some("new"),Some("new"),Some(origin)));
        assert!(!auth_me_rejection_current("old",origin,Some("old"),Some("new"),Some(origin)));
        assert!(!auth_me_rejection_current("old",origin,Some("old"),Some("old"),Some("https://other.example")));
        assert!(!auth_me_rejection_current("old",origin,None,Some("old"),Some(origin)));
        assert!(!auth_me_rejection_current("old",origin,Some("old"),None,Some(origin)));
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eeSessionRecord {
    conversation_id: String,
    peer_device_id: String,
    /// Sender/target header device key (x-opencord-device-id) of the paired
    /// device. Sessions are keyed by (conversation_id, peer_device_key) so one
    /// conversation can hold a ratchet per remote device (multi-device E2EE).
    #[serde(default)]
    peer_device_key: String,
    shared_key: String,
    sender_identity_key: String,
    ephemeral_key: String,
    used_one_time_prekey_id: Option<i32>,
    #[serde(default)]
    peer_public_key: String,
    #[serde(default)]
    peer_signed_prekey_public: String,
    #[serde(default)]
    peer_identity_public:String,
    #[serde(default)]
    archived:bool,
    #[serde(default)]
    legacy_shared_key: Option<String>,
    #[serde(default)]
    ratchet: Option<e2ee::RatchetSnapshot>,
    #[serde(default)]
    double_ratchet: Option<e2ee::DoubleRatchetSnapshot>,
    #[serde(default)]
    sent_keys: Vec<SentMessageKey>,
    /// Double Ratchet role of this record: "initiator" (our outgoing
    /// ratchet) or "responder" (started by the peer's first message). Empty
    /// on legacy records, which are treated as valid candidates for both
    /// directions. A device pair can hold one record per role at the same
    /// time.
    #[serde(default)]
    dr_role: String,
    /// created_at of the message that established this responder session.
    /// Used to tell a genuine peer session reset (a newer envelope) from a
    /// replayed/re-decrypted OLD envelope while history is refreshed.
    #[serde(default)]
    established_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SentMessageKey {
    seq: u64,
    key: String,
    #[serde(default)]
    ratchet_pub: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryTransferPayload {
    schema_version: u32,
    exported_at: String,
    sender_device_id: String,
    history: Option<DirectConversationDto>,
    sessions: Vec<E2eeSessionRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryTransferStartDto {
    id: String,
    code: String,
    expires_at: String,
    source_device_id: String,
    target_device_id: String,
    target_device_name: String,
    target_identity_key_public: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryTransferClaimDto {
    id: String,
    source_device_id: String,
    source_device_name: String,
    source_public_key: String,
    expires_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryTransferBundleDto {
    id: String,
    source_device_id: String,
    target_device_id: String,
    source_public_key: String,
    code_hash: String,
    ephemeral_public: String,
    nonce: String,
    signature: String,
    ciphertext: String,
    ciphertext_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryTransferImportResult {
    imported_messages: usize,
    imported_sessions: usize,
    server_acknowledged: bool,
}

fn transfer_sha256_hex(bytes: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect()
}

fn transfer_code_hash(code: &str) -> String {
    let normalized: String = code.chars().filter(|ch| ch.is_ascii_digit()).collect();
    transfer_sha256_hex(normalized.as_bytes())
}

fn transfer_aad(transfer_id: &str, code_hash: &str, source_device_id: &str, target_device_id: &str) -> Vec<u8> {
    format!("opencord-history-transfer-aad-v1|{transfer_id}|{code_hash}|{source_device_id}|{target_device_id}").into_bytes()
}

fn transfer_signing_payload(bundle: &HistoryTransferBundleDto, code_hash: &str) -> String {
    format!(
        "opencord-history-transfer-v1|{}|{}|{}|{}|{}|{}|{}",
        bundle.id, code_hash, bundle.source_device_id, bundle.target_device_id,
        bundle.ephemeral_public, bundle.nonce, bundle.ciphertext_sha256
    )
}

fn merge_imported_history(local: Option<DirectConversationDto>, incoming: DirectConversationDto) -> (DirectConversationDto, usize) {
    let Some(mut existing) = local.filter(|cache| cache.conversation_id == incoming.conversation_id) else {
        let count = incoming.messages.len();
        return (incoming, count);
    };
    let mut imported = 0usize;
    for message in incoming.messages {
        if let Some(slot) = existing.messages.iter_mut().find(|item| item.id == message.id) {
            let local_plain = !has_e2ee_prefix(&slot.content) && slot.content != E2EE_DECRYPT_PLACEHOLDER && slot.content != E2EE_REPLY_PLACEHOLDER;
            let incoming_plain = !has_e2ee_prefix(&message.content) && message.content != E2EE_DECRYPT_PLACEHOLDER && message.content != E2EE_REPLY_PLACEHOLDER;
            if !local_plain && incoming_plain { *slot = message; imported += 1; }
        } else {
            existing.messages.push(message);
            imported += 1;
        }
    }
    existing.messages.sort_by(|a, b| a.created_at.cmp(&b.created_at));
    (existing, imported)
}

#[derive(Deserialize)]
struct WireEnvelope {
    #[serde(default)]
    d: String,
    #[serde(default)]
    ik: String,
    #[serde(default)]
    ek: String,
    #[serde(default)]
    opk: Option<i32>,
    #[serde(default)]
    spk: String,
    #[serde(default)]
    s: Option<u64>,
    #[serde(default)]
    dr: Option<u8>,
    #[serde(default)]
    r: String,
    #[serde(default)]
    pn: Option<u64>,
    /// Target device key (legacy OCMDE1 compatibility).
    #[serde(default)]
    t: String,
    /// OCMDE2 sender device row ID (globally unique).
    #[serde(default)]
    sd: String,
    /// OCMDE2 target device row ID (globally unique).
    #[serde(default)]
    td: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationDeviceDto {
    user_id: String,
    device_id: String,
    device_key: String,
    public_key: String,
    identity_key_public: String,
    #[serde(default)]
    own: bool,
    #[serde(default)]
    last_seen_at: String,
}

const E2EE_DECRYPT_PLACEHOLDER: &str = "🔒 Не удалось расшифровать сообщение";
const E2EE_REPLY_PLACEHOLDER: &str = "🔒 Зашифрованный ответ";

fn has_e2ee_prefix(value: &str) -> bool {
    value.starts_with(e2ee::ENVELOPE_PREFIX)
        || value.starts_with(e2ee::MULTI_ENVELOPE_PREFIX)
        || value.starts_with(e2ee::MULTI_ENVELOPE_V2_PREFIX) || value.starts_with(protected_lifecycle::PREFIX)
}

/// Last line of defence at the Rust/UI boundary. A ciphertext must never be
/// rendered as user-facing text even if a new wire format reaches an old path.
fn sanitize_message_for_ui(message: &mut MessageDto) {
    if message.message_lifecycle.is_some(){message.content=protected_ipc::PLACEHOLDER.to_owned();message.reply_to_message_id=None;message.reply_to_author=None;message.reply_to_content=None;message.community_control=None;message.forwarded=None;return;}
    if has_e2ee_prefix(&message.content) || contains_forward_marker(&message.content) {message.content=E2EE_DECRYPT_PLACEHOLDER.to_string();message.forwarded=None;}
    if message.reply_to_content.as_deref().is_some_and(|text|has_e2ee_prefix(text)||contains_forward_marker(text)) {
        message.reply_to_content = Some(E2EE_REPLY_PLACEHOLDER.to_string());
    }
}

fn sanitize_conversation_for_ui(conversation: &mut DirectConversationDto) {
    for message in &mut conversation.messages { sanitize_message_for_ui(message); }
}

fn sanitize_outbox_for_ui(entries: &mut [OutboxEntryDto]) {
    for entry in entries {
        if has_e2ee_prefix(&entry.content) { entry.content = E2EE_DECRYPT_PLACEHOLDER.to_string(); }
        if entry.reply_to_content.as_deref().is_some_and(|text|has_e2ee_prefix(text)||contains_forward_marker(text)) {
            entry.reply_to_content = Some(E2EE_REPLY_PLACEHOLDER.to_string());
        }
    }
}

const LOCAL_CACHE_SCHEMA_VERSION: u32 = 2;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalCacheMeta {
    #[serde(default)]
    schema_version: u32,
}

static HISTORY_CACHE: OnceLock<Mutex<Option<(String, Option<DirectConversationDto>)>>> = OnceLock::new();

fn history_cache_clear() {
    if let Ok(mut cache) = HISTORY_CACHE.get_or_init(|| Mutex::new(None)).lock() { *cache = None; }
}

async fn history_cache_get(app: &tauri::AppHandle) -> Result<Option<DirectConversationDto>, String> {
    let Some(scope) = current_cache_account(app).await? else { return Ok(None); };
    let file = scoped_cache_name(&scope.origin, &scope.user_id, "history-cache");
    if let Ok(cache) = HISTORY_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        if let Some((key, loaded)) = cache.as_ref() { if key == &file { return Ok(loaded.clone()); } }
    }
    let loaded = storage::load_json::<DirectConversationDto>(app, &file).await?;
    if current_cache_account(app).await?.is_none_or(|current|current.token_sha256!=scope.token_sha256 || current.origin!=scope.origin || current.user_id!=scope.user_id) { return Err("Current account changed.".into()); }
    if let Ok(mut cache) = HISTORY_CACHE.get_or_init(|| Mutex::new(None)).lock() { *cache = Some((file, loaded.clone())); }
    Ok(loaded)
}

async fn history_cache_save_scoped(app: &tauri::AppHandle, scope: &ScopedCacheAccount, conversation: &DirectConversationDto) -> Result<(), String> {
    if current_cache_account(app).await?.is_none_or(|current|current.token_sha256!=scope.token_sha256 || current.origin!=scope.origin || current.user_id!=scope.user_id) { return Err("Current account changed.".into()); }
    let file = scoped_cache_name(&scope.origin, &scope.user_id, "history-cache");
    let mut safe=conversation.clone();sanitize_conversation_for_ui(&mut safe);storage::save_json(app, &file, &safe).await?;
    if let Ok(mut cache) = HISTORY_CACHE.get_or_init(|| Mutex::new(None)).lock() { *cache = Some((file, Some(safe))); }
    Ok(())
}
fn migrate_history_record(message: &mut MessageDto) -> bool {
    let mut changed = false;
    if has_e2ee_prefix(&message.content) {
        message.content = E2EE_DECRYPT_PLACEHOLDER.to_string();
        changed = true;
    }
    if message.reply_to_content.as_deref().is_some_and(|text|has_e2ee_prefix(text)||contains_forward_marker(text)) {
        message.reply_to_content = Some(E2EE_REPLY_PLACEHOLDER.to_string());
        changed = true;
    }
    changed
}

fn migrate_history_cache(cache: &mut Option<DirectConversationDto>) -> bool {
    let Some(conversation) = cache.as_mut() else { return false; };
    let mut changed = false;
    for message in &mut conversation.messages { changed |= migrate_history_record(message); }
    changed
}

fn migrate_outbox_cache(entries: &mut [OutboxEntryDto], history: Option<&DirectConversationDto>) -> bool {
    let mut changed = false;
    for entry in entries {
        if has_e2ee_prefix(&entry.content) {
            let recovered = history.and_then(|cache| cache.messages.iter()
                .find(|message| message.id == entry.client_id)
                .map(|message| message.content.clone()))
                .filter(|text| !has_e2ee_prefix(text) && text != E2EE_DECRYPT_PLACEHOLDER && text != E2EE_REPLY_PLACEHOLDER);
            entry.content = recovered.unwrap_or_else(|| E2EE_DECRYPT_PLACEHOLDER.to_string());
            changed = true;
        }
        if entry.reply_to_content.as_deref().is_some_and(|text|has_e2ee_prefix(text)||contains_forward_marker(text)) {
            entry.reply_to_content = Some(E2EE_REPLY_PLACEHOLDER.to_string());
            changed = true;
        }
    }
    changed
}

async fn migrate_local_cache(app: &tauri::AppHandle) -> Result<(), String> {
    // Legacy untagged history/outbox have no provable owner. Never import or
    // delete them automatically. New account-scoped caches are independently
    // sanitized and migrated; ratchet/identity/key files are unchanged.
    let Some(scope)=current_cache_account(app).await? else {return Ok(());};
    let meta_file=scoped_cache_name(&scope.origin,&scope.user_id,"cache-schema");
    let outbox_file=scoped_cache_name(&scope.origin,&scope.user_id,"outbox");
    let meta=storage::load_json::<LocalCacheMeta>(app,&meta_file).await.unwrap_or(None);
    if meta.map(|value|value.schema_version).unwrap_or(0)>=LOCAL_CACHE_SCHEMA_VERSION{return Ok(());}
    let mut history=history_cache_get(app).await.unwrap_or(None);
    if migrate_history_cache(&mut history) { if let Some(cache)=history.as_ref(){history_cache_save_scoped(app,&scope,cache).await?;} }
    let mut outbox=storage::load_json::<Vec<OutboxEntryDto>>(app,&outbox_file).await.unwrap_or(None).unwrap_or_default();
    if migrate_outbox_cache(&mut outbox,history.as_ref()){storage::save_json(app,&outbox_file,&outbox).await?;}
    storage::save_json(app,&meta_file,&LocalCacheMeta{schema_version:LOCAL_CACHE_SCHEMA_VERSION}).await
}
static E2EE_SESSIONS_CACHE: OnceLock<Mutex<Option<Vec<E2eeSessionRecord>>>> = OnceLock::new();
static E2EE_SESSIONS_DIRTY: AtomicBool = AtomicBool::new(false);

fn sessions_cache_clear() {
    if let Ok(mut cache) = E2EE_SESSIONS_CACHE.get_or_init(|| Mutex::new(None)).lock() { *cache = None; }
    E2EE_SESSIONS_DIRTY.store(false, Ordering::SeqCst);
}

fn decode_key_32(value: &str) -> Result<[u8; 32], String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(value.trim()).map_err(|_| "Некорректный ключ E2EE.".to_string())?;
    bytes.try_into().map_err(|_| "Некорректная длина ключа E2EE.".to_string())
}

async fn load_e2ee_sessions(app: &tauri::AppHandle) -> Result<Vec<E2eeSessionRecord>, String> {
    if let Ok(cache) = E2EE_SESSIONS_CACHE.get_or_init(|| Mutex::new(None)).lock() {
        if let Some(sessions) = cache.as_ref() { return Ok(sessions.clone()); }
    }
    let loaded = storage::load_json::<Vec<E2eeSessionRecord>>(app, "e2ee-sessions.json").await?.unwrap_or_default();
    if let Ok(mut cache) = E2EE_SESSIONS_CACHE.get_or_init(|| Mutex::new(None)).lock() { *cache = Some(loaded.clone()); }
    Ok(loaded)
}

async fn save_e2ee_sessions(app: &tauri::AppHandle, sessions: &[E2eeSessionRecord]) -> Result<(), String> {
    let _ = app;
    if let Ok(mut cache) = E2EE_SESSIONS_CACHE.get_or_init(|| Mutex::new(None)).lock() { *cache = Some(sessions.to_vec()); }
    E2EE_SESSIONS_DIRTY.store(true, Ordering::SeqCst);
    Ok(())
}

async fn flush_e2ee_sessions(app: &tauri::AppHandle) -> Result<(), String> {
    static FLUSH_SERIAL:OnceLock<tokio::sync::Mutex<()>>=OnceLock::new();
    let _flush=FLUSH_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
    // Flush both vaults even if one write fails; each dirty flag is restored
    // on failure so a later command or update hook can retry the write.
    // Never persist an advanced incoming ratchet if its plaintext vault write failed.
    flush_decrypted_plaintext(app).await?;
    let mut sessions_result = Ok(());
    if E2EE_SESSIONS_DIRTY.swap(false, Ordering::SeqCst) {
        let sessions = E2EE_SESSIONS_CACHE.get_or_init(|| Mutex::new(None)).lock().ok()
            .and_then(|cache| cache.clone()).unwrap_or_default();
        if let Err(error) = storage::save_json(app, "e2ee-sessions.json", &sessions).await {
            E2EE_SESSIONS_DIRTY.store(true, Ordering::SeqCst);
            sessions_result = Err(error);
        }
    }
    sessions_result
}

async fn fetch_conversation_bundle(api_base: &str, token: &str, identity: &DeviceIdentity, conversation_id: &str) -> Result<PeerPrekeyBundleDto, String> {
    let response = http_client()
        .get(format!("{api_base}/devices/conversation/{conversation_id}/bundle"))
        .timeout(Duration::from_secs(10))
        .bearer_auth(token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .send().await
        .map_err(|_| "Не удалось получить ключи собеседника для E2EE.".to_string())?;
    if response.status() == reqwest::StatusCode::NOT_FOUND { return Err("Собеседник ещё не зарегистрировал E2EE-устройство в обновлённом OpenCord. Попросите его войти в новую версию клиента и повторите отправку.".to_string()); }
    if !response.status().is_success() { return Err(api_error(response.status())); }
    response.json().await.map_err(|_| "Сервер вернул некорректный prekey bundle.".to_string())
}

async fn fetch_conversation_identity(api_base: &str, token: &str, identity: &DeviceIdentity, conversation_id: &str) -> Result<PeerIdentityDto, String> {
    let response = http_client()
        .get(format!("{api_base}/devices/conversation/{conversation_id}/identity"))
        .timeout(Duration::from_secs(10))
        .bearer_auth(token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .send().await
        .map_err(|_| "Не удалось получить ключи идентичности собеседника.".to_string())?;
    if response.status() == reqwest::StatusCode::NOT_FOUND { return Err("У собеседника ещё нет активного E2EE-устройства с ключами. Код безопасности станет доступен после его входа в обновлённый клиент.".to_string()); }
    if !response.status().is_success() { return Err(api_error(response.status())); }
    response.json().await.map_err(|_| "Сервер вернул некорректные ключи идентичности.".to_string())
}

async fn optional_conversation_identity(app: &tauri::AppHandle, conversation_id: &str) -> Option<PeerIdentityDto> {
    let api_base = api_base().ok()?;
    let token = read_session_token().ok()?;
    let identity = device_identity(app).await.ok()?;
    fetch_conversation_identity(&api_base, &token, &identity, conversation_id).await.ok()
}

static ROSTER_CACHE: OnceLock<Mutex<HashMap<String, (Instant, Vec<ConversationDeviceDto>)>>> = OnceLock::new();

fn roster_cache_clear() {
    if let Ok(mut cache) = ROSTER_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock() { cache.clear(); }
}

async fn fetch_conversation_roster(api_base: &str, token: &str, identity: &DeviceIdentity, conversation_id: &str) -> Result<Vec<ConversationDeviceDto>, String> {
    fetch_conversation_roster_with_cache(api_base, token, identity, conversation_id, true).await
}

async fn fetch_conversation_roster_fresh(api_base: &str, token: &str, identity: &DeviceIdentity, conversation_id: &str) -> Result<Vec<ConversationDeviceDto>, String> {
    fetch_conversation_roster_with_cache(api_base, token, identity, conversation_id, false).await
}

async fn fetch_conversation_roster_with_cache(api_base: &str, token: &str, identity: &DeviceIdentity, conversation_id: &str, allow_cache: bool) -> Result<Vec<ConversationDeviceDto>, String> {
    if allow_cache {
        if let Ok(cache) = ROSTER_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock() {
            if let Some((stored_at, roster)) = cache.get(conversation_id) {
                if stored_at.elapsed() < Duration::from_secs(30) { return Ok(roster.clone()); }
            }
        }
    }
    let response = http_client()
        .get(format!("{api_base}/devices/conversation/{conversation_id}/roster"))
        .timeout(Duration::from_secs(10))
        .bearer_auth(token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .send().await
        .map_err(|_| "Не удалось получить список устройств собеседника для E2EE.".to_string())?;
    if response.status() == reqwest::StatusCode::NOT_FOUND || response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
        // Older server without the roster route: an empty roster signals
        // "single-device legacy path" to the caller (it keeps using the
        // existing session and only fetches a bundle when none exists).
        return Ok(Vec::new());
    }
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let roster: Vec<ConversationDeviceDto> = response.json().await
        .map_err(|_| "Сервер вернул некорректный список устройств для E2EE.".to_string())?;
    if let Ok(mut cache) = ROSTER_CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock() {
        if cache.len() > 64 { cache.clear(); }
        cache.insert(conversation_id.to_string(), (Instant::now(), roster.clone()));
    }
    Ok(roster)
}

/// Resolves this installation's globally unique device row ID for a conversation.
async fn current_device_row_id(app: &tauri::AppHandle, conversation_id: &str) -> Result<String, String> {
    let api = api_base()?;
    let token = read_session_token()?;
    let identity = device_identity(app).await?;
    let roster = fetch_conversation_roster(&api, &token, &identity, conversation_id).await?;
    roster.iter()
        .find(|device| device.own && device.device_key == identity.id)
        .map(|device| device.device_id.clone())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "Не удалось определить уникальный ID текущего E2EE-устройства.".to_string())
}

/// Session of our own outgoing (initiator) ratchet to a remote device.
/// A responder session created by the peer's first message is a separate
/// record (role "responder") and is never returned — nor overwritten — by the
/// send path.
fn find_session_index_by_device_id(sessions: &[E2eeSessionRecord], conversation_id: &str, peer_device_id: &str) -> Option<usize> {
    if peer_device_id.is_empty() { return None; }
    sessions.iter().position(|session| session.conversation_id == conversation_id && session.peer_device_id == peer_device_id && active_initiator(session))
}

/// Every session record (any Double Ratchet role) paired with a remote device.
fn session_indexes_by_device_id(sessions: &[E2eeSessionRecord], conversation_id: &str, peer_device_id: &str) -> Vec<usize> {
    if peer_device_id.is_empty() { return Vec::new(); }
    sessions.iter().enumerate()
        .filter(|(_, session)| session.conversation_id == conversation_id && session.peer_device_id == peer_device_id)
        .map(|(index, _)| index)
        .collect()
}

/// Double Ratchet role tags for E2eeSessionRecord::dr_role.
const DR_ROLE_INITIATOR: &str = "initiator";
const DR_ROLE_RESPONDER: &str = "responder";

fn active_initiator(record:&E2eeSessionRecord)->bool{!record.archived&&record.dr_role!=DR_ROLE_RESPONDER}
fn archive_conversation_sessions(sessions:&mut [E2eeSessionRecord],conversation_id:&str)->Result<(),String>{
    let count=sessions.iter().filter(|s|s.conversation_id==conversation_id).count();
    // Never evict history/sent keys to make room for repeated resets.
    if count>128{return Err("Too many retained E2EE epochs; preserve history before another reset.".into());}
    for session in sessions.iter_mut().filter(|s|s.conversation_id==conversation_id){session.archived=true;}
    Ok(())
}
#[derive(Debug,PartialEq,Eq)]
enum SessionBinding{Reuse,FreshOwnIdentity}
fn session_binding_current(record:&E2eeSessionRecord,own_x:&str,peer_signing:&str,peer_x:&str)->Result<SessionBinding,String>{
    if (!record.peer_public_key.is_empty()&&record.peer_public_key!=peer_signing)
        ||(!record.peer_identity_public.is_empty()&&record.peer_identity_public!=peer_x){
        return Err("OPENCORD_E2EE_REKEY_REQUIRED".into());
    }
    if !record.sender_identity_key.is_empty()&&record.sender_identity_key!=own_x{
        return Ok(SessionBinding::FreshOwnIdentity);
    }
    Ok(SessionBinding::Reuse)
}

/// Inserts or replaces the per-device session record for (conversation, peer
/// device key) without touching sessions of other devices in the conversation.
fn upsert_device_session(sessions: &mut Vec<E2eeSessionRecord>, record: E2eeSessionRecord) -> usize {
    let existing = if !record.peer_device_id.is_empty() {
        sessions.iter().position(|item| item.conversation_id == record.conversation_id && item.peer_device_id == record.peer_device_id && !item.archived && item.dr_role == record.dr_role)
    } else {
        sessions.iter().position(|item| item.conversation_id == record.conversation_id && item.peer_device_key == record.peer_device_key && !item.archived)
    };
    if let Some(index) = existing {
        sessions[index] = record;
        index
    } else {
        sessions.push(record);
        sessions.len() - 1
    }
}

/// Row id of a device key from the conversation roster (cached per call chain
/// is unnecessary: only used when creating a fresh responder session).
async fn peer_device_id_from_roster(app: &tauri::AppHandle, conversation_id: &str, device_key: &str) -> String {
    let (Ok(api_base), Ok(token), Ok(identity)) = (api_base(), read_session_token(), device_identity(app).await) else { return String::new(); };
    match fetch_conversation_roster(&api_base, &token, &identity, conversation_id).await {
        Ok(roster) => roster.into_iter().find(|device| device.device_key == device_key).map(|device| device.device_id).unwrap_or_default(),
        Err(_) => String::new(),
    }
}

/// Finds the session for a conversation and a specific remote device key
/// (x-opencord-device-id of that device). Legacy single-device records have an
/// empty `peer_device_key` and are still matched as a fallback.
/// Finds the session for a conversation and a specific remote device key
/// (x-opencord-device-id of that device). Pre-multi-device records without a
/// device key are only adopted when they belong to that same device (or the
/// device id was never recorded); a legacy record of a different device must
/// not shadow the per-device session.
fn find_session_index(sessions: &[E2eeSessionRecord], conversation_id: &str, peer_device_key: &str, legacy_owner: Option<&str>) -> Option<usize> {
    if !peer_device_key.is_empty() {
        if let Some(index) = sessions.iter().position(|session| session.conversation_id == conversation_id && session.peer_device_key == peer_device_key) {
            return Some(index);
        }
    }
    sessions.iter().position(|session| session.conversation_id == conversation_id && session.peer_device_key.is_empty()
        && (legacy_owner.is_none() || session.peer_device_id.is_empty() || session.peer_device_id == legacy_owner.unwrap_or_default()))
}

/// Ed25519 identity key of the remote device with the given device key from
/// the conversation roster; falls back to the legacy single-peer endpoint.
async fn roster_peer_public_key(app: &tauri::AppHandle, conversation_id: &str, device_key: &str) -> Option<String> {
    let api_base = api_base().ok()?;
    let token = read_session_token().ok()?;
    let identity = device_identity(app).await.ok()?;
    if let Ok(roster) = fetch_conversation_roster(&api_base, &token, &identity, conversation_id).await {
        if let Some(device) = roster.iter().find(|device| device.device_key == device_key) {
            return Some(device.public_key.clone());
        }
    }
    optional_conversation_identity(app, conversation_id).await.map(|peer| peer.public_key)
}

/// Creates (or upgrades/returns) the Double Ratchet initiator session to one
/// specific remote device (peer device or another own device). The session is
/// keyed by (conversation_id, peer_device_key) so each device has its own
/// independent ratchet.
async fn ensure_device_session(
    app: &tauri::AppHandle, conversation_id: &str, api_base: &str, token: &str, identity: &DeviceIdentity, target: &ConversationDeviceDto,
) -> Result<usize, String> {
    let mut sessions = load_e2ee_sessions(app).await?;
    // Prefer the globally unique server device row ID. Adopt a legacy key-only
    // session only when exactly one candidate exists, never when keys collide.
    let mut stale_own_index=None;
    let mut existing_index = find_session_index_by_device_id(&sessions, conversation_id, &target.device_id);
    if existing_index.is_none() {
        let legacy_matches: Vec<usize> = sessions.iter().enumerate()
            .filter(|(_, session)| session.conversation_id == conversation_id
                && active_initiator(session)
                && (
                    (session.peer_device_key == target.device_key
                        && (session.peer_device_id.is_empty() || session.peer_device_id == target.device_id))
                    || (session.peer_device_key.is_empty()
                        && !session.peer_public_key.is_empty()
                        && session.peer_public_key == target.public_key)
                ))
            .map(|(index, _)| index).collect();
        if legacy_matches.len() == 1 {
            let index = legacy_matches[0];
            sessions[index].peer_device_id = target.device_id.clone();
            sessions[index].peer_device_key = target.device_key.clone();
            if sessions[index].dr_role.is_empty() { sessions[index].dr_role = DR_ROLE_INITIATOR.to_string(); }
            save_e2ee_sessions(app, &sessions).await?;
            existing_index = Some(index);
        }
    }
    if let Some(index) = existing_index {
        let mut current = sessions[index].clone();
        if current.peer_public_key.is_empty() {
            current.peer_public_key = target.public_key.clone();
            current.peer_device_id = target.device_id.clone();
            sessions[index] = current.clone();
            save_e2ee_sessions(app, &sessions).await?;
        } else if current.peer_public_key != target.public_key {
            return Err("Ключ безопасности собеседника изменился. Отправка остановлена; проверьте safety number.".to_string());
        }
        if current.double_ratchet.is_some() {
            let local=ensure_device_prekeys(app).await?;
            match session_binding_current(&current,&local.identity_public,&target.public_key,&target.identity_key_public)?{
                SessionBinding::Reuse=>return Ok(index),
                SessionBinding::FreshOwnIdentity=>{stale_own_index=Some(index);existing_index=None;},
            }
        }
    }
    let bundle = fetch_device_bundle(api_base, token, identity, &target.device_id).await?;
    if !peer_prekey_verify(bundle.clone())? {
        return Err("Подпись prekey bundle собеседника недействительна.".to_string());
    }
    if bundle.public_key != target.public_key || bundle.identity_key_public != target.identity_key_public || bundle.device_id != target.device_id || bundle.device_key != target.device_key {
        return Err("Ключ безопасности собеседника изменился. Отправка остановлена; проверьте safety number.".to_string());
    }
    let prekeys = ensure_device_prekeys(app).await?;
    let identity_private = decode_key_32(&prekeys.identity_private)?;
    let peer_identity = decode_key_32(&bundle.identity_key_public)?;
    let peer_signed = decode_key_32(&bundle.signed_prekey_public)?;
    let peer_otp = match &bundle.one_time_prekey {
        Some(otp) => Some(decode_key_32(&otp.public_key)?),
        None => None,
    };
    let mut ephemeral_private = [0u8; 32];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut ephemeral_private)
        .map_err(|_| "Не удалось создать эфемерный ключ X3DH.".to_string())?;
    let ephemeral_public = x25519_dalek::PublicKey::from(&x25519_dalek::StaticSecret::from(ephemeral_private));
    let shared = e2ee::initiator_shared_secret(&identity_private, &ephemeral_private, &peer_identity, &peer_signed, peer_otp.as_ref())?;
    let double_ratchet = e2ee::DoubleRatchet::initiator(&shared, &peer_signed)?;
    use base64::Engine;
    let (legacy_key, legacy_symmetric, legacy_sent_keys) = existing_index.map(|index| {
        let old = &sessions[index];
        let key = if !old.shared_key.is_empty() { Some(old.shared_key.clone()) } else { old.legacy_shared_key.clone() };
        (key, old.ratchet.clone(), old.sent_keys.clone())
    }).unwrap_or((None, None, Vec::new()));
    let session = E2eeSessionRecord {
        conversation_id: conversation_id.to_string(),
        peer_device_id: bundle.device_id.clone(),
        peer_device_key: target.device_key.clone(),
        shared_key: String::new(),
        sender_identity_key: prekeys.identity_public.clone(),
        ephemeral_key: base64::engine::general_purpose::STANDARD.encode(ephemeral_public.as_bytes()),
        used_one_time_prekey_id: bundle.one_time_prekey.as_ref().map(|otp| otp.key_id),
        peer_public_key: bundle.public_key.clone(),
        peer_signed_prekey_public: bundle.signed_prekey_public.clone(),
        peer_identity_public: bundle.identity_key_public.clone(), archived:false,
        legacy_shared_key: legacy_key,
        ratchet: legacy_symmetric,
        double_ratchet: Some(double_ratchet.snapshot()),
        sent_keys: legacy_sent_keys,
        dr_role: DR_ROLE_INITIATOR.to_string(),
        established_at: String::new(),
    };
    // Commit archive and fresh verified bundle together only after all checks.
    if let Some(index)=stale_own_index{sessions[index].archived=true;}
    let index = if let Some(index) = existing_index {
        sessions[index] = session;
        index
    } else {
        sessions.push(session);
        sessions.len() - 1
    };
    save_e2ee_sessions(app, &sessions).await?;
    Ok(index)
}

async fn fetch_device_bundle(api_base: &str, token: &str, identity: &DeviceIdentity, device_id: &str) -> Result<PeerPrekeyBundleDto, String> {
    let response = http_client()
        .get(format!("{api_base}/devices/{device_id}/prekey-bundle"))
        .timeout(Duration::from_secs(10))
        .bearer_auth(token)
        .header("x-opencord-device-id", &identity.id)
        .header("x-opencord-device-name", &identity.name)
        .header("x-opencord-device-platform", &identity.platform)
        .send().await
        .map_err(|_| "Не удалось получить ключи собеседника для E2EE.".to_string())?;
    if response.status() == reqwest::StatusCode::NOT_FOUND { return Err("Собеседник ещё не зарегистрировал E2EE-устройство в обновлённом OpenCord. Попросите его войти в новую версию клиента и повторите отправку.".to_string()); }
    if !response.status().is_success() { return Err(api_error(response.status())); }
    response.json().await.map_err(|_| "Сервер вернул некорректный prekey bundle.".to_string())
}

/// Encrypts `plaintext` for one specific remote device into a single-device
/// `OCE2E1:` envelope (the wire format is unchanged, with an extra `t` field
/// carrying the target device key). Advances that device's ratchet and stores
/// the sent message key for own-message decryption.
async fn encrypt_wrap_for_device(
    app: &tauri::AppHandle, conversation_id: &str, api_base: &str, token: &str, identity: &DeviceIdentity,
    sender_device_row_id: &str, target: &ConversationDeviceDto, plaintext: &str,
) -> Result<String, String> {
    use base64::Engine;
    let index = ensure_device_session(app, conversation_id, api_base, token, identity, target).await?;
    let mut sessions = load_e2ee_sessions(app).await?;
    let session = sessions.get(index).cloned().ok_or_else(|| "E2EE session missing".to_string())?;
    let snapshot = session.double_ratchet.as_ref().ok_or_else(|| "E2EE Double Ratchet missing".to_string())?;
    let mut ratchet = e2ee::DoubleRatchet::from_snapshot(snapshot)?;
    let (seq, key, ratchet_pub, prev_count) = ratchet.next_send()?;
    let ratchet_pub_b64 = base64::engine::general_purpose::STANDARD.encode(ratchet_pub);
    let aad_device = format!("{}|seq:{}|r:{}|pn:{}", identity.id, seq, ratchet_pub_b64, prev_count);
    let envelope = e2ee::encrypt_envelope(&key, conversation_id, &aad_device, plaintext)?;
    let body = envelope.strip_prefix(e2ee::ENVELOPE_PREFIX).ok_or_else(|| "Некорректный E2EE-конверт.".to_string())?;
    let mut value: serde_json::Value = serde_json::from_str(body).map_err(|_| "Некорректный E2EE-конверт.".to_string())?;
    let object = value.as_object_mut().ok_or_else(|| "Некорректный E2EE-конверт.".to_string())?;
    object.insert("d".into(), serde_json::json!(identity.id));
    object.insert("ik".into(), serde_json::json!(session.sender_identity_key));
    object.insert("ek".into(), serde_json::json!(session.ephemeral_key));
    object.insert("opk".into(), serde_json::json!(session.used_one_time_prekey_id));
    if !session.peer_signed_prekey_public.is_empty() {
        object.insert("spk".into(), serde_json::json!(session.peer_signed_prekey_public));
    }
    object.insert("s".into(), serde_json::json!(seq));
    object.insert("dr".into(), serde_json::json!(2));
    object.insert("r".into(), serde_json::json!(ratchet_pub_b64));
    object.insert("pn".into(), serde_json::json!(prev_count));
    object.insert("t".into(), serde_json::json!(target.device_key));
    object.insert("sd".into(), serde_json::json!(sender_device_row_id));
    object.insert("td".into(), serde_json::json!(target.device_id));
    // The initiator session returned by ensure_device_session (never a
    // responder session of the same device) owns the sent message keys.
    let by_key = sessions.get_mut(index)
        .filter(|item| item.conversation_id == conversation_id && item.peer_device_id == target.device_id)
        .ok_or_else(|| "E2EE session missing".to_string())?;
    by_key.double_ratchet = Some(ratchet.snapshot());
    by_key.sent_keys.push(SentMessageKey { seq, key: base64::engine::general_purpose::STANDARD.encode(key), ratchet_pub: ratchet_pub_b64 });
    if by_key.sent_keys.len() > 1000 { let remove = by_key.sent_keys.len() - 1000; by_key.sent_keys.drain(0..remove); }
    save_e2ee_sessions(app, &sessions).await?;
    Ok(format!("{}{}", e2ee::ENVELOPE_PREFIX, value))
}

const MULTI_WRAP_KEY_MARKER: &str = "ocmk1:";

/// Pre-multi-device send path used when the server has no roster route:
/// one session per conversation, created from `/devices/conversation/{id}/bundle`
/// only when no Double Ratchet session exists yet.
async fn encrypt_legacy_single_device(app: &tauri::AppHandle, conversation_id: &str, api_base: &str, token: &str, identity: &DeviceIdentity, plaintext: &str) -> Result<String, String> {
    use base64::Engine;
    let mut sessions = load_e2ee_sessions(app).await?;
    let existing = sessions.iter().position(|session| session.conversation_id == conversation_id && session.peer_device_key.is_empty() && active_initiator(session));
    let index = match existing {
        Some(index) if sessions[index].double_ratchet.is_some() => index,
        _ => {
            let bundle = fetch_conversation_bundle(api_base, token, identity, conversation_id).await?;
            if !peer_prekey_verify(bundle.clone())? {
                return Err("Подпись prekey bundle собеседника недействительна.".to_string());
            }
            let target = ConversationDeviceDto {
                user_id: bundle.user_id.clone(), device_id: bundle.device_id.clone(), device_key: bundle.device_key.clone(),
                public_key: bundle.public_key.clone(), identity_key_public: bundle.identity_key_public.clone(), own: false, last_seen_at: String::new(),
            };
            let index = ensure_device_session(app, conversation_id, api_base, token, identity, &target).await?;
            // Keep the legacy single-session shape (no device key) so the
            // previous single-device decrypt path continues to find it.
            sessions = load_e2ee_sessions(app).await?;
            sessions[index].peer_device_key.clear();
            save_e2ee_sessions(app, &sessions).await?;
            index
        }
    };
    let session = sessions.get(index).cloned().ok_or_else(|| "E2EE session missing".to_string())?;
    let snapshot = session.double_ratchet.as_ref().ok_or_else(|| "E2EE Double Ratchet missing".to_string())?;
    let mut ratchet = e2ee::DoubleRatchet::from_snapshot(snapshot)?;
    let (seq, key, ratchet_pub, prev_count) = ratchet.next_send()?;
    let ratchet_pub_b64 = base64::engine::general_purpose::STANDARD.encode(ratchet_pub);
    let aad_device = format!("{}|seq:{}|r:{}|pn:{}", identity.id, seq, ratchet_pub_b64, prev_count);
    let envelope = e2ee::encrypt_envelope(&key, conversation_id, &aad_device, plaintext)?;
    let body = envelope.strip_prefix(e2ee::ENVELOPE_PREFIX).ok_or_else(|| "Некорректный E2EE-конверт.".to_string())?;
    let mut value: serde_json::Value = serde_json::from_str(body).map_err(|_| "Некорректный E2EE-конверт.".to_string())?;
    let object = value.as_object_mut().ok_or_else(|| "Некорректный E2EE-конверт.".to_string())?;
    object.insert("d".into(), serde_json::json!(identity.id));
    object.insert("ik".into(), serde_json::json!(session.sender_identity_key));
    object.insert("ek".into(), serde_json::json!(session.ephemeral_key));
    object.insert("opk".into(), serde_json::json!(session.used_one_time_prekey_id));
    if !session.peer_signed_prekey_public.is_empty() { object.insert("spk".into(), serde_json::json!(session.peer_signed_prekey_public)); }
    object.insert("s".into(), serde_json::json!(seq));
    object.insert("dr".into(), serde_json::json!(2));
    object.insert("r".into(), serde_json::json!(ratchet_pub_b64));
    object.insert("pn".into(), serde_json::json!(prev_count));
    let mut sessions = load_e2ee_sessions(app).await?;
    if let Some(slot) = sessions.get_mut(index) {
        slot.double_ratchet = Some(ratchet.snapshot());
        slot.sent_keys.push(SentMessageKey { seq, key: base64::engine::general_purpose::STANDARD.encode(key), ratchet_pub: ratchet_pub_b64 });
        if slot.sent_keys.len() > 1000 { let remove = slot.sent_keys.len() - 1000; slot.sent_keys.drain(0..remove); }
        save_e2ee_sessions(app, &sessions).await?;
    }
    Ok(format!("{}{}", e2ee::ENVELOPE_PREFIX, value))
}

/// Encrypts outgoing text for every active device in the conversation.
/// - Single peer device and no other own devices: classic single `OCE2E1:`
///   envelope (100% wire-compatible with 0.1.0 clients).
/// - Otherwise: `OCMDE1:` container with the text encrypted once under a
///   random content key and that key wrapped separately for each device
///   (peer devices, sibling own devices and this device itself for history).
async fn encrypt_outgoing_text(app: &tauri::AppHandle, conversation_id: &str, api_base: &str, token: &str, identity: &DeviceIdentity, plaintext: &str) -> Result<String, String> {
    if plaintext.chars().count() > 6500 {
        return Err("Для E2EE-сообщения максимум 6500 символов (конверт не должен превышать лимит сервера 10000).".to_string());
    }
    use base64::Engine;
    // Ratchet state lives in one process-local session store that is loaded
    // and saved as a whole vector. Outgoing encryption and incoming
    // decryption both advance ratchets and write that store, so they share
    // one serialized critical section: with two separate locks a send and a
    // receive running together each saved its own stale copy and one side's
    // ratchet advance (and sent-message key) was lost. Two concurrent sends
    // must also not reuse the same single-use message key.
    let _session_guard = E2EE_SESSION_SERIAL.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    ensure_session_current(token,api_base)?;
    // A device may register seconds before a message is sent. Do not encrypt
    // with a 30-second-old roster that does not contain that device yet.
    let roster = fetch_conversation_roster_fresh(api_base, token, identity, conversation_id).await?;
    if roster.is_empty() {
        return encrypt_legacy_single_device(app, conversation_id, api_base, token, identity, plaintext).await;
    }
    let sender_device_row_id = roster.iter()
        .find(|device| device.own && device.device_key == identity.id)
        .map(|device| device.device_id.clone())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "Не удалось определить уникальный ID текущего E2EE-устройства.".to_string())?;
    let peer_targets: Vec<&ConversationDeviceDto> = roster.iter().filter(|device| !device.own).collect();
    if peer_targets.is_empty() {
        return Err("Собеседник ещё не зарегистрировал E2EE-устройство в обновлённом OpenCord.".to_string());
    }
    let mut targets: Vec<&ConversationDeviceDto> = peer_targets.clone();
    // Include every own device, including this sender, so sent messages remain
    // decryptable on the originating installation via its saved sent key.
    targets.extend(roster.iter().filter(|device| device.own));

    let mut content_key = [0u8; 32];
    let mut nonce = [0u8; 12];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut content_key)
        .map_err(|_| "Не удалось создать ключ содержимого E2EE.".to_string())?;
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut nonce)
        .map_err(|_| "Не удалось создать E2EE-nonce.".to_string())?;
    let ciphertext = e2ee::encrypt_message(
        &content_key, &nonce,
        &e2ee::multi_content_aad_v2(conversation_id, &sender_device_row_id),
        plaintext.as_bytes()
    )?;
    let wrap_plaintext = format!("{MULTI_WRAP_KEY_MARKER}{}", base64::engine::general_purpose::STANDARD.encode(content_key));
    let mut entries: Vec<(String, String)> = Vec::new();
    for target in targets {
        if entries.iter().any(|(device_id, _)| device_id == &target.device_id) { continue; }
        let wrap = encrypt_wrap_for_device(
            app, conversation_id, api_base, token, identity, &sender_device_row_id, target, &wrap_plaintext
        ).await?;
        entries.push((target.device_id.clone(), wrap));
    }
    if entries.is_empty() {
        return Err("Не найдено ни одного устройства для E2EE.".to_string());
    }
    let container = e2ee::build_multi_envelope_v2(
        &base64::engine::general_purpose::STANDARD.encode(nonce),
        &base64::engine::general_purpose::STANDARD.encode(ciphertext),
        &entries,
    )?;
    if container.chars().count() > 10_000 {
        return Err("Слишком много устройств в переписке для одного E2EE-сообщения. Сократите текст.".to_string());
    }
    Ok(container)
}

fn multi_wrappers_for_device(container: &e2ee::MultiEnvelope, is_v2: bool, target_key: &str, device_key: &str) -> Vec<String> {
    let mut candidates: Vec<String> = container.bundles.iter()
        .filter(|(target, _)| target == target_key)
        .map(|(_, wrap)| wrap.clone())
        .collect();
    if is_v2 {
        // The row id can briefly lag behind the registered device while a
        // roster cache is refreshed. The encrypted wire envelope also names
        // the target installation key, so it is a safe compatibility fallback.
        for (_, wrap) in &container.bundles {
            if candidates.contains(wrap) { continue; }
            let Some(body) = wrap.strip_prefix(e2ee::ENVELOPE_PREFIX) else { continue; };
            if serde_json::from_str::<WireEnvelope>(body).is_ok_and(|wire| wire.t == device_key) {
                candidates.push(wrap.clone());
            }
        }
    } else if candidates.is_empty() {
        candidates.extend(container.bundles.iter().filter(|(target, _)| target.is_empty()).map(|(_, wrap)| wrap.clone()));
    }
    candidates
}

async fn decrypt_multi_envelope(app: &tauri::AppHandle, conversation_id: &str, message: &mut MessageDto, container: &e2ee::MultiEnvelope) -> Result<(), String> {
    use base64::Engine;
    let identity = device_identity(app).await?;
    let is_v2 = message.content.starts_with(e2ee::MULTI_ENVELOPE_V2_PREFIX);
    let mut local_device_row_id = if is_v2 { current_device_row_id(app, conversation_id).await? } else { String::new() };
    let mut wrappers = multi_wrappers_for_device(container, is_v2, &local_device_row_id, &identity.id);
    if wrappers.is_empty() && is_v2 {
        roster_cache_clear();
        if let Ok(fresh_row_id) = current_device_row_id(app, conversation_id).await {
            if fresh_row_id != local_device_row_id {
                local_device_row_id = fresh_row_id;
                wrappers = multi_wrappers_for_device(container, true, &local_device_row_id, &identity.id);
            }
        }
    }
    let Ok(nonce_bytes) = base64::engine::general_purpose::STANDARD.decode(container.nonce.as_bytes()) else { message.content = E2EE_DECRYPT_PLACEHOLDER.to_string(); return Ok(()); };
    let Ok(nonce) = <[u8; 12]>::try_from(nonce_bytes.as_slice()) else { message.content = E2EE_DECRYPT_PLACEHOLDER.to_string(); return Ok(()); };
    let Ok(ciphertext) = base64::engine::general_purpose::STANDARD.decode(container.content.as_bytes()) else { message.content = E2EE_DECRYPT_PLACEHOLDER.to_string(); return Ok(()); };
    for wrap in wrappers {
        let Some(wrap_body) = wrap.strip_prefix(e2ee::ENVELOPE_PREFIX) else { continue; };
        let Ok(wire) = serde_json::from_str::<WireEnvelope>(wrap_body) else { continue; };
        let mut wrap_message = MessageDto { content: wrap.clone(), ..message.clone() };
        // The wrap is only the key transport; it must not trigger reply-preview
        // decryption for the outer message.
        wrap_message.reply_to_message_id = None;
        wrap_message.reply_to_content = None;
        if decrypt_dr_message(app, conversation_id, &mut wrap_message, &wire).await.is_err() { continue; }
        let Some(key_plaintext) = wrap_message.content.strip_prefix(MULTI_WRAP_KEY_MARKER) else { continue; };
        let Ok(content_key) = decode_key_32(key_plaintext) else { continue; };
        let aad = if is_v2 { e2ee::multi_content_aad_v2(conversation_id, &wire.sd) } else { e2ee::multi_content_aad(conversation_id, &wire.d) };
        let Some(text) = e2ee::decrypt_message(&content_key, &nonce, &aad, &ciphertext)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
        else { continue; };
        message.content = finalize_decrypted_text(app, text).await;
        let _ = decrypt_reply_preview(app, conversation_id, message).await;
        return Ok(());
    }
    message.content = E2EE_DECRYPT_PLACEHOLDER.to_string();
    let _ = decrypt_reply_preview(app, conversation_id, message).await;
    Ok(())
}

/// Per-message plaintext vault. Double Ratchet message keys are single-use:
/// decrypting the same ciphertext twice (once for the inbox preview via
/// conversations_list and again when the chat is opened, or when switching
/// between several chats) used to fail and show a placeholder. Every
/// successful decryption is remembered here — encrypted at rest like the rest
/// of the local cache — and reused for any later request for the same message
/// revision instead of touching the ratchet again.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecryptedPlaintextRecord {
    #[serde(alias = "message_id")]
    message_id: String,
    #[serde(alias = "conversation_id")]
    conversation_id: String,
    content: String,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default, alias = "edited_at")]
    edited_at: Option<String>,
}

const DECRYPTED_PLAINTEXT_LIMIT: usize = 4000;

/// Serializes every read-modify-save of the E2EE session store: incoming
/// decryption (history, inbox preview, websocket events) and outgoing
/// encryption. Two concurrent commands must neither spend the same
/// single-use message key twice nor overwrite each other's ratchet advance.
static E2EE_SESSION_SERIAL: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static DECRYPTED_PLAINTEXT: OnceLock<Mutex<Option<Vec<DecryptedPlaintextRecord>>>> = OnceLock::new();
static DECRYPTED_PLAINTEXT_DIRTY: AtomicBool = AtomicBool::new(false);

fn decrypted_plaintext_clear() {
    if let Ok(mut cache) = DECRYPTED_PLAINTEXT.get_or_init(|| Mutex::new(None)).lock() { *cache = None; }
    DECRYPTED_PLAINTEXT_DIRTY.store(false, Ordering::SeqCst);
}

async fn load_decrypted_plaintext(app: &tauri::AppHandle) -> Result<Vec<DecryptedPlaintextRecord>, String> {
    if let Ok(cache) = DECRYPTED_PLAINTEXT.get_or_init(|| Mutex::new(None)).lock() {
        if let Some(items) = cache.as_ref() { return Ok(items.clone()); }
    }
    let loaded = storage::load_json::<Vec<DecryptedPlaintextRecord>>(app, "decrypted-messages.json").await?.unwrap_or_default();
    if let Ok(mut cache) = DECRYPTED_PLAINTEXT.get_or_init(|| Mutex::new(None)).lock() {
        *cache = Some(loaded.clone());
    }
    Ok(loaded)
}

fn is_usable_plaintext(content: &str) -> bool {
    let trimmed = content.trim();
    if trimmed.is_empty() || trimmed == E2EE_DECRYPT_PLACEHOLDER || trimmed == E2EE_REPLY_PLACEHOLDER { return false; }
    !has_e2ee_prefix(trimmed)
}

fn find_plaintext_in_items(items: &[DecryptedPlaintextRecord], conversation_id: &str, message_id: &str, edited_at: Option<&str>) -> Option<String> {
    items.iter()
        .find(|item| item.message_id == message_id && item.conversation_id == conversation_id && item.edited_at.as_deref() == edited_at && is_usable_plaintext(&item.content))
        .map(|item| item.content.clone())
}

fn find_plaintext_by_id_in_items(items: &[DecryptedPlaintextRecord], message_id: &str) -> Option<String> {
    items.iter().rev()
        .find(|item| item.message_id == message_id && is_usable_plaintext(&item.content))
        .map(|item| item.content.clone())
}

/// Returns true when the vault changed and must be flushed to disk.
/// Records are kept in least-recently-used order: a message that is seen
/// again (reopened chat, history refresh, inbox preview) moves to the end so
/// the bounded vault evicts truly stale entries, never plaintext that is
/// still on screen — a Double Ratchet key cannot be spent twice, so an evicted
/// message would fall back to the decrypt placeholder.
fn remember_plaintext_in_items(items: &mut Vec<DecryptedPlaintextRecord>, conversation_id: &str, message_id: &str, content: &str, edited_at: Option<&str>) -> bool {
    if !is_usable_plaintext(content) { return false; }
    if let Some(position) = items.iter().position(|item| item.message_id == message_id) {
        let existing = items.remove(position);
        // A reorder (the record was not the most recent) must also be flushed
        // to disk, or a restart would revert the LRU order and the next
        // eviction could drop the message that was just on screen.
        let reordered = position != items.len();
        let changed = existing.content != content || existing.edited_at.as_deref() != edited_at || existing.conversation_id != conversation_id || reordered;
        items.push(DecryptedPlaintextRecord {
            message_id: message_id.to_string(),
            conversation_id: conversation_id.to_string(),
            content: content.to_string(),
            created_at: existing.created_at,
            edited_at: edited_at.map(str::to_string),
        });
        return changed;
    }
    items.push(DecryptedPlaintextRecord {
        message_id: message_id.to_string(),
        conversation_id: conversation_id.to_string(),
        content: content.to_string(),
        created_at: None,
        edited_at: edited_at.map(str::to_string),
    });
    if items.len() > DECRYPTED_PLAINTEXT_LIMIT {
        let overflow = items.len() - DECRYPTED_PLAINTEXT_LIMIT;
        items.drain(0..overflow);
    }
    true
}

async fn cached_plaintext_record(app: &tauri::AppHandle, conversation_id: &str, message_id: &str, edited_at: Option<&str>) -> Option<String> {
    if load_decrypted_plaintext(app).await.is_err() { return None; }
    let cache = DECRYPTED_PLAINTEXT.get_or_init(|| Mutex::new(None)).lock().ok()?;
    let items = cache.as_ref()?;
    find_plaintext_in_items(items, conversation_id, message_id, edited_at)
}

async fn cached_plaintext_by_id(app: &tauri::AppHandle, message_id: &str) -> Option<String> {
    if load_decrypted_plaintext(app).await.is_err() { return None; }
    let cache = DECRYPTED_PLAINTEXT.get_or_init(|| Mutex::new(None)).lock().ok()?;
    let items = cache.as_ref()?;
    find_plaintext_by_id_in_items(items, message_id)
}

async fn remember_decrypted_plaintext(app: &tauri::AppHandle, conversation_id: &str, message: &MessageDto) {
    if message.message_lifecycle.is_some() || message.deleted_at.is_some() || !is_usable_plaintext(&message.content) { return; }
    if let Some(cutoff) = history_clear_cutoff(app, conversation_id).await { if !message_after_boundary(&message.created_at, &cutoff) { return; } }
    if load_decrypted_plaintext(app).await.is_err() { return; }
    if let Ok(mut cache) = DECRYPTED_PLAINTEXT.get_or_init(|| Mutex::new(None)).lock() {
        if let Some(items) = cache.as_mut() {
            let stored=message.forwarded.as_ref().and_then(|metadata|encode_forwarded_display(&message.content,metadata.sender_display_name.clone()).ok()).unwrap_or_else(||message.content.clone());
            let mut dirty = remember_plaintext_in_items(items, conversation_id, &message.id, &stored, message.edited_at.as_deref());
            if let Some(item) = items.iter_mut().find(|item| item.message_id == message.id && item.conversation_id == conversation_id) {
                if item.created_at.as_deref() != Some(message.created_at.as_str()) {
                    item.created_at = Some(message.created_at.clone()); dirty = true;
                }
            }
            if dirty { DECRYPTED_PLAINTEXT_DIRTY.store(true, Ordering::SeqCst); }
        }
    }
}

async fn flush_decrypted_plaintext(app: &tauri::AppHandle) -> Result<(), String> {
    if !DECRYPTED_PLAINTEXT_DIRTY.swap(false, Ordering::SeqCst) { return Ok(()); }
    let items = DECRYPTED_PLAINTEXT.get_or_init(|| Mutex::new(None)).lock().ok()
        .and_then(|cache| cache.clone()).unwrap_or_default();
    if let Err(error) = storage::save_json(app, "decrypted-messages.json", &items).await {
        DECRYPTED_PLAINTEXT_DIRTY.store(true, Ordering::SeqCst);
        return Err(error);
    }
    Ok(())
}

async fn cached_message_text(
    app: &tauri::AppHandle,
    conversation_id: &str,
    message: &MessageDto,
) -> Option<String> {
    if message.deleted_at.is_some() {
        return None;
    }

    // Every decrypted message is remembered in the per-message vault, so a
    // later request (another command, another open chat, a chat switch) never
    // needs to spend the single-use ratchet key again.
    if let Some(text) = cached_plaintext_record(app, conversation_id, &message.id, message.edited_at.as_deref()).await {
        return Some(text);
    }

    let cache = history_cache_get(app).await.ok()??;

    if cache.conversation_id != conversation_id {
        return None;
    }

    let cached = cache.messages.iter().find(|item| item.id == message.id)?;

    if cached.deleted_at.is_some() || cached.edited_at != message.edited_at {
        return None;
    }

    let content = cached.content.trim();
    if content.is_empty()
        || content == E2EE_DECRYPT_PLACEHOLDER
        || content == E2EE_REPLY_PLACEHOLDER
        || content.starts_with(e2ee::ENVELOPE_PREFIX)
        || (content.starts_with(e2ee::MULTI_ENVELOPE_PREFIX) || content.starts_with(e2ee::MULTI_ENVELOPE_V2_PREFIX))
    {
        return None;
    }

    Some(cached.content.clone())
}
async fn decrypt_message_content(app: &tauri::AppHandle, conversation_id: &str, message: &mut MessageDto) -> Result<(), String> {
    let token=read_session_token()?; let origin=api_base()?;
    decrypt_message_content_for_session(app,conversation_id,message,&token,&origin).await
}

const P2P_CONTROL_PREFIX: &str = "OCP2P-CTRL1:";

const FORWARD_PREFIX: &str = "OCFWD1:";
const FORWARD_ATTACHMENT_PREFIX:&str="OCFWDATT1:";
#[derive(Debug,Clone,PartialEq,Eq,Serialize,Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
struct ForwardedMetadata { sender_display_name:Option<String> }
#[derive(Debug,Serialize,Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
struct ForwardEnvelope { v:u8,text:String,sender_display_name:Option<String> }
fn contains_forward_marker(text:&str)->bool {{let upper=text.to_ascii_uppercase();upper.contains(FORWARD_PREFIX)||upper.contains(FORWARD_ATTACHMENT_PREFIX)}}
fn forwardable_text(text:&str)->bool {
    let t=text.trim();let upper=t.to_ascii_uppercase();
    !t.is_empty() && text.chars().count()<=4000 && is_usable_plaintext(t)
        && !["OCFWD1:","OCFWDATT1:","OCPL1:","OCE2E1:","OCMDE1:","OCMDE2:","OCATT1:","OCP2P-CTRL1:","OCP2P1:"].iter().any(|prefix|upper.contains(prefix))
        && !t.starts_with("📎 ") && t!="[Protected message]" && t!=protected_ipc::PLACEHOLDER && !t.starts_with("[Community ") && t!="Сообщение 0.6.1" && t!="Message 0.6.1"
}
fn valid_forward_sender(sender:&Option<String>)->bool { sender.as_ref().is_none_or(|name| !name.trim().is_empty() && name.chars().count()<=128 && !name.chars().any(char::is_control)) }
fn encode_forwarded(text:&str,sender:Option<String>)->Result<String,String> {
    if !forwardable_text(text)||!valid_forward_sender(&sender){return Err("Message cannot be forwarded.".into());}
    let wire=format!("{FORWARD_PREFIX}{}",serde_json::to_string(&ForwardEnvelope{v:1,text:text.to_owned(),sender_display_name:sender}).map_err(|_|"Invalid forwarded text.")?);
    if wire.chars().count()>10_000{return Err("Forwarded text is too long.".into());}Ok(wire)
}
fn decode_forwarded(wire:&str)->Option<ForwardEnvelope> {
    let attachment=wire.starts_with(FORWARD_ATTACHMENT_PREFIX);let raw=if attachment{wire.strip_prefix(FORWARD_ATTACHMENT_PREFIX)?}else{wire.strip_prefix(FORWARD_PREFIX)?};
    if raw.len()>80_000{return None;}
    let values:serde_json::Value=serde_json::from_str(raw).ok()?;
    if values.as_object()?.len()!=3||!values.as_object()?.contains_key("senderDisplayName"){return None;}
    let envelope:ForwardEnvelope=serde_json::from_str(raw).ok()?;
    if envelope.v!=1||!(if attachment{valid_attachment_caption(&envelope.text)}else{forwardable_text(&envelope.text)})||!valid_forward_sender(&envelope.sender_display_name){return None;}Some(envelope)
}
fn valid_attachment_caption(text:&str)->bool{text.strip_prefix("📎 ").is_some_and(|name|!name.trim().is_empty()&&name.chars().count()<=255&&!name.chars().any(char::is_control)&&!contains_forward_marker(name))}
fn encode_forwarded_display(text:&str,sender:Option<String>)->Result<String,String>{if !valid_attachment_caption(text){return encode_forwarded(text,sender);}if !valid_forward_sender(&sender){return Err("Invalid forwarded attribution.".into());}Ok(format!("{FORWARD_ATTACHMENT_PREFIX}{}",serde_json::to_string(&ForwardEnvelope{v:1,text:text.to_owned(),sender_display_name:sender}).map_err(|_|"Invalid forwarded attachment caption.")?))}
fn project_forwarded(message:&mut MessageDto) {
    if message.content.starts_with(FORWARD_PREFIX)||message.content.starts_with(FORWARD_ATTACHMENT_PREFIX) {
        if message.deleted_at.is_none(){if let Some(value)=decode_forwarded(&message.content){message.content=value.text;message.forwarded=Some(ForwardedMetadata{sender_display_name:value.sender_display_name});return;}}
        message.content=E2EE_DECRYPT_PLACEHOLDER.to_owned();message.forwarded=None;
    }
}
fn forward_reply_text(text:String)->String {if contains_forward_marker(&text){decode_forwarded(&text).map(|v|v.text).unwrap_or_else(||E2EE_REPLY_PLACEHOLDER.to_owned())}else{text}}


fn p2p_control_caption(control: &p2p::P2PControl) -> String {
    match control.kind.as_str() {
        "invite" => "[Community invitation]".into(),
        "offer" => "[Community connection request]".into(),
        "answer" => "[Community connection response]".into(),
        "delete" => "[Community deletion notice]".into(),
        _ => "[Community control message]".into(),
    }
}

/// A typed control can only be projected from authenticated E2EE plaintext
/// or an exact receipt of an earlier successful decryption. Keep the bearer
/// room secret out of the ordinary chat cache, previews, replies and copy text.
async fn project_cached_p2p_control(
    app: &tauri::AppHandle, conversation_id: &str, message: &mut MessageDto, wire_sha256: &str
) {
    if message.deleted_at.is_some() || message.edited_at.is_some() { return; }
    let Ok(Some(scope)) = current_cache_account(app).await else { return; };
    if let Ok(Some(control)) = p2p::find_control_receipt(app, &scope, conversation_id, &message.id, &message.sender_id, wire_sha256).await {
        message.content = p2p_control_caption(&control);
        message.community_control = Some(control);
    }
}

async fn admit_fresh_p2p_control(
    app: &tauri::AppHandle, conversation_id: &str, message: &mut MessageDto, wire_sha256: &str
) {
    if message.message_lifecycle.is_some() || message.deleted_at.is_some() || !is_usable_plaintext(&message.content) { return; }
    if !message.content.starts_with("OCP2P-CTRL1:") { return; }
    let parsed = p2p::parse_control(&message.content);
    message.content = "[Community control unavailable]".into();
    let Some(control) = parsed else { return; };
    if message.edited_at.is_some() { return; }
    let Ok(Some(scope)) = current_cache_account(app).await else { return; };
    if control.sender_id != message.sender_id ||
        !(control.target_id == scope.user_id || control.sender_id == scope.user_id) { return; }
    if p2p::admit_control_receipt(app, &scope, conversation_id, &message.id, &message.sender_id, &message.created_at, wire_sha256, &control).await.is_ok() {
        message.content = p2p_control_caption(&control);
        message.community_control = Some(control);
    } else {
        message.content = "[Community control unavailable]".into();
    }
}
async fn decrypt_message_content_for_session(app: &tauri::AppHandle, conversation_id: &str, message: &mut MessageDto, expected_token: &str, expected_origin: &str) -> Result<(), String> {
    // Decryption mutates the single-use Double Ratchet state, and several
    // commands (history, inbox preview, websocket events) may ask for the
    // same message concurrently. Serialize the whole read-decrypt-remember
    // step so the next caller always finds the cached plaintext.
    let _decrypt_guard = E2EE_SESSION_SERIAL.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    ensure_session_current(expected_token,expected_origin)?;
    if message.message_lifecycle.is_some()||message.content.starts_with(protected_lifecycle::PREFIX){sanitize_message_for_ui(message);return Ok(());}
    message.community_control = None; message.forwarded=None;
    if message.deleted_at.is_some() || message.edited_at.is_some() {
        if let Ok(Some(scope)) = current_cache_account(app).await {
            p2p::remove_control_receipt(app, &scope, conversation_id, &message.id).await?;
        }
    }
    let encrypted = (message.content.starts_with(e2ee::MULTI_ENVELOPE_PREFIX) || message.content.starts_with(e2ee::MULTI_ENVELOPE_V2_PREFIX))
        || message.content.starts_with(e2ee::ENVELOPE_PREFIX);

    if !encrypted {
        let _ = decrypt_reply_preview(app, conversation_id, message).await;
        sanitize_message_for_ui(message);
        return Ok(());
    }

    // Never consume a message key when its plaintext vault is unreadable.
    load_decrypted_plaintext(app).await?;
    let wire_sha256 = transfer_sha256_hex(message.content.as_bytes());

    // Replaying an already-consumed Double Ratchet message cannot decrypt it again.
    // Restore the exact cached plaintext for this message revision before touching Ratchet state.
    if let Some(cached) = cached_message_text(app, conversation_id, message).await {
        message.content = cached;
        project_forwarded(message);
        project_cached_p2p_control(app, conversation_id, message, &wire_sha256).await;
        // A cache hit skips the ratchet, but the reply preview still needs the
        // same normalization and cannot be returned as ciphertext.
        let _ = decrypt_reply_preview(app, conversation_id, message).await;
        sanitize_message_for_ui(message);
        // A history-cache hit still belongs into the vault: the single
        // history cache is overwritten when another chat is opened.
        remember_decrypted_plaintext(app, conversation_id, message).await;
        flush_e2ee_sessions(app).await?;
        return Ok(());
    }

    match decrypt_message_content_inner(app, conversation_id, message).await {
        Ok(()) => {
            if (message.content.starts_with(e2ee::MULTI_ENVELOPE_PREFIX) || message.content.starts_with(e2ee::MULTI_ENVELOPE_V2_PREFIX))
                || message.content.starts_with(e2ee::ENVELOPE_PREFIX)
            {
                message.content = E2EE_DECRYPT_PLACEHOLDER.to_string();
            }
            project_forwarded(message);
            sanitize_message_for_ui(message);
            admit_fresh_p2p_control(app, conversation_id, message, &wire_sha256).await;
            remember_decrypted_plaintext(app, conversation_id, message).await;
            flush_e2ee_sessions(app).await?;
            Ok(())
        }
        Err(error) => {
            eprintln!(
                "E2EE decryption failed: conversation={} message={} error={}",
                conversation_id,
                message.id,
                error
            );
            message.content = E2EE_DECRYPT_PLACEHOLDER.to_string();
            sanitize_message_for_ui(message);
            Ok(())
        }
    }
}

async fn decrypt_message_content_inner(app: &tauri::AppHandle, conversation_id: &str, message: &mut MessageDto) -> Result<(), String> {
    if (message.content.starts_with(e2ee::MULTI_ENVELOPE_PREFIX) || message.content.starts_with(e2ee::MULTI_ENVELOPE_V2_PREFIX)) {
        let Some(container) = e2ee::parse_multi_envelope(&message.content) else {
            message.content = E2EE_DECRYPT_PLACEHOLDER.to_string();
            return Ok(());
        };
        return decrypt_multi_envelope(app, conversation_id, message, &container).await;
    }
    if !message.content.starts_with(e2ee::ENVELOPE_PREFIX) { return Ok(()); }
    let body = &message.content[e2ee::ENVELOPE_PREFIX.len()..];
    let wire: WireEnvelope = match serde_json::from_str(body) {
        Ok(wire) => wire,
        Err(_) => { message.content = E2EE_DECRYPT_PLACEHOLDER.to_string(); return Ok(()); }
    };
    if wire.dr == Some(2) {
        return decrypt_dr_message(app, conversation_id, message, &wire).await;
    }
    let mut sessions = load_e2ee_sessions(app).await?;
    let own_id = device_identity(app).await?.id;
    // Own message: the session is the one paired with the target device
    // (wire.t; absent in pre-multi-device envelopes). Peer message: paired
    // with the sender device (wire.d).
    let session_key = if wire.d == own_id { wire.t.as_str() } else { wire.d.as_str() };
    let legacy_owner = if wire.d == own_id { None } else { Some(session_key) };
    let existing_index = find_session_index(&sessions, conversation_id, session_key, legacy_owner);
    if wire.s.is_none() {
        let key_string = existing_index.and_then(|index| {
            let session = &sessions[index];
            if !session.shared_key.is_empty() { Some(session.shared_key.clone()) } else { session.legacy_shared_key.clone() }
        });
        if let Some(key_string) = key_string {
            if let Ok(key) = decode_key_32(&key_string) {
                if let Ok(Some(text)) = e2ee::decrypt_envelope(&key, conversation_id, &wire.d, &message.content) {
                    message.content = finalize_decrypted_text(app, text).await;
                    let _ = decrypt_reply_preview(app, conversation_id, message).await;
                    return Ok(());
                }
            }
        }
        message.content = E2EE_DECRYPT_PLACEHOLDER.to_string();
        let _ = decrypt_reply_preview(app, conversation_id, message).await;
        return Ok(());
    }
    let seq = wire.s.unwrap();
    let mut index = existing_index;
    if index.map(|position| sessions[position].ratchet.is_none()).unwrap_or(true) {
        let prekeys = ensure_device_prekeys(app).await?;
        let identity_private = decode_key_32(&prekeys.identity_private)?;
        let signed_public_used = if wire.spk.is_empty() { prekeys.signed_public.clone() } else { wire.spk.clone() };
        let signed_private_encoded = if signed_public_used == prekeys.signed_public { prekeys.signed_private.clone() } else { prekeys.archived_signed.iter().find(|key| key.public_key == signed_public_used).map(|key| key.private_key.clone()).ok_or_else(|| "Signed prekey не найден.".to_string())? };
        let signed_private = decode_key_32(&signed_private_encoded)?;
        let one_time_private = match wire.opk {
            Some(id) => Some(decode_key_32(&prekeys.one_time.iter().chain(prekeys.archived_one_time.iter()).find(|otp| otp.key_id == id).ok_or_else(|| "One-time prekey не найден.".to_string())?.private_key)?),
            None => None,
        };
        let sender_identity = decode_key_32(&wire.ik)?;
        let ephemeral = decode_key_32(&wire.ek)?;
        let shared = e2ee::responder_shared_secret(&identity_private, &signed_private, one_time_private.as_ref(), &sender_identity, &ephemeral)?;
        let ratchet = e2ee::SymmetricRatchet::new(&shared, false)?;
        let legacy_shared_key = index.and_then(|position| {
            let session = &sessions[position];
            if session.shared_key.is_empty() { session.legacy_shared_key.clone() } else { Some(session.shared_key.clone()) }
        });
        let peer_identity = optional_conversation_identity(app, conversation_id).await;
        if let (Some(peer), Some(position)) = (&peer_identity, index) {
            let old = &sessions[position];
            if !old.peer_public_key.is_empty() && old.peer_public_key != peer.public_key {
                message.content = E2EE_DECRYPT_PLACEHOLDER.to_string();
                return Ok(());
            }
        }
        let record = E2eeSessionRecord {
            conversation_id: conversation_id.to_string(),
            peer_device_id: peer_identity.as_ref().map(|peer| peer.device_id.clone()).unwrap_or_default(),
            peer_device_key: if wire.d == own_id { wire.t.clone() } else { wire.d.clone() },
            shared_key: String::new(),
            sender_identity_key: prekeys.identity_public.clone(),
            ephemeral_key: wire.ek.clone(),
            used_one_time_prekey_id: wire.opk,
            peer_public_key: peer_identity.as_ref().map(|peer| peer.public_key.clone()).unwrap_or_default(),
            peer_signed_prekey_public: String::new(),
            peer_identity_public: String::new(), archived:false,
            legacy_shared_key,
            ratchet: Some(ratchet.snapshot()),
            double_ratchet: None,
            sent_keys: Vec::new(),
            dr_role: String::new(),
            established_at: String::new(),
        };
        index = Some(upsert_device_session(&mut sessions, record));
    }
    let position = index.unwrap();
    let ratchet_aad = format!("{}|seq:{}", wire.d, seq);
    let mut decrypted: Option<String> = None;
    let mut advanced: Option<e2ee::RatchetSnapshot> = None;
    if wire.d == own_id {
        if let Some(item) = sessions[position].sent_keys.iter().find(|item| item.seq == seq) {
            if let Ok(key) = decode_key_32(&item.key) {
                if let Ok(Some(text)) = e2ee::decrypt_envelope(&key, conversation_id, &ratchet_aad, &message.content) { decrypted = Some(text); }
            }
        }
    } else if let Some(snapshot) = sessions[position].ratchet.clone() {
        let mut ratchet = e2ee::SymmetricRatchet::from_snapshot(&snapshot)?;
        if let Ok(key) = ratchet.receive_key(seq) {
            if let Ok(Some(text)) = e2ee::decrypt_envelope(&key, conversation_id, &ratchet_aad, &message.content) {
                decrypted = Some(text);
                advanced = Some(ratchet.snapshot());
            }
        }
    }
    if let Some(text) = decrypted {
        if let Some(snapshot) = advanced {
            sessions[position].ratchet = Some(snapshot);
            save_e2ee_sessions(app, &sessions).await?;
        }
        message.content = finalize_decrypted_text(app, text).await;
    } else {
        message.content = E2EE_DECRYPT_PLACEHOLDER.to_string();
    }
    let _ = decrypt_reply_preview(app, conversation_id, message).await;
    Ok(())
}


// Recovery uses only an already recorded authenticated responder epoch and
// retained prekeys. It never writes a reconstructed ratchet, does not consume
// or regenerate any prekey, and does not authorize a new peer identity.
async fn recover_retained_responder_text(app:&tauri::AppHandle,old:&E2eeSessionRecord,wire:&WireEnvelope,conversation_id:&str,aad_device:&str,content:&str)->Option<String>{
    let prekeys=storage::load_json::<DevicePrekeys>(app,"device-prekeys.json").await.ok()??;
    recover_retained_responder_with_prekeys(old,wire,conversation_id,aad_device,content,&prekeys)
}
fn recover_retained_responder_with_prekeys(old:&E2eeSessionRecord,wire:&WireEnvelope,conversation_id:&str,aad_device:&str,content:&str,prekeys:&DevicePrekeys)->Option<String>{
    if old.dr_role!=DR_ROLE_RESPONDER||old.ephemeral_key.is_empty()||old.ephemeral_key!=wire.ek
        ||old.used_one_time_prekey_id!=wire.opk||(!old.peer_identity_public.is_empty()&&old.peer_identity_public!=wire.ik)
        ||wire.s?>e2ee::MAX_SKIP||wire.pn.unwrap_or(0)>e2ee::MAX_SKIP{return None;}
    if old.sender_identity_key.is_empty()||old.sender_identity_key!=prekeys.identity_public{return None;}
    let own=decode_key_32(&prekeys.identity_private).ok()?;
    let signed_public=if wire.spk.is_empty(){&prekeys.signed_public}else{&wire.spk};
    let signed_encoded=if signed_public==&prekeys.signed_public{&prekeys.signed_private}
        else {&prekeys.archived_signed.iter().find(|k|&k.public_key==signed_public)?.private_key};
    let signed=decode_key_32(signed_encoded).ok()?;
    let otp=match wire.opk{Some(id)=>Some(decode_key_32(&prekeys.one_time.iter().chain(prekeys.archived_one_time.iter()).find(|k|k.key_id==id)?.private_key).ok()?),None=>None};
    let sender=decode_key_32(&wire.ik).ok()?;let ephemeral=decode_key_32(&wire.ek).ok()?;
    let shared=e2ee::responder_shared_secret(&own,&signed,otp.as_ref(),&sender,&ephemeral).ok()?;
    let mut ratchet=e2ee::DoubleRatchet::responder(&shared,&signed).ok()?;
    let rpub=decode_key_32(&wire.r).ok()?;
    let key=ratchet.receive(&rpub,wire.pn.unwrap_or(0),wire.s?).ok()?;
    e2ee::decrypt_envelope(&key,conversation_id,aad_device,content).ok()?
}

async fn decrypt_dr_message(app: &tauri::AppHandle, conversation_id: &str, message: &mut MessageDto, wire: &WireEnvelope) -> Result<(), String> {
    let Some(seq) = wire.s else { message.content = E2EE_DECRYPT_PLACEHOLDER.to_string(); return Ok(()); };
    let r_pub = match decode_key_32(&wire.r) {
        Ok(key) => key,
        Err(_) => { message.content = E2EE_DECRYPT_PLACEHOLDER.to_string(); return Ok(()); }
    };
    let prev_count = wire.pn.unwrap_or(0);
    let own_id = device_identity(app).await?.id;
    let is_v2 = !wire.sd.is_empty() && !wire.td.is_empty();
    let local_device_row_id = if is_v2 { current_device_row_id(app, conversation_id).await? } else { String::new() };
    let sender_is_own = if is_v2 { wire.sd == local_device_row_id } else { wire.d == own_id };
    let session_key = if is_v2 {
        if sender_is_own { wire.td.clone() } else { wire.sd.clone() }
    } else if sender_is_own { wire.t.clone() } else { wire.d.clone() };
    let mut sessions = load_e2ee_sessions(app).await?;
    let legacy_owner = if sender_is_own { None } else { Some(session_key.as_str()) };
    // A single remote device can hold two independent ratchets at once: our
    // outgoing initiator session and the responder session created when the
    // peer started its own session first (both devices sent before receiving
    // anything). Both records are kept side by side and every candidate is
    // tried — responder first, then untyped legacy records, then our initiator
    // session (the peer may be replying on the ratchet we started). Keying
    // by device id alone made one of them overwrite the other, which turned
    // every later message from that device into a decrypt placeholder.
    let mut candidates: Vec<usize> = if is_v2 {
        session_indexes_by_device_id(&sessions, conversation_id, &session_key)
    } else {
        find_session_index(&sessions, conversation_id, &session_key, legacy_owner).into_iter().collect()
    };
    candidates.sort_by_key(|position| (sessions[*position].archived,match sessions[*position].dr_role.as_str() {
        DR_ROLE_RESPONDER => 0u8,
        "" => 1,
        _ => 2,
    }));
    let aad_device = format!("{}|seq:{}|r:{}|pn:{}", wire.d, seq, wire.r, prev_count);
    if sender_is_own {
        // Own outgoing envelope: decrypt with the message key stored by the
        // initiator session that produced it. Never create a session here.
        let mut decrypted: Option<String> = None;
        for position in &candidates {
            if let Some(item) = sessions[*position].sent_keys.iter().find(|item| item.seq == seq && item.ratchet_pub == wire.r) {
                if let Ok(key) = decode_key_32(&item.key) {
                    if let Ok(Some(text)) = e2ee::decrypt_envelope(&key, conversation_id, &aad_device, &message.content) {
                        decrypted = Some(text);
                        break;
                    }
                }
            }
        }
        message.content = match decrypted {
            Some(text) => finalize_decrypted_text(app, text).await,
            None => E2EE_DECRYPT_PLACEHOLDER.to_string(),
        };
        let _ = decrypt_reply_preview(app, conversation_id, message).await;
        return Ok(());
    }
    let mut decrypted: Option<String> = None;
    let mut chosen: Option<usize> = None;
    let mut advanced: Option<e2ee::DoubleRatchetSnapshot> = None;
    for position in &candidates {
        let Some(snapshot) = sessions[*position].double_ratchet.clone() else { continue; };
        let Ok(mut ratchet) = e2ee::DoubleRatchet::from_snapshot(&snapshot) else { continue; };
        // Each attempt works on a clone: a failed receive must not poison the
        // stored ratchet state of another candidate.
        let Ok(key) = ratchet.receive(&r_pub, prev_count, seq) else { continue; };
        let Ok(Some(text)) = e2ee::decrypt_envelope(&key, conversation_id, &aad_device, &message.content) else { continue; };
        decrypted = Some(text);
        chosen = Some(*position);
        advanced = Some(ratchet.snapshot());
        break;
    }
    if decrypted.is_none(){
        // Read-only recovery of an exact already authenticated epoch.
        for position in &candidates{
            if let Some(text)=recover_retained_responder_text(app,&sessions[*position],wire,conversation_id,&aad_device,&message.content).await{
                message.content=finalize_decrypted_text(app,text).await;
                let _=decrypt_reply_preview(app,conversation_id,message).await;
                return Ok(());
            }
        }
    }
    if decrypted.is_none() {
        // Nothing decrypted it: the peer started a new session with this
        // envelope. Build the responder ratchet from the X3DH fields and keep
        // it beside (never instead of) our outgoing initiator session. An
        // existing responder ratchet that failed to decrypt is left untouched
        // so a stale or replayed envelope cannot clobber a live session.
        let responder_position = candidates.iter().copied().find(|position| sessions[*position].dr_role == DR_ROLE_RESPONDER && !sessions[*position].archived);
        // A live responder ratchet that failed to decrypt the envelope is
        // left untouched (stale or replayed envelope). The one exception is a
        // NEW X3DH initiation from the same sender (a different ephemeral key):
        // the peer reset its session (e.g. "reset E2EE session") and started
        // over, so the old responder state is dead and must be replaced.
        // Only a NEWER envelope carrying a different ephemeral key is a
        // peer reset. An older envelope with a different ek belongs to an
        // earlier X3DH epoch (it can still decrypt via archived prekeys),
        // and replacing the live responder state with it would break every
        // following message from the peer.
        let new_initiation = responder_position.is_some_and(|position| {
            let old = &sessions[position];
            old.double_ratchet.is_none()
                || ((!old.ephemeral_key.is_empty() && old.ephemeral_key != wire.ek)
                    && message.created_at.as_str() > old.established_at.as_str())
        });
        let responder_blocked = responder_position.is_some_and(|position| sessions[position].double_ratchet.is_some()) && !new_initiation;
        if !responder_blocked {
            let prekeys = ensure_device_prekeys(app).await?;
            let identity_private = decode_key_32(&prekeys.identity_private)?;
            let signed_public_used = if wire.spk.is_empty() { prekeys.signed_public.clone() } else { wire.spk.clone() };
            let signed_private_encoded = if signed_public_used == prekeys.signed_public { prekeys.signed_private.clone() } else { prekeys.archived_signed.iter().find(|key| key.public_key == signed_public_used).map(|key| key.private_key.clone()).ok_or_else(|| "Signed prekey не найден.".to_string())? };
            let signed_private = decode_key_32(&signed_private_encoded)?;
            let one_time_private = match wire.opk {
                Some(id) => Some(decode_key_32(&prekeys.one_time.iter().chain(prekeys.archived_one_time.iter()).find(|otp| otp.key_id == id).ok_or_else(|| "One-time prekey не найден.".to_string())?.private_key)?),
                None => None,
            };
            let sender_identity = decode_key_32(&wire.ik)?;
            let ephemeral = decode_key_32(&wire.ek)?;
            let shared = e2ee::responder_shared_secret(&identity_private, &signed_private, one_time_private.as_ref(), &sender_identity, &ephemeral)?;
            let mut responder = e2ee::DoubleRatchet::responder(&shared, &signed_private)?;
            let old = responder_position.map(|position| sessions[position].clone());
            let legacy_shared_key = old.as_ref().and_then(|session| if !session.shared_key.is_empty() { Some(session.shared_key.clone()) } else { session.legacy_shared_key.clone() });
            // Identity-key change detection for the sender device (roster lookup).
            let sender_public_key = if is_v2 {
                // A new live X3DH epoch must be bound to the current
                // authenticated sender device and identity. An old retained
                // epoch is decoded only via its existing state/read-only
                // reconstruction above, never accepted as a new session.
                let api=api_base()?;let token=read_session_token()?;let device=device_identity(app).await?;
                let roster=fetch_conversation_roster_fresh(&api,&token,&device,conversation_id).await?;
                let sender=roster.into_iter().find(|row|row.device_id==wire.sd&&row.device_key==wire.d&&row.user_id==message.sender_id);
                let Some(sender)=sender else{message.content=E2EE_DECRYPT_PLACEHOLDER.to_string();return Ok(());};
                if sender.identity_key_public!=wire.ik || old.as_ref().is_some_and(|previous|!previous.peer_identity_public.is_empty()&&previous.peer_identity_public!=wire.ik){
                    message.content=E2EE_DECRYPT_PLACEHOLDER.to_string();return Ok(());
                }
                Some(sender.public_key)
            } else {
                roster_peer_public_key(app, conversation_id, &wire.d).await
            };
            if let (Some(public_key), Some(previous)) = (&sender_public_key, &old) {
                if !previous.peer_public_key.is_empty() && previous.peer_public_key != *public_key {
                    message.content = E2EE_DECRYPT_PLACEHOLDER.to_string();
                    return Ok(());
                }
            }
            let record = E2eeSessionRecord {
                conversation_id: conversation_id.to_string(),
                peer_device_id: if is_v2 { session_key.clone() } else { peer_device_id_from_roster(app, conversation_id, &session_key).await },
                peer_device_key: session_key.clone(),
                shared_key: String::new(),
                sender_identity_key: prekeys.identity_public.clone(),
                ephemeral_key: wire.ek.clone(),
                used_one_time_prekey_id: wire.opk,
                peer_public_key: sender_public_key.or_else(|| old.as_ref().map(|session| session.peer_public_key.clone())).unwrap_or_default(),
                peer_signed_prekey_public: String::new(),
                peer_identity_public: wire.ik.clone(), archived:false,
                legacy_shared_key: if old.as_ref().map(|session| session.peer_device_key == session_key).unwrap_or(false) { legacy_shared_key } else { old.as_ref().and_then(|session| session.legacy_shared_key.clone()) },
                ratchet: old.as_ref().and_then(|session| session.ratchet.clone()),
                double_ratchet: None,
                sent_keys: old.as_ref().map(|session| session.sent_keys.clone()).unwrap_or_default(),
                dr_role: DR_ROLE_RESPONDER.to_string(),
                established_at: message.created_at.clone(),
            };
            if let Some(old)=responder_position { if new_initiation {sessions[old].archived=true;} }
            let position = upsert_device_session(&mut sessions, record);
            if let Ok(key) = responder.receive(&r_pub, prev_count, seq) {
                if let Ok(Some(text)) = e2ee::decrypt_envelope(&key, conversation_id, &aad_device, &message.content) {
                    decrypted = Some(text);
                    chosen = Some(position);
                    advanced = Some(responder.snapshot());
                }
            }
        }
    }
    if let (Some(text), Some(position)) = (decrypted, chosen) {
        if let Some(snapshot) = advanced {
            sessions[position].double_ratchet = Some(snapshot);
        }
        // Persist only after a successful decrypt: a responder record created
        // for an envelope that still failed must not stick around.
        save_e2ee_sessions(app, &sessions).await?;
        message.content = finalize_decrypted_text(app, text).await;
    } else {
        message.content = E2EE_DECRYPT_PLACEHOLDER.to_string();
    }
    let _ = decrypt_reply_preview(app, conversation_id, message).await;
    Ok(())
}

async fn decrypt_reply_preview(app: &tauri::AppHandle, conversation_id: &str, message: &mut MessageDto) -> Result<(), String> {
    let Some(reply) = message.reply_to_content.clone() else { return Ok(()); };
    // Multi-device (OCMDE1:) replies are a copy of an already consumed ciphertext;
    // their key was spent, so use the decrypted local history cache.
    if (reply.starts_with(e2ee::MULTI_ENVELOPE_PREFIX) || reply.starts_with(e2ee::MULTI_ENVELOPE_V2_PREFIX)) {
        if let Some(text) = cached_reply_text(app, message.reply_to_message_id.as_deref()).await {
            message.reply_to_content = Some(if text.starts_with("OCP2P-CTRL1:") { "[Community control unavailable]".into() } else { text });
            return Ok(());
        }
        message.reply_to_content = Some(E2EE_REPLY_PLACEHOLDER.to_string());
        return Ok(());
    }
    if !reply.starts_with(e2ee::ENVELOPE_PREFIX) { return Ok(()); }
    let parsed = reply[e2ee::ENVELOPE_PREFIX.len()..].parse::<serde_json::Value>();
    let Ok(value) = parsed else {
        message.reply_to_content = Some(E2EE_REPLY_PLACEHOLDER.to_string());
        return Ok(());
    };
    let Ok(wire) = serde_json::from_value::<WireEnvelope>(value) else {
        message.reply_to_content = Some(E2EE_REPLY_PLACEHOLDER.to_string());
        return Ok(());
    };
    let sessions = load_e2ee_sessions(app).await?;
    if let Some(session) = sessions.iter().find(|session| session.conversation_id == conversation_id) {
        let key_string = if !session.shared_key.is_empty() { session.shared_key.clone() } else { session.legacy_shared_key.clone().unwrap_or_default() };
        if let Ok(key) = decode_key_32(&key_string) {
            if let Ok(Some(text)) = e2ee::decrypt_envelope(&key, conversation_id, &wire.d, &reply) {
                message.reply_to_content = Some(if text.starts_with("OCP2P-CTRL1:") { "[Community control unavailable]".into() } else { text });
                return Ok(());
            }
        }
    }
    // Double Ratchet reply previews are a copy of an already consumed ciphertext;
    // the plaintext is available in the encrypted local history cache.
    if let Some(text) = cached_reply_text(app, message.reply_to_message_id.as_deref()).await {
        message.reply_to_content = Some(if text.starts_with("OCP2P-CTRL1:") { "[Community control unavailable]".into() } else { text });
        return Ok(());
    }
    message.reply_to_content = Some(E2EE_REPLY_PLACEHOLDER.to_string());
    Ok(())
}

/// Plaintext of an earlier message from the encrypted local history cache.
async fn cached_reply_text(app: &tauri::AppHandle, reply_id: Option<&str>) -> Option<String> {
    let reply_id = reply_id?;
    if let Some(text) = cached_plaintext_by_id(app, reply_id).await {
        return Some(forward_reply_text(text));
    }
    let cache = history_cache_get(app).await.ok()??;
    let original = cache.messages.iter().find(|item| item.id == reply_id)?;
    if original.content.is_empty() || original.content.starts_with(e2ee::ENVELOPE_PREFIX) || (original.content.starts_with(e2ee::MULTI_ENVELOPE_PREFIX) || original.content.starts_with(e2ee::MULTI_ENVELOPE_V2_PREFIX)) {
        return None;
    }
    Some(original.content.clone())
}

#[tauri::command]
async fn messages_direct(app: tauri::AppHandle, user_id: Option<String>) -> Result<DirectConversationDto, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let mut request = http_client()
        .get(format!("{api_base}/messages/direct"))
        .bearer_auth(&token);
    if let Some(user_id) = user_id.as_deref() { request = request.query(&[("user_id", user_id)]); }
    let response = request
        .send().await
        .map_err(|_| "Не удалось подключиться к серверу сообщений.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if !response.status().is_success() {
        return Err(api_error(response.status()));
    }
    let mut conversation: DirectConversationDto = response.json().await
        .map_err(|_| "Сервер вернул некорректные данные переписки.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    let conversation_id = conversation.conversation_id.clone();
    for message in &mut conversation.messages {
        decrypt_message_content_for_session(&app,&conversation_id,message,&token,&api_base).await?;
    }
    ensure_session_current(&token,&api_base)?;
    Ok(conversation)
}

#[tauri::command]
async fn messages_conversation(app: tauri::AppHandle, conversation_id: String) -> Result<DirectConversationDto, String> {
    let conversation_id = conversation_id.trim();
    if conversation_id.is_empty() || conversation_id.len() > 64 { return Err("Некорректный ID переписки.".to_string()); }
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client()
        .get(format!("{api_base}/messages/conversations/{conversation_id}"))
        .bearer_auth(&token)
        .send().await
        .map_err(|_| "Не удалось загрузить выбранную переписку.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let mut conversation: DirectConversationDto = response.json().await
        .map_err(|_| "Сервер вернул некорректные данные переписки.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    let id = conversation.conversation_id.clone();
    for message in &mut conversation.messages { decrypt_message_content_for_session(&app,&id,message,&token,&api_base).await?; }
    ensure_session_current(&token,&api_base)?;
    Ok(conversation)
}

/// Inbox list: every direct conversation with its peer and the latest
/// message. Only the preview message of each conversation is decrypted here
/// (with that conversation's own E2EE session), so the sidebar never shows
/// raw envelopes.
#[tauri::command]
async fn conversations_list(app: tauri::AppHandle) -> Result<Vec<ConversationSummaryDto>, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client()
        .get(format!("{api_base}/messages/conversations"))
        .bearer_auth(&token)
        .send().await
        .map_err(|_| "Не удалось подключиться к серверу сообщений.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if !response.status().is_success() {
        return Err(api_error(response.status()));
    }
    let mut items: Vec<ConversationSummaryDto> = response.json().await
        .map_err(|_| "Сервер вернул некорректный список переписок.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    for item in &mut items {
        ensure_session_current(&token,&api_base)?;
        if item.cleared_at.is_some() {
            let prefs = ConversationPreferencesDto { pinned: item.pinned.unwrap_or(false), cleared_at: item.cleared_at.clone(), pinned_message_ids: item.pinned_message_ids.clone().unwrap_or_default(), hidden_at: item.hidden_at.clone() };
            purge_cleared_history(&app,&item.conversation_id,&prefs,&token,&api_base).await?;
        }
        if let Some(message) = item.last_message.as_mut() {
            decrypt_message_content_for_session(&app,&item.conversation_id,message,&token,&api_base).await?;
        }
    }
    ensure_session_current(&token,&api_base)?;
    Ok(items)
}

#[tauri::command]
async fn messages_history(app: tauri::AppHandle, before: Option<String>, conversation_id: Option<String>) -> Result<Vec<MessageDto>, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let mut request = http_client()
        .get(format!("{api_base}/messages"))
        .bearer_auth(&token)
        .query(&[("limit", "50")]);
    if let Some(before) = before { request = request.query(&[("before", before)]); }
    if let Some(conversation_id) = conversation_id.as_deref() {
        request = request.query(&[("conversation_id", conversation_id)]);
    }
    let response = request.send().await
        .map_err(|_| "Не удалось обновить историю сообщений.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if !response.status().is_success() {
        return Err(api_error(response.status()));
    }
    let mut messages: Vec<MessageDto> = response.json().await
        .map_err(|_| "Сервер вернул некорректную историю сообщений.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if let Some(conversation_id) = conversation_id {
        for message in &mut messages {
            decrypt_message_content_for_session(&app,&conversation_id,message,&token,&api_base).await?;
        }
        ensure_session_current(&token,&api_base)?;
    } else {
        // Without a conversation id the ciphertext cannot be opened (AAD is
        // bound to it). Never hand raw envelopes to the UI: show the
        // localized placeholder instead of a wall of base64.
        for message in &mut messages { sanitize_message_for_ui(message); }
    }
    ensure_session_current(&token,&api_base)?;
    Ok(messages)
}

#[derive(Serialize)]
struct SendMessageBody<'a> {
    conversation_id: &'a str,
    content: &'a str,
    reply_to_message_id: Option<&'a str>,
    client_id: Option<&'a str>,
}

#[derive(Serialize)]
struct EditMessageBody<'a> { content: &'a str }

#[tauri::command]
async fn messages_edit(app: tauri::AppHandle, message_id: String, content: String, conversation_id: Option<String>) -> Result<MessageDto, String> {
    if contains_forward_marker(&content)||content.contains(protected_lifecycle::PREFIX){return Err("Reserved protected or forwarded message marker.".into());}
    let api_base = api_base()?;
    let content = content.trim();
    if content.is_empty() || content.chars().count() > 10_000 { return Err("Сообщение должно содержать от 1 до 10 000 символов.".into()); }
    let token = read_session_token()?;
    // Editing encrypts a fresh per-device envelope. It must use the
    // conversation that owns this message; without this, the legacy fallback
    // below selected the most recently updated direct chat and produced a
    // ciphertext bound to the wrong AAD/session, which other devices could not
    // open.
    let conversation_endpoint = conversation_id.as_deref().filter(|id| !id.is_empty())
        .map(|id| format!("{api_base}/messages/conversations/{id}"))
        .unwrap_or_else(|| format!("{api_base}/messages/direct"));
    let conversation_response = http_client().get(conversation_endpoint)
        .bearer_auth(&token).send().await
        .map_err(|_| "Не удалось определить переписку для E2EE-редактирования.".to_string())?;
    if !conversation_response.status().is_success() { return Err(api_error(conversation_response.status())); }
    let conversation: DirectConversationDto = conversation_response.json().await
        .map_err(|_| "Сервер вернул некорректные данные переписки.".to_string())?;
    let target=if let Some(message)=conversation.messages.iter().find(|m|m.id==message_id){message.clone()}else{
        let response=http_client().get(format!("{api_base}/messages/conversations/{}/messages/{message_id}",conversation.conversation_id)).bearer_auth(&token).send().await.map_err(|_|"Unable to verify message for edit.")?;
        if !response.status().is_success(){return Err(api_error(response.status()));}
        response.json::<MessageDto>().await.map_err(|_|"Invalid edit target.")?
    };
    ensure_session_current(&token,&api_base)?;
    if target.message_lifecycle.is_some(){return Err("Protected messages cannot be edited.".into());}
    let identity = device_identity(&app).await?;
    let encrypted = encrypt_outgoing_text(&app, &conversation.conversation_id, &api_base, &token, &identity, content).await?;
    ensure_session_current(&token,&api_base)?;
    let response = http_client().put(format!("{api_base}/messages/{message_id}"))
        .bearer_auth(&token).header("x-opencord-fanout", "self").json(&EditMessageBody { content: &encrypted }).send().await
        .map_err(|_| "Не удалось изменить сообщение. Проверьте соединение.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let mut message: MessageDto = response.json().await.map_err(|_| "Сервер вернул некорректный ответ после редактирования.".to_string())?;
    decrypt_message_content_for_session(&app,&conversation.conversation_id,&mut message,&token,&api_base).await?;
    ensure_session_current(&token,&api_base)?;
    Ok(message)
}

#[tauri::command]
async fn messages_delete(app:tauri::AppHandle,message_id: String) -> Result<MessageDto, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().delete(format!("{api_base}/messages/{message_id}"))
        .bearer_auth(&token).header("x-opencord-fanout", "self").send().await
        .map_err(|_| "Не удалось удалить сообщение. Проверьте соединение.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let mut message:MessageDto=response.json().await.map_err(|_|"Invalid delete response.")?;
    ensure_session_current(&token,&api_base)?;
    if message.message_lifecycle.is_some(){if let Ok(Some(scope))=current_cache_account(&app).await{if scope.matches_session(&token,&api_base){let _=protected_ipc::purge_message_read(&app,&scope,&message_id).await;}}}
    sanitize_message_for_ui(&mut message);Ok(message)
}

#[tauri::command]
async fn p2p_control_send(app: tauri::AppHandle, account_id: String, control: p2p::P2PControl) -> Result<MessageDto, String> {
    let origin = api_base()?;
    let token = read_session_token()?;
    let scope = require_cache_account(&app, Some(&account_id)).await?;
    ensure_session_current(&token,&origin)?;
    let payload = format!("{P2P_CONTROL_PREFIX}{}", serde_json::to_string(&control).map_err(|_| "Invalid community control.")?);
    let parsed = p2p::parse_control(&payload).ok_or("Invalid community control.")?;
    if parsed.sender_id != scope.user_id || parsed.target_id == scope.user_id ||
        parsed.expires_at <= chrono::Utc::now().timestamp_millis() {
        return Err("Invalid or expired community control.".into());
    }
    // Resolve the direct conversation from the actual selected recipient,
    // never from stale frontend chat state or a caller-supplied conversation ID.
    let response = http_client().get(format!("{origin}/messages/direct"))
        .query(&[("user_id", parsed.target_id.as_str())]).bearer_auth(&token)
        .send().await.map_err(|_| "Could not open the invitation recipient's chat.")?;
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let direct: DirectConversationDto = response.json().await.map_err(|_| "Invalid direct chat response.")?;
    if direct.peer.id != parsed.target_id { return Err("Invitation recipient changed.".into()); }
    let identity = device_identity(&app).await?;
    let encrypted = encrypt_outgoing_text(&app, &direct.conversation_id, &origin, &token, &identity, &payload).await?;
    ensure_session_current(&token,&origin)?;
    if !has_e2ee_prefix(&encrypted) { return Err("Community controls require encrypted direct messages.".into()); }
    let client_id = uuid::Uuid::new_v4().to_string();
    let response = http_client().post(format!("{origin}/messages"))
        .bearer_auth(&token).header("x-opencord-fanout", "self")
        .json(&SendMessageBody { conversation_id: &direct.conversation_id, content: &encrypted, reply_to_message_id: None, client_id: Some(&client_id) })
        .send().await.map_err(|_| "Could not send community control.")?;
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let mut message: MessageDto = response.json().await.map_err(|_| "Invalid community control response.")?;
    decrypt_message_content_for_session(&app,&direct.conversation_id,&mut message,&token,&origin).await?;
    ensure_session_current(&token,&origin)?;
    Ok(message)
}
#[tauri::command]
async fn messages_send(app: tauri::AppHandle, conversation_id: String, content: String, reply_to_message_id: Option<String>, client_id: Option<String>, owner_id: Option<String>) -> Result<MessageDto, String> {
    if contains_forward_marker(&content)||content.contains(protected_lifecycle::PREFIX){return Err("Reserved protected or forwarded message marker.".into());}
    messages_send_inner(app,conversation_id,content,reply_to_message_id,client_id,owner_id,None,false).await
}
#[tauri::command]
async fn messages_forward(app:tauri::AppHandle,conversation_id:String,content:String,source_sender_display_name:Option<String>,client_id:String,owner_id:String,source_conversation_id:Option<String>,source_message_id:Option<String>)->Result<MessageDto,String>{
    let token=read_session_token()?;let origin=api_base()?;let scope=require_cache_account(&app,Some(&owner_id)).await?;ensure_session_current(&token,&origin)?;
    uuid::Uuid::parse_str(&conversation_id).map_err(|_|"Invalid destination.")?;
    uuid::Uuid::parse_str(&client_id).map_err(|_|"Invalid forwarding ID.")?;
    match (source_conversation_id,source_message_id){
        (Some(source),Some(id))=>{
            if source==conversation_id{return Err("Choose another chat.".into());}
            uuid::Uuid::parse_str(&source).map_err(|_|"Invalid source.")?;uuid::Uuid::parse_str(&id).map_err(|_|"Invalid source message.")?;
            let response=http_client().get(format!("{origin}/messages/conversations/{source}/messages/{id}")).bearer_auth(&token).send().await.map_err(|_|"Could not verify source message.")?;
            ensure_session_current(&token,&origin)?;if !response.status().is_success(){return Err(api_error(response.status()));}
            let raw:serde_json::Value=response.json().await.map_err(|_|"Invalid source message.")?;
            if ["messageLifecycle","message_lifecycle","viewOnce","oneTime","expiresAt"].iter().any(|key|raw.get(key).is_some_and(|v|!v.is_null()&&v!=false)){return Err("Protected messages cannot be forwarded.".into());}
            let mut message:MessageDto=serde_json::from_value(raw).map_err(|_|"Invalid source message.")?;
            if message.id!=id||message.deleted_at.is_some(){return Err("Source message unavailable.".into());}
            decrypt_message_content_for_session(&app,&source,&mut message,&token,&origin).await?;
            if message.content!=content||message.community_control.is_some()||!forwardable_text(&message.content){return Err("Source message changed or unavailable.".into());}
            let response=http_client().get(format!("{origin}/attachments")).query(&[("message_id",&id)]).bearer_auth(&token).send().await.map_err(|_|"Could not verify source attachments.")?;
            ensure_session_current(&token,&origin)?;if !response.status().is_success(){return Err(api_error(response.status()));}
            let attachments:Vec<AttachmentDto>=response.json().await.map_err(|_|"Invalid source attachments.")?;
            if !attachments.is_empty()||history_clear_cutoff(&app,&source).await.is_some_and(|boundary|!message_after_boundary(&message.created_at,&boundary)){return Err("Source message unavailable.".into());}
        },
        (None,None)=>{}, // Community source checked by authenticated signed-room UI.
        _=>return Err("Invalid source message.".into()),
    }
    let wire=encode_forwarded(&content,source_sender_display_name)?;
    ensure_session_current(&token,&origin)?;
    if scope.user_id!=owner_id{return Err("Current account changed.".into());}
    messages_send_inner(app,conversation_id,wire,None,Some(client_id),Some(owner_id),Some((token,origin)),true).await
}
async fn messages_send_inner(app: tauri::AppHandle, conversation_id: String, content: String, reply_to_message_id: Option<String>, client_id: Option<String>, owner_id: Option<String>, expected:Option<(String,String)>, require_encrypted:bool) -> Result<MessageDto, String> {
    let api_base = api_base()?;
    let content = content.trim();
    if content.is_empty() || content.chars().count() > 10_000 {
        return Err("Сообщение должно содержать от 1 до 10 000 символов.".to_string());
    }
    let token = read_session_token()?;
    if expected.as_ref().is_some_and(|(t,o)|t!=&token||o!=&api_base){return Err("Current account changed.".into());}
    if let Some(owner)=owner_id.as_deref() { require_cache_account(&app, Some(owner)).await?; }
    ensure_session_current(&token,&api_base)?;
    if let Some(reply_id)=reply_to_message_id.as_deref(){
        uuid::Uuid::parse_str(reply_id).map_err(|_|"Invalid reply target.")?;uuid::Uuid::parse_str(&conversation_id).map_err(|_|"Invalid conversation.")?;
        let cached=history_cache_get(&app).await?.filter(|h|h.conversation_id==conversation_id).and_then(|h|h.messages.into_iter().find(|m|m.id==reply_id));
        let target=if let Some(message)=cached{message}else{
            let response=http_client().get(format!("{api_base}/messages/conversations/{conversation_id}/messages/{reply_id}")).bearer_auth(&token).send().await.map_err(|_|"Unable to verify reply target.")?;
            if !response.status().is_success(){return Err(api_error(response.status()));}
            response.json::<MessageDto>().await.map_err(|_|"Invalid reply target.")?
        };
        ensure_session_current(&token,&api_base)?;
        if target.message_lifecycle.is_some(){return Err("Protected messages cannot be replied to.".into());}
    }
    let identity = device_identity(&app).await?;
    let encrypted = encrypt_outgoing_text(&app, &conversation_id, &api_base, &token, &identity, content).await?;
    ensure_session_current(&token,&api_base)?;
    if require_encrypted&&!has_e2ee_prefix(&encrypted){return Err("Forwarding requires encrypted direct messages.".into());}
    // Persist outgoing ratchet keys before a confirmed or ambiguous send can leave this process.
    {
        let _guard=E2EE_SESSION_SERIAL.get_or_init(||tokio::sync::Mutex::new(())).lock().await;
        ensure_session_current(&token,&api_base)?;
        flush_e2ee_sessions(&app).await?;
        ensure_session_current(&token,&api_base)?;
    }
    let response = http_client()
        .post(format!("{api_base}/messages"))
        .bearer_auth(&token)
        .header("x-opencord-fanout", "self")
        .json(&SendMessageBody { conversation_id: &conversation_id, content: &encrypted, reply_to_message_id: reply_to_message_id.as_deref(), client_id: client_id.as_deref() })
        .send().await
        .map_err(|_| "Не удалось отправить сообщение. Проверьте соединение.".to_string())?;
    if !response.status().is_success() {
        return Err(api_error(response.status()));
    }
    let mut message: MessageDto = response.json().await
        .map_err(|_| "Сервер вернул некорректный ответ при отправке.".to_string())?;
    decrypt_message_content_for_session(&app,&conversation_id,&mut message,&token,&api_base).await?;
    ensure_session_current(&token,&api_base)?;
    if require_encrypted {let expected=decode_forwarded(content).ok_or("Invalid forwarded text.")?;if message.sender_id!=owner_id.as_deref().unwrap_or("")||message.content!=expected.text||message.forwarded.as_ref().map(|m|&m.sender_display_name)!=Some(&expected.sender_display_name){return Err("Forward delivery was not confirmed.".into());}}
    Ok(message)
}





#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentDto {
    id: String,
    message_id: String,
    original_filename: String,
    mime_type: String,
    size_bytes: i64,
    created_at: String,
}

#[derive(Deserialize)]
struct AttachmentUploadResponse {
    message: MessageDto,
    attachment: AttachmentDto,
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReactionDto {
    user_id: String,
    emoji: String,
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReceiptDto {
    recipient_id: String,
    delivered_at: Option<String>,
    read_at: Option<String>,
}

#[derive(Serialize)]
struct ReactionBody<'a> { emoji: &'a str }

async fn message_action_request<T: serde::de::DeserializeOwned>(
    method: reqwest::Method,
    path: String,
    body: Option<serde_json::Value>,
) -> Result<T, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let client = http_client();
    let mut request = client.request(method, format!("{api_base}{path}")).bearer_auth(token);
    if let Some(body) = body { request = request.json(&body); }
    let response = request.send().await.map_err(|_| "Не удалось связаться с сервером сообщений.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    response.json().await.map_err(|_| "Сервер вернул некорректный ответ.".to_string())
}

#[tauri::command]
async fn messages_reactions(message_id: String) -> Result<Vec<ReactionDto>, String> {
    message_action_request(reqwest::Method::GET, format!("/messages/{message_id}/reactions"), None).await
}

#[tauri::command]
async fn messages_reaction_add(message_id: String, emoji: String) -> Result<ReactionDto, String> {
    message_action_request(reqwest::Method::POST, format!("/messages/{message_id}/reactions"), Some(serde_json::json!({"emoji": emoji}))).await
}

#[tauri::command]
async fn messages_reaction_remove(message_id: String, emoji: String) -> Result<(), String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().delete(format!("{api_base}/messages/{message_id}/reactions"))
        .bearer_auth(token).json(&ReactionBody { emoji: &emoji }).send().await
        .map_err(|_| "Не удалось удалить реакцию. Проверьте соединение.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(())
}

#[tauri::command]
async fn messages_receipts(message_id: String) -> Result<Vec<ReceiptDto>, String> {
    message_action_request(reqwest::Method::GET, format!("/messages/{message_id}/receipts"), None).await
}

#[tauri::command]
async fn messages_mark_delivered(message_id: String) -> Result<ReceiptDto, String> {
    message_action_request(reqwest::Method::POST, format!("/messages/{message_id}/delivered"), None).await
}

#[tauri::command]
async fn messages_mark_read(message_id: String) -> Result<ReceiptDto, String> {
    message_action_request(reqwest::Method::POST, format!("/messages/{message_id}/read"), None).await
}

async fn message_action_no_content(path: &str, body: serde_json::Value) -> Result<(), String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().post(format!("{api_base}{path}"))
        .bearer_auth(token).json(&body).send().await
        .map_err(|_| "Не удалось связаться с сервером сообщений.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(())
}

#[tauri::command]
async fn messages_mark_delivered_batch(message_ids: Vec<String>) -> Result<(), String> {
    if message_ids.is_empty() { return Ok(()); }
    if message_ids.len() > 100 { return Err("Слишком много сообщений в одном пакете отметок.".to_string()); }
    message_action_no_content("/messages/delivered", serde_json::json!({ "message_ids": message_ids })).await
}

#[tauri::command]
async fn messages_mark_read_batch(message_ids: Vec<String>) -> Result<(), String> {
    if message_ids.is_empty() { return Ok(()); }
    if message_ids.len() > 100 { return Err("Слишком много сообщений в одном пакете отметок.".to_string()); }
    message_action_no_content("/messages/read", serde_json::json!({ "message_ids": message_ids })).await
}

const ATTACH_MARKER_PREFIX: &str = "OCATT1:";
/// Shown when an encrypted attachment arrives before the E2EE message that
/// carries its key (the OCATT1 marker is delivered as a message edit).
const ATTACHMENT_KEY_MISSING_ERROR: &str = "Ключ для этого вложения ещё не получен на этом устройстве. Дождитесь синхронизации сообщения и откройте чат заново.";
const ATTACH_FILE_MAGIC: &[u8; 4] = b"OCF1";
const ATTACH_FILE_AAD: &[u8] = b"opencord-file-v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct E2eeAttachmentKey { attachment_id: String, key: String, #[serde(default)] filename: String, #[serde(default)] mime_type: String }
// extra metadata fields are filled by the E2EE marker below

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentMarker { text: String, key: String, attachment_id: String, #[serde(default)] filename: String, #[serde(default)] mime_type: String, #[serde(default)] forwarded:Option<ForwardedMetadata> }

async fn load_attachment_keys(app: &tauri::AppHandle) -> Result<Vec<E2eeAttachmentKey>, String> {
    Ok(storage::load_json::<Vec<E2eeAttachmentKey>>(app, "e2ee-attachment-keys.json").await?.unwrap_or_default())
}

async fn lookup_attachment_key(app: &tauri::AppHandle, attachment_id: &str) -> Result<Option<[u8; 32]>, String> {
    let keys = load_attachment_keys(app).await?;
    match keys.iter().find(|item| item.attachment_id == attachment_id) {
        Some(item) => Ok(Some(decode_key_32(&item.key)?)),
        None => Ok(None),
    }
}

async fn store_attachment_key(app: &tauri::AppHandle, attachment_id: &str, key: &[u8; 32], filename: &str, mime_type: &str) -> Result<(), String> {
    use base64::Engine;
    let mut keys = load_attachment_keys(app).await?;
    keys.retain(|item| item.attachment_id != attachment_id);
    keys.push(E2eeAttachmentKey { attachment_id: attachment_id.to_string(), key: base64::engine::general_purpose::STANDARD.encode(key), filename: filename.to_string(), mime_type: mime_type.to_string() });
    storage::save_json(app, "e2ee-attachment-keys.json", &keys).await
}

fn encrypt_attachment_bytes(bytes: &[u8]) -> Result<(Vec<u8>, [u8; 32]), String> {
    let mut key = [0u8; 32];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut key).map_err(|_| "Не удалось создать ключ вложения.".to_string())?;
    let mut nonce = [0u8; 12];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut nonce).map_err(|_| "Не удалось создать nonce вложения.".to_string())?;
    let ciphertext = e2ee::encrypt_message(&key, &nonce, ATTACH_FILE_AAD, bytes)?;
    let mut out = Vec::with_capacity(ATTACH_FILE_MAGIC.len() + nonce.len() + ciphertext.len());
    out.extend_from_slice(ATTACH_FILE_MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ciphertext);
    Ok((out, key))
}

fn decrypt_attachment_bytes(key: &[u8; 32], bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < ATTACH_FILE_MAGIC.len() + 12 + 16 || &bytes[..4] != ATTACH_FILE_MAGIC { return Err("Некорректный зашифрованный файл.".to_string()); }
    let mut nonce = [0u8; 12];
    nonce.copy_from_slice(&bytes[4..16]);
    e2ee::decrypt_message(key, &nonce, ATTACH_FILE_AAD, &bytes[16..]).map_err(|_| "Не удалось расшифровать вложение: проверьте целостность файла.".to_string())
}

async fn finalize_decrypted_text(app: &tauri::AppHandle, text: String) -> String {
    let Some(json) = text.strip_prefix(ATTACH_MARKER_PREFIX) else { return text; };
    let Ok(marker) = serde_json::from_str::<AttachmentMarker>(json) else { return E2EE_DECRYPT_PLACEHOLDER.to_string(); };
    let Ok(key) = decode_key_32(&marker.key) else { return E2EE_DECRYPT_PLACEHOLDER.to_string(); };
    if store_attachment_key(app, &marker.attachment_id, &key, &marker.filename, &marker.mime_type).await.is_err() { return E2EE_DECRYPT_PLACEHOLDER.to_string(); }
    if let Some(metadata)=marker.forwarded {if marker.text==format!("📎 {}",marker.filename)&&valid_attachment_caption(&marker.text){return encode_forwarded_display(&marker.text,metadata.sender_display_name).unwrap_or_else(|_|E2EE_DECRYPT_PLACEHOLDER.to_owned());}return E2EE_DECRYPT_PLACEHOLDER.to_owned();}
    marker.text
}

async fn finalize_encrypted_attachment(app: &tauri::AppHandle, conversation_id: &str, filename: &str, mime_type: &str, attachment_id: &str, key: &[u8; 32], uploaded: AttachmentUploadResult) -> Result<AttachmentUploadResult, String> {
    use base64::Engine;
    let marker = format!("{}{}", ATTACH_MARKER_PREFIX, serde_json::json!({
        "text": format!("📎 {filename}"),
        "key": base64::engine::general_purpose::STANDARD.encode(key),
        "attachmentId": attachment_id,
        "filename": filename,
        "mimeType": mime_type,
    }));
    let api_base = api_base()?;
    let token = read_session_token()?;
    let identity = device_identity(app).await?;
    let encrypted = encrypt_outgoing_text(app, conversation_id, &api_base, &token, &identity, &marker).await?;
    flush_e2ee_sessions(app).await?;
    let response = http_client().put(format!("{api_base}/messages/{}", uploaded.message.id))
        .bearer_auth(&token).header("x-opencord-fanout", "self")
        .json(&EditMessageBody { content: &encrypted }).send().await
        .map_err(|_| "Не удалось сохранить E2EE-метаданные вложения.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    let mut message: MessageDto = response.json().await.map_err(|_| "Сервер вернул некорректный ответ после E2EE-вложения.".to_string())?;
    decrypt_message_content(app, conversation_id, &mut message).await?;
    flush_e2ee_sessions(app).await?;
    Ok(AttachmentUploadResult { message, attachment: uploaded.attachment })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentGalleryWireItem { attachment: AttachmentDto, message: MessageDto }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentGalleryWirePage { items: Vec<AttachmentGalleryWireItem>, next_cursor: Option<String> }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentGalleryItem { attachment: AttachmentDto, sender_id: String, message_created_at: String, available: bool }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentGalleryPage { items: Vec<AttachmentGalleryItem>, next_cursor: Option<String> }

fn gallery_attachment_requires_key(attachment: &AttachmentDto, message: &MessageDto) -> bool {
    has_e2ee_prefix(&message.content) || message.content.starts_with(ATTACH_MARKER_PREFIX) || attachment.original_filename == "encrypted-file"
}

/// Conversation-wide gallery, not an extrapolation from the currently loaded history.
/// The server enforces membership/clear/deletion, and this command exports metadata
/// only. E2EE keys/ciphertext never cross the WebView boundary. Missing keys remain
/// unavailable; do not reset ratchets or try to bypass the existing E2EE workflow.
#[tauri::command]
async fn conversation_attachments_list(app: tauri::AppHandle, conversation_id: String, cursor: Option<String>, account_id: Option<String>) -> Result<AttachmentGalleryPage, String> {
    let id=uuid::Uuid::parse_str(&conversation_id).map_err(|_|"Invalid conversation ID".to_string())?;
    if cursor.as_ref().is_some_and(|value|value.is_empty() || value.len()>512) { return Err("Invalid attachment cursor".into()); }
    let origin=api_base()?; let token=read_session_token()?;
    require_cache_account(&app,account_id.as_deref()).await?;
    ensure_session_current(&token,&origin)?;
    let mut request=http_client().get(format!("{origin}/messages/conversations/{id}/attachments")).bearer_auth(&token).query(&[("limit","30")]);
    if let Some(value)=cursor.as_deref(){request=request.query(&[("cursor",value)]);}
    let response=request.send().await.map_err(|_|"Could not load conversation attachments.".to_string())?;
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success(){return Err(api_error(response.status()));}
    let mut page: AttachmentGalleryWirePage=response.json().await.map_err(|_|"Invalid attachment gallery response.".to_string())?;
    ensure_session_current(&token,&origin)?;
    if page.items.len()>50{return Err("Invalid attachment gallery page size".into());}
    let boundary=history_clear_cutoff(&app,&conversation_id).await;
    ensure_session_current(&token,&origin)?;
    page.items.retain(|item| item.attachment.message_id==item.message.id && item.message.deleted_at.is_none() && boundary.as_ref().is_none_or(|cutoff|message_after_boundary(&item.message.created_at,cutoff)));
    let initial_keys=load_attachment_keys(&app).await?;
    ensure_session_current(&token,&origin)?;
    let requires_key:Vec<bool>=page.items.iter().map(|item|gallery_attachment_requires_key(&item.attachment,&item.message)).collect();
    // Recover only missing encrypted metadata, in chronological order within this
    // page. Repeated message IDs are decrypted once; older, unavailable ratchet
    // keys are never resurrected through trust resets.
    let mut order:Vec<usize>=(0..page.items.len()).collect();
    order.sort_by(|&a,&b|page.items[a].message.created_at.cmp(&page.items[b].message.created_at).then_with(||page.items[a].message.id.cmp(&page.items[b].message.id)));
    let mut handled=std::collections::HashSet::new();
    for index in order {
        ensure_session_current(&token,&origin)?;
        let item=&mut page.items[index];
        if requires_key[index] && has_e2ee_prefix(&item.message.content) && !initial_keys.iter().any(|key|key.attachment_id==item.attachment.id) && handled.insert(item.message.id.clone()) {
            decrypt_message_content_for_session(&app,&conversation_id,&mut item.message,&token,&origin).await?;
        }
    }
    ensure_session_current(&token,&origin)?;
    let keys=load_attachment_keys(&app).await?;
    ensure_session_current(&token,&origin)?;
    let items=page.items.into_iter().zip(requires_key).map(|(item,protected)| {
        let mut attachment=item.attachment;
        let meta=keys.iter().find(|key|key.attachment_id==attachment.id);
        let available=!protected || meta.is_some();
        if let Some(meta)=meta {
            if !meta.filename.is_empty(){attachment.original_filename=meta.filename.clone();}
            if !meta.mime_type.is_empty(){attachment.mime_type=meta.mime_type.clone();}
        } else if !available {
            attachment.original_filename=String::new();
            attachment.mime_type="application/octet-stream".into();
        }
        AttachmentGalleryItem{attachment,sender_id:item.message.sender_id,message_created_at:item.message.created_at,available}
    }).collect();
    Ok(AttachmentGalleryPage{items,next_cursor:page.next_cursor})
}

/// A specific authorized visible message for pinned preview. The server route
/// names both conversation and message, preventing cross-conversation lookup.
#[tauri::command]
async fn message_get(app: tauri::AppHandle, conversation_id: String, message_id: String, account_id: Option<String>) -> Result<MessageDto,String> {
    let cid=uuid::Uuid::parse_str(&conversation_id).map_err(|_|"Invalid conversation ID".to_string())?;
    let mid=uuid::Uuid::parse_str(&message_id).map_err(|_|"Invalid message ID".to_string())?;
    let origin=api_base()?; let token=read_session_token()?;
    require_cache_account(&app,account_id.as_deref()).await?;
    ensure_session_current(&token,&origin)?;
    let response=http_client().get(format!("{origin}/messages/conversations/{cid}/messages/{mid}")).bearer_auth(&token).send().await.map_err(|_|"Could not load pinned message.".to_string())?;
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success(){return Err(api_error(response.status()));}
    let mut message:MessageDto=response.json().await.map_err(|_|"Invalid message response.".to_string())?;
    ensure_session_current(&token,&origin)?;
    if message.id!=message_id || message.deleted_at.is_some() || history_clear_cutoff(&app,&conversation_id).await.is_some_and(|cutoff|!message_after_boundary(&message.created_at,&cutoff)){return Err("Message is unavailable.".into());}
    decrypt_message_content_for_session(&app,&conversation_id,&mut message,&token,&origin).await?;
    ensure_session_current(&token,&origin)?;
    Ok(message)
}

#[cfg(test)]
mod attachment_gallery_tests {
    use super::*;
    fn attachment(name:&str)->AttachmentDto { AttachmentDto{id:"a".into(),message_id:"m".into(),original_filename:name.into(),mime_type:"application/octet-stream".into(),size_bytes:123,created_at:"2026-01-01T00:00:00Z".into()} }
    fn message(content:&str)->MessageDto { serde_json::from_value(serde_json::json!({"id":"m","senderId":"u","content":content,"createdAt":"2026-01-01T00:00:00Z","reactions":[],"receipts":[]})).unwrap() }
    #[test] fn missing_key_protected_metadata_never_falls_back_to_raw_file_name() {
        assert!(gallery_attachment_requires_key(&attachment("encrypted-file"),&message("file")));
        assert!(gallery_attachment_requires_key(&attachment("file.pdf"),&message("OCE2E1:opaque")));
        assert!(gallery_attachment_requires_key(&attachment("file.pdf"),&message("OCATT1:opaque")));
        assert!(!gallery_attachment_requires_key(&attachment("legacy.pdf"),&message("legacy file")));
    }
}
#[tauri::command]
async fn attachments_list(app: tauri::AppHandle, message_id: String) -> Result<Vec<AttachmentDto>, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client()
        .get(format!("{api_base}/attachments"))
        .query(&[("message_id", message_id)])
        .bearer_auth(token)
        .send().await
        .map_err(|_| "Не удалось получить список вложений.".to_string())?;
    if !response.status().is_success() {
        return Err(api_error(response.status()));
    }
    let mut attachments: Vec<AttachmentDto> = response.json().await
        .map_err(|_| "Сервер вернул некорректный список вложений.".to_string())?;
    let keys = load_attachment_keys(&app).await?;
    for attachment in &mut attachments {
        if let Some(meta) = keys.iter().find(|item| item.attachment_id == attachment.id) {
            if !meta.filename.is_empty() { attachment.original_filename = meta.filename.clone(); }
            if !meta.mime_type.is_empty() { attachment.mime_type = meta.mime_type.clone(); }
        }
    }
    Ok(attachments)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentUploadResult {
    message: MessageDto,
    attachment: AttachmentDto,
}

const ANDROID_ATTACHMENT_CHUNK_SIZE: usize = 256 * 1024;
const ANDROID_ATTACHMENT_MAX_SIZE: u64 = 100 * 1024 * 1024;

/// Removes abandoned Android attachment staging files left behind if the app
/// was killed before the normal upload-finish/cancel cleanup could run.
/// Only regular `.part` files older than 24 hours inside our private cache
/// directory are eligible; fresh uploads and unrelated cache files are kept.
fn cleanup_stale_android_attachment_uploads(app: &tauri::AppHandle) {
    use std::time::{Duration, SystemTime};

    let directory = match app.path().app_cache_dir() {
        Ok(path) => path.join("attachment-staging"),
        Err(_) => return,
    };
    let entries = match std::fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    let now = SystemTime::now();
    let max_age = Duration::from_secs(24 * 60 * 60);

    for entry in entries.flatten() {
        let path = entry.path();
        let is_staging_file = path.extension().and_then(|ext| ext.to_str()) == Some("part")
            && entry.file_type().map(|kind| kind.is_file()).unwrap_or(false);
        if !is_staging_file {
            continue;
        }
        let is_stale = entry.metadata().ok()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|modified| now.duration_since(modified).ok())
            .map(|age| age >= max_age)
            .unwrap_or(false);
        if is_stale {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn android_attachment_temp_path(app: &tauri::AppHandle, upload_id: &str) -> Result<std::path::PathBuf, String> {
    let id = uuid::Uuid::parse_str(upload_id).map_err(|_| "Некорректный идентификатор загрузки.".to_string())?;
    let directory = app.path().app_cache_dir().map_err(|_| "Не удалось открыть временное хранилище.".to_string())?.join("attachment-staging");
    std::fs::create_dir_all(&directory).map_err(|_| "Не удалось создать временное хранилище.".to_string())?;
    Ok(directory.join(format!("{id}.part")))
}

#[tauri::command]
async fn android_attachment_upload_begin(app: tauri::AppHandle, filename: String, mime_type: String, size: u64) -> Result<String, String> {
    if size == 0 { return Err("Пустые файлы нельзя отправлять.".to_string()); }
    if size > ANDROID_ATTACHMENT_MAX_SIZE - 64 { return Err("Файл превышает ограничение OpenCord в 100 MiB.".to_string()); }
    if filename.trim().is_empty() || filename.len() > 255 || filename.chars().any(|c| c.is_control() || c == '/' || c == '\\') {
        return Err("Некорректное имя файла.".to_string());
    }
    if mime_type.len() > 128 || mime_type.chars().any(char::is_control) { return Err("Некорректный MIME-тип файла.".to_string()); }
    let upload_id = uuid::Uuid::new_v4().to_string();
    let path = android_attachment_temp_path(&app, &upload_id)?;
    std::fs::File::create(path).map_err(|_| "Не удалось подготовить файл к загрузке.".to_string())?;
    Ok(upload_id)
}

#[tauri::command]
async fn android_attachment_upload_chunk(app: tauri::AppHandle, upload_id: String, offset: u64, chunk: Vec<u8>) -> Result<(), String> {
    if chunk.is_empty() || chunk.len() > ANDROID_ATTACHMENT_CHUNK_SIZE { return Err("Некорректный размер блока файла.".to_string()); }
    let path = android_attachment_temp_path(&app, &upload_id)?;
    let mut file = std::fs::OpenOptions::new().append(true).open(path).map_err(|_| "Временный файл загрузки не найден.".to_string())?;
    let current = file.metadata().map_err(|_| "Не удалось проверить временный файл.".to_string())?.len();
    if current != offset || current.saturating_add(chunk.len() as u64) > ANDROID_ATTACHMENT_MAX_SIZE - 64 {
        return Err("Нарушен порядок передачи блоков файла.".to_string());
    }
    use std::io::Write;
    file.write_all(&chunk).map_err(|_| "Не удалось записать блок временного файла.".to_string())?;
    Ok(())
}

#[tauri::command]
async fn android_attachment_upload_finish(app: tauri::AppHandle, upload_id: String, conversation_id: String, filename: String, mime_type: String, expected_size: u64, recorded: Option<bool>) -> Result<AttachmentUploadResult, String> {
    let path = android_attachment_temp_path(&app, &upload_id)?;
    let result = async {
        let metadata = tokio::fs::metadata(&path).await.map_err(|_| "Временный файл загрузки не найден.".to_string())?;
        if metadata.len() != expected_size || metadata.len() == 0 || metadata.len() > ANDROID_ATTACHMENT_MAX_SIZE - 64 {
            return Err("Размер переданного файла не совпадает с исходным.".to_string());
        }
        if recorded==Some(true) {
            validate_recorded_media_size(&filename,&mime_type,expected_size)?;
        }
        let plain = tokio::fs::read(&path).await.map_err(|_| "Не удалось прочитать временный файл.".to_string())?;
        if recorded==Some(true)&&!recorded_media_magic(&plain,&mime_type){return Err("Invalid recorded media container.".into());}
        let (encrypted, key) = encrypt_attachment_bytes(&plain)?;
        drop(plain);
        let uploaded = upload_attachment_data(app.clone(), conversation_id.clone(), "encrypted-file".to_string(), "application/octet-stream".to_string(), encrypted, true).await?;
        let attachment_id = uploaded.attachment.id.clone();
        let mut result=finalize_encrypted_attachment(&app, &conversation_id, &filename, &mime_type, &attachment_id, &key, uploaded).await?;
        if recorded==Some(true) {result.attachment.original_filename=filename.clone();result.attachment.mime_type=mime_type.clone();}
        Ok(result)
    }.await;
    let _ = tokio::fs::remove_file(&path).await;
    result
}

#[tauri::command]
async fn android_attachment_upload_cancel(app: tauri::AppHandle, upload_id: String) -> Result<(), String> {
    let path = android_attachment_temp_path(&app, &upload_id)?;
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Не удалось удалить временный файл загрузки.".to_string()),
    }
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn attachments_upload(app: tauri::AppHandle, conversation_id: String) -> Result<Option<AttachmentUploadResult>, String> {
    let Some(path) = rfd::FileDialog::new().set_title("Выберите файл для OpenCord").pick_file() else {
        return Ok(None);
    };
    let metadata = tokio::fs::metadata(&path).await
        .map_err(|_| "Не удалось прочитать выбранный файл.".to_string())?;
    const MAX_FILE_SIZE: u64 = 100 * 1024 * 1024;
    if metadata.len() == 0 { return Err("Пустые файлы нельзя отправлять.".to_string()); }
    if metadata.len() > MAX_FILE_SIZE { return Err("Файл превышает ограничение OpenCord в 100 MiB.".to_string()); }
    if metadata.len() > MAX_FILE_SIZE - 64 { return Err("Файл слишком большой для E2EE-вложения (лимит 100 MiB).".to_string()); }
    let filename = path.file_name().and_then(|name| name.to_str())
        .ok_or_else(|| "Не удалось определить имя файла.".to_string())?.to_string();
    let mime_type = mime_guess::from_path(&path).first_or_octet_stream().to_string();
    let plain = tokio::fs::read(&path).await.map_err(|_| "Не удалось прочитать выбранный файл.".to_string())?;
    let (encrypted, key) = encrypt_attachment_bytes(&plain)?;
    let uploaded = upload_attachment_data(app.clone(), conversation_id.clone(), "encrypted-file".to_string(), "application/octet-stream".to_string(), encrypted, true).await?;
    let attachment_id = uploaded.attachment.id.clone();
    finalize_encrypted_attachment(&app, &conversation_id, &filename, &mime_type, &attachment_id, &key, uploaded).await.map(Some)
}

/// Uploads a streaming body through the existing authenticated attachment
/// endpoint. The caller owns how bytes are produced (file stream or memory).
async fn upload_attachment_body(
    app: tauri::AppHandle,
    conversation_id: String,
    filename: String,
    mime_type: String,
    total: u64,
    encrypted: bool,
    body: reqwest::Body,
) -> Result<AttachmentUploadResult, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client()
        .post(format!("{api_base}/attachments"))
        .query(&[("conversation_id", conversation_id), ("filename", filename)])
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, mime_type)
        .header(reqwest::header::CONTENT_LENGTH, total)
        .header("x-opencord-encrypted", if encrypted { "1" } else { "0" })
        .body(body)
        .send().await
        .map_err(|_| "Не удалось загрузить файл. Проверьте соединение.".to_string())?;
    if !response.status().is_success() {
        if response.status() == reqwest::StatusCode::PAYLOAD_TOO_LARGE {
            return Err("Файл превышает ограничение OpenCord в 100 MiB.".to_string());
        }
        return Err(api_error(response.status()));
    }
    let uploaded: AttachmentUploadResponse = response.json().await
        .map_err(|_| "Сервер вернул некорректный ответ при загрузке.".to_string())?;
    let _ = app.emit("attachment-upload-progress", 100u8);
    Ok(AttachmentUploadResult { message: uploaded.message, attachment: uploaded.attachment })
}

/// Uploads already-read in-memory bytes (used by the clipboard image flow,
/// which is capped at 25 MiB) through the shared attachment upload helper.
async fn upload_attachment_data(
    app: tauri::AppHandle,
    conversation_id: String,
    filename: String,
    mime_type: String,
    file_bytes: Vec<u8>,
    encrypted: bool,
) -> Result<AttachmentUploadResult, String> {
    let total = file_bytes.len();
    let chunk_size = 64 * 1024;
    let chunks = futures_util::stream::unfold((file_bytes, 0usize, app.clone()), move |(data, offset, app_handle)| async move {
        if offset >= data.len() {
            return None;
        }
        let end = (offset + chunk_size).min(data.len());
        let next = offset + chunk_size;
        let percent = ((end * 100) / total) as u8;
        let _ = app_handle.emit("attachment-upload-progress", percent);
        let chunk = bytes::Bytes::copy_from_slice(&data[offset..end]);
        Some((Ok::<bytes::Bytes, std::io::Error>(chunk), (data, next, app_handle)))
    });
    let body = reqwest::Body::wrap_stream(chunks);
    upload_attachment_body(app, conversation_id, filename, mime_type, total as u64, encrypted, body).await
}

const MAX_CLIPBOARD_IMAGE_BYTES: usize = 25 * 1024 * 1024;

fn clipboard_image_extension(mime_type: &str) -> Result<&'static str, String> {
    match mime_type {
        "image/png" => Ok("png"),
        "image/jpeg" => Ok("jpg"),
        "image/webp" => Ok("webp"),
        "image/gif" => Ok("gif"),
        "image/bmp" => Ok("bmp"),
        _ => Err("Поддерживаются только изображения PNG, JPEG, WebP, GIF и BMP.".to_string()),
    }
}

fn clipboard_image_matches_mime(mime_type: &str, bytes: &[u8]) -> bool {
    match mime_type {
        "image/png" => bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
        "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "image/bmp" => bytes.starts_with(b"BM"),
        _ => false,
    }
}

fn sanitize_clipboard_filename(filename: &str, extension: &str) -> String {
    let sanitized: String = filename
        .replace('\\', "/")
        .rsplit('/').next().unwrap_or("").trim()
        .chars().filter(|ch| !ch.is_control()).take(180).collect();
    let sanitized = sanitized.trim().trim_matches('.').to_string();
    if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
        format!("clipboard.{extension}")
    } else if sanitized.to_ascii_lowercase().ends_with(extension) {
        sanitized
    } else {
        format!("{}.{extension}", sanitized.trim_end_matches('.'))
    }
}

/// Validates and uploads an image pasted from the Windows clipboard. The image
/// is stored as a normal attachment message (never as base64 inside message
/// text); magic bytes must match the declared image MIME type.
#[tauri::command]
async fn attachments_upload_clipboard(
    app: tauri::AppHandle,
    conversation_id: String,
    filename: String,
    mime_type: String,
    data_base64: String,
) -> Result<AttachmentUploadResult, String> {
    use base64::Engine;
    let mime_type = mime_type.to_ascii_lowercase();
    let extension = clipboard_image_extension(&mime_type)?;
    // Reject obviously oversized payloads before allocating the decoded buffer
    // (base64 expands the binary payload by roughly 4/3).
    if data_base64.len() > (MAX_CLIPBOARD_IMAGE_BYTES / 3) * 4 + 8 {
        return Err("Изображение превышает лимит 25 МиБ.".to_string());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|_| "Изображение из буфера обмена повреждено и не может быть декодировано.".to_string())?;
    if bytes.is_empty() {
        return Err("Изображение из буфера обмена пустое.".to_string());
    }
    if bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Err("Изображение превышает лимит 25 МиБ.".to_string());
    }
    if !clipboard_image_matches_mime(&mime_type, &bytes) {
        return Err("Содержимое файла не соответствует заявленному формату изображения.".to_string());
    }
    let filename = sanitize_clipboard_filename(&filename, extension);
    let (encrypted, key) = encrypt_attachment_bytes(&bytes)?;
    let uploaded = upload_attachment_data(app.clone(), conversation_id.clone(), "encrypted-file".to_string(), "application/octet-stream".to_string(), encrypted, true).await?;
    let attachment_id = uploaded.attachment.id.clone();
    finalize_encrypted_attachment(&app, &conversation_id, &filename, &mime_type, &attachment_id, &key, uploaded).await
}

// Dedicated recorded-video preview only. Generic attachment preview remains 20 MiB.
const RECORDED_VIDEO_MAX_PLAIN: u64 = 50 * 1024 * 1024;
const RECORDED_VIDEO_MAX_WIRE: u64 = 52 * 1024 * 1024;
fn recorded_video_metadata(filename: &str, mime: &str) -> bool {
    let Some((stem, extension)) = filename.rsplit_once('.') else { return false; };
    let Some(id) = stem.strip_prefix("video-message-") else { return false; };
    if uuid::Uuid::parse_str(id).ok().is_none_or(|value|value.hyphenated().to_string()!=id) { return false; }
    matches!((mime,extension), ("video/webm","webm") | ("video/mp4","mp4"))
}
fn recorded_voice_metadata(filename:&str,mime:&str)->bool {
    let Some((stem,extension))=filename.rsplit_once('.') else {return false;};
    let Some(id)=stem.strip_prefix("voice-") else {return false;};
    if uuid::Uuid::parse_str(id).ok().is_none_or(|value|value.hyphenated().to_string()!=id){return false;}
    matches!((mime,extension),("audio/webm","webm")|("audio/mp4","m4a"))
}
fn validate_recorded_media_size(filename:&str,mime:&str,size:u64)->Result<(),String>{
    let limit=if recorded_video_metadata(filename,mime){RECORDED_VIDEO_MAX_PLAIN}else if recorded_voice_metadata(filename,mime){8*1024*1024}else{return Err("Invalid recorded media metadata.".into());};
    if size==0||size>limit{return Err("Recorded media exceeds its size limit.".into());}Ok(())
}
fn recorded_media_magic(bytes:&[u8],mime:&str)->bool {
    match mime {"audio/webm"=>recorded_video_magic(bytes,"video/webm"),"audio/mp4"=>recorded_video_magic(bytes,"video/mp4"),_=>recorded_video_magic(bytes,mime)}
}
fn recorded_video_magic(bytes: &[u8], mime: &str) -> bool {
    match mime {
        "video/webm" => bytes.starts_with(&[0x1a,0x45,0xdf,0xa3]),
        "video/mp4" => bytes.len()>=12 && &bytes[4..8]==b"ftyp",
        _ => false,
    }
}
#[tauri::command]
async fn attachments_preview_recorded(app: tauri::AppHandle, message_id: String, attachment_id: String, account_id: String) -> Result<tauri::ipc::Response,String> {
    static PREVIEW_SLOT:tokio::sync::Semaphore=tokio::sync::Semaphore::const_new(1);
    let _slot=PREVIEW_SLOT.try_acquire().map_err(|_|"Another recorded video is loading. Try again.".to_string())?;
    uuid::Uuid::parse_str(&message_id).map_err(|_|"Invalid message ID".to_string())?;
    uuid::Uuid::parse_str(&attachment_id).map_err(|_|"Invalid attachment ID".to_string())?;
    let origin=api_base()?; let token=read_session_token()?;
    require_cache_account(&app,Some(&account_id)).await?;
    ensure_session_current(&token,&origin)?;
    // Re-check the exact visible attachment against the authenticated server list.
    let listed=http_client().get(format!("{origin}/attachments")).query(&[("message_id",&message_id)]).bearer_auth(&token).send().await.map_err(|_|"Could not load recorded video.".to_string())?;
    ensure_session_current(&token,&origin)?;
    if !listed.status().is_success(){return Err(api_error(listed.status()));}
    let entries:Vec<AttachmentDto>=listed.json().await.map_err(|_|"Invalid attachment response.".to_string())?;
    ensure_session_current(&token,&origin)?;
    let row=entries.iter().find(|row|row.id==attachment_id&&row.message_id==message_id).ok_or_else(||"Recorded video is unavailable.".to_string())?;
    let wire_size=u64::try_from(row.size_bytes).map_err(|_|"Invalid recorded video size.".to_string())?;
    if row.original_filename!="encrypted-file" || row.mime_type!="application/octet-stream" || wire_size<=32 || wire_size>RECORDED_VIDEO_MAX_WIRE {return Err("Recorded video is unavailable or too large.".into());}
    // The true original filename/MIME is authenticated E2EE metadata, not
    // renderer-supplied values or the server's opaque encrypted-file name.
    let keys=load_attachment_keys(&app).await?;
    ensure_session_current(&token,&origin)?;
    let meta=keys.iter().find(|key|key.attachment_id==attachment_id).ok_or_else(||ATTACHMENT_KEY_MISSING_ERROR.to_string())?;
    if !recorded_video_metadata(&meta.filename,&meta.mime_type){return Err("Attachment is not a recorded video.".into());}
    let key=decode_key_32(&meta.key)?; let mime=meta.mime_type.clone(); drop(keys);
    let mut response=http_client().get(format!("{origin}/attachments/{attachment_id}")).bearer_auth(&token).send().await.map_err(|_|"Could not load recorded video.".to_string())?;
    ensure_session_current(&token,&origin)?;
    if !response.status().is_success(){return Err(api_error(response.status()));}
    if response.content_length()!=Some(wire_size) || response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v|v.to_str().ok())!=Some("application/octet-stream") {return Err("Invalid recorded video response.".into());}
    let mut encrypted=Vec::with_capacity(wire_size as usize);
    while let Some(chunk)=response.chunk().await.map_err(|_|"Could not load recorded video.".to_string())? {
        ensure_session_current(&token,&origin)?;
        if encrypted.len().saturating_add(chunk.len())>wire_size as usize{return Err("Recorded video exceeds declared size.".into());}
        encrypted.extend_from_slice(&chunk);
    }
    if encrypted.len()!=wire_size as usize{return Err("Recorded video has incomplete content.".into());}
    let plain=decrypt_attachment_bytes(&key,&encrypted)?; drop(encrypted);
    if plain.len() as u64>RECORDED_VIDEO_MAX_PLAIN || !recorded_video_magic(&plain,&mime){return Err("Invalid recorded video format or size.".into());}
    ensure_session_current(&token,&origin)?;
    // Binary Tauri IPC avoids the 4/3 expansion and duplicate base64 strings.
    Ok(tauri::ipc::Response::new(plain))
}

#[cfg(test)]
mod recorded_video_preview_tests {
    use super::*;
    #[test]
    fn dedicated_preview_checks_exact_metadata_and_magic() {
        assert!(recorded_video_metadata("video-message-00000000-0000-4000-8000-000000000001.webm","video/webm"));
        assert!(recorded_video_metadata("video-message-00000000-0000-4000-8000-000000000001.mp4","video/mp4"));
        assert!(!recorded_video_metadata("video-message-00000000-0000-4000-8000-000000000001.mp4","video/webm"));
        assert!(!recorded_video_metadata("movie.mp4","video/mp4"));
        assert!(!recorded_video_metadata("video-message-fake.mp4","video/mp4"));
        assert!(!recorded_video_metadata("voice-00000000-0000-4000-8000-000000000001.webm","video/webm"));
        assert!(recorded_video_magic(&[0x1a,0x45,0xdf,0xa3],"video/webm"));
        assert!(recorded_video_magic(&[0,0,0,16,b'f',b't',b'y',b'p',0,0,0,0],"video/mp4"));
        assert!(!recorded_video_magic(b"not a container","video/mp4"));
        assert_eq!(RECORDED_VIDEO_MAX_PLAIN,50*1024*1024);
        assert_eq!(RECORDED_VIDEO_MAX_WIRE,52*1024*1024);
        let video="video-message-00000000-0000-4000-8000-000000000001.webm";
        let voice="voice-00000000-0000-4000-8000-000000000001.m4a";
        assert!(validate_recorded_media_size(video,"video/webm",50*1024*1024).is_ok());
        assert!(validate_recorded_media_size(video,"video/webm",50*1024*1024+1).is_err());
        assert!(validate_recorded_media_size(voice,"audio/mp4",8*1024*1024).is_ok());
        assert!(validate_recorded_media_size(voice,"audio/mp4",8*1024*1024+1).is_err());
        assert!(validate_recorded_media_size(voice,"audio/mp4",0).is_err());
        assert!(validate_recorded_media_size("ordinary.mp4","video/mp4",1024).is_err());
        assert!(recorded_media_magic(&[0x1a,0x45,0xdf,0xa3],"audio/webm"));
    }
}
#[tauri::command]
async fn attachments_preview(app: tauri::AppHandle, attachment_id: String, mime_type: String, account_id: Option<String>) -> Result<String, String> {
    let api_base = api_base()?;
    use base64::Engine;
    const PREVIEW_LIMIT: u64 = 20 * 1024 * 1024;
    if !(mime_type.starts_with("image/") || mime_type.starts_with("video/") || mime_type.starts_with("audio/")) {
        return Err("Предпросмотр доступен только для изображений, видео и голосовых сообщений.".to_string());
    }
    let token = read_session_token()?;
    if let Some(owner)=account_id.as_deref(){require_cache_account(&app,Some(owner)).await?;}
    ensure_session_current(&token,&api_base)?;
    let response = http_client()
        .get(format!("{api_base}/attachments/{attachment_id}"))
        .bearer_auth(&token)
        .send().await
        .map_err(|_| "Не удалось загрузить предпросмотр.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if !response.status().is_success() {
        return Err(api_error(response.status()));
    }
    if response.content_length().unwrap_or(PREVIEW_LIMIT + 1) > PREVIEW_LIMIT {
        return Err("Файл слишком большой для встроенного предпросмотра (лимит 20 MiB).".to_string());
    }
    let bytes = response.bytes().await
        .map_err(|_| "Не удалось прочитать файл для предпросмотра.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    let bytes = if let Some(key) = lookup_attachment_key(&app, &attachment_id).await? {
        decrypt_attachment_bytes(&key, &bytes)?
    } else {
        // An OpenCord-encrypted attachment without its key must never be
        // handed to the UI as if it were the image: that showed garbled
        // content and could later get cached as a "preview".
        if bytes.starts_with(ATTACH_FILE_MAGIC) {
            return Err(ATTACHMENT_KEY_MISSING_ERROR.to_string());
        }
        bytes.to_vec()
    };
    if bytes.len() as u64 > PREVIEW_LIMIT {
        return Err("Файл слишком большой для встроенного предпросмотра (лимит 20 MiB).".to_string());
    }
    ensure_session_current(&token,&api_base)?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{mime_type};base64,{encoded}"))
}

#[tauri::command]
async fn attachments_download(app: tauri::AppHandle, attachment_id: String, filename: String, account_id: Option<String>) -> Result<bool, String> {
    let api_base = api_base()?;
    let token=read_session_token()?;
    if let Some(owner)=account_id.as_deref(){require_cache_account(&app,Some(owner)).await?;}
    ensure_session_current(&token,&api_base)?;
    // Android SAF returns a content:// URI, not a filesystem path. Open it
    // through Tauri's Android fs plugin; desktop keeps the native rfd dialog.
    #[cfg(target_os = "android")]
    let mut android_output = {
        let Some(path) = app.dialog().file().set_file_name(&filename).blocking_save_file() else {
            return Ok(false);
        };
        ensure_session_current(&token,&api_base)?; let mut options = tauri_plugin_fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        app.fs().open(path, options)
            .map_err(|error| format!("Не удалось открыть выбранное место для сохранения: {error}"))?
    };
    #[cfg(not(target_os = "android"))]
    let path = {
        let Some(path) = rfd::FileDialog::new()
            .set_title("Сохранить вложение")
            .set_file_name(&filename)
            .save_file() else {
                return Ok(false);
            };
        path
    };
    ensure_session_current(&token,&api_base)?;
    let response = http_client()
        .get(format!("{api_base}/attachments/{attachment_id}"))
        .bearer_auth(&token)
        .send().await
        .map_err(|_| "Не удалось скачать файл. Проверьте соединение.".to_string())?;
    ensure_session_current(&token,&api_base)?;
    if !response.status().is_success() {
        return Err(api_error(response.status()));
    }
    if let Some(key) = lookup_attachment_key(&app, &attachment_id).await? {
        // The current E2EE format decrypts a complete payload in memory. Keep
        // that existing behavior, but write the result through SAF on Android.
        let bytes = response.bytes().await.map_err(|_| "Не удалось получить содержимое файла.".to_string())?;
        ensure_session_current(&token,&api_base)?;
        let plain = decrypt_attachment_bytes(&key, &bytes)?;
        #[cfg(target_os = "android")]
        {
            use std::io::Write as _;
            android_output.write_all(&plain)
                .map_err(|_| "Не удалось сохранить файл в выбранное место.".to_string())?;
            android_output.flush()
                .map_err(|_| "Не удалось завершить сохранение файла.".to_string())?;
        }
        #[cfg(not(target_os = "android"))]
        tokio::fs::write(&path, &plain).await
            .map_err(|_| "Не удалось сохранить файл в выбранное место.".to_string())?;
        return Ok(true);
    }
    // Never write the raw OpenCord ciphertext to disk as the "saved" file:
    // stream the response (bounded buffer) but reject it on the very first
    // chunk if it carries the OCF1 magic. A key for a newly arrived attachment
    // is stored when the OCATT1 message marker is decrypted, so the user can
    // simply retry after sync.
    let mut stream = response.bytes_stream();
    #[cfg(target_os = "android")]
    {
        use std::io::Write as _;
        // The magic is 4 bytes; an HTTP chunk may be shorter, so keep a
        // prefix buffer until the check is conclusive.
        let mut head: Vec<u8> = Vec::with_capacity(ATTACH_FILE_MAGIC.len());
        let mut checked = false;
        while let Some(chunk) = stream.next().await { ensure_session_current(&token,&api_base)?;
            let chunk = chunk.map_err(|_| "Не удалось получить содержимое файла.".to_string())?;
            if !checked {
                if head.len() < ATTACH_FILE_MAGIC.len() { head.extend_from_slice(&chunk[..chunk.len().min(ATTACH_FILE_MAGIC.len() - head.len())]); }
                if head.len() >= ATTACH_FILE_MAGIC.len() {
                    checked = true;
                    if head.starts_with(ATTACH_FILE_MAGIC) {
                        return Err(ATTACHMENT_KEY_MISSING_ERROR.to_string());
                    }
                }
            }
            android_output.write_all(&chunk)
                .map_err(|error| format!("Не удалось сохранить файл в выбранное место: {error}"))?;
        }
        android_output.flush()
            .map_err(|_| "Не удалось завершить сохранение файла.".to_string())?;
    }
    #[cfg(not(target_os = "android"))]
    {
        let mut file = tokio::fs::File::create(&path).await
            .map_err(|_| "Не удалось сохранить файл в выбранное место.".to_string())?;
        // The magic is 4 bytes; an HTTP chunk may be shorter, so keep a
        // prefix buffer until the check is conclusive.
        let mut head: Vec<u8> = Vec::with_capacity(4);
        let mut checked = false;
        while let Some(chunk) = stream.next().await { ensure_session_current(&token,&api_base)?;
            let chunk = chunk.map_err(|_| "Не удалось получить содержимое файла.".to_string())?;
            if !checked {
                if head.len() < ATTACH_FILE_MAGIC.len() { head.extend_from_slice(&chunk[..chunk.len().min(ATTACH_FILE_MAGIC.len() - head.len())]); }
                if head.len() >= ATTACH_FILE_MAGIC.len() {
                    checked = true;
                    if head.starts_with(ATTACH_FILE_MAGIC) {
                        drop(file);
                        let _ = tokio::fs::remove_file(&path).await;
                        return Err(ATTACHMENT_KEY_MISSING_ERROR.to_string());
                    }
                }
            }
            if let Err(error) = file.write_all(&chunk).await {
                drop(file);
                let _ = tokio::fs::remove_file(&path).await;
                return Err(format!("Не удалось сохранить файл в выбранное место: {error}"));
            }
        }
        if file.flush().await.is_err() {
            drop(file);
            let _ = tokio::fs::remove_file(&path).await;
            return Err("Не удалось сохранить файл в выбранное место.".to_string());
        }
    }
    Ok(true)
}


#[cfg(target_os = "android")]
#[tauri::command]
async fn attachments_upload(_app: tauri::AppHandle, _conversation_id: String) -> Result<Option<AttachmentUploadResult>, String> {
    Err("На Android загрузка вложений использует системный выбор файла и поэтапную передачу блоков.".to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CallSignalRequest<'a> {
    call_id: &'a str,
    conversation_id: &'a str,
    target_user_id: &'a str,
    signal_type: &'a str,
    payload: &'a serde_json::Value,
}

#[tauri::command]
async fn call_signal(
    call_id: String,
    conversation_id: String,
    target_user_id: String,
    signal_type: String,
    payload: serde_json::Value,
) -> Result<(), String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client()
        .post(format!("{api_base}/calls/signal"))
        .bearer_auth(token)
        .json(&CallSignalRequest {
            call_id: &call_id,
            conversation_id: &conversation_id,
            target_user_id: &target_user_id,
            signal_type: &signal_type,
            payload: &payload,
        })
        .send().await
        .map_err(|_| "Не удалось отправить сигнал звонка. Проверьте соединение.".to_string())?;
    if !response.status().is_success() {
        return Err(api_error(response.status()));
    }
    Ok(())
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresenceSnapshotDto {
    user_id: String,
    status: String,
    #[serde(default)]
    last_seen_at: Option<String>,
}

#[tauri::command]
async fn presence_list() -> Result<Vec<PresenceSnapshotDto>, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client()
        .get(format!("{api_base}/presence"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| "Не удалось восстановить статусы контактов.".to_string())?;
    if !response.status().is_success() {
        return Err(api_error(response.status()));
    }
    response.json().await
        .map_err(|_| "Сервер вернул некорректный список статусов.".to_string())
}

#[tauri::command]
async fn presence_set(status: String) -> Result<serde_json::Value, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client().put(format!("{api_base}/presence")).bearer_auth(token)
        .json(&serde_json::json!({"status": status})).send().await
        .map_err(|_| "Не удалось обновить статус на сервере.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    response.json().await.map_err(|_| "Сервер вернул некорректный статус.".to_string())
}
#[tauri::command]
async fn presence_activity(conversation_id: Option<String>, active: bool) -> Result<(), String> {
    let api = api_base()?;
    let token = read_session_token()?;
    let response = http_client().post(format!("{api}/presence/activity"))
        .bearer_auth(token)
        .json(&serde_json::json!({ "conversationId": conversation_id, "active": active }))
        .send().await
        .map_err(|_| "Не удалось обновить активный диалог.".to_string())?;
    if !response.status().is_success() { return Err(api_error(response.status())); }
    Ok(())
}

#[tauri::command]
async fn call_ice_config() -> Result<serde_json::Value, String> {
    let api_base = api_base()?;
    let token = read_session_token()?;
    let response = http_client()
        .get(format!("{api_base}/calls/ice-config"))
        .bearer_auth(token)
        .send().await
        .map_err(|_| "Не удалось получить сетевую конфигурацию звонка.".to_string())?;
    if !response.status().is_success() {
        return Err(api_error(response.status()));
    }
    response.json().await
        .map_err(|_| "Сервер вернул некорректную ICE-конфигурацию.".to_string())
}

#[derive(Default)]
struct WsManager {
    stop: Mutex<Option<watch::Sender<bool>>>,
}

#[tauri::command]
async fn ws_start(app: tauri::AppHandle, manager: tauri::State<'_, WsManager>) -> Result<(), String> {
    let token = read_session_token()?;
    let api_base = api_base()?;
    eprintln!("DEBUG: API base = {api_base}");
    let (stop_tx, stop_rx) = watch::channel(false);

    {
        eprintln!("DEBUG: ws_start command invoked");
        let mut current = manager.stop.lock().map_err(|_| "WebSocket manager is unavailable".to_string())?;
        if let Some(previous) = current.replace(stop_tx) {
            let _ = previous.send(true);
        }
    }

    tauri::async_runtime::spawn(websocket_loop(app, token, api_base, stop_rx));
    Ok(())
}

#[tauri::command]
async fn ws_stop(manager: tauri::State<'_, WsManager>) -> Result<(), String> {
    let previous = manager.stop.lock()
        .map_err(|_| "WebSocket manager is unavailable".to_string())?
        .take();
    if let Some(stop) = previous {
        let _ = stop.send(true);
    }
    Ok(())
}

async fn websocket_loop(
    app: tauri::AppHandle,
    token: String,
    api_base: String,
    mut stop: watch::Receiver<bool>,
) {
    let ws_url = api_base.replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1) + "/ws";
    let mut retry_seconds = 1u64;

    loop {
        if *stop.borrow() { break; }
        let _ = app.emit("ws-status", "connecting");

        let connection = async {
            let mut request = ws_url.as_str().into_client_request()
                .map_err(|error| error.to_string())?;
            let value = HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|error| error.to_string())?;
            request.headers_mut().insert(AUTHORIZATION, value);
            tokio_tungstenite::connect_async(request)
                .await
                .map_err(|error| error.to_string())
        }.await;

        match connection {
            Ok((socket, _)) => {
                retry_seconds = 1;
                let _ = app.emit("ws-status", "connected");
                let (mut sink, mut stream) = socket.split();
                loop {
                    tokio::select! {
                        changed = stop.changed() => {
                            if changed.is_err() || *stop.borrow() {
                                let _ = sink.close().await;
                                let _ = app.emit("ws-status", "disconnected");
                                return;
                            }
                        }
                        incoming = stream.next() => {
                            match incoming {
                                Some(Ok(frame)) if frame.is_text() => {
                                    if let Ok(text) = frame.into_text() {
                                        if let Ok(mut payload) = serde_json::from_str::<serde_json::Value>(&text) { if ensure_session_current(&token,&api_base).is_err(){break;}
                                            if payload.get("event").and_then(|v| v.as_str()) == Some("call.signal") {
                                                let _ = app.emit("call-event", payload);
                                            } else if payload.get("event").and_then(|v| v.as_str()) == Some("conversation.preferences") {
                                                // Treat the socket event as a refresh signal, never as the authority for a cutoff.
                                                let recipient = payload.get("recipientId").and_then(|v| v.as_str());
                                                if let Some(user) = storage::load_json::<UserDto>(&app, "user-cache.json").await.ok().flatten() {
                                                    if recipient == Some(user.id.as_str()) {
                                                        if let Some(id) = payload.get("conversationId").and_then(|value| value.as_str()) {
                                                            if uuid::Uuid::parse_str(id).is_ok() {
                                                                if ensure_session_current(&token,&api_base).is_err(){break;}
                                                                let _ = app.emit("conversation-preferences", serde_json::json!({"conversationId": id, "recipientId": user.id, "preferences": null}));
                                                            }
                                                        }
                                                    }
                                                }
                                            } else if payload.get("event").and_then(|v| v.as_str()) == Some("friends.changed") {
                                                let _ = app.emit("friends-changed", payload);
                                            } else if payload.get("event").and_then(|v| v.as_str()) == Some("presence.updated") {
                                                let _ = app.emit("presence-updated", payload);
                                            } else if payload.get("event").and_then(|v| v.as_str()).is_some_and(|event| event.starts_with("message.reaction_") || event == "message.receipt_updated") {
                                                let _ = app.emit("message-action-event", payload);
                                            } else {
                                                let event_name = payload.get("event").and_then(|value| value.as_str()).unwrap_or("").to_string();
                                                if event_name.starts_with("message.") {
                                                    let conversation_id = payload.get("conversationId").and_then(|value| value.as_str()).unwrap_or("").to_string();
                                                    if let Some(message_value) = payload.get("message").cloned() {
                                                        if let Ok(mut message) = serde_json::from_value::<MessageDto>(message_value) {
                                                            if decrypt_message_content_for_session(&app,&conversation_id,&mut message,&token,&api_base).await.is_err(){break;}
                                                            if ensure_session_current(&token,&api_base).is_err(){break;}
                                                            if let Ok(decrypted) = serde_json::to_value(&message) {
                                                                if let Some(object) = payload.as_object_mut() { object.insert("message".to_string(), decrypted); }
                                                            }
                                                        }
                                                    }
                                                }
                                                if ensure_session_current(&token,&api_base).is_err(){break;} let _ = app.emit("message-created", payload);
                                            }
                                        }
                                    }
                                }
                                Some(Ok(frame)) if frame.is_close() => break,
                                Some(Ok(_)) => {}
                                Some(Err(_)) | None => break,
                            }
                        }
                    }
                }
                let _ = app.emit("ws-status", "disconnected");
            }
            Err(error) => {
                eprintln!("WebSocket connection failed: {error}");
                let _ = app.emit("ws-status", "disconnected");
            }
        }

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(retry_seconds)) => {}
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() { break; }
            }
        }
        retry_seconds = (retry_seconds * 2).min(15);
    }
}

#[cfg(test)]
mod credential_recovery_tests {
    use super::{is_malformed_credential, KeyringError};

    #[test]
    fn malformed_secure_storage_entry_is_recoverable() {
        let cause = std::io::Error::new(std::io::ErrorKind::InvalidData, "decryption failed");
        let malformed = KeyringError::BadDataFormat(Vec::new(), Box::new(cause));
        assert!(is_malformed_credential(&malformed));
        assert!(!is_malformed_credential(&KeyringError::NoEntry));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder=tauri::Builder::default();
    #[cfg(target_os="android")]
    let builder=builder.plugin(protected_capture::init());
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // A process killed during an Android attachment upload cannot run
            // the normal cancel handler. Reclaim only stale staging files.
            cleanup_stale_android_attachment_uploads(app.handle());
            // Register the Android store directly in keyring-core. Using the
            // facade's CLI helper here left Entry::new without a default store
            // in the packaged Tauri runtime, despite the helper returning Ok.
            #[cfg(target_os = "android")]
            {
                use android_native_keyring_store::Store;
                let store = Store::new()?;
                keyring_core::set_default_store(store);
                if keyring_core::get_default_store().is_none() {
                    return Err("Android credential store registration failed".into());
                }
                eprintln!("[OpenCord][secure-storage] Android keyring-core store registered");
            }
            Ok(())
        })
        .manage(WsManager::default())
        .manage(RemoteInputManager::default())
        .invoke_handler(tauri::generate_handler![attachment_forward::attachments_forward, attachment_forward::attachments_forward_pending, attachment_forward::attachments_forward_resume, attachment_forward::attachments_forward_discard, p2p_control_send,p2p::p2p_public_key, p2p::p2p_sign, p2p::p2p_verify, p2p::p2p_rooms_load, p2p::p2p_rooms_save, p2p::p2p_controls_load, schedule::scheduled_list, schedule::scheduled_create, schedule::scheduled_update, schedule::scheduled_set_state, schedule::scheduled_delete, schedule::scheduled_claim_due, schedule::scheduled_mark_sent, schedule::scheduled_mark_failed, p2p::scheduling::p2p_scheduled_accept, p2p::scheduling::p2p_scheduled_load, p2p::disappearing::p2p_ttl_accept, p2p::disappearing::p2p_ttl_load, p2p::recorded::p2p_media_begin, p2p::recorded::p2p_media_append, p2p::recorded::p2p_media_finish, p2p::recorded::p2p_media_abort, p2p::recorded::p2p_media_list, p2p::recorded::p2p_media_claim, p2p::recorded::p2p_media_read, p2p::recorded::p2p_media_cancel_stream, official_role_origin, push_register_current_device, push_unregister_current_device, push_set_notify_messages, auth_login, auth_register, auth_recover, recovery_codes_generate, password_change, profile_update, profile_get, remote_audit_list, friends_overview, friends_search, friends_request, friends_accept, friends_decline, friends_cancel, friends_remove, friends_block, friends_unblock, profile_avatar_upload, profile_avatar_upload_bytes, profile_avatar_get, profile_banner_upload, profile_banner_upload_bytes, profile_banner_get, auth_restore, auth_logout, messages_direct, conversations_list, conversation_preferences_get, conversation_preferences_pin, conversation_preferences_clear, conversation_preferences_clear_both, conversation_preferences_unhide, conversation_message_pin, messages_conversation, messages_history, protected_ipc::protected_capabilities, protected_ipc::protected_text_send, protected_ipc::protected_media_send_bytes, protected_ipc::protected_media_upload_begin, protected_ipc::protected_media_upload_append, protected_ipc::protected_media_upload_finish, protected_ipc::protected_media_upload_abort, protected_ipc::protected_text_open, protected_ipc::protected_message_metadata, protected_ipc::protected_media_claim, protected_ipc::protected_message_state, messages_send, messages_forward, messages_edit, messages_delete, messages_reactions, messages_reaction_add, messages_reaction_remove, messages_receipts, messages_mark_delivered, messages_mark_read, attachments_list, conversation_attachments_list, message_get, attachments_upload, android_attachment_upload_begin, android_attachment_upload_chunk, android_attachment_upload_finish, android_attachment_upload_cancel, attachments_upload_clipboard, attachments_preview, attachments_preview_recorded, attachments_download, call_signal, call_ice_config, presence_set, presence_activity, presence_list, ws_start, ws_stop, local_history_save, local_history_load, local_outbox_save, local_outbox_load, local_cache_clear, local_cache_flush, device_identity_get, device_identity_set_label, devices_list, device_recovery_candidates, device_recovery_prepare, device_recovery_cancel, device_revoke, prekeys_publish, peer_prekey_bundle, peer_prekey_verify, conversation_safety_number, e2ee_reset_session, e2ee_session_status, verify_update_manifest, check_updates, download_update, launch_update_installer, quit_for_update, remote_control_log, remote_input_begin, remote_input_grant, remote_input_deny, remote_input_stop, remote_input_call_ended, remote_input_execute, remote_sign_signal, remote_verify_peer_signal, messages_mark_delivered_batch, messages_mark_read_batch, history_transfer_start, history_transfer_claim, history_transfer_import, history_transfer_revoke])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}


#[cfg(test)]
mod remote_input_manager_tests {
    use super::*;
    use remote_control::{RemotePermissions, RemoteState};

    fn perms(mouse: bool, keyboard: bool) -> RemotePermissions { RemotePermissions { view: false, mouse, keyboard, files: false } }

    #[test]
    fn sessions_are_isolated_per_call() {
        let manager = RemoteInputManager::default();
        let mut guard = manager.sessions.lock().unwrap();
        guard.insert("call-a".into(), remote_control::RemoteControlSession::request("call-a", "peer", perms(true, true)).unwrap());
        guard.insert("call-b".into(), remote_control::RemoteControlSession::request("call-b", "peer", perms(false, true)).unwrap());
        // Without a call id an ambiguous lookup fails closed.
        assert!(RemoteInputManager::session_for(&mut guard, None).is_none());
        // Granting only keyboard on call-b does not unlock mouse input there…
        let session_b = RemoteInputManager::session_for(&mut guard, Some("call-b")).unwrap();
        session_b.grant(perms(false, true)).unwrap();
        assert!(session_b.authorize_input(0, remote_control::RemoteArea::Mouse).is_err());
        session_b.authorize_input(0, remote_control::RemoteArea::Keyboard).unwrap();
        // …and call-a keeps its own independent state and sequence.
        let session_a = RemoteInputManager::session_for(&mut guard, Some("call-a")).unwrap();
        assert_eq!(session_a.state(), RemoteState::Requested);
        session_a.grant(perms(true, false)).unwrap();
        session_a.authorize_input(0, remote_control::RemoteArea::Mouse).unwrap();
        // Ending call-a leaves call-b untouched.
        guard.get_mut("call-a").unwrap().on_call_or_screen_ended();
        guard.remove("call-a");
        let session_b = RemoteInputManager::session_for(&mut guard, Some("call-b")).unwrap();
        assert_eq!(session_b.state(), RemoteState::Active);
        session_b.authorize_input(1, remote_control::RemoteArea::Keyboard).unwrap();
    }

    #[test]
    fn rate_limit_is_tracked_per_call() {
        let manager = RemoteInputManager::default();
        for _ in 0..400 { assert!(remote_input_rate_allows(&manager, "call-a")); }
        assert!(!remote_input_rate_allows(&manager, "call-a"));
        // A flood on one call must not throttle another call.
        assert!(remote_input_rate_allows(&manager, "call-b"));
    }
}

#[cfg(test)]
mod api_config_tests {
    use super::validate_api_base;

    #[test]
    fn accepts_local_development_origin() {
        assert_eq!(
            validate_api_base(" http://127.0.0.1:3000/ ", false).unwrap(),
            "http://127.0.0.1:3000"
        );
    }

    #[test]
    fn accepts_https_remote_origin() {
        assert_eq!(
            validate_api_base("https://chat.example.com/", true).unwrap(),
            "https://chat.example.com"
        );
    }

    #[test]
    fn rejects_remote_http_in_release_mode() {
        assert!(validate_api_base("http://chat.example.com", true).is_err());
    }

    #[test]
    fn rejects_api_paths_and_credentials() {
        assert!(validate_api_base("https://chat.example.com/api", false).is_err());
        assert!(validate_api_base("https://user:pass@chat.example.com", false).is_err());
    }
}

#[cfg(test)]
mod clipboard_tests {
    use super::{clipboard_image_extension, clipboard_image_matches_mime, sanitize_clipboard_filename};

    #[test]
    fn accepts_supported_clipboard_image_types() {
        assert_eq!(clipboard_image_extension("image/png").unwrap(), "png");
        assert_eq!(clipboard_image_extension("image/jpeg").unwrap(), "jpg");
        assert_eq!(clipboard_image_extension("image/webp").unwrap(), "webp");
        assert_eq!(clipboard_image_extension("image/gif").unwrap(), "gif");
        assert_eq!(clipboard_image_extension("image/bmp").unwrap(), "bmp");
        assert!(clipboard_image_extension("image/svg+xml").is_err());
        assert!(clipboard_image_extension("text/html").is_err());
    }

    #[test]
    fn matches_image_magic_bytes() {
        assert!(clipboard_image_matches_mime("image/png", &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0]));
        assert!(clipboard_image_matches_mime("image/jpeg", &[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(clipboard_image_matches_mime("image/gif", b"GIF89a..."));
        assert!(clipboard_image_matches_mime("image/webp", b"RIFF\0\0\0\0WEBPVP8 "));
        assert!(clipboard_image_matches_mime("image/bmp", b"BM...."));
    }

    #[test]
    fn rejects_mime_spoofing_and_short_payloads() {
        assert!(!clipboard_image_matches_mime("image/png", b"<svg onload=alert(1)>"));
        assert!(!clipboard_image_matches_mime("image/jpeg", b"GIF89a..."));
        assert!(!clipboard_image_matches_mime("image/webp", b"RIFF"));
        assert!(!clipboard_image_matches_mime("image/bmp", b""));
        assert!(!clipboard_image_matches_mime("image/svg+xml", b"<svg/>"));
    }

    #[test]
    fn clipboard_filename_is_sanitized_and_keeps_extension() {
        assert_eq!(sanitize_clipboard_filename("clipboard-123.png", "png"), "clipboard-123.png");
        assert_eq!(sanitize_clipboard_filename("..\\..\\evil.png", "png"), "evil.png");
        assert_eq!(sanitize_clipboard_filename("image", "jpg"), "image.jpg");
        assert_eq!(sanitize_clipboard_filename("my.image.svg", "png"), "my.image.svg.png");
        assert_eq!(sanitize_clipboard_filename("...", "png"), "clipboard.png");
        assert_eq!(sanitize_clipboard_filename("", "webp"), "clipboard.webp");
    }
}

#[cfg(test)]
mod prekey_verify_tests {
    use super::{peer_prekey_verify, PeerPrekeyBundleDto};
    use base64::Engine;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    fn bundle(device_key: &str, public_key: &str, signed_public: &str, signature: &str) -> PeerPrekeyBundleDto {
        PeerPrekeyBundleDto {
            device_id: "22222222-2222-2222-2222-222222222222".into(),
            device_key: device_key.into(),
            user_id: "33333333-3333-3333-3333-333333333333".into(),
            public_key: public_key.into(),
            identity_key_public: base64::engine::general_purpose::STANDARD.encode([8u8; 32]),
            signed_prekey_public: signed_public.into(),
            signed_prekey_signature: signature.into(),
            signed_prekey_created_at: None,
            one_time_prekey: None,
        }
    }

    #[test]
    fn verifies_signed_prekey_and_rejects_tampering() {
        let document = Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new()).unwrap();
        let pair = Ed25519KeyPair::from_pkcs8(document.as_ref()).unwrap();
        let identity = base64::engine::general_purpose::STANDARD.encode(pair.public_key().as_ref());
        let device_key = "11111111-1111-1111-1111-111111111111";
        let signed_public = base64::engine::general_purpose::STANDARD.encode([9u8; 32]);
        let message = format!("opencord-prekey-v1|{device_key}|{signed_public}");
        let signature = base64::engine::general_purpose::STANDARD.encode(pair.sign(message.as_bytes()).as_ref());
        let valid = bundle(device_key, &identity, &signed_public, &signature);
        assert!(peer_prekey_verify(valid.clone()).unwrap());
        let mut wrong_signature = valid.clone();
        wrong_signature.signed_prekey_signature = base64::engine::general_purpose::STANDARD.encode([0u8; 64]);
        assert!(!peer_prekey_verify(wrong_signature).unwrap());
        let mut wrong_key = valid.clone();
        wrong_key.device_key = "44444444-4444-4444-4444-444444444444".into();
        assert!(!peer_prekey_verify(wrong_key).unwrap());
        let mut wrong_length = valid;
        wrong_length.signed_prekey_public = "AAAA".into();
        assert!(!peer_prekey_verify(wrong_length).unwrap());
    }
}

#[cfg(test)]
mod attachment_crypto_tests {
    use super::{decrypt_attachment_bytes, encrypt_attachment_bytes, ATTACH_FILE_MAGIC};

    #[test]
    fn attachment_roundtrip_and_tamper_detection() {
        let plaintext = b"PNG-like attachment bytes with secret content";
        let (encrypted, key) = encrypt_attachment_bytes(plaintext).unwrap();
        assert!(encrypted.starts_with(ATTACH_FILE_MAGIC));
        assert!(!encrypted.windows(plaintext.len()).any(|window| window == plaintext));
        assert_eq!(decrypt_attachment_bytes(&key, &encrypted).unwrap(), plaintext);
        let mut tampered = encrypted.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 1;
        assert!(decrypt_attachment_bytes(&key, &tampered).is_err());
        let mut wrong_key = key;
        wrong_key[0] ^= 1;
        assert!(decrypt_attachment_bytes(&wrong_key, &encrypted).is_err());
        assert!(decrypt_attachment_bytes(&key, b"short").is_err());
    }
}

#[cfg(test)]
mod history_transfer_tests {
    use super::*;

    #[test]
    fn transfer_code_hash_ignores_separators_and_is_stable() {
        assert_eq!(transfer_code_hash("1234-5678"), transfer_code_hash("12345678"));
        assert_ne!(transfer_code_hash("12345678"), transfer_code_hash("12345679"));
        assert_eq!(transfer_code_hash("12345678").len(), 64);
    }

    #[test]
    fn transfer_aad_and_signing_payload_are_domain_separated() {
        let aad_a = transfer_aad("t1", "hash", "src", "dst");
        let aad_b = transfer_aad("t2", "hash", "src", "dst");
        assert_ne!(aad_a, aad_b);
        assert!(String::from_utf8_lossy(&aad_a).starts_with("opencord-history-transfer-aad-v1|"));
        let bundle = HistoryTransferBundleDto {
            id: "t1".into(), source_device_id: "src".into(), target_device_id: "dst".into(),
            source_public_key: String::new(), code_hash: "hash".into(), ephemeral_public: "eph".into(),
            nonce: "nonce".into(), signature: String::new(), ciphertext: String::new(), ciphertext_sha256: "sha".into(),
        };
        let payload = transfer_signing_payload(&bundle, "hash");
        assert!(payload.starts_with("opencord-history-transfer-v1|t1|hash|src|dst|eph|nonce|sha"));
        assert_eq!(payload, transfer_signing_payload(&bundle, "hash"));
    }
}

#[cfg(test)]
mod plaintext_vault_tests {
    use super::*;

    #[test]
    fn history_cutoffs_compare_rfc3339_timestamps_without_deleting_unknown_or_newer_records() {
        let cutoff = "2026-12-31T12:00:00Z";
        assert!(!message_after_boundary("2026-12-31T11:59:59Z", cutoff));
        assert!(!message_after_boundary("2026-12-31T15:00:00+03:00", cutoff));
        assert!(message_after_boundary("2026-12-31T12:00:01Z", cutoff));
        assert!(message_after_boundary("unknown", cutoff));
    }

    fn record(id: &str, conversation: &str, content: &str, edited_at: Option<&str>) -> DecryptedPlaintextRecord {
        DecryptedPlaintextRecord {
            message_id: id.to_string(),
            conversation_id: conversation.to_string(),
            content: content.to_string(),
            created_at: None,
            edited_at: edited_at.map(str::to_string),
        }
    }

    #[test]
    fn decrypted_plaintext_is_reused_for_later_requests() {
        // A Double Ratchet message key can be spent only once. The first
        // decrypt (e.g. the inbox preview) stores the text; every later
        // request (another list refresh, opening the chat) must get it back
        // from the vault instead of touching the ratchet again.
        let mut items: Vec<DecryptedPlaintextRecord> = Vec::new();
        assert!(remember_plaintext_in_items(&mut items, "c-1", "m-1", "Привет!", None));
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-1", None).as_deref(), Some("Привет!"));
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-1", None).as_deref(), Some("Привет!"));
        // Another conversation cannot read it, and an id must match.
        assert_eq!(find_plaintext_in_items(&items, "c-2", "m-1", None), None);
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-2", None), None);
    }

    #[test]
    fn edited_revision_does_not_reuse_stale_plaintext() {
        let mut items: Vec<DecryptedPlaintextRecord> = Vec::new();
        assert!(remember_plaintext_in_items(&mut items, "c-1", "m-1", "Старый текст", Some("2026-12-27T10:00:00Z")));
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-1", Some("2026-12-27T10:00:00Z")).as_deref(), Some("Старый текст"));
        // A newer edit has new ciphertext and must be decrypted, not served stale.
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-1", Some("2026-12-27T11:00:00Z")), None);
        assert!(remember_plaintext_in_items(&mut items, "c-1", "m-1", "Новый текст", Some("2026-12-27T11:00:00Z")));
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-1", Some("2026-12-27T11:00:00Z")).as_deref(), Some("Новый текст"));
        assert!(!remember_plaintext_in_items(&mut items, "c-1", "m-1", "Новый текст", Some("2026-12-27T11:00:00Z")));
    }

    #[test]
    fn placeholders_and_ciphertext_are_never_stored() {
        let mut items: Vec<DecryptedPlaintextRecord> = Vec::new();
        assert!(!remember_plaintext_in_items(&mut items, "c-1", "m-1", E2EE_DECRYPT_PLACEHOLDER, None));
        assert!(!remember_plaintext_in_items(&mut items, "c-1", "m-2", E2EE_REPLY_PLACEHOLDER, None));
        assert!(!remember_plaintext_in_items(&mut items, "c-1", "m-3", "   ", None));
        assert!(!remember_plaintext_in_items(&mut items, "c-1", "m-4", "OCMDE2:abcdef", None));
        assert!(items.is_empty());
        // Even a corrupted vault entry is ignored on read.
        items.push(record("m-5", "c-1", E2EE_DECRYPT_PLACEHOLDER, None));
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-5", None), None);
    }

    #[test]
    fn reply_preview_lookup_is_not_bound_to_a_conversation() {
        let items = vec![record("m-1", "c-1", "Ответ", None)];
        assert_eq!(find_plaintext_by_id_in_items(&items, "m-1").as_deref(), Some("Ответ"));
        assert_eq!(find_plaintext_by_id_in_items(&items, "m-9"), None);
    }

    #[test]
    fn vault_is_bounded_and_evicts_the_oldest_records() {
        let mut items: Vec<DecryptedPlaintextRecord> = Vec::new();
        for index in 0..(DECRYPTED_PLAINTEXT_LIMIT + 3) {
            remember_plaintext_in_items(&mut items, "c-1", &format!("m-{index}"), "текст", None);
        }
        assert_eq!(items.len(), DECRYPTED_PLAINTEXT_LIMIT);
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-0", None), None);
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-2", None), None);
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-3", None).as_deref(), Some("текст"));
        assert!(find_plaintext_in_items(&items, "c-1", &format!("m-{}", DECRYPTED_PLAINTEXT_LIMIT + 2), None).is_some());
    }
    #[test]
    fn re_touched_records_survive_vault_eviction() {
        // A message that is still on screen keeps being re-remembered on every
        // history refresh; it must be the stale entries that get evicted.
        let mut items: Vec<DecryptedPlaintextRecord> = Vec::new();
        remember_plaintext_in_items(&mut items, "c-1", "pinned", "важное", None);
        for index in 0..(DECRYPTED_PLAINTEXT_LIMIT - 1) {
            remember_plaintext_in_items(&mut items, "c-1", &format!("m-{index}"), "текст", None);
        }
        assert_eq!(items.len(), DECRYPTED_PLAINTEXT_LIMIT);
        // "pinned" is the oldest insert; re-touching it moves it to the end
        // and reports a change so the new order is persisted.
        assert!(remember_plaintext_in_items(&mut items, "c-1", "pinned", "важное", None));
        // Re-touching the record that is already last is a no-op.
        assert!(!remember_plaintext_in_items(&mut items, "c-1", "pinned", "важное", None));
        for index in 0..3 {
            remember_plaintext_in_items(&mut items, "c-1", &format!("new-{index}"), "свежий", None);
        }
        assert_eq!(items.len(), DECRYPTED_PLAINTEXT_LIMIT);
        assert_eq!(find_plaintext_in_items(&items, "c-1", "pinned", None).as_deref(), Some("важное"));
        assert_eq!(find_plaintext_in_items(&items, "c-1", "m-0", None), None);
    }
}

#[cfg(test)]
mod multi_device_routing_tests {
    use super::*;

    #[test]
    fn wrapper_selection_prefers_exact_row_and_falls_back_to_installation_key() {
        let exact = r#"OCE2E1:{"t":"local-device-key"}"#.to_string();
        let fallback = r#"OCE2E1:{"t":"local-device-key","legacy":true}"#.to_string();
        let foreign = r#"OCE2E1:{"t":"another-device-key"}"#.to_string();
        let encoded = e2ee::build_multi_envelope_v2(
            "AA==", "AA==",
            &[("foreign-row".into(), foreign.clone()), ("local-row".into(), exact.clone()), ("old-row".into(), fallback.clone())],
        ).unwrap();
        let envelope = e2ee::parse_multi_envelope(&encoded).unwrap();

        let selected = multi_wrappers_for_device(&envelope, true, "local-row", "local-device-key");
        assert_eq!(selected.first(), Some(&exact));
        assert!(selected.contains(&fallback));
        assert!(!selected.contains(&foreign));

        let fallback_only = multi_wrappers_for_device(&envelope, true, "new-row", "local-device-key");
        assert_eq!(fallback_only, vec![exact, fallback]);
        assert!(multi_wrappers_for_device(&envelope, true, "new-row", "unknown-key").is_empty());
    }

    fn session_record(conversation: &str, peer_device_id: &str, peer_device_key: &str, role: &str) -> E2eeSessionRecord {
        E2eeSessionRecord {
            conversation_id: conversation.to_string(),
            peer_device_id: peer_device_id.to_string(),
            peer_device_key: peer_device_key.to_string(),
            shared_key: String::new(),
            sender_identity_key: String::new(),
            ephemeral_key: String::new(),
            used_one_time_prekey_id: None,
            peer_public_key: String::new(),
            peer_signed_prekey_public: String::new(),
            peer_identity_public: String::new(), archived:false,
            legacy_shared_key: None,
            ratchet: None,
            double_ratchet: None,
            sent_keys: Vec::new(),
            dr_role: role.to_string(),
            established_at: String::new(),
        }
    }

    #[test]
    fn initiator_and_responder_sessions_coexist_for_the_same_remote_device() {
        // Both sides send before receiving anything: each device then holds an
        // outgoing initiator ratchet to the peer AND must keep the responder
        // ratchet built from the peer's first envelope. Keying by device id
        // alone made one overwrite the other.
        let mut sessions: Vec<E2eeSessionRecord> = Vec::new();
        let responder = upsert_device_session(&mut sessions, session_record("c-1", "peer-row", "peer-key", DR_ROLE_RESPONDER));
        let initiator = upsert_device_session(&mut sessions, session_record("c-1", "peer-row", "peer-key", DR_ROLE_INITIATOR));
        assert_ne!(responder, initiator);
        assert_eq!(sessions.len(), 2);
        // Re-inserting each role updates its own record in place.
        assert_eq!(upsert_device_session(&mut sessions, session_record("c-1", "peer-row", "peer-key", DR_ROLE_RESPONDER)), responder);
        assert_eq!(upsert_device_session(&mut sessions, session_record("c-1", "peer-row", "peer-key", DR_ROLE_INITIATOR)), initiator);
        assert_eq!(sessions.len(), 2);
        // The send path (our outgoing ratchet) only ever picks the initiator.
        assert_eq!(find_session_index_by_device_id(&sessions, "c-1", "peer-row"), Some(initiator));
        // The decrypt path sees both candidates.
        let mut candidates = session_indexes_by_device_id(&sessions, "c-1", "peer-row");
        candidates.sort();
        let mut expected = vec![responder, initiator];
        expected.sort();
        assert_eq!(candidates, expected);
        // Untouched by other conversations/devices.
        assert!(session_indexes_by_device_id(&sessions, "c-2", "peer-row").is_empty());
        assert!(session_indexes_by_device_id(&sessions, "c-1", "other-row").is_empty());
    }

    #[test]
    fn send_path_never_adopts_a_responder_session_or_shadows_it() {
        // A responder session exists (peer wrote first); our first send must
        // create a separate initiator record instead of upgrading the responder
        // one, or the peer's already-used ratchet state would be lost.
        let mut sessions: Vec<E2eeSessionRecord> = Vec::new();
        let responder = upsert_device_session(&mut sessions, session_record("c-1", "peer-row", "peer-key", DR_ROLE_RESPONDER));
        assert_eq!(find_session_index_by_device_id(&sessions, "c-1", "peer-row"), None);
        let initiator = upsert_device_session(&mut sessions, session_record("c-1", "peer-row", "peer-key", DR_ROLE_INITIATOR));
        assert_ne!(responder, initiator);
        assert_eq!(sessions[responder].dr_role, DR_ROLE_RESPONDER);
        assert_eq!(sessions[initiator].dr_role, DR_ROLE_INITIATOR);
    }

    #[test]
    fn legacy_untyped_session_stays_usable_for_both_directions() {
        // Records written before roles existed have an empty role: the send
        // path may still upgrade them, and the decrypt path considers them.
        let mut sessions: Vec<E2eeSessionRecord> = Vec::new();
        let legacy = upsert_device_session(&mut sessions, session_record("c-1", "peer-row", "peer-key", ""));
        assert_eq!(find_session_index_by_device_id(&sessions, "c-1", "peer-row"), Some(legacy));
        assert_eq!(session_indexes_by_device_id(&sessions, "c-1", "peer-row"), vec![legacy]);
        // An initiator upsert with the same key still matches the untyped
        // record only when it was explicitly adopted as initiator; a fresh
        // role-tagged record is a distinct row.
        let initiator = upsert_device_session(&mut sessions, session_record("c-1", "peer-row", "peer-key", DR_ROLE_INITIATOR));
        assert_ne!(legacy, initiator);
        assert_eq!(sessions.len(), 2);
    }

    #[test]
    fn rekey_archives_old_epochs_and_never_uses_them_for_new_send(){
        let mut old=session_record("c-1","peer-row","peer-key",DR_ROLE_INITIATOR);
        old.sent_keys.push(SentMessageKey{seq:9,key:"old-key".into(),ratchet_pub:"old-ratchet".into()});
        let mut rows=vec![old.clone(),session_record("c-1","peer-row","peer-key",DR_ROLE_RESPONDER),
            session_record("other","peer-row","peer-key",DR_ROLE_INITIATOR)];
        archive_conversation_sessions(&mut rows,"c-1").unwrap();
        assert_eq!(rows.len(),3);assert!(rows[0].archived&&rows[1].archived);assert!(!rows[2].archived);
        assert!(find_session_index_by_device_id(&rows,"c-1","peer-row").is_none());
        let next=upsert_device_session(&mut rows,session_record("c-1","peer-row","peer-key",DR_ROLE_INITIATOR));
        assert_eq!(next,3);assert_eq!(find_session_index_by_device_id(&rows,"c-1","peer-row"),Some(next));
        assert_eq!(rows[0].sent_keys[0].key,"old-key");assert_eq!(session_indexes_by_device_id(&rows,"c-1","peer-row").len(),3);
        // Pre-0.6.1 JSON omitted peer X and archive flags; deserialize without
        // removing any existing ratchets/sent keys.
        let mut legacy=serde_json::to_value(&rows[next]).unwrap();
        legacy.as_object_mut().unwrap().remove("archived");
        legacy.as_object_mut().unwrap().remove("peerIdentityPublic");
        let migrated:E2eeSessionRecord=serde_json::from_value(legacy).unwrap();
        assert!(!migrated.archived);assert!(migrated.peer_identity_public.is_empty());
    }
    #[test]
    fn session_key_binding_only_blocks_proven_mismatch() {
        let mut record=session_record("c","row","key",DR_ROLE_INITIATOR);
        record.sender_identity_key="own-current".into();record.peer_public_key="peer-sign".into();
        assert!(session_binding_current(&record,"own-current","peer-sign","peer-x").is_ok());
        assert_eq!(session_binding_current(&record,"own-changed","peer-sign","peer-x").unwrap(),SessionBinding::FreshOwnIdentity);
        assert!(session_binding_current(&record,"own-current","peer-changed","peer-x").is_err());
        record.peer_identity_public="peer-x".into();
        assert!(session_binding_current(&record,"own-current","peer-sign","peer-changed-x").is_err());
    }


    #[test]
    fn new_authenticated_x3dh_epoch_after_own_identity_rotation_is_bidirectional_and_old_keys_remain() {
        use x25519_dalek::{PublicKey,StaticSecret};
        let pubkey=|private:[u8;32]|*PublicKey::from(&StaticSecret::from(private)).as_bytes();
        let old_own=[11u8;32];let new_own=[12u8;32];let peer_identity=[21u8;32];let peer_signed=[22u8;32];
        let old_eph=[31u8;32];let new_eph=[32u8;32];
        let old_shared=e2ee::initiator_shared_secret(&old_own,&old_eph,&pubkey(peer_identity),&pubkey(peer_signed),None).unwrap();
        let mut old_send=e2ee::DoubleRatchet::initiator(&old_shared,&pubkey(peer_signed)).unwrap();
        let old_recv_shared=e2ee::responder_shared_secret(&peer_identity,&peer_signed,None,&pubkey(old_own),&pubkey(old_eph)).unwrap();
        let mut old_recv=e2ee::DoubleRatchet::responder(&old_recv_shared,&peer_signed).unwrap();
        let (seq,old_key,ratchet,prev)=old_send.next_send().unwrap();
        let old_wire=e2ee::encrypt_envelope(&old_key,"conv","old-device","old text").unwrap();
        let k=old_recv.receive(&ratchet,prev,seq).unwrap();
        assert_eq!(e2ee::decrypt_envelope(&k,"conv","old-device",&old_wire).unwrap().as_deref(),Some("old text"));
        let mut retained=session_record("conv","peer-row","peer-key",DR_ROLE_INITIATOR);
        retained.double_ratchet=Some(old_send.snapshot());
        retained.sender_identity_key="old-x".into();retained.peer_public_key="peer-sign".into();retained.peer_identity_public="peer-x".into();
        assert_eq!(session_binding_current(&retained,"new-x","peer-sign","peer-x").unwrap(),SessionBinding::FreshOwnIdentity);
        let mut records=vec![retained.clone()];records[0].archived=true;
        let new_shared=e2ee::initiator_shared_secret(&new_own,&new_eph,&pubkey(peer_identity),&pubkey(peer_signed),None).unwrap();
        let recv_shared=e2ee::responder_shared_secret(&peer_identity,&peer_signed,None,&pubkey(new_own),&pubkey(new_eph)).unwrap();
        assert_eq!(new_shared,recv_shared);assert_ne!(old_shared,new_shared);
        let mut sender=e2ee::DoubleRatchet::initiator(&new_shared,&pubkey(peer_signed)).unwrap();
        let mut receiver=e2ee::DoubleRatchet::responder(&recv_shared,&peer_signed).unwrap();
        let (seq,key,pubk,prev)=sender.next_send().unwrap();
        let wire=e2ee::encrypt_envelope(&key,"conv","device","fresh text").unwrap();
        // Restart/same-account login reloads the serialized snapshots, not a
        // new identity. Receiver and sender then continue both directions.
        sender=e2ee::DoubleRatchet::from_snapshot(&serde_json::from_slice(&serde_json::to_vec(&sender.snapshot()).unwrap()).unwrap()).unwrap();
        receiver=e2ee::DoubleRatchet::from_snapshot(&serde_json::from_slice(&serde_json::to_vec(&receiver.snapshot()).unwrap()).unwrap()).unwrap();
        let received=receiver.receive(&pubk,prev,seq).unwrap();
        assert_eq!(e2ee::decrypt_envelope(&received,"conv","device",&wire).unwrap().as_deref(),Some("fresh text"));
        let (seq,key,pubk,prev)=receiver.next_send().unwrap();
        let reply=e2ee::encrypt_envelope(&key,"conv","peer","reply").unwrap();
        let received=sender.receive(&pubk,prev,seq).unwrap();
        assert_eq!(e2ee::decrypt_envelope(&received,"conv","peer",&reply).unwrap().as_deref(),Some("reply"));
        let mut fresh=retained;fresh.sender_identity_key="new-x".into();fresh.double_ratchet=Some(sender.snapshot());
        let index=upsert_device_session(&mut records,fresh);
        assert_eq!(index,1);assert!(records[0].archived);assert!(records[0].double_ratchet.is_some());
        assert_eq!(find_session_index_by_device_id(&records,"conv","peer-row"),Some(1));
    }


    #[test]
    fn retained_prekeys_recover_consumed_epoch_without_mutating_live_ratchet(){
        use base64::Engine;
        use x25519_dalek::{PublicKey,StaticSecret};
        let pubkey=|private:[u8;32]|*PublicKey::from(&StaticSecret::from(private)).as_bytes();
        let b64=|bytes:[u8;32]|base64::engine::general_purpose::STANDARD.encode(bytes);
        let sender=[31u8;32];let eph=[32u8;32];let receiver=[41u8;32];let old_signed=[42u8;32];let otp=[43u8;32];
        let shared=e2ee::initiator_shared_secret(&sender,&eph,&pubkey(receiver),&pubkey(old_signed),Some(&pubkey(otp))).unwrap();
        let mut initiator=e2ee::DoubleRatchet::initiator(&shared,&pubkey(old_signed)).unwrap();
        let mut last=None;
        for _ in 0..18{last=Some(initiator.next_send().unwrap());}
        let (seq,key,ratchet,prev)=last.unwrap();
        let wire=WireEnvelope{d:"peer-key".into(),ik:b64(pubkey(sender)),ek:b64(pubkey(eph)),opk:Some(9),spk:b64(pubkey(old_signed)),
            s:Some(seq),dr:Some(2),r:b64(ratchet),pn:Some(prev),t:"own-key".into(),sd:"peer-row".into(),td:"own-row".into()};
        let content=e2ee::encrypt_envelope(&key,"conv","aad","retained synthetic").unwrap();
        let recv_shared=e2ee::responder_shared_secret(&receiver,&old_signed,Some(&otp),&pubkey(sender),&pubkey(eph)).unwrap();
        let mut responder=e2ee::DoubleRatchet::responder(&recv_shared,&old_signed).unwrap();
        let _=responder.receive(&ratchet,prev,seq).unwrap();
        assert!(responder.receive(&ratchet,prev,seq).is_err());
        let mut old=session_record("conv","peer-row","peer-key",DR_ROLE_RESPONDER);
        old.ephemeral_key=wire.ek.clone();old.used_one_time_prekey_id=wire.opk;old.sender_identity_key=b64(pubkey(receiver));
        old.peer_identity_public=wire.ik.clone();old.double_ratchet=Some(responder.snapshot());
        let prekeys=DevicePrekeys{signed_private:b64([44u8;32]),signed_public:b64(pubkey([44u8;32])),
            identity_private:b64(receiver),identity_public:b64(pubkey(receiver)),one_time:vec![],published:true,
            archived_one_time:vec![StoredOneTimePrekey{key_id:9,private_key:b64(otp),public_key:b64(pubkey(otp))}],
            archived_signed:vec![StoredSignedPrekey{private_key:b64(old_signed),public_key:b64(pubkey(old_signed))}],signed_created_at:None};
        let before=serde_json::to_string(&old).unwrap();
        assert_eq!(recover_retained_responder_with_prekeys(&old,&wire,"conv","aad",&content,&prekeys).as_deref(),Some("retained synthetic"));
        assert_eq!(serde_json::to_string(&old).unwrap(),before);
        let mut missing=prekeys.clone();missing.archived_one_time.clear();
        assert!(recover_retained_responder_with_prekeys(&old,&wire,"conv","aad",&content,&missing).is_none());
        let mut changed=old.clone();changed.peer_identity_public="wrong".into();
        assert!(recover_retained_responder_with_prekeys(&changed,&wire,"conv","aad",&content,&prekeys).is_none());
    }

}

#[cfg(test)]
mod forwarded_message_tests {
    use super::*;
    #[test] fn strict_forward_envelope_and_attribution(){
        let wire=encode_forwarded("hello",None).unwrap();assert_eq!(decode_forwarded(&wire).unwrap().sender_display_name,None);
        let wire=encode_forwarded("hello",Some("Example".into())).unwrap();assert_eq!(decode_forwarded(&wire).unwrap().sender_display_name.as_deref(),Some("Example"));
        for raw in [r#"OCFWD1:{"v":1,"text":"hello"}"#,r#"OCFWD1:{"v":2,"text":"hello","senderDisplayName":null}"#,r#"OCFWD1:{"v":1,"text":"hello","senderDisplayName":null,"sourceId":"secret"}"#,r#"OCFWD1:{"v":1,"text":"OCATT1:secret","senderDisplayName":null}"#]{assert!(decode_forwarded(raw).is_none());}
        assert!(encode_forwarded("hello",Some("a\nb".into())).is_err());
        for text in ["OCFWD1:fake","[Community invitation]","OCP2P-CTRL1:secret","OCATT1:secret","Message 0.6.1",E2EE_DECRYPT_PLACEHOLDER]{assert!(encode_forwarded(text,None).is_err());}
    }
    #[test] fn only_authenticated_projection_and_safe_reply(){
        let wire=encode_forwarded("text",None).unwrap();
        let mut message:MessageDto=serde_json::from_value(serde_json::json!({"id":"m","senderId":"s","content":wire,"createdAt":"now","forwarded":{"senderDisplayName":"forged"}})).unwrap();
        assert!(message.forwarded.is_none());let mut raw=message.clone();sanitize_message_for_ui(&mut raw);assert_eq!(raw.content,E2EE_DECRYPT_PLACEHOLDER);
        project_forwarded(&mut message);assert_eq!(message.content,"text");assert_eq!(message.forwarded.unwrap().sender_display_name,None);
        assert_eq!(forward_reply_text(wire),"text");
    }
}

mod attachment_forward;
