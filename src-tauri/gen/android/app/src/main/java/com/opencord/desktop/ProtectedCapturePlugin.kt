package com.opencord.desktop

import android.app.Activity
import androidx.annotation.Keep
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

/** Native-only query; it never grants capture protection on behalf of content. */
@Keep
@TauriPlugin
class ProtectedCapturePlugin(private val activity: Activity): Plugin(activity) {
  @Keep
  @Command
  fun verify(invoke: Invoke) {
    activity.runOnUiThread {
      val result = JSObject()
      result.put("secure", (activity as? MainActivity)?.protectedWindowVerified() == true)
      invoke.resolve(result)
    }
  }
}