package com.opencord.desktop

/** Pure call-route policy, independent of Android services for regression tests. */
internal class CallAudioRouteState {
  companion object {
    val selectable = setOf("auto", "speaker", "earpiece", "headset")
    val actualRoutes = setOf("speaker", "earpiece", "headset", "unknown")
  }
  var prepared = false; private set
  var connected = false; private set
  var audioOnly = false; private set
  var selected = "auto"; private set
  var actual = "unknown"; private set
  var pending = false; private set
  var error = false; private set

  fun begin() {
    prepared = true
    connected = false
    audioOnly = false
    selected = "auto"
    actual = "unknown"
    pending = false
    error = false
  }

  fun configure(isConnected: Boolean, isAudioOnly: Boolean) {
    connected = prepared && isConnected
    audioOnly = connected && isAudioOnly
  }

  fun choose(route: String, accepted: Boolean) {
    if (!prepared || route !in selectable) return
    if (!accepted) {
      error = true
      return
    }
    selected = route
    pending = route != "auto"
    error = false
  }

  /** Return true if a confirmed/manual route was lost and needs auto fallback. */
  fun observe(route: String): Boolean {
    actual = if (prepared && route in actualRoutes) route else "unknown"
    if (!prepared || selected == "auto") return false
    if (selected == actual) { pending = false; return false }
    if (!pending) {
      fallback()
      return true
    }
    return false
  }

  fun timeout(): Boolean {
    if (!pending) return false
    fallback()
    return true
  }

  private fun fallback() {
    selected = "auto"
    pending = false
    error = true
  }

  val needsProximity: Boolean get() = prepared && connected && audioOnly && !pending &&
    actual == "earpiece" && (selected == "auto" || selected == "earpiece")

  fun release() {
    prepared = false; connected = false; audioOnly = false
    selected = "auto"; actual = "unknown"; pending = false; error = false
  }
}
