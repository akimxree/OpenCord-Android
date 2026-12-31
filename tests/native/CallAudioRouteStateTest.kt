package com.opencord.desktop

// Plain JVM regression fixture for actual/selected output separation and
// proximity lifecycle. No Android device or sensor is accessed here.
fun main() {
  val p = CallAudioRouteState()
  check(!p.needsProximity)
  p.configure(true, true)
  check(!p.needsProximity)
  p.begin()
  p.observe("earpiece")
  check(!p.needsProximity) // preparing/ringing cannot blank the screen
  p.configure(true, true)
  check(p.needsProximity)
  p.choose("speaker", true)
  check(p.pending && p.selected == "speaker" && p.actual == "earpiece")
  check(!p.needsProximity) // immediate release before the hardware switches
  p.observe("earpiece")
  check(p.pending)
  p.observe("speaker")
  check(!p.pending && p.actual == "speaker" && !p.needsProximity)
  p.choose("earpiece", true)
  check(p.pending && !p.needsProximity)
  p.observe("earpiece")
  check(!p.pending && p.needsProximity)
  p.configure(true, false)
  check(!p.needsProximity) // camera or screen share
  p.configure(true, true)
  check(p.needsProximity)
  p.choose("headset", false)
  check(p.error && p.selected == "earpiece" && p.needsProximity)
  p.choose("headset", true)
  check(p.pending && !p.needsProximity)
  check(p.timeout())
  check(p.selected == "auto" && p.error && !p.pending)
  p.observe("earpiece")
  check(p.needsProximity)
  p.choose("headset", true)
  p.observe("headset")
  check(!p.pending && p.actual == "headset" && !p.needsProximity)
  check(p.observe("speaker")) // external headset disconnected
  check(p.selected == "auto" && p.error && !p.needsProximity)
  p.observe("earpiece")
  check(p.needsProximity)
  p.configure(false, false) // connecting/reconnecting/hanging up
  check(!p.needsProximity)
  p.release()
  check(!p.prepared && !p.needsProximity && p.actual == "unknown")
  p.observe("earpiece") // a late OS event cannot re-acquire
  check(p.actual == "unknown" && !p.needsProximity)
  p.begin()
  check(!p.error && p.selected == "auto" && !p.needsProximity)
  println("Call audio route/proximity state: 24 checks passed")
}
