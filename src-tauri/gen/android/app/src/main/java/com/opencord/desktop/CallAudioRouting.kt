package com.opencord.desktop

import android.app.Activity
import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock

/**
 * Owns Android's communication route for one call. A successful request is not
 * the same as a confirmed device: observe AudioManager's selected route and
 * report failure/fallback rather than pretending the user is on that device.
 */
internal class CallAudioRouting(
  private val activity: Activity,
  private val changed: () -> Unit,
) {
  private val audio = activity.getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private val power = activity.getSystemService(Context.POWER_SERVICE) as PowerManager
  private val main = Handler(Looper.getMainLooper())
  private val policy = CallAudioRouteState()
  private var previousSpeaker = false
  private var previousVolumeStream = AudioManager.USE_DEFAULT_STREAM_TYPE
  private var proximity: PowerManager.WakeLock? = null
  private var modernObserver: AutoCloseable? = null
  private var deviceObserverRegistered = false
  private var verifyUntil = 0L
  private var published = ""
  private var generation = 0L
  private var disposed = false

  private val devices = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) { refresh() }
    override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) { refresh() }
  }
  private val poll = object : Runnable {
    override fun run() {
      synchronized(this@CallAudioRouting) {
        if (!policy.prepared) return
        refresh()
        main.postDelayed(this, if (policy.pending) 200 else 1000)
      }
    }
  }

  @android.annotation.TargetApi(31)
  private class ModernObserver(private val audio: AudioManager, activity: Activity, changed: () -> Unit) : AutoCloseable {
    private val listener = AudioManager.OnCommunicationDeviceChangedListener { changed() }
    init { audio.addOnCommunicationDeviceChangedListener(activity.mainExecutor, listener) }
    override fun close() { audio.removeOnCommunicationDeviceChangedListener(listener) }
  }

  @Suppress("DEPRECATION")
  @Synchronized fun prepare(): Boolean {
    if (disposed) return false
    if (policy.prepared) return true
    try {
      // Never compete with a real cellular call. Android mode is global and
      // MODE_IN_CALL is reserved to the telephony service.
      val mode = audio.mode
      if (mode == AudioManager.MODE_IN_CALL) return false
      previousSpeaker = audio.isSpeakerphoneOn
      previousVolumeStream = activity.volumeControlStream
      generation += 1
      audio.mode = AudioManager.MODE_IN_COMMUNICATION
      policy.begin()
      val activeGeneration = generation
      main.post {
        synchronized(this) {
          if (policy.prepared && generation == activeGeneration) activity.volumeControlStream = AudioManager.STREAM_VOICE_CALL
        }
      }
      runCatching { audio.registerAudioDeviceCallback(devices, main); deviceObserverRegistered = true }
      if (Build.VERSION.SDK_INT >= 31) runCatching { modernObserver = ModernObserver(audio, activity) { refresh() } }
      // The WebRTC device is created after prepare; establish comm mode before
      // the browser opens any microphone or playback stream.
      applyRoute("auto")
      refresh()
      main.removeCallbacks(poll)
      main.postDelayed(poll, 200)
      return true
    } catch (_: RuntimeException) {
      release()
      return false
    }
  }

  @Synchronized fun configure(connected: Boolean, audioOnly: Boolean) {
    if (disposed || !policy.prepared) return
    val becomingConnected = connected && !policy.connected
    policy.configure(connected, audioOnly)
    if (becomingConnected) {
      // Chromium may select its default device while opening the microphone.
      // Reassert the call's route once when the connection is established.
      select(policy.selected)
    } else refresh()
  }

  @Synchronized fun select(route: String): Boolean {
    if (disposed || !policy.prepared || route !in CallAudioRouteState.selectable) return false
    val accepted = runCatching {
      if (audio.mode == AudioManager.MODE_IN_CALL) false
      else {
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        applyRoute(route)
      }
    }.getOrDefault(false)
    policy.choose(route, accepted)
    verifyUntil = if (policy.pending) SystemClock.elapsedRealtime() + 4000 else 0
    refresh()
    // Release proximity immediately if a speaker/headset route is pending,
    // even while Android still reports the old earpiece.
    main.removeCallbacks(poll)
    main.postDelayed(poll, 200)
    return accepted
  }

  @Suppress("DEPRECATION")
  private fun applyRoute(route: String): Boolean {
    if (Build.VERSION.SDK_INT >= 31) {
      if (route == "auto") { audio.clearCommunicationDevice(); return true }
      val available = audio.availableCommunicationDevices
      val target = when (route) {
        "speaker" -> available.firstOrNull { category(it.type) == "speaker" }
        "earpiece" -> available.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
        "headset" -> available.filter { category(it.type) == "headset" }.minByOrNull {
          when (it.type) {
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE -> 0
            AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_HEARING_AID -> 1
            else -> 2
          }
        }
        else -> null
      }
      return target != null && audio.setCommunicationDevice(target)
    }
    // Before Android 12 there is no way to force an earpiece with a plugged-in
    // wired headset; report that limitation rather than claim false success.
    val available = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
    val wired = available.any { isWired(it.type) }
    val bluetooth = available.any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
    if (route == "headset" && !wired && !bluetooth) return false
    if (route == "earpiece" && (wired || available.none { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE })) return false
    val useSco = bluetooth && !wired && route in setOf("auto", "headset")
    if (useSco) {
      audio.startBluetoothSco()
      audio.isBluetoothScoOn = true
    } else {
      audio.isBluetoothScoOn = false
      audio.stopBluetoothSco()
    }
    audio.isSpeakerphoneOn = route == "speaker"
    return true
  }

  private fun isWired(type: Int): Boolean = type in setOf(
    AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
    AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE,
  )

  private fun category(type: Int): String = when {
    type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER || type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE -> "speaker"
    type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "earpiece"
    isWired(type) || type in setOf(AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET,
      AudioDeviceInfo.TYPE_HEARING_AID, AudioDeviceInfo.TYPE_BLE_SPEAKER) -> "headset"
    else -> "unknown"
  }

  @Suppress("DEPRECATION")
  private fun actualRoute(): String {
    if (audio.mode != AudioManager.MODE_IN_COMMUNICATION) return "unknown"
    if (Build.VERSION.SDK_INT >= 31) return audio.communicationDevice?.let { category(it.type) } ?: "unknown"
    val available = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
    return when {
      audio.isSpeakerphoneOn -> "speaker"
      audio.isBluetoothScoOn || available.any { isWired(it.type) } -> "headset"
      available.any { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE } -> "earpiece"
      else -> "unknown"
    }
  }

  @Synchronized private fun refresh() {
    if (!policy.prepared) return
    // Chromium can temporarily release its communication mode when replacing
    // a microphone. Reassert only our live call after a normal-mode reset.
    if (policy.connected && runCatching { audio.mode == AudioManager.MODE_NORMAL }.getOrDefault(false)) {
      val restored = runCatching { audio.mode = AudioManager.MODE_IN_COMMUNICATION; applyRoute(policy.selected) }.getOrDefault(false)
      policy.choose(policy.selected, restored)
      verifyUntil = if (policy.pending) SystemClock.elapsedRealtime() + 4000 else 0
    }
    val actual = runCatching { actualRoute() }.getOrDefault("unknown")
    val lost = policy.observe(actual)
    val timeout = policy.pending && SystemClock.elapsedRealtime() >= verifyUntil && policy.timeout()
    if (lost || timeout) {
      // A disconnected/unavailable target or rejected async request must not
      // stay selected. Let Android choose a safe fallback.
      runCatching { applyRoute("auto") }
      policy.observe(runCatching { actualRoute() }.getOrDefault("unknown"))
    }
    updateProximity()
    publish()
  }

  private fun updateProximity() {
    if (!policy.needsProximity) {
      releaseProximity()
      return
    }
    runCatching {
      if (!power.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) return
      val lock = proximity ?: power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "OpenCord:CallProximity")
        .apply { setReferenceCounted(false) }.also { proximity = it }
      if (!lock.isHeld) lock.acquire()
    }
  }

  private fun releaseProximity() {
    // Immediate release on video/share/route change/hangup; do not wait until
    // the sensor is uncovered, because the user may need the screen now.
    runCatching { proximity?.let { if (it.isHeld) it.release() } }
    proximity = null
  }

  private fun publish() {
    val value = state()
    if (value != published) {
      published = value
      runCatching { changed() }
    }
  }

  @Suppress("DEPRECATION")
  private fun availableRoutes(): Set<String> = runCatching {
    val routes = linkedSetOf("auto")
    if (Build.VERSION.SDK_INT >= 31) {
      for (device in audio.availableCommunicationDevices) {
        val route = category(device.type)
        if (route != "unknown") routes.add(route)
      }
    } else {
      val devices = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
      val wired = devices.any { isWired(it.type) }
      if (devices.any { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }) routes.add("speaker")
      if (!wired && devices.any { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }) routes.add("earpiece")
      if (wired || devices.any { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO }) routes.add("headset")
    }
    routes
  }.getOrDefault(linkedSetOf("auto"))
  @Synchronized fun state(): String =
    """{"selected":"${policy.selected}","actual":"${policy.actual}","pending":${policy.pending},"error":${policy.error},"proximity":${proximity?.isHeld == true},"available":[${availableRoutes().joinToString(",") { "\"$it\"" }}]}"""

  @Suppress("DEPRECATION")
  @Synchronized fun release() {
    releaseProximity()
    if (!policy.prepared) return
    policy.release()
    generation += 1
    val releaseGeneration = generation
    verifyUntil = 0
    main.removeCallbacks(poll)
    runCatching { modernObserver?.close() }; modernObserver = null
    if (deviceObserverRegistered) runCatching { audio.unregisterAudioDeviceCallback(devices) }
    deviceObserverRegistered = false
    runCatching {
      if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice()
      else {
        audio.isBluetoothScoOn = false
        audio.stopBluetoothSco()
        audio.isSpeakerphoneOn = previousSpeaker
      }
    }
    runCatching {
      // Do not change a cellular call's mode. Releasing our client mode is
      // safe even if another application's communication route takes over.
      // MODE_NORMAL releases this client request; it does not take telephony mode.
      audio.mode = AudioManager.MODE_NORMAL
    }
    main.post {
      synchronized(this) {
        if (!policy.prepared && generation == releaseGeneration) activity.volumeControlStream = previousVolumeStream
      }
    }
    publish()
  }

  @Synchronized fun dispose() {
    disposed = true
    release()
  }
}
