package com.opencord.desktop

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/** Receives FCM messages while the app process is backgrounded or recreated. */
class OpenCordFirebaseMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        super.onNewToken(token)
        // Persist token until the authenticated OpenCord client registers it with the API.
        getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().putString(KEY_FCM_TOKEN, token).apply()
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        val data = message.data
        val title = message.notification?.title
            ?: data["title"]
            ?: getString(R.string.app_name)
        val body = message.notification?.body
            ?: data["body"]
            ?: data["message"]
            ?: return
        val conversationId = data["conversationId"] ?: data["conversation_id"]
        // The server already suppresses active dialogs; this foreground guard
        // covers the short window before the heartbeat reaches the API.
        if (MainActivity.isForeground || data["suppress"] == "true") {
            conversationId?.let { id ->
                val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                manager.cancel(id.hashCode())
            }
            return
        }
        showNotification(title, body, conversationId)
    }

    private fun showNotification(title: String, body: String, conversationId: String?) {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Сообщения", NotificationManager.IMPORTANCE_HIGH)
            )
        }
        val intent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            conversationId?.let { putExtra("opencord_conversation_id", it) }
        }
        val pendingIntent = intent?.let {
            PendingIntent.getActivity(
                this, conversationId?.hashCode() ?: 0, it,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()
        manager.notify((conversationId ?: body).hashCode(), notification)
    }

    companion object {
        const val PREFS = "opencord_push"
        const val KEY_FCM_TOKEN = "fcm_token"
        private const val CHANNEL_ID = "opencord_messages"
    }
}
