export type AndroidAudioRoute = 'auto' | 'speaker' | 'earpiece' | 'headset';
declare global {
  interface Window {
    OpenCordAudio?: {
      select: (route: AndroidAudioRoute) => boolean;
      release: () => void;
    };
  }
}
