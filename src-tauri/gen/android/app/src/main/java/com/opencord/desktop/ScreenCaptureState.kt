package com.opencord.desktop

/**
 * Single native projection session. All changes to the permission state and
 * framebuffer are scoped to a request ID (and, for frames, resize generation).
 * Kept independent of Android APIs so race/permission checks can be unit tested.
 */
internal class ScreenCaptureState {
  private var id: String? = null
  private var state = "idle"
  private var generation = 0L
  private var frame = ""

  @Synchronized fun begin(requestId: String): Boolean {
    if (!requestId.matches(Regex("[0-9a-f]{32}")) || state in setOf("pending", "starting", "active", "stopping")) return false
    id = requestId
    state = "pending"
    generation += 1
    frame = ""
    return true
  }

  @Synchronized fun status(requestId: String): String = if (id == requestId) state else "idle"
  @Synchronized fun stoppingId(): String? = if (state == "stopping") id else null
  @Synchronized fun currentId(): String? = id

  @Synchronized fun transition(requestId: String, expected: String, next: String): Boolean {
    if (id != requestId || state != expected) return false
    state = next
    if (next != "active" && next != "starting") frame = ""
    return true
  }

  /** Return the previous state to determine whether Android has a running service. */
  @Synchronized fun cancel(requestId: String): String? {
    if (id != requestId) return null
    val previous = state
    state = when (state) {
      "starting", "active", "stopping" -> "stopping"
      else -> "idle"
    }
    frame = ""
    generation += 1
    return previous
  }

  @Synchronized fun finish(requestId: String, finalState: String): Boolean {
    if (id != requestId) return false
    state = finalState
    generation += 1
    frame = ""
    return true
  }

  @Synchronized fun resize(requestId: String): Long? {
    if (id != requestId || state !in setOf("starting", "active")) return null
    generation += 1
    frame = ""
    return generation
  }

  @Synchronized fun publish(requestId: String, sizeGeneration: Long, value: String): Boolean {
    if (id != requestId || generation != sizeGeneration || state !in setOf("starting", "active")) return false
    frame = value
    return true
  }

  @Synchronized fun takeFrame(requestId: String): String {
    if (id != requestId || state != "active") return ""
    return frame.also { frame = "" }
  }
}
