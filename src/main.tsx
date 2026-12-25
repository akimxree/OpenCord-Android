import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles/globals.css";
import "./styles/sheets.css";
import "./styles/shell-v3.css";
import "./styles/feature-views.css";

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

// Android WebView may resize its visual viewport when the software keyboard opens.
// Keep the app shell tied to the actually visible area instead of the layout viewport.
// Keep the Android app shell tied to the stable WebView window height.
function syncVisibleViewport() {
  if (!/Android/i.test(navigator.userAgent)) return;

  const height = window.innerHeight;
  document.documentElement.style.setProperty(
    "--oc-viewport-height",
    `${Math.max(1, Math.round(height))}px`
  );
}

if (/Android/i.test(navigator.userAgent)) {
  syncVisibleViewport();

  window.addEventListener("resize", syncVisibleViewport, { passive: true });
  window.addEventListener("orientationchange", syncVisibleViewport, { passive: true });
  window.addEventListener("pageshow", syncVisibleViewport, { passive: true });
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);
