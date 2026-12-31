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
  private var publishedAt = 0L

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
    if (id != requestId || (state != "starting" && state != "active")) return null
    generation += 1
    frame = ""
    return generation
  }

  // Skip expensive JPEG encoding while a recent frame is still unconsumed.
  // Refresh pending content periodically so a slow/hidden renderer obtains
  // a recent frame rather than draining an old queue.
  @Synchronized fun shouldEncode(requestId: String, sizeGeneration: Long, now: Long): Boolean =
    id == requestId && generation == sizeGeneration && (state == "starting" || state == "active") &&
      (frame.isEmpty() || now - publishedAt >= 250)

  @Synchronized fun publish(requestId: String, sizeGeneration: Long, value: String, now: Long = 0L): Boolean {
    if (id != requestId || generation != sizeGeneration || (state != "starting" && state != "active")) return false
    frame = value
    publishedAt = now
    return true
  }

  @Synchronized fun takeFrame(requestId: String): String {
    if (id != requestId || state != "active") return ""
    return frame.also { frame = "" }
  }
}
