export type AndroidAudioRoute = 'auto' | 'speaker' | 'earpiece' | 'headset';
export type AndroidActualAudioRoute = Exclude<AndroidAudioRoute, 'auto'> | 'unknown';
export interface AndroidAudioRouteState {
  selected: AndroidAudioRoute;
  actual: AndroidActualAudioRoute;
  pending: boolean;
  error: boolean;
  proximity: boolean;
  available: AndroidAudioRoute[];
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
      available: Array.isArray(value.available) ? value.available.filter((route): route is AndroidAudioRoute => ["auto", "speaker", "earpiece", "headset"].includes(route)) : ["auto", ...new Set([value.selected, value.actual].filter((route): route is "speaker"|"earpiece"|"headset" => route !== undefined && ["speaker", "earpiece", "headset"].includes(route)))],
    };
  } catch { return null; }
}

// Android communication routing is process-wide. A direct call always owns it
// before community audio; the latter restores its preference only while its
// exact media session remains live. Native policy gates proximity on the
// confirmed earpiece route, connection, and audio-only state for either owner.
let direct = false;
let community: { owner: object; route: AndroidAudioRoute; connected: boolean; audioOnly: boolean } | null = null;
export const ANDROID_AUDIO_OWNER_EVENT = 'opencord-audio-owner';
function ownerChanged(): void { window.dispatchEvent(new Event(ANDROID_AUDIO_OWNER_EVENT)); }
export function isAndroidDirectAudioActive(): boolean { return direct; }
function restoreCommunity(): void {
  const bridge = window.OpenCordAudio;
  if (!bridge || direct || !community) return;
  try {
    if (bridge.prepare && !bridge.prepare()) return;
    bridge.configure?.(community.connected, false);
    if (!bridge.select(community.route)) { community.route = 'auto'; bridge.select('auto'); }
    bridge.configure?.(community.connected, community.audioOnly);
  } catch { /* route state is surfaced as unavailable by UI */ }
}
function claimDirectAndroidAudio(): void {
  const bridge = window.OpenCordAudio;
  if (!bridge) return;
  if (!direct) {
    direct = true;
    if (community) { try { bridge.configure?.(false, false); bridge.select('auto'); } catch { /* bridge closing */ } }
    ownerChanged();
  }
}
export function prepareDirectAndroidAudio(): boolean {
  claimDirectAndroidAudio();
  return window.OpenCordAudio?.prepare?.() ?? true;
}
export function configureDirectAndroidAudio(connected: boolean, audioOnly: boolean): void {
  claimDirectAndroidAudio();
  window.OpenCordAudio?.configure?.(connected, audioOnly);
}
export function releaseDirectAndroidAudio(): void {
  if (!direct) return;
  direct = false;
  try { if (community) window.OpenCordAudio?.configure?.(false, false); else window.OpenCordAudio?.release(); } finally { restoreCommunity(); ownerChanged(); }
}
export function prepareCommunityAndroidAudio(owner: object): void {
  if (!window.OpenCordAudio) return;
  if (community?.owner === owner) return;
  community = { owner, route: 'auto', connected: false, audioOnly: false };
  restoreCommunity(); ownerChanged();
}
export function connectCommunityAndroidAudio(owner: object, audioOnly: boolean): void {
  if (community?.owner !== owner) return;
  community.connected = true;
  community.audioOnly = audioOnly;
  if (!direct) { try { window.OpenCordAudio?.configure?.(true, audioOnly); } catch { /* bridge closing */ } }
  ownerChanged();
}
/** Signed visual intent and local permission transitions disable proximity
 * before any presentation frames are shown. Do not touch the direct owner. */
export function updateCommunityAndroidAudio(owner: object, audioOnly: boolean): void {
  if (community?.owner !== owner || community.audioOnly === audioOnly) return;
  community.audioOnly = audioOnly;
  if (!direct && community.connected) {
    try { window.OpenCordAudio?.configure?.(true, audioOnly); } catch { /* bridge closing */ }
  }
}
export function selectCommunityAndroidAudio(owner: object, route: AndroidAudioRoute): boolean {
  if (direct || community?.owner !== owner || !community.connected) return false;
  try {
    if (!window.OpenCordAudio?.select(route)) return false;
    community.route = route; return true;
  } catch { return false; }
}
export function releaseCommunityAndroidAudio(owner: object): void {
  if (community?.owner !== owner) return;
  community = null;
  if (!direct) { try { window.OpenCordAudio?.release(); } catch { /* bridge closing */ } }
  ownerChanged();
}