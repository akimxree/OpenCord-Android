declare global {
  interface Window {
    OpenCordScreen?: {
      request: (id: string) => boolean;
      status: (id: string) => string;
      takeFrame: (id: string) => string;
      stop: (id: string) => void;
    };
  }
}

export const ANDROID_SCREEN_FPS = 20;
const FRAME_EVENT = 'opencord-screen-frame';
const CAPTURE_ERROR = 'call.shareUnavailable';

/** MediaProjection approval is performed by Android itself, never the web UI. */
export async function captureAndroidScreen(signal: AbortSignal): Promise<{ stream: MediaStream; stop: () => void }> {
  const bridge = window.OpenCordScreen;
  if (!bridge || signal.aborted) throw new Error(CAPTURE_ERROR);
  // A grant, frame, and stop all belong to one specific capture attempt.
  // Never reuse an earlier system permission or let late cleanup affect a retry.
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context || typeof canvas.captureStream !== 'function') throw new Error(CAPTURE_ERROR);

  let stream: MediaStream | null = null;
  let track: MediaStreamTrack | null = null;
  let timer: number | null = null;
  let stopped = false;
  let busy = false;
  let requested = false;
  let lastImage: HTMLImageElement | null = null;
  let lastPaintAt = 0;
  let resolveFirst!: (result: { stream: MediaStream; stop: () => void }) => void;
  let rejectFirst!: (reason: Error) => void;
  const first = new Promise<{ stream: MediaStream; stop: () => void }>((resolve, reject) => {
    resolveFirst = resolve;
    rejectFirst = reject;
  });
  const permissionDeadline = Date.now() + 120_000;
  let firstFrameDeadline = 0;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) window.clearInterval(timer);
    window.removeEventListener(FRAME_EVENT, wake);
    signal.removeEventListener('abort', stop);
    // Native failures must not leave the local track or event pump running.
    if (requested) {
      try { bridge.stop(id); } catch { /* the bridge may already be gone */ }
    }
    stream?.getTracks().forEach(item => item.stop());
    lastImage = null;
    rejectFirst(new Error(CAPTURE_ERROR));
  };
  const terminate = () => {
    const ended = track;
    stop();
    // Programmatic stop() does not fire a track's ended event. Deliver one
    // notification for a system/UI revocation so the call restores its camera.
    if (ended) ended.dispatchEvent(new Event('ended'));
  };
  const imageFrom = (encoded: string) => new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = 'data:image/jpeg;base64,' + encoded;
  });
  const requestCanvasFrame = () => {
    // Explicit frame requests also work when background WebView timers are throttled.
    try { (track as CanvasCaptureMediaStreamTrack | null)?.requestFrame?.(); } catch { /* use normal canvas capture */ }
  };
  const pump = async () => {
    if (stopped) return;
    let status: string;
    try { status = bridge.status(id); } catch { terminate(); return; }
    if (!['pending', 'starting', 'active'].includes(status)) { terminate(); return; }
    if (!stream && Date.now() >= (firstFrameDeadline || permissionDeadline)) { terminate(); return; }
    if (status !== 'active') return;
    if (!firstFrameDeadline) firstFrameDeadline = Date.now() + 10_000;
    if (busy) return;
    busy = true;
    try {
      const encoded = bridge.takeFrame(id);
      if (!encoded) {
        // Static slides may emit no new ImageReader frame. Refresh the last
        // approved frame periodically so a newly attached RTP sender receives it.
        if (lastImage && Date.now() - lastPaintAt >= 900) {
          requestCanvasFrame();
          context.drawImage(lastImage, 0, 0);
          lastPaintAt = Date.now();
        }
        return;
      }
      if (encoded.length > 8_000_000) return;
      let image: HTMLImageElement;
      try { image = await imageFrom(encoded); } catch { return; } // skip malformed frames, including the first
      if (stopped) return;
      if (bridge.status(id) !== 'active') { terminate(); return; }
      if (!image.width || !image.height || image.width > 1280 || image.height > 1280) return;
      if (canvas.width !== image.width || canvas.height !== image.height) {
        canvas.width = image.width; canvas.height = image.height;
      }
      requestCanvasFrame();
      context.drawImage(image, 0, 0);
      lastImage = image;
      lastPaintAt = Date.now();
      if (!stream) {
        stream = canvas.captureStream(ANDROID_SCREEN_FPS);
        track = stream.getVideoTracks()[0] ?? null;
        if (!track) { terminate(); return; }
        track.addEventListener('ended', stop, { once: true });
        requestCanvasFrame();
        context.drawImage(image, 0, 0);
        resolveFirst({ stream, stop });
      }
    } catch { terminate(); }
    finally { busy = false; }
  };
  function wake() { void pump(); }

  signal.addEventListener('abort', stop, { once: true });
  // Native frame/status events avoid relying solely on WebView timers, which
  // can be throttled while displaying a presentation in another Android app.
  // The timer is also a fallback if a wakeup is coalesced or skipped.
  window.addEventListener(FRAME_EVENT, wake);
  try {
    requested = true;
    if (!bridge.request(id)) stop();
    else {
      timer = window.setInterval(wake, 100);
      wake();
    }
  } catch { stop(); }
  return first;
}
