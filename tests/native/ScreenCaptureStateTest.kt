package com.opencord.desktop

// Compiles as a plain JVM test with ScreenCaptureState.kt; no Android runtime or
// permission prompts needed. Explicitly exercise stale permission/worker races.
fun main() {
  val state = ScreenCaptureState()
  val a = "a".repeat(32)
  val b = "b".repeat(32)
  val c = "c".repeat(32)
  check(!state.begin("not a token"))
  check(state.begin(a))
  check(!state.begin(b))
  check(state.status(a) == "pending")
  check(state.cancel(a) == "pending")
  check(state.begin(b))
  check(!state.transition(a, "pending", "starting"))
  check(state.cancel(a) == null)
  check(state.status(b) == "pending")
  check(state.transition(b, "pending", "starting"))
  val portrait = state.resize(b)!!
  check(state.shouldEncode(b, portrait, 1000))
  check(state.publish(b, portrait, "first-frame", 1000))
  check(!state.shouldEncode(b, portrait, 1100)) // recent unconsumed frame
  check(state.shouldEncode(b, portrait, 1250)) // refresh stalled latest frame
  check(state.takeFrame(b).isEmpty()) // permission has not been fully installed
  check(state.transition(b, "starting", "active"))
  check(state.takeFrame(b) == "first-frame")
  check(state.shouldEncode(b, portrait, 1100)) // consumer pulled it
  check(state.takeFrame(b).isEmpty())
  val landscape = state.resize(b)!!
  check(!state.publish(b, portrait, "old-size-frame"))
  check(!state.shouldEncode(b, portrait, 2000))
  check(state.publish(b, landscape, "new-size-frame"))
  check(state.takeFrame(a).isEmpty())
  check(state.takeFrame(b) == "new-size-frame")
  check(state.cancel(b) == "active")
  check(!state.publish(b, landscape, "late-worker-frame"))
  check(!state.shouldEncode(b, landscape, 3000))
  check(!state.begin(c)) // teardown still in progress
  check(state.finish(b, "idle"))
  check(state.begin(c))
  check(!state.finish(b, "idle"))
  check(state.status(c) == "pending")
  check(state.finish(c, "denied"))
  check(state.begin(a))
  check(state.status(a) == "pending")
  println("Native session state: 35 checks passed")
}
