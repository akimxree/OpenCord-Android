#[cfg(target_os = "android")]
use tauri::{Manager, plugin::{Builder, PluginHandle, TauriPlugin}};
#[cfg(target_os = "android")]
struct AndroidCapture(PluginHandle<tauri::Wry>);
#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct CaptureStatus { secure: bool }

#[cfg(target_os = "android")]
pub(crate) fn init() -> TauriPlugin<tauri::Wry> {
    Builder::new("protected-capture")
        .setup(|app, api| {
            // Fail closed on missing registration, without breaking ordinary chat.
            if let Ok(handle)=api.register_android_plugin("com.opencord.desktop","ProtectedCapturePlugin") {
                app.manage(AndroidCapture(handle));
            }
            Ok(())
        }).build()
}
#[cfg(target_os = "android")]
pub(crate) async fn protected_capture_verify(window:tauri::WebviewWindow)->Result<bool,String> {
    if window.label()!="main" { return Ok(false); }
    let Some(state)=window.app_handle().try_state::<AndroidCapture>() else {return Ok(false);};
    let handle=state.0.clone();
    match tokio::time::timeout(std::time::Duration::from_secs(2), handle.run_mobile_plugin_async::<CaptureStatus>("verify", ())).await {
        Ok(Ok(response))=>Ok(response.secure),
        _=>Ok(false),
    }
}
#[cfg(not(target_os = "android"))]
pub(crate) async fn protected_capture_verify(_window:tauri::WebviewWindow)->Result<bool,String> { Ok(false) }