declare global {
  interface Window {
    OpenCordScreen?: {
      request: () => void;
      status: () => string;
      takeFrame: () => string;
      stop: () => void;
    };
  }
}

/** MediaProjection approval is performed by Android itself, never the web UI. */
export async function captureAndroidScreen(signal: AbortSignal): Promise<{ stream: MediaStream; stop: () => void }> {
  const bridge = window.OpenCordScreen;
  if (!bridge) throw new Error('call.shareUnavailable');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context || typeof canvas.captureStream !== 'function') throw new Error('call.shareUnavailable');
  let stream: MediaStream | null = null;
  let timer: number | null = null;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) window.clearInterval(timer);
    bridge.stop();
    stream?.getTracks().forEach(track => track.stop());
    signal.removeEventListener('abort', stop);
  };
  if (signal.aborted) throw new Error('call.shareUnavailable');
  signal.addEventListener('abort', stop, { once: true });
  const imageFrom = (encoded: string) => new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = 'data:image/jpeg;base64,' + encoded;
  });
  const draw = (image: HTMLImageElement) => {
    if (stopped) return;
    if (canvas.width !== image.width || canvas.height !== image.height) {
      canvas.width = image.width; canvas.height = image.height;
    }
    context.drawImage(image, 0, 0);
  };
  try {
    bridge.request();
    const deadline = Date.now() + 120_000;
    while (!stopped && Date.now() < deadline) {
      const status = bridge.status();
      if (status === 'denied' || status === 'error') throw new Error('call.shareUnavailable');
      if (status === 'active') {
        const firstFrame = bridge.takeFrame();
        if (firstFrame) { draw(await imageFrom(firstFrame)); break; }
      }
      await new Promise(resolve => window.setTimeout(resolve, 100));
    }
    if (stopped || Date.now() >= deadline) throw new Error('call.shareUnavailable');
    stream = canvas.captureStream(10);
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('call.shareUnavailable');
    let busy = false;
    timer = window.setInterval(async () => {
      if (stopped || busy) return;
      if (bridge.status() !== 'active') {
        stop();
        track.dispatchEvent(new Event('ended'));
        return;
      }
      busy = true;
      try {
        const frame = bridge.takeFrame();
        if (frame) draw(await imageFrom(frame));
      } catch { /* skip damaged/stale frame */ }
      finally { busy = false; }
    }, 100);
    return { stream, stop };
  } catch (error) {
    stop();
    throw error;
  }
}
