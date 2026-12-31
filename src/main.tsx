import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles/globals.css";
import "./styles/sheets.css";
import "./styles/shell-v3.css";
import "./styles/feature-views.css";
import "./styles/redesign-060.css";

class AppErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  render() {
    if (this.state.error) {
      return React.createElement("pre", { id: "fatal-error", style: { padding: 24, color: "#ffb4b4", background: "#111", whiteSpace: "pre-wrap", font: "12px monospace" } }, `OpenCord UI error:\n${this.state.error.message}\n${this.state.error.stack ?? ""}`);
    }
    return this.props.children;
  }
}

function showWindowError(message: string) {
  // Chromium's ResizeObserver loop guard fires a benign window "error" event
  // when layout observers settle a frame late; it is not an app failure.
  if (/ResizeObserver loop/.test(message)) return;
  if (document.getElementById("fatal-error")) return;
  const pre = document.createElement("pre");
  pre.id = "fatal-error";
  pre.style.cssText = "padding:24px;color:#ffb4b4;background:#111;white-space:pre-wrap;font:12px monospace";
  pre.textContent = `OpenCord UI error:\n${message}`;
  document.body.appendChild(pre);
}
window.addEventListener("error", (event) => showWindowError(`${event.message}\n${event.error?.stack ?? ""}`));
window.addEventListener("unhandledrejection", (event) => showWindowError(`${String(event.reason)}\n${event.reason?.stack ?? ""}`));

// Android WebView resizes its visible area when the software keyboard opens.
// Tie the app shell to the actually visible area instead of the layout viewport.
let maxLayoutHeight = 0; let lastViewportWidth = 0;
const androidViewport = () => new URLSearchParams(location.search).get("platform") !== "desktop" && (/Android/i.test(navigator.userAgent) || new URLSearchParams(location.search).get("platform") === "android" || (!!(window as any).OpenCordPush || !!(window as any).OpenCordAudio));
document.documentElement.dataset.ocPlatform=androidViewport()?"android":"desktop";
function syncNativeInsets() {
  // Native insets are a read-only numeric fallback for WebViews whose
  // CSS env() values don't reflect the system bars. Always take max(native,
  // CSS env) in CSS, so the two sources never count the same inset twice.
  const bridge = (window as any).OpenCordInsets;
  if (!bridge?.getInsets) return;
  try {
    const insets = JSON.parse(bridge.getInsets());
    for (const edge of ['top', 'right', 'bottom', 'left']) {
      const px = insets?.[edge];
      if (typeof px === 'number' && Number.isFinite(px) && px >= 0)
        document.documentElement.style.setProperty('--oc-native-inset-' + edge, px + 'px');
    }
  } catch { /* Older native versions still fall back to CSS env(). */ }
}
function syncVisibleViewport() {
  if (!androidViewport()) return;
  const layoutHeight = window.innerHeight;
  const visual = window.visualViewport;
  const visualHeight = visual ? visual.height : layoutHeight;
  // IME panning can change the visible origin without changing the layout
  // viewport, unlike ordinary browser/mobile-emulation resize. Pin the
  // shell and its fixed overlays to the same visible rectangle.
  const unzoomed = !visual || Math.abs(visual.scale - 1) < 0.01;
  const visualWidth = unzoomed && visual ? Math.min(window.innerWidth, visual.width) : window.innerWidth;
  const offsetTop = unzoomed && visual ? Math.max(0, visual.offsetTop) : 0;
  const offsetLeft = unzoomed && visual ? Math.max(0, visual.offsetLeft) : 0;
  const height = Math.max(1, Math.round(Math.min(layoutHeight, visualHeight)));
  if (Math.abs(window.innerWidth-lastViewportWidth)>64) { maxLayoutHeight=height; lastViewportWidth=window.innerWidth; } if (height > maxLayoutHeight) maxLayoutHeight = height;
  const inputFocused = document.activeElement?.matches("textarea,input,[contenteditable=true]"); const keyboardInset = inputFocused ? Math.max(0, Math.round(maxLayoutHeight - height)) : 0;
  const root = document.documentElement;
  root.style.setProperty('--oc-viewport-height', height + 'px');
  root.style.setProperty('--oc-viewport-width', Math.max(1, Math.round(visualWidth)) + 'px');
  root.style.setProperty('--oc-viewport-top', offsetTop + 'px');
  root.style.setProperty('--oc-viewport-left', offsetLeft + 'px');
  root.style.setProperty('--oc-keyboard-inset', keyboardInset + 'px');
  root.classList.toggle('oc-keyboard-open', keyboardInset > 80);
  root.classList.toggle('oc-compact-viewport', height <= 420);
  window.dispatchEvent(new CustomEvent('oc-viewport-change', { detail: { height, keyboardInset } }));
}

if (androidViewport()) {
  syncNativeInsets();
  syncVisibleViewport();
  window.addEventListener("opencord-native-insets", syncNativeInsets);
  window.addEventListener("pageshow", syncNativeInsets, { passive: true });
  window.addEventListener('resize', syncVisibleViewport, { passive: true });
  window.addEventListener('orientationchange', syncVisibleViewport, { passive: true });
  window.addEventListener('pageshow', syncVisibleViewport, { passive: true });
  const viewport = window.visualViewport;
  if (viewport) {
    viewport.addEventListener('resize', syncVisibleViewport, { passive: true });
    viewport.addEventListener('scroll', syncVisibleViewport, { passive: true });
  }
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);
