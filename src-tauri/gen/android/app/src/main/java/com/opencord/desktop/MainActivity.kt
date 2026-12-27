package com.opencord.desktop

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.content.Context
import android.content.Intent
import com.google.firebase.messaging.FirebaseMessaging
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

class MainActivity : TauriActivity() {
  override fun onResume() {
    super.onResume()
    isForeground = true
  }

  override fun onPause() {
    isForeground = false
    super.onPause()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    storePendingConversation(intent)
    super.onCreate(savedInstanceState)
    // The WebView is resized by the system when the IME opens; the web shell follows
    // visualViewport so the header stays fixed and only the chat area shrinks.
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    requestNotificationPermissionIfNeeded()
    FirebaseMessaging.getInstance().token
    .addOnSuccessListener { token ->
        saveFcmToken(token)
    }
    .addOnFailureListener { error ->
        android.util.Log.e("OpenCordPush", "FCM token retrieval failed", error)
    }
  }

  override fun onNewIntent(intent: Intent) {
    setIntent(intent)
    storePendingConversation(intent)
    super.onNewIntent(intent)
  }

  private fun storePendingConversation(intent: Intent?) {
    val conversationId = (intent?.getStringExtra(EXTRA_CONVERSATION_ID)
      ?: intent?.getStringExtra("conversationId")
      ?: intent?.getStringExtra("conversation_id"))?.trim().orEmpty()
    if (conversationId.isNotEmpty()) {
      getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        .edit().putString(KEY_PENDING_CONVERSATION_ID, conversationId).apply()
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webView.addJavascriptInterface(PushTokenBridge(this), "OpenCordPush")
  }

  private class PushTokenBridge(private val context: Context) {
    @JavascriptInterface
    fun getDeviceLabel(): String = "${Build.MANUFACTURER} ${Build.MODEL}".trim()

    @JavascriptInterface
    fun clearConversationNotifications(conversationId: String) {
      if (conversationId.isBlank()) return
      val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
      manager.cancel(conversationId.hashCode())
    }

    @JavascriptInterface
    fun getToken(): String = context.getSharedPreferences(
      OpenCordFirebaseMessagingService.PREFS, Context.MODE_PRIVATE
    ).getString(OpenCordFirebaseMessagingService.KEY_FCM_TOKEN, "") ?: ""

    @JavascriptInterface
    fun getPendingConversationId(): String = context.getSharedPreferences(
      PREFS, Context.MODE_PRIVATE
    ).getString(KEY_PENDING_CONVERSATION_ID, "") ?: ""

    @JavascriptInterface
    fun clearPendingConversationId() {
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        .edit().remove(KEY_PENDING_CONVERSATION_ID).apply()
    }
  }

  companion object {
    @Volatile
    var isForeground: Boolean = false
    private const val PREFS = "opencord_push"
    private const val KEY_PENDING_CONVERSATION_ID = "pending_conversation_id"
    private const val EXTRA_CONVERSATION_ID = "opencord_conversation_id"
  }

  private fun requestNotificationPermissionIfNeeded() {
    if (Build.VERSION.SDK_INT >= 33 &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
      ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 7401)
    }
  }

  private fun saveFcmToken(token: String) {
    if (token.isBlank()) return

    getSharedPreferences(
        OpenCordFirebaseMessagingService.PREFS,
        Context.MODE_PRIVATE
    ).edit()
        .putString(OpenCordFirebaseMessagingService.KEY_FCM_TOKEN, token)
        .apply()
  }
}
