export type AndroidAudioRoute = 'auto' | 'speaker' | 'earpiece' | 'headset';
export type AndroidActualAudioRoute = Exclude<AndroidAudioRoute, 'auto'> | 'unknown';
export interface AndroidAudioRouteState {
  selected: AndroidAudioRoute;
  actual: AndroidActualAudioRoute;
  pending: boolean;
  error: boolean;
  proximity: boolean;
}
declare global {
  interface Window {
    OpenCordAudio?: {
      prepare?: () => boolean;
      configure?: (connected: boolean, audioOnly: boolean) => void;
      select: (route: AndroidAudioRoute) => boolean;
      state?: () => string;
      release: () => void;
    };
  }
}

/** An accepted route request may still be pending in Android's audio policy. */
export function readAndroidAudioRouteState(): AndroidAudioRouteState | null {
  try {
    const raw = window.OpenCordAudio?.state?.();
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<AndroidAudioRouteState>;
    if (!['auto', 'speaker', 'earpiece', 'headset'].includes(value.selected ?? '') ||
        !['speaker', 'earpiece', 'headset', 'unknown'].includes(value.actual ?? '') ||
        typeof value.pending !== 'boolean' || typeof value.error !== 'boolean') return null;
    return {
      selected: value.selected!, actual: value.actual!,
      pending: value.pending, error: value.error, proximity: value.proximity === true,
    };
  } catch { return null; }
}
