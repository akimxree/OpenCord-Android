import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { prepareDirectAndroidAudio, configureDirectAndroidAudio, isAndroidDirectAudioActive, releaseDirectAndroidAudio, readAndroidAudioRouteState, type AndroidAudioRoute, type AndroidActualAudioRoute } from '../features/call-chat/androidAudio';
import { captureAndroidScreen, ANDROID_SCREEN_FPS } from '../features/call-chat/androidScreen';
import { disposeCallAudio, playCallTone, startCallLoop, stopCallLoop, unlockCallAudio } from './callSounds';

type CallSignalType = 'invite' | 'accept' | 'reject' | 'end' | 'offer' | 'answer' | 'ice' | 'screen_state';
type CallMedia = 'audio' | 'video';
type CallSignalEvent = {
  event: 'call.signal';
  callId: string;
  conversationId: string;
  fromUserId: string;
  signalType: CallSignalType;
  payload: Record<string, unknown>;
};
type CallStatus = 'idle' | 'outgoing' | 'incoming' | 'connecting' | 'connected' | 'error';
type CallState = {
  callId: string; status: CallStatus; error: string; media: CallMedia;
  // The conversation and peer this call belongs to. The call stays pinned to
  // them: opening another chat while a call is active (or changing audio
  // settings) must not send `end` to the peer or tear the call down.
  conversationId: string; peerId: string;
};
const IDLE_CALL: CallState = { callId: '', status: 'idle', error: '', media: 'audio', conversationId: '', peerId: '' };

type Options = { peerId: string | undefined; conversationId: string | null; accountId: string | null };
type CallAttempt = { callId: string; accountId: string };
class StaleCallError extends Error {}
type DeviceChoices = { audioInputs: MediaDeviceInfo[]; audioOutputs: MediaDeviceInfo[]; videoInputs: MediaDeviceInfo[] };
type AudioProcessing = { echoCancellation: boolean; noiseSuppression: boolean; autoGainControl: boolean };
type VideoQuality = '720p' | '1080p' | '480p';

const SETTINGS_KEY = 'opencord.call.settings.v1';
type PersistedCallSettings = {
  audioInputId: string; audioOutputId: string; videoInputId: string;
  remoteVolume: number; peerVolumes?: Record<string, number>; audioProcessing: AudioProcessing; videoQuality: VideoQuality;
  callSoundsEnabled: boolean; callSoundsVolume: number; remoteScreenVolume: number;
};
const DEFAULT_CALL_SETTINGS: PersistedCallSettings = {
  audioInputId: '', audioOutputId: '', videoInputId: '', remoteVolume: 1,
  audioProcessing: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  videoQuality: '720p', callSoundsEnabled: true, callSoundsVolume: 0.75, remoteScreenVolume: 0.8,
};
function loadCallSettings(): PersistedCallSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_CALL_SETTINGS;
    const value = JSON.parse(raw) as Partial<PersistedCallSettings>;
    return {
      audioInputId: typeof value.audioInputId === 'string' ? value.audioInputId : '',
      audioOutputId: typeof value.audioOutputId === 'string' ? value.audioOutputId : '',
      videoInputId: typeof value.videoInputId === 'string' ? value.videoInputId : '',
      peerVolumes: value.peerVolumes && typeof value.peerVolumes === 'object' ? Object.fromEntries(Object.entries(value.peerVolumes).filter(([id, volume]) => id.length <= 128 && Number.isFinite(volume) && volume >= 0 && volume <= 1).slice(0, 500)) : {},
      remoteVolume: typeof value.remoteVolume === 'number' && Number.isFinite(value.remoteVolume) ? Math.max(0, Math.min(1, value.remoteVolume)) : 1,
      audioProcessing: {
        echoCancellation: value.audioProcessing?.echoCancellation ?? true,
        noiseSuppression: value.audioProcessing?.noiseSuppression ?? true,
        autoGainControl: value.audioProcessing?.autoGainControl ?? true,
      },
      videoQuality: value.videoQuality === '480p' || value.videoQuality === '1080p' ? value.videoQuality : '720p',
      callSoundsEnabled: value.callSoundsEnabled !== false,
      callSoundsVolume: typeof value.callSoundsVolume === 'number' && Number.isFinite(value.callSoundsVolume) ? Math.max(0, Math.min(1, value.callSoundsVolume)) : 0.75,
      remoteScreenVolume: typeof value.remoteScreenVolume === 'number' && Number.isFinite(value.remoteScreenVolume) ? Math.max(0, Math.min(1, value.remoteScreenVolume)) : 0.8,
    };
  } catch { return DEFAULT_CALL_SETTINGS; }
}

const FALLBACK_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

// Screen sharing is optimised for legible text and UI.  Unlike a camera,
// a static desktop legitimately produces very few frames, so frame rate must
// never be used as the sole reason to downscale it.
const SCREEN_SHARE_DEFAULT_LABEL = '1080p · 30 FPS';
const SCREEN_SHARE_CAPTURE = { width: 2560, height: 1440, fps: 30 } as const;
// Under an encoder/CPU limit the lower tiers shed frame rate as well as
// pixels: a loaded machine spends most of its budget encoding frames, so
// halving the frame rate at the bottom tier is what actually recovers both
// the share and the voice link. The top tier stays at the full 30 FPS.
const SCREEN_SHARE_TIERS = [
  { maxLongSide: 2560, fps: 30, bitrate: 12_000_000 },
  { maxLongSide: 1920, fps: 24, bitrate: 8_000_000 },
  { maxLongSide: 1600, fps: 20, bitrate: 5_500_000 },
  { maxLongSide: 1280, fps: 15, bitrate: 3_500_000 },
] as const;

function screenShareTier(level: number, sourceWidth: number, sourceHeight: number) {
  const tier = SCREEN_SHARE_TIERS[Math.max(0, Math.min(SCREEN_SHARE_TIERS.length - 1, level))];
  const longSide = Math.max(1, sourceWidth, sourceHeight);
  const scaleResolutionDownBy = Math.max(1, longSide / tier.maxLongSide);
  const width = Math.max(1, Math.round(sourceWidth / scaleResolutionDownBy));
  const height = Math.max(1, Math.round(sourceHeight / scaleResolutionDownBy));
  const resolution = height >= 2160 ? '4K' : height >= 1440 ? '1440p' : height >= 1080 ? '1080p' : height >= 900 ? '900p' : height >= 720 ? '720p' : height >= 540 ? '540p' : `${height}p`;
  return { ...tier, scaleResolutionDownBy, width, height, label: `${resolution} · ${tier.fps} FPS` };
}

// WebRTC transactionId is valid only for the most recent getParameters().
// Preserve the current negotiated/read-only encoding shape when restoring.
async function restoreVideoSenderParameters(sender: RTCRtpSender, saved: RTCRtpSendParameters) {
  const fresh = sender.getParameters();
  for (let i = 0; i < fresh.encodings.length; i++) {
    const current = fresh.encodings[i];
    const previous = saved.encodings[i];
    if (!previous) continue;
    for (const key of ['maxBitrate', 'maxFramerate', 'scaleResolutionDownBy'] as const) {
      if (previous[key] === undefined) delete current[key];
      else current[key] = previous[key];
    }
  }
  type Extended = RTCRtpSendParameters & { degradationPreference?: 'maintain-framerate' | 'maintain-resolution' | 'balanced' };
  const preference = (saved as Extended).degradationPreference;
  if (preference === undefined) delete (fresh as Extended).degradationPreference;
  else (fresh as Extended).degradationPreference = preference;
  await sender.setParameters(fresh);
}

// On the answering side, transceivers created before the remote offer are not
// always the ones Chrome associates with the negotiated m-lines. Rebind the
// reserved video/system-audio senders after applying remote SDP, otherwise a
// later replaceTrack() updates a detached sender and produces no RTP.
function bindNegotiatedMediaSenders(
  connection: RTCPeerConnection,
  cameraSenderRef: { current: RTCRtpSender | null },
  screenAudioSenderRef: { current: RTCRtpSender | null },
  makeTwoWay: boolean,
) {
  const negotiated = connection.getTransceivers().filter((transceiver) => transceiver.mid !== null);
  if (makeTwoWay) {
    negotiated.forEach((transceiver) => {
      if (transceiver.direction === 'recvonly') transceiver.direction = 'sendrecv';
    });
  }
  const video = negotiated.find((transceiver) => transceiver.receiver.track.kind === 'video');
  if (video) cameraSenderRef.current = video.sender;
  const audio = negotiated.filter((transceiver) => transceiver.receiver.track.kind === 'audio');
  if (audio.length > 1) screenAudioSenderRef.current = audio[audio.length - 1].sender;
}

type IceConfigResponse = { iceServers?: RTCIceServer[]; expiresAt?: number; turnConfigured?: boolean };
async function loadIceServers(): Promise<RTCIceServer[]> {
  try {
    const config = await invoke<IceConfigResponse>('call_ice_config');
    if (Array.isArray(config.iceServers) && config.iceServers.length > 0) return config.iceServers;
  } catch (error) {
    console.warn('OpenCord ICE config unavailable; using public STUN fallback.', error);
  }
  return FALLBACK_ICE_SERVERS;
}

export function useVoiceCall({ peerId, conversationId, accountId }: Options) {
  const [call, setCall] = useState<CallState>(IDLE_CALL);
  const [waitingCall, setWaitingCall] = useState<CallState | null>(null);
  const waitingRef = useRef<CallState | null>(null);
  const waitingTimer = useRef<number | null>(null);
  const [muted, setMuted] = useState(false);
  const [speakerEnabled, setSpeakerEnabled] = useState(true);
  const [androidAudioRoute, setAndroidAudioRoute] = useState<AndroidAudioRoute>('auto');
  const [androidRouteError, setAndroidRouteError] = useState('');
  const [androidActualAudioRoute, setAndroidActualAudioRoute] = useState<AndroidActualAudioRoute>('unknown');
  const [androidRoutePending, setAndroidRoutePending] = useState(false);
  const [visualMediaPending, setVisualMediaPending] = useState(false);
  const [cameraFacing, setCameraFacing] = useState<'user' | 'environment'>('user');
  const cameraFacingRef = useRef<'user' | 'environment'>('user');
  const cameraSwitchBusyRef = useRef(false);
  const cameraToggleBusyRef = useRef(false);
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [remoteHasVideo, setRemoteHasVideo] = useState(false);
  const [remoteVisualIntent, setRemoteVisualIntent] = useState(false);
  const remoteVisualIntentRef = useRef(false);
  const [cameraError, setCameraError] = useState('');
  const [screenSharing, setScreenSharing] = useState(false);
  const [screenAudioEnabled, setScreenAudioEnabled] = useState(true);
  const [screenAudioVolume, setScreenAudioVolume] = useState(0.8);
  const [screenAudioAvailable, setScreenAudioAvailable] = useState(false);
  const [screenAudioWarning, setScreenAudioWarning] = useState('');
  const [screenQualityLabel, setScreenQualityLabel] = useState(SCREEN_SHARE_DEFAULT_LABEL);
  const [pingMs, setPingMs] = useState<number | null>(null);
  const [devices, setDevices] = useState<DeviceChoices>({ audioInputs: [], audioOutputs: [], videoInputs: [] });
  const [initialSettings] = useState(loadCallSettings);
  const [audioInputId, setAudioInputId] = useState(initialSettings.audioInputId);
  const [audioOutputId, setAudioOutputId] = useState(window.OpenCordAudio ? '' : initialSettings.audioOutputId);
  const [videoInputId, setVideoInputId] = useState(initialSettings.videoInputId);
  const [defaultVolume, setDefaultVolume] = useState(initialSettings.remoteVolume);
  const [peerVolumes, setPeerVolumes] = useState<Record<string, number>>(initialSettings.peerVolumes ?? {});
  const remoteVolume = call.peerId ? (peerVolumes[call.peerId] ?? defaultVolume) : defaultVolume;
  const [remoteScreenVolume, setRemoteScreenVolume] = useState(initialSettings.remoteScreenVolume);
  const [remoteScreenAudioActive, setRemoteScreenAudioActive] = useState(false);
  const [audioProcessing, setAudioProcessing] = useState<AudioProcessing>(initialSettings.audioProcessing);
  const [videoQuality, setVideoQuality] = useState<VideoQuality>(initialSettings.videoQuality);
  const [callSoundsEnabled, setCallSoundsEnabled] = useState(initialSettings.callSoundsEnabled);
  const [callSoundsVolume, setCallSoundsVolume] = useState(initialSettings.callSoundsVolume);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remoteScreenAudioStream, setRemoteScreenAudioStream] = useState<MediaStream | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement>(null);
  const remoteScreenAudioRef = useRef<HTMLAudioElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);
  const localVideoRef = useRef<HTMLVideoElement>(null);
  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const nativeScreenRef = useRef<{ stop: () => void } | null>(null);
  const nativeScreenAbort = useRef<AbortController | null>(null);
  const screenStartBusy = useRef(false);
  const screenStatsTimerRef = useRef<number | null>(null);
  const screenSenderParametersRef = useRef<RTCRtpSendParameters | null>(null);
  const screenStatsPreviousRef = useRef<{ timestamp: number; bytesSent: number } | null>(null);
  const screenDebugLoggedAtRef = useRef(0);
  const screenAudioSenderRef = useRef<RTCRtpSender | null>(null);
  const cameraVideoSenderRef = useRef<RTCRtpSender | null>(null);
  const screenAudioContextRef = useRef<AudioContext | null>(null);
  const screenAudioGainRef = useRef<GainNode | null>(null);
  const screenQualityLevelRef = useRef(0);
  const screenBadSamplesRef = useRef(0);
  const screenGoodSamplesRef = useRef(0);
  const screenAdaptationBusyRef = useRef(false);
  const remoteCandidatesRef = useRef<RTCIceCandidateInit[]>([]);
  // A sender that stops its stream can leave the negotiated receiver track
  // live and unmuted in Chromium. Keep an explicit stop authoritative until
  // the next real frame (or a newer state signal) proves video is active.
  const remoteVideoStopGuardRef = useRef<number | null>(null);
  const callRef = useRef(call);
  const activeAttemptRef = useRef<CallAttempt | null>(null);
  const mediaAcquisitionRef = useRef<{ attempt: CallAttempt; promise: Promise<MediaStream> } | null>(null);
  const peerCreationRef = useRef<{ attempt: CallAttempt; promise: Promise<RTCPeerConnection> } | null>(null);
  const accountIdRef = useRef(accountId); accountIdRef.current = accountId;
  const previousAccountRef = useRef(accountId);
  const cameraEnabledRef = useRef(cameraEnabled);
  cameraEnabledRef.current = cameraEnabled;
  const callSoundsEnabledRef = useRef(callSoundsEnabled);
  const callSoundsVolumeRef = useRef(callSoundsVolume);
  callSoundsEnabledRef.current = callSoundsEnabled;
  callSoundsVolumeRef.current = callSoundsVolume;
  const mountedRef = useRef(true);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const reconnectingRef = useRef(false);
  // Latest options from the caller. The active call itself is pinned to the
  // conversation/peer recorded in `call`, so switching chats never re-routes
  // signalling or tears the call down; these refs are only used for new
  // invites and for the call-event listener to keep receiving its own signals.
  const currentConversationIdRef = useRef(conversationId);
  currentConversationIdRef.current = conversationId;
  const currentPeerIdRef = useRef(peerId);
  currentPeerIdRef.current = peerId;
  // Signalling target of the active call (empty while idle).
  const callConversationIdRef = useRef('');
  const callPeerIdRef = useRef('');

  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        audioInputId, audioOutputId, videoInputId, remoteVolume: defaultVolume, peerVolumes, remoteScreenVolume, audioProcessing, videoQuality, callSoundsEnabled, callSoundsVolume,
      } satisfies PersistedCallSettings));
    } catch { /* Settings remain usable for this session if storage is unavailable. */ }
  }, [audioInputId, audioOutputId, videoInputId, defaultVolume, peerVolumes, remoteScreenVolume, audioProcessing, videoQuality, callSoundsEnabled, callSoundsVolume]);



  const isCallCurrent = useCallback((attempt: CallAttempt | null | undefined): attempt is CallAttempt =>
    Boolean(attempt && activeAttemptRef.current === attempt && accountIdRef.current === attempt.accountId &&
      callRef.current.callId === attempt.callId && callRef.current.status !== 'idle' && callRef.current.status !== 'error' && mountedRef.current), []);

  const setStatus = useCallback((status: CallStatus, error = '') => {
    if (!mountedRef.current) return;
    const next = { ...callRef.current, status, error };
    callRef.current = next;
    setCall(next);
  }, []);

  // Stable for the lifetime of the hook: uses the conversation the call was
  // started in (recorded in the call state/refs), never the conversation that
  // happens to be open in the UI right now. Otherwise the listener effect
  // below re-ran on every chat switch and sent `end` to the peer.
  const sendSignal = useCallback(async (
    targetUserId: string, callId: string, signalType: CallSignalType,
    payload: Record<string, unknown> = {}, explicitConversationId?: string,
  ) => {
    const targetConversation = explicitConversationId || (callConversationIdRef.current || currentConversationIdRef.current);
    if (!targetConversation) throw new Error('Диалог ещё не готов.');
    await invoke('call_signal', { callId, conversationId: targetConversation, targetUserId, signalType, payload });
  }, []);

  const closeMedia = useCallback(() => {
    activeAttemptRef.current = null;
    mediaAcquisitionRef.current = null; peerCreationRef.current = null;
    cameraToggleBusyRef.current = false; cameraSwitchBusyRef.current = false; screenStartBusy.current = false;
    if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    reconnectAttemptsRef.current = 0;
    reconnectingRef.current = false;
    const pc = peerConnectionRef.current; peerConnectionRef.current = null;
    if (pc) { pc.onicecandidate = null; pc.ontrack = null; pc.onconnectionstatechange = null; pc.oniceconnectionstatechange = null; pc.close(); }
    if (screenStatsTimerRef.current !== null) window.clearInterval(screenStatsTimerRef.current);
    screenStatsTimerRef.current = null;
    screenStatsPreviousRef.current = null;
    screenSenderParametersRef.current = null;
    screenAudioSenderRef.current = null;
    cameraVideoSenderRef.current = null;
    screenAudioGainRef.current = null;
    if (screenAudioContextRef.current) void screenAudioContextRef.current.close().catch(() => undefined);
    screenAudioContextRef.current = null;
    nativeScreenAbort.current?.abort(); nativeScreenAbort.current = null;
    nativeScreenRef.current?.stop(); nativeScreenRef.current = null;
    screenStreamRef.current?.getTracks().forEach((track) => track.stop());
    screenStreamRef.current = null;
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    try { releaseDirectAndroidAudio(); } catch { /* native window may be closing */ }
    remoteCandidatesRef.current = [];
    remoteVideoStopGuardRef.current = null;
    setRemoteStream(null);
    setRemoteScreenAudioStream(null);
    setRemoteScreenAudioActive(false);
    setLocalStream(null);
    setMuted(false);
    setSpeakerEnabled(true);
    setAndroidAudioRoute('auto'); setAndroidRouteError('');
    setAndroidActualAudioRoute('unknown'); setAndroidRoutePending(false); setVisualMediaPending(false);
    cameraEnabledRef.current = false; setCameraEnabled(false);
    setRemoteHasVideo(false); remoteVisualIntentRef.current = false; setRemoteVisualIntent(false);
    setCameraError('');
    setScreenSharing(false);
    setScreenAudioAvailable(false);
    setScreenAudioWarning('');
    setScreenQualityLabel(SCREEN_SHARE_DEFAULT_LABEL);
    setPingMs(null);
    screenQualityLevelRef.current = 0;
    screenBadSamplesRef.current = 0;
    screenGoodSamplesRef.current = 0;
  }, []);

  const failCall = useCallback((attempt: CallAttempt | null | undefined, error: string) => {
    if (!isCallCurrent(attempt)) return;
    const current = callRef.current;
    const failed: CallState = { ...IDLE_CALL, status: 'error', error };
    // Fatal media/negotiation failure must close the mic, camera, projection,
    // route and connection, even if the user never dismisses the error UI.
    callRef.current = failed;
    callConversationIdRef.current = '';
    callPeerIdRef.current = '';
    closeMedia();
    if (mountedRef.current) setCall(failed);
    if (accountIdRef.current === attempt.accountId && current.callId && current.peerId) {
      void sendSignal(current.peerId, current.callId, 'end', {}, current.conversationId).catch(() => undefined);
    }
  }, [closeMedia, isCallCurrent, sendSignal]);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const list = await navigator.mediaDevices.enumerateDevices();
    setDevices({
      audioInputs: list.filter((d) => d.kind === 'audioinput'),
      audioOutputs: window.OpenCordAudio ? [] : list.filter((d) => d.kind === 'audiooutput'),
      videoInputs: list.filter((d) => d.kind === 'videoinput'),
    });
  }, []);

  // Capture settings are read through refs so `acquireMedia` and
  // `createPeerConnection` keep a stable identity. Previously they changed on
  // every echo/noise/gain toggle and device change, which re-ran the call
  // listener effect (its cleanup sent `end` and closed the media) and dropped
  // the active call as soon as a setting in Audio & Video settings was touched.
  const audioInputIdRef = useRef(audioInputId);
  audioInputIdRef.current = audioInputId;
  const audioProcessingRef = useRef(audioProcessing);
  audioProcessingRef.current = audioProcessing;
  const videoInputIdRef = useRef(videoInputId);
  videoInputIdRef.current = videoInputId;
  const videoQualityRef = useRef(videoQuality);
  videoQualityRef.current = videoQuality;

  const audioConstraints = useCallback((): MediaTrackConstraints => {
    const processing = audioProcessingRef.current;
    const inputId = audioInputIdRef.current;
    return {
      ...(inputId ? { deviceId: { exact: inputId } } : {}),
      echoCancellation: { ideal: processing.echoCancellation },
      noiseSuppression: { ideal: processing.noiseSuppression },
      autoGainControl: { ideal: processing.autoGainControl },
    };
  }, []);

  const videoConstraints = useCallback((): MediaTrackConstraints => {
    const quality = videoQualityRef.current;
    const inputId = videoInputIdRef.current;
    const size = quality === '1080p' ? [1920, 1080] : quality === '480p' ? [640, 480] : [1280, 720];
    return { ...(inputId ? { deviceId: { exact: inputId } } : { facingMode: { ideal: cameraFacingRef.current } }), width: { ideal: size[0] }, height: { ideal: size[1] }, frameRate: { ideal: 30, max: 30 } };
  }, []);

  const acquireMedia = useCallback(async (media: CallMedia, attempt: CallAttempt) => {
    if (!isCallCurrent(attempt)) throw new StaleCallError();
    if (localStreamRef.current) return localStreamRef.current;
    if (mediaAcquisitionRef.current?.attempt === attempt) return mediaAcquisitionRef.current.promise;
    const promise = (async () => {
      try { if (!prepareDirectAndroidAudio()) setAndroidRouteError('call.routeUnavailable'); } catch { setAndroidRouteError('call.routeUnavailable'); }
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('WebRTC или доступ к устройствам недоступен в текущем WebView.');
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints(),
        video: media === 'video' ? videoConstraints() : false,
      });
      if (!isCallCurrent(attempt)) {
        // Permission dialogs can resolve after the user hangs up or signs out.
        // Never attach that late stream, send an invitation, or affect a new call.
        stream.getTracks().forEach(track => track.stop());
        throw new StaleCallError();
      }
      localStreamRef.current = stream;
      setLocalStream(stream);
      void refreshDevices().catch(() => undefined);
      return stream;
    })();
    const pending = { attempt, promise };
    mediaAcquisitionRef.current = pending;
    try { return await promise; }
    finally { if (mediaAcquisitionRef.current === pending) mediaAcquisitionRef.current = null; }
  }, [audioConstraints, refreshDevices, videoConstraints, isCallCurrent]);

  const flushRemoteCandidates = useCallback(async (pc: RTCPeerConnection) => {
    const queued = remoteCandidatesRef.current.splice(0);
    for (const candidate of queued) await pc.addIceCandidate(new RTCIceCandidate(candidate));
  }, []);

  const createPeerConnection = useCallback(async (attempt: CallAttempt) => {
    if (!isCallCurrent(attempt)) throw new StaleCallError();
    if (peerConnectionRef.current) return peerConnectionRef.current;
    if (peerCreationRef.current?.attempt === attempt) return peerCreationRef.current.promise;
    const promise = (async () => {
    const callId = attempt.callId;
    const peerId = callPeerIdRef.current;
    const conversation = callConversationIdRef.current;
    // Every call starts as an audio call. A reserved video transceiver lets
    // either side add or remove its camera later without a second call mode.
    const stream = await acquireMedia('audio', attempt);
    if (!isCallCurrent(attempt)) throw new StaleCallError();
    const iceServers = await loadIceServers();
    if (!isCallCurrent(attempt)) throw new StaleCallError();
    const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 4 });
    peerConnectionRef.current = pc;
    const isLiveConnection = () => isCallCurrent(attempt) && peerConnectionRef.current === pc;
    stream.getTracks().forEach((track) => pc.addTrack(track, stream));
    let videoSender = pc.getSenders().find((sender) => sender.track?.kind === 'video');
    if (!videoSender) {
      videoSender = pc.addTransceiver('video', { direction: 'sendrecv' }).sender;
    }
    cameraVideoSenderRef.current = videoSender;
    // Reserve a second audio m-line during initial negotiation. This lets us
    // attach captured system audio later without renegotiating an active call.
    screenAudioSenderRef.current = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender;
    pc.onicecandidate = (event) => {
      if (!isLiveConnection() || !event.candidate || !peerId) return;
      void sendSignal(peerId, callId, 'ice', { candidate: event.candidate.toJSON() }, conversation)
        .catch((error) => failCall(attempt, `Не удалось передать ICE-кандидат: ${String(error)}`));
    };
    pc.ontrack = (event) => {
      if (!isLiveConnection()) return;
      // The main microphone track is sent with a MediaStream (addTrack), but
      // the reserved transceiver for captured system audio is created without
      // a stream. Browsers only play one audio track per <audio> element, so
      // the screen-audio track must go to its own element and volume control.
      if (event.track.kind === 'audio' && event.streams.length === 0) {
        setRemoteScreenAudioStream(new MediaStream([event.track]));
        return;
      }
      const incoming = event.streams[0] ?? new MediaStream([event.track]);
      setRemoteStream((current) => {
        if (!isLiveConnection()) return current;
        // Keep one current track per media kind. Replacing a camera/screen
        // sender or a renegotiated audio sender can leave an ended track in
        // the old aggregate stream, which makes Android and Windows disagree
        // about whether there is a playable remote video.
        const tracks = new Map<string, MediaStreamTrack>();
        for (const track of current?.getTracks() ?? []) {
          if (track.id !== event.track.id && track.kind !== event.track.kind && track.readyState !== 'ended') tracks.set(track.id, track);
        }
        for (const track of incoming.getTracks()) {
          if (track.readyState !== 'ended') tracks.set(track.id, track);
        }
        if (event.track.readyState !== 'ended') tracks.set(event.track.id, event.track);
        return new MediaStream(Array.from(tracks.values()));
      });
    };
    const attemptIceRestart = async () => {
      if (!isLiveConnection() || reconnectingRef.current || pc.signalingState !== 'stable' || !peerId) return;
      if (reconnectAttemptsRef.current >= 2) {
        failCall(attempt, 'Не удалось восстановить соединение. Проверьте сеть; возможно, потребуется TURN-сервер.');
        return;
      }
      reconnectingRef.current = true;
      reconnectAttemptsRef.current += 1;
      setStatus('connecting', `Восстанавливаем соединение… (${reconnectAttemptsRef.current}/2)`);
      try {
        const offer = await pc.createOffer({ iceRestart: true });
        if (!isLiveConnection()) return;
        await pc.setLocalDescription(offer);
        if (!isLiveConnection()) return;
        await sendSignal(peerId, callId, 'offer', { type: offer.type, sdp: offer.sdp }, conversation);
      } catch (error) {
        failCall(attempt, `Не удалось перезапустить ICE: ${String(error)}`);
      } finally {
        window.setTimeout(() => { if (isLiveConnection()) reconnectingRef.current = false; }, 1500);
      }
    };
    pc.onconnectionstatechange = () => {
      if (!isLiveConnection()) return;
      if (pc.connectionState === 'connected') {
        reconnectAttemptsRef.current = 0;
        reconnectingRef.current = false;
        if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
        setStatus('connected');
      }
      if (pc.connectionState === 'failed') void attemptIceRestart();
      if (pc.connectionState === 'disconnected') {
        setStatus('connecting', 'Связь прервалась. Пытаемся восстановить…');
        if (reconnectTimerRef.current !== null) window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = window.setTimeout(() => {
          if (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'failed') void attemptIceRestart();
        }, 3000);
      }
      if (pc.connectionState === 'closed') failCall(attempt, 'Соединение завершено.');
    };
    pc.oniceconnectionstatechange = () => {
      if (!isLiveConnection()) return;
      if (pc.iceConnectionState === 'failed') void attemptIceRestart();
      if (pc.iceConnectionState === 'disconnected' && reconnectTimerRef.current === null) {
        reconnectTimerRef.current = window.setTimeout(() => {
          if (!isLiveConnection()) return;
          reconnectTimerRef.current = null;
          if (pc.iceConnectionState === 'disconnected') void attemptIceRestart();
        }, 3000);
      }
    };
    return pc;
    })();
    const pending = { attempt, promise };
    peerCreationRef.current = pending;
    try { return await promise; }
    finally { if (peerCreationRef.current === pending) peerCreationRef.current = null; }
  }, [acquireMedia, sendSignal, isCallCurrent, setStatus, failCall]);

  const clearWaitingCall = useCallback(() => {
    if (waitingTimer.current !== null) window.clearTimeout(waitingTimer.current);
    waitingTimer.current = null; waitingRef.current = null; setWaitingCall(null);
  }, []);
  const installIncomingCall = useCallback((incoming: CallState): CallAttempt | null => {
    const owner = accountIdRef.current;
    if (!owner) return null;
    const attempt = { callId: incoming.callId, accountId: owner };
    activeAttemptRef.current = attempt;
    remoteCandidatesRef.current = [];
    reconnectAttemptsRef.current = 0;
    callConversationIdRef.current = incoming.conversationId;
    callPeerIdRef.current = incoming.peerId;
    callRef.current = incoming;
    setCall(incoming);
    return attempt;
  }, []);

  useEffect(() => {
    if (previousAccountRef.current === accountId) return;
    const previousOwner = previousAccountRef.current;
    previousAccountRef.current = accountId;
    if (activeAttemptRef.current?.accountId === accountId && accountId) return;
    if (previousOwner === null && callRef.current.status === 'idle' && !waitingRef.current) return;
    // A session-expiry notification may remove the UI without unmounting this
    // hook. Do not retain local capture or send old account signals as a new user.
    clearWaitingCall();
    callRef.current = IDLE_CALL;
    callConversationIdRef.current = '';
    callPeerIdRef.current = '';
    closeMedia();
    setCall(IDLE_CALL);
  }, [accountId, clearWaitingCall, closeMedia]);

  const finishCall = useCallback(async (signalType?: 'end' | 'reject') => {
    const current = callRef.current;
    const attempt = activeAttemptRef.current;
    const targetConversation = current.conversationId || callConversationIdRef.current;
    if (callSoundsEnabled && current.status !== 'idle') playCallTone(signalType === 'reject' ? 'rejected' : 'ended', callSoundsVolume);
    callRef.current = IDLE_CALL;
    callConversationIdRef.current = '';
    callPeerIdRef.current = '';
    closeMedia();
    if (mountedRef.current) setCall(IDLE_CALL);
    if (signalType && current.callId && current.peerId && attempt?.accountId === accountIdRef.current) {
      try { await sendSignal(current.peerId, current.callId, signalType, {}, targetConversation); } catch { /* Local teardown already completed. */ }
    }
  }, [callSoundsEnabled, callSoundsVolume, closeMedia, sendSignal]);

  const start = useCallback(async () => {
    if (!accountIdRef.current || !peerId || !conversationId || callRef.current.status !== 'idle') return;
    const callId = crypto.randomUUID();
    remoteVideoStopGuardRef.current = null;
    setCameraEnabled(false);
    setRemoteHasVideo(false);
    remoteVisualIntentRef.current = false; setRemoteVisualIntent(false);
    setCameraError('');
    const attempt = installIncomingCall({ callId, status: 'connecting', error: '', media: 'audio', conversationId, peerId });
    if (!attempt) return;
    try {
      await acquireMedia('audio', attempt);
      if (!isCallCurrent(attempt)) return;
      // An incoming accept can arrive before the signalling IPC resolves.
      setStatus('outgoing');
      await sendSignal(peerId, callId, 'invite', { media: 'audio', unified: true }, conversationId);
    } catch (error) {
      if (!(error instanceof StaleCallError)) failCall(attempt, error instanceof Error ? error.message : String(error));
    }
  }, [acquireMedia, conversationId, peerId, sendSignal, installIncomingCall, isCallCurrent, setStatus, failCall]);

  const accept = useCallback(async () => {
    const current = callRef.current;
    const attempt = activeAttemptRef.current;
    const targetPeer = current.peerId || callPeerIdRef.current || currentPeerIdRef.current;
    if (current.status !== 'incoming' || !isCallCurrent(attempt) || !targetPeer) return;
    // Mark acceptance synchronously: no other callback may create local media
    // for an incoming offer before the user has accepted it.
    setStatus('connecting');
    if (callSoundsEnabled) playCallTone('accepted', callSoundsVolume);
    try {
      await acquireMedia('audio', attempt);
      if (!isCallCurrent(attempt)) return;
      await createPeerConnection(attempt);
      if (!isCallCurrent(attempt)) return;
      await sendSignal(targetPeer, current.callId, 'accept', {}, current.conversationId);
    } catch (error) {
      if (!(error instanceof StaleCallError)) failCall(attempt, error instanceof Error ? error.message : String(error));
    }
  }, [acquireMedia, callSoundsEnabled, callSoundsVolume, createPeerConnection, sendSignal, isCallCurrent, setStatus, failCall]);

  const declineWaiting = useCallback(async () => {
    const incoming = waitingRef.current;
    clearWaitingCall();
    if (incoming) await sendSignal(incoming.peerId, incoming.callId, 'reject', { reason: 'busy' }, incoming.conversationId).catch(() => undefined);
  }, [clearWaitingCall, sendSignal]);
  const acceptWaiting = useCallback(async () => {
    const incoming = waitingRef.current;
    if (!incoming) return;
    if (callRef.current.status !== 'idle') await finishCall('end');
    if (waitingRef.current !== incoming) return;
    clearWaitingCall();
    installIncomingCall(incoming);
    await accept();
  }, [accept, clearWaitingCall, finishCall, installIncomingCall]);

  const watchCameraTrack = useCallback((track: MediaStreamTrack, stream: MediaStream) => {
    track.addEventListener('ended', () => {
      if (localStreamRef.current !== stream || !stream.getVideoTracks().includes(track)) return;
      stream.removeTrack(track);
      cameraEnabledRef.current = false;
      setCameraEnabled(false);
      setCameraError('call.cameraDisconnected');
      setLocalStream(new MediaStream(stream.getTracks()));
      if (!screenStreamRef.current) void cameraVideoSenderRef.current?.replaceTrack(null).catch(() => undefined);
      const active = callRef.current;
      if (active.callId && active.peerId) void sendSignal(active.peerId, active.callId, 'screen_state', {
        sharing: Boolean(screenStreamRef.current), camera: false,
      }).catch(() => undefined);
    }, { once: true });
  }, [sendSignal]);

  const replaceMediaTrack = useCallback(async (kind: 'audio' | 'video', constraints: MediaTrackConstraints) => {
    const current = localStreamRef.current;
    const attempt = activeAttemptRef.current;
    if (!current || !isCallCurrent(attempt)) return;
    const fresh = await navigator.mediaDevices.getUserMedia({ audio: kind === 'audio' ? constraints : false, video: kind === 'video' ? constraints : false });
    const nextTrack = kind === 'audio' ? fresh.getAudioTracks()[0] : fresh.getVideoTracks()[0];
    try {
      if (!nextTrack) throw new Error('Устройство не вернуло медиапоток.');
      if (!isCallCurrent(attempt) || localStreamRef.current !== current) { fresh.getTracks().forEach(track => track.stop()); return; }
      // Some OEM WebViews ignore facingMode and return the wrong lens. Do not
      // swap that track into the active call (and do not silently claim success).
      const expectedFacing = typeof constraints.facingMode === 'object' && !Array.isArray(constraints.facingMode) ? constraints.facingMode.exact : undefined;
      const actualFacing = nextTrack.getSettings().facingMode;
      if (kind === 'video' && typeof expectedFacing === 'string' && actualFacing && actualFacing !== expectedFacing) throw new Error('call.cameraFacingUnavailable');
      if (nextTrack.readyState !== 'live') throw new Error('call.cameraDisconnected');
      const sender = kind === 'video' ? cameraVideoSenderRef.current : peerConnectionRef.current?.getSenders().find((item) => item.track?.kind === kind);
      if (sender && !(kind === 'video' && screenStreamRef.current)) await sender.replaceTrack(nextTrack);
      if (!isCallCurrent(attempt) || localStreamRef.current !== current) { fresh.getTracks().forEach(track => track.stop()); return; }
      const oldTracks = current.getTracks().filter((track) => track.kind === kind);
      if (oldTracks.length) nextTrack.enabled = oldTracks[0].enabled;
      oldTracks.forEach((track) => { current.removeTrack(track); track.stop(); });
      if (nextTrack.readyState !== 'live') throw new Error('call.cameraDisconnected');
      current.addTrack(nextTrack);
      if (kind === 'video') watchCameraTrack(nextTrack, current);
      fresh.getTracks().filter((track) => track !== nextTrack).forEach((track) => track.stop());
      setLocalStream(new MediaStream(current.getTracks()));
      await refreshDevices();
    } catch (error) { fresh.getTracks().forEach(track => track.stop()); throw error; }
  }, [refreshDevices, watchCameraTrack, isCallCurrent]);

  useEffect(() => {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    const handleDeviceChange = () => {
      const attempt = activeAttemptRef.current;
      void refreshDevices().then(() => {
        void (async () => {
          const list = await mediaDevices.enumerateDevices();
          const available = new Set(list.map((device) => device.deviceId));
          if (audioInputId && !available.has(audioInputId)) {
            setAudioInputId('');
            if (isCallCurrent(attempt) && localStreamRef.current?.getAudioTracks().length) {
              await replaceMediaTrack('audio', {
                echoCancellation: audioProcessing.echoCancellation,
                noiseSuppression: audioProcessing.noiseSuppression,
                autoGainControl: audioProcessing.autoGainControl,
              }).catch((error) => failCall(attempt, `Микрофон отключён. Не удалось переключиться на устройство по умолчанию: ${String(error)}`));
            }
          }
          if (videoInputId && !available.has(videoInputId)) {
            setVideoInputId('');
            if (isCallCurrent(attempt) && !screenStreamRef.current && localStreamRef.current?.getVideoTracks().length) {
              await replaceMediaTrack('video', { width: { ideal: 1280 }, height: { ideal: 720 } })
                .catch((error) => { if (isCallCurrent(attempt)) setCameraError(error instanceof Error ? error.message : String(error)); });
            }
          }
          if (audioOutputId && !available.has(audioOutputId)) {
            setAudioOutputId('');
            const audio = remoteAudioRef.current as (HTMLAudioElement & { setSinkId?: (sinkId: string) => Promise<void> }) | null;
            if (audio?.setSinkId) await audio.setSinkId('').catch(() => undefined);
          }
        })();
      }).catch(() => undefined);
    };
    mediaDevices.addEventListener('devicechange', handleDeviceChange);
    return () => mediaDevices.removeEventListener('devicechange', handleDeviceChange);
  }, [audioInputId, audioOutputId, audioProcessing, refreshDevices, replaceMediaTrack, videoInputId, isCallCurrent, failCall]);

  const selectAudioInput = useCallback(async (id: string) => {
    setAudioInputId(id);
    if (localStreamRef.current) await replaceMediaTrack('audio', { ...(id ? { deviceId: { exact: id } } : {}), echoCancellation: audioProcessing.echoCancellation, noiseSuppression: audioProcessing.noiseSuppression, autoGainControl: audioProcessing.autoGainControl });
  }, [audioProcessing, replaceMediaTrack]);

  const selectCamera = useCallback(async (id: string) => {
    if (screenStreamRef.current) throw new Error('Сначала остановите демонстрацию экрана, затем смените камеру.');
    setVideoInputId(id);
    if (localStreamRef.current?.getVideoTracks().length) await replaceMediaTrack('video', { ...(id ? { deviceId: { exact: id } } : {}), width: { ideal: videoQuality === '1080p' ? 1920 : videoQuality === '480p' ? 640 : 1280 }, height: { ideal: videoQuality === '1080p' ? 1080 : videoQuality === '480p' ? 480 : 720 }, frameRate: { ideal: 30, max: 30 } });
  }, [replaceMediaTrack, videoQuality]);

  const selectAudioOutput = useCallback(async (id: string) => {
    if (window.OpenCordAudio) return;
    setAudioOutputId(id);
    const audio = remoteAudioRef.current as (HTMLAudioElement & { setSinkId?: (sinkId: string) => Promise<void> }) | null;
    if (audio?.setSinkId) await audio.setSinkId(id);
    const screenAudio = remoteScreenAudioRef.current as (HTMLAudioElement & { setSinkId?: (sinkId: string) => Promise<void> }) | null;
    if (screenAudio?.setSinkId) await screenAudio.setSinkId(id).catch(() => undefined);
  }, []);

  const changeRemoteVolume = useCallback((value: number) => {
    const volume = Math.max(0, Math.min(1, value));
    const contact = callRef.current.peerId;
    if (contact) setPeerVolumes(current => ({ ...current, [contact]: volume }));
    else setDefaultVolume(volume);
    if (remoteAudioRef.current) remoteAudioRef.current.volume = volume;
  }, []);

  const changeRemoteScreenVolume = useCallback((value: number) => {
    const volume = Math.max(0, Math.min(1, value));
    setRemoteScreenVolume(volume);
    if (remoteScreenAudioRef.current) remoteScreenAudioRef.current.volume = volume;
  }, []);

  const updateAudioProcessing = useCallback(async (key: keyof AudioProcessing, value: boolean) => {
    const next = { ...audioProcessingRef.current, [key]: value };
    audioProcessingRef.current = next;
    setAudioProcessing(next);
    const track = localStreamRef.current?.getAudioTracks()[0];
    if (!track) return;
    // Apply the change to the live capture track in place. Reacquiring the
    // microphone with a new track briefly interrupted the call audio and could
    // fall back to different device defaults; the browser applies the
    // constraints to the running audio pipeline instead.
    try {
      await track.applyConstraints({
        echoCancellation: { ideal: next.echoCancellation },
        noiseSuppression: { ideal: next.noiseSuppression },
        autoGainControl: { ideal: next.autoGainControl },
      });
      // Some WebViews ignore applyConstraints on audio. Verify what the track
      // actually reports and only reacquire when the state did not change.
      const applied = track.getSettings() as MediaTrackSettings & { echoCancellation?: boolean; noiseSuppression?: boolean; autoGainControl?: boolean };
      const target = key === 'echoCancellation' ? next.echoCancellation : key === 'noiseSuppression' ? next.noiseSuppression : next.autoGainControl;
      if (typeof applied[key] === 'boolean' && applied[key] !== target && !track.muted) {
        await replaceMediaTrack('audio', {
          ...(audioInputIdRef.current ? { deviceId: { exact: audioInputIdRef.current } } : {}),
          echoCancellation: { ideal: next.echoCancellation },
          noiseSuppression: { ideal: next.noiseSuppression },
          autoGainControl: { ideal: next.autoGainControl },
        });
      }
    } catch {
      await replaceMediaTrack('audio', {
        ...(audioInputIdRef.current ? { deviceId: { exact: audioInputIdRef.current } } : {}),
        echoCancellation: { ideal: next.echoCancellation },
        noiseSuppression: { ideal: next.noiseSuppression },
        autoGainControl: { ideal: next.autoGainControl },
      }).catch(() => undefined);
    }
  }, [replaceMediaTrack]);

  const changeVideoQuality = useCallback(async (quality: VideoQuality) => {
    setVideoQuality(quality);
    const track = localStreamRef.current?.getVideoTracks()[0];
    if (track && !screenStreamRef.current) {
      const size = quality === '1080p' ? [1920, 1080] : quality === '480p' ? [640, 480] : [1280, 720];
      await track.applyConstraints({ width: { ideal: size[0] }, height: { ideal: size[1] }, frameRate: { ideal: 30, max: 30 } });
    }
  }, []);

  const changeScreenAudioVolume = useCallback((value: number) => {
    const volume = Math.max(0, Math.min(1, value));
    setScreenAudioVolume(volume);
    if (screenAudioGainRef.current) screenAudioGainRef.current.gain.setTargetAtTime(volume, screenAudioGainRef.current.context.currentTime, 0.015);
  }, []);

  const toggleMute = useCallback(() => {
    const next = !muted;
    localStreamRef.current?.getAudioTracks().forEach((track) => { track.enabled = !next; });
    setMuted(next);
  }, [muted]);

  const syncAndroidAudioRoute = useCallback(() => {
    const state = readAndroidAudioRouteState();
    if (!state) return false;
    setAndroidAudioRoute(state.selected);
    setAndroidActualAudioRoute(state.actual);
    setAndroidRoutePending(state.pending);
    setAndroidRouteError(state.error ? 'call.routeUnavailable' : '');
    return true;
  }, []);

  useEffect(() => {
    const routeChanged = () => { syncAndroidAudioRoute(); };
    window.addEventListener('opencord-audio-route', routeChanged);
    return () => window.removeEventListener('opencord-audio-route', routeChanged);
  }, [syncAndroidAudioRoute]);

  const selectAndroidAudioRoute = useCallback((route: AndroidAudioRoute) => {
    if (!window.OpenCordAudio || !isAndroidDirectAudioActive()) { setAndroidRouteError('call.routeUnavailable'); return; }
    try {
      const accepted = window.OpenCordAudio.select(route);
      if (!syncAndroidAudioRoute() && accepted) { setAndroidAudioRoute(route); setAndroidRouteError(''); }
      if (!accepted) setAndroidRouteError('call.routeUnavailable');
    } catch { setAndroidRouteError('call.routeUnavailable'); }
  }, [syncAndroidAudioRoute]);

  useEffect(() => {
    const bridge = window.OpenCordAudio;
    if (!bridge) return;
    if (call.status === 'idle' || call.status === 'error') {
      try { releaseDirectAndroidAudio(); } catch { /* native window may be closing */ }
      return;
    }
    const audioOnly = !cameraEnabled && !remoteHasVideo && !screenSharing && !remoteVisualIntent && !visualMediaPending;
    try {
      configureDirectAndroidAudio(call.status === 'connected', audioOnly);
      syncAndroidAudioRoute();
    } catch { setAndroidRouteError('call.routeUnavailable'); }
  }, [call.status, cameraEnabled, remoteHasVideo, screenSharing, remoteVisualIntent, visualMediaPending, syncAndroidAudioRoute]);

  // Legacy/test bridges have no native call-state callback.
  useEffect(() => {
    if (call.status === 'connected' && window.OpenCordAudio && !window.OpenCordAudio.configure) selectAndroidAudioRoute('auto');
  }, [call.status, selectAndroidAudioRoute]);

  const switchCamera = useCallback(async () => {
    if (cameraSwitchBusyRef.current || cameraToggleBusyRef.current || screenStartBusy.current || !cameraEnabledRef.current || !localStreamRef.current || screenStreamRef.current) return;
    const attempt = activeAttemptRef.current;
    if (!isCallCurrent(attempt)) return;
    cameraSwitchBusyRef.current = true;
    const current = localStreamRef.current;
    const activeCallId = callRef.current.callId;
    const actualPrevious = current.getVideoTracks()[0]?.getSettings().facingMode;
    const previous = actualPrevious === 'environment' || actualPrevious === 'user' ? actualPrevious : cameraFacingRef.current;
    const next = previous === 'environment' ? 'user' : 'environment';
    const stillCurrent = () => isCallCurrent(attempt) && localStreamRef.current === current && callRef.current.callId === activeCallId;
    // Most Android devices cannot open front/rear cameras simultaneously.
    current.getVideoTracks().forEach(track => { current.removeTrack(track); track.stop(); });
    try {
      await replaceMediaTrack('video', { ...videoConstraints(), deviceId: undefined, facingMode: { exact: next } });
      if (!stillCurrent()) return;
      cameraFacingRef.current = next;
      setCameraFacing(next); setVideoInputId(''); videoInputIdRef.current = ''; setCameraError('');
    } catch (error) {
      if (!stillCurrent()) return;
      // Restore only the old lens, not an arbitrary camera. Voice is independent.
      try {
        await replaceMediaTrack('video', { ...videoConstraints(), deviceId: undefined, facingMode: { exact: previous } });
        if (!stillCurrent()) return;
        cameraFacingRef.current = previous; setCameraFacing(previous);
      } catch {
        if (!stillCurrent()) return;
        current.getVideoTracks().forEach(track => { current.removeTrack(track); track.stop(); });
        cameraEnabledRef.current = false;
        setCameraEnabled(false);
        setLocalStream(new MediaStream(current.getTracks()));
        if (!screenStreamRef.current) await cameraVideoSenderRef.current?.replaceTrack(null).catch(() => undefined);
        if (!stillCurrent()) return;
        const active = callRef.current;
        if (active.callId && active.peerId) void sendSignal(active.peerId, active.callId, 'screen_state', {
          sharing: Boolean(screenStreamRef.current), camera: false,
        }).catch(() => undefined);
      }
      if (stillCurrent()) setCameraError(error instanceof Error ? error.message : String(error));
    } finally { if (isCallCurrent(attempt)) cameraSwitchBusyRef.current = false; }
  }, [replaceMediaTrack, videoConstraints, sendSignal, isCallCurrent]);
  const toggleSpeaker = useCallback(() => setSpeakerEnabled((enabled) => !enabled), []);
  const toggleCamera = useCallback(async () => {
    if (callRef.current.status === 'idle' || cameraSwitchBusyRef.current || cameraToggleBusyRef.current || screenStartBusy.current) return;
    const current = localStreamRef.current;
    if (!current) return;
    const attempt = activeAttemptRef.current;
    if (!isCallCurrent(attempt)) return;
    const stillCurrent = () => isCallCurrent(attempt) && localStreamRef.current === current;
    cameraToggleBusyRef.current = true;
    if (!cameraEnabled) setVisualMediaPending(true);
    try {
    const publishVideoState = (camera: boolean) => {
      if (!stillCurrent()) return;
      const callId = callRef.current.callId;
      const targetPeer = callRef.current.peerId || callPeerIdRef.current;
      if (callId && targetPeer) {
        void sendSignal(targetPeer, callId, 'screen_state', {
          sharing: Boolean(screenStreamRef.current),
          camera,
        }).catch(() => undefined);
      }
    };
    if (cameraEnabled) {
      // Stop the capture track to release the camera device; the negotiated
      // transceiver stays alive so the camera can be enabled again later.
      current.getVideoTracks().forEach((track) => { track.enabled = false; track.stop(); current.removeTrack(track); });
      if (!screenStreamRef.current && cameraVideoSenderRef.current) {
        await cameraVideoSenderRef.current.replaceTrack(null).catch(() => undefined);
        if (!stillCurrent()) return;
      }
      setLocalStream(new MediaStream(current.getTracks()));
      cameraEnabledRef.current = false;
      setCameraEnabled(false);
      setCameraError('');
      publishVideoState(false);
      return;
    }
    let acquiredTrack: MediaStreamTrack | null = null;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('Доступ к камере недоступен в текущем WebView.');
      const constraints = videoConstraints();
      let fresh: MediaStream;
      const callIdAtStart = callRef.current.callId;
      try { fresh = await navigator.mediaDevices.getUserMedia({ audio: false, video: constraints }); }
      catch (error) {
        // Android WebView and Chromium may transiently fail to start a camera
        // after another preview releases it. Fall back only if no specific
        // device was requested, and never retry a denied permission.
        if (videoInputIdRef.current || !(error instanceof DOMException) || !['AbortError', 'NotReadableError', 'OverconstrainedError'].includes(error.name)) throw error;
        await new Promise(resolve => window.setTimeout(resolve, 250));
        if (!stillCurrent()) return;
        fresh = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...constraints, facingMode: undefined } });
      }
      if (!stillCurrent() || callRef.current.callId !== callIdAtStart) {
        fresh.getTracks().forEach(track => track.stop());
        return;
      }
      const track = fresh.getVideoTracks()[0];
      if (!track) { fresh.getTracks().forEach((item) => item.stop()); throw new Error('Камера не вернула видеопоток.'); }
      acquiredTrack = track;
      current.addTrack(track);
      setLocalStream(new MediaStream(current.getTracks()));
      if (!screenStreamRef.current) {
        if (cameraVideoSenderRef.current) await cameraVideoSenderRef.current.replaceTrack(track);
        else if (peerConnectionRef.current) peerConnectionRef.current.addTrack(track, current);
        if (!stillCurrent()) { track.stop(); return; }
        // Camera bitrate is capped per quality so the video track cannot
        // starve the audio track (or the encoder thread) on a loaded PC; the
        // share path sets its own, much higher parameters on top of this.
        const cameraSender = cameraVideoSenderRef.current;
        if (cameraSender) {
          const cap = videoQualityRef.current === '1080p' ? 4_000_000 : videoQualityRef.current === '480p' ? 1_000_000 : 2_500_000;
          try {
            const parameters = cameraSender.getParameters();
            parameters.encodings = (parameters.encodings?.length ? parameters.encodings : [{}]).map((encoding) => ({ ...encoding, maxBitrate: cap, maxFramerate: 30 }));
            await cameraSender.setParameters(parameters);
          } catch { /* keep encoder defaults */ }
          if (!stillCurrent()) { track.stop(); return; }
        }
      }
      if (!screenStreamRef.current) {
        // Smooth motion suits a camera; the screen-share path sets 'detail'.
        try { track.contentHint = 'motion'; } catch { /* readonly in some WebViews */ }
      }
      if (track.readyState !== 'live') throw new Error('call.cameraDisconnected');
      watchCameraTrack(track, current);
      const actualFacing = track.getSettings().facingMode;
      if (actualFacing === 'user' || actualFacing === 'environment') { cameraFacingRef.current = actualFacing; setCameraFacing(actualFacing); }
      cameraEnabledRef.current = true;
      setCameraEnabled(true);
      setCameraError('');
      publishVideoState(true);
      await refreshDevices();
    } catch (error) {
      if (!stillCurrent()) { acquiredTrack?.stop(); return; }
      // A missing/busy camera must not drop the audio connection.
      if (acquiredTrack) {
        acquiredTrack.stop();
        current.removeTrack(acquiredTrack);
        setLocalStream(new MediaStream(current.getTracks()));
        if (!screenStreamRef.current) await cameraVideoSenderRef.current?.replaceTrack(null).catch(() => undefined);
      }
      if (!stillCurrent()) return;
      setCameraError(error instanceof Error ? error.message : String(error));
    }
    } finally { if (isCallCurrent(attempt)) { cameraToggleBusyRef.current = false; setVisualMediaPending(false); } }
  }, [cameraEnabled, refreshDevices, sendSignal, videoConstraints, watchCameraTrack, isCallCurrent]);

  const stopScreenShare = useCallback(async () => {
    const attempt = activeAttemptRef.current;
    if (!isCallCurrent(attempt) || screenStartBusy.current) return;
    const screenStream = screenStreamRef.current;
    if (!screenStream) return;
    screenStartBusy.current = true;
    try {
    const activeConnection = peerConnectionRef.current;
    if (screenStatsTimerRef.current !== null) window.clearInterval(screenStatsTimerRef.current);
    screenStatsTimerRef.current = null;
    screenStatsPreviousRef.current = null;
    nativeScreenAbort.current?.abort(); nativeScreenAbort.current = null;
    nativeScreenRef.current?.stop(); nativeScreenRef.current = null;
    screenStream.getTracks().forEach((track) => { track.onended = null; track.stop(); });
    screenStreamRef.current = null;
    const cameraTrack = localStreamRef.current?.getVideoTracks()[0] ?? null;
    const videoSender = cameraVideoSenderRef.current ?? peerConnectionRef.current?.getSenders().find((sender) => sender.track?.kind === 'video');
    if (videoSender) {
      await videoSender.replaceTrack(cameraEnabledRef.current ? cameraTrack : null).catch(() => undefined);
      if (!isCallCurrent(attempt) || peerConnectionRef.current !== activeConnection) return;
      const previous = screenSenderParametersRef.current;
      if (previous) {
        try { await restoreVideoSenderParameters(videoSender, previous); } catch (error) { console.warn('OpenCord could not restore video sender parameters.', error); }
        if (!isCallCurrent(attempt)) return;
      }
    }
    if (!isCallCurrent(attempt)) return;
    if (screenAudioSenderRef.current) await screenAudioSenderRef.current.replaceTrack(null).catch(() => undefined);
    if (!isCallCurrent(attempt)) return;
    screenAudioGainRef.current = null;
    if (screenAudioContextRef.current) await screenAudioContextRef.current.close().catch(() => undefined);
    if (!isCallCurrent(attempt)) return;
    screenAudioContextRef.current = null;
    screenSenderParametersRef.current = null;
    screenQualityLevelRef.current = 0;
    screenBadSamplesRef.current = 0;
    screenGoodSamplesRef.current = 0;
    setScreenAudioAvailable(false);
    setScreenAudioWarning('');
    setScreenQualityLabel(SCREEN_SHARE_DEFAULT_LABEL);
    setScreenSharing(false);
    const sharePeer = callRef.current.peerId || callPeerIdRef.current;
    if (callRef.current.callId && sharePeer) {
      // Soft presence signal: lets the remote controller auto-stop when the
      // owner ends the share (it does not grant or execute anything).
      void sendSignal(sharePeer, callRef.current.callId, 'screen_state', {
        sharing: false,
        camera: cameraEnabledRef.current,
      }).catch(() => undefined);
    }
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = localStreamRef.current;
      void localVideoRef.current.play().catch(() => undefined);
    }
    } finally { if (isCallCurrent(attempt)) screenStartBusy.current = false; }
  }, [sendSignal, isCallCurrent]);

  const startScreenShare = useCallback(async () => {
    const attempt = activeAttemptRef.current;
    if (!isCallCurrent(attempt) || callRef.current.status !== 'connected') {
      throw new Error('Демонстрация экрана доступна во время активного звонка.');
    }
    if (screenStartBusy.current || cameraSwitchBusyRef.current || cameraToggleBusyRef.current || screenStreamRef.current) return;
    const androidNative = Boolean(window.OpenCordScreen);
    if (!androidNative && !navigator.mediaDevices?.getDisplayMedia) { throw new Error('call.shareUnavailable'); }
    const videoSender = cameraVideoSenderRef.current ?? peerConnectionRef.current?.getSenders().find((sender) => sender.track?.kind === 'video');
    if (!videoSender) throw new Error('Видеоканал ещё не готов. Попробуйте через несколько секунд.');
    // Create/resume the Web Audio graph while the click still has user
    // activation. Otherwise the system-audio graph can stay suspended after
    // the screen picker closes and the remote side receives silence.
    screenStartBusy.current = true; setVisualMediaPending(true);
    const callIdAtStart = callRef.current.callId;
    const activeConnection = peerConnectionRef.current;
    const stillCurrent = () => isCallCurrent(attempt) && peerConnectionRef.current === activeConnection && Boolean(activeConnection) && callRef.current.callId === callIdAtStart && callRef.current.status === 'connected';
    let ownCapture: { stop: () => void } | null = null;
    let ownAbort: AbortController | null = null;
    const stopOwnCapture = () => {
      ownCapture?.stop(); ownAbort?.abort();
      if (nativeScreenRef.current === ownCapture) nativeScreenRef.current = null;
      if (nativeScreenAbort.current === ownAbort) nativeScreenAbort.current = null;
    };
    let preparedAudioContext: AudioContext | null = null;
    try { if (!androidNative && screenAudioEnabled) preparedAudioContext = new AudioContext(); } catch { /* screen video can still be shared */ }
    if (preparedAudioContext) {
      try {
        if (preparedAudioContext.state === 'suspended') await preparedAudioContext.resume();
      } catch { /* Retried from the next pointer/key gesture below. */ }
    }
    type ExtendedDisplayMediaOptions = DisplayMediaStreamOptions & {
      systemAudio?: 'include' | 'exclude';
      monitorTypeSurfaces?: 'include' | 'exclude';
    };
    let displayStream: MediaStream;
    try {
      if (!stillCurrent()) throw new StaleCallError();
      const displayOptions: ExtendedDisplayMediaOptions = {
        video: {
          width: { ideal: SCREEN_SHARE_CAPTURE.width, max: SCREEN_SHARE_CAPTURE.width },
          height: { ideal: SCREEN_SHARE_CAPTURE.height, max: SCREEN_SHARE_CAPTURE.height },
          frameRate: { ideal: SCREEN_SHARE_CAPTURE.fps, max: SCREEN_SHARE_CAPTURE.fps },
        },
        audio: screenAudioEnabled
          ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false } as MediaTrackConstraints
          : false,
        systemAudio: screenAudioEnabled ? 'include' : 'exclude',
        monitorTypeSurfaces: 'include',
      };
      if (androidNative) {
        const abort = new AbortController(); ownAbort = abort;
        nativeScreenAbort.current = abort;
        const capture = await captureAndroidScreen(abort.signal);
        ownCapture = capture;
        if (!stillCurrent()) { capture.stop(); throw new StaleCallError(); }
        nativeScreenRef.current = capture;
        displayStream = capture.stream;
      } else displayStream = await navigator.mediaDevices.getDisplayMedia(displayOptions);
      if (!stillCurrent()) {
        displayStream.getTracks().forEach(track => track.stop());
        throw new Error('call.shareUnavailable');
      }
    } catch (error) {
      if (preparedAudioContext) void preparedAudioContext.close().catch(() => undefined);
      stopOwnCapture();
      if (isCallCurrent(attempt)) { screenStartBusy.current = false; setVisualMediaPending(false); }
      if (!isCallCurrent(attempt)) return;
      throw error;
    }
    const displayTrack = displayStream.getVideoTracks()[0];
    if (!displayTrack || displayTrack.readyState !== 'live') {
      displayStream.getTracks().forEach((track) => track.stop());
      if (preparedAudioContext) void preparedAudioContext.close().catch(() => undefined);
      stopOwnCapture();
      if (isCallCurrent(attempt)) { screenStartBusy.current = false; setVisualMediaPending(false); }
      throw new Error('Не удалось получить видеопоток экрана.');
    }
    let displayRevoked = false;
    displayTrack.onended = () => { displayRevoked = true; if (screenStreamRef.current === displayStream && !screenStartBusy.current) void stopScreenShare(); };
    const assertLiveCapture = () => { if (!stillCurrent() || displayRevoked || displayTrack.readyState !== 'live') throw new Error('call.shareUnavailable'); };
    try {
      assertLiveCapture();
      if (preparedAudioContext) screenAudioContextRef.current = preparedAudioContext;
      // Detail mode keeps small text and window borders sharp.  Motion mode
      // favours smooth camera-like movement and makes desktop text blurry.
      displayTrack.contentHint = 'detail';
      const sourceSettings = displayTrack.getSettings();
      const sourceWidth = sourceSettings.width && sourceSettings.width > 0 ? sourceSettings.width : 1920;
      const sourceHeight = sourceSettings.height && sourceSettings.height > 0 ? sourceSettings.height : 1080;
      const desktopTier = screenShareTier(0, sourceWidth, sourceHeight);
      const initialTier = androidNative ? { ...desktopTier, bitrate: 3_500_000, fps: ANDROID_SCREEN_FPS, label: sourceWidth + ' × ' + sourceHeight + ' · ≤' + ANDROID_SCREEN_FPS + ' FPS' } : desktopTier;
      const senderParameters = videoSender.getParameters();
      screenSenderParametersRef.current = structuredClone(senderParameters);
      const encodings = senderParameters.encodings?.length ? senderParameters.encodings : [{}];
      senderParameters.encodings = encodings.map((encoding) => ({
        ...encoding,
        maxBitrate: initialTier.bitrate,
        maxFramerate: initialTier.fps,
        scaleResolutionDownBy: initialTier.scaleResolutionDownBy,
      }));
      // Keep the native resolution of text and UI; WebRTC still adapts actual
      // sending bitrate to the available network capacity.
      (senderParameters as RTCRtpSendParameters & { degradationPreference?: 'maintain-framerate' | 'maintain-resolution' | 'balanced' }).degradationPreference = 'maintain-resolution';
      await videoSender.setParameters(senderParameters);
      assertLiveCapture();
      await videoSender.replaceTrack(displayTrack);
      assertLiveCapture();
      screenStreamRef.current = displayStream;
      setScreenQualityLabel(initialTier.label);
      const displayAudioTrack = displayStream.getAudioTracks()[0];
      if (screenAudioEnabled && displayAudioTrack && screenAudioSenderRef.current && screenAudioContextRef.current) {
        const audioContext = screenAudioContextRef.current;
        if (audioContext.state === 'suspended') {
          try { await audioContext.resume(); } catch { /* Unlocked by the next gesture. */ }
          assertLiveCapture();
          if (audioContext.state === 'suspended') {
            const unlock = () => { void audioContext.resume().catch(() => undefined); };
            window.addEventListener('pointerdown', unlock, { once: true, passive: true });
            window.addEventListener('keydown', unlock, { once: true });
          }
        }
        const source = audioContext.createMediaStreamSource(new MediaStream([displayAudioTrack]));
        const gain = audioContext.createGain();
        const destination = audioContext.createMediaStreamDestination();
        gain.gain.value = screenAudioVolume;
        source.connect(gain);
        gain.connect(destination);
        const outgoingAudioTrack = destination.stream.getAudioTracks()[0];
        if (!outgoingAudioTrack) throw new Error('Не удалось подготовить системный звук для передачи.');
        await screenAudioSenderRef.current.replaceTrack(outgoingAudioTrack);
        assertLiveCapture();
        screenAudioGainRef.current = gain;
        setScreenAudioAvailable(true);
        setScreenAudioWarning('');
      } else {
        setScreenAudioAvailable(false);
        setScreenAudioWarning(androidNative ? '' : screenAudioEnabled
          ? 'Windows не предоставила звук для выбранного источника. В окне выбора экрана включите «Поделиться системным звуком» или выберите весь экран.'
          : '');
      }
      assertLiveCapture();
      setScreenSharing(true);
      const sharePeer = callRef.current.peerId || callPeerIdRef.current;
      if (callRef.current.callId && sharePeer) {
        void sendSignal(sharePeer, callRef.current.callId, 'screen_state', { sharing: true }).catch(() => undefined);
      }
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = displayStream;
        void localVideoRef.current.play().catch(() => undefined);
      }

      // A nominal capture profile is not the achieved rate. Report actual
      // encoded frames and dimensions for Android as observed by WebRTC.
      if (androidNative) {
        let previous: { frames: number; timestamp: number } | null = null;
        screenStatsTimerRef.current = window.setInterval(() => {
          const pc = peerConnectionRef.current;
          if (!pc || screenStreamRef.current !== displayStream) return;
          void pc.getStats().then(report => {
            if (screenStreamRef.current !== displayStream) return;
            let outbound: (RTCOutboundRtpStreamStats & {
              kind?: string; framesPerSecond?: number; framesEncoded?: number;
              frameWidth?: number; frameHeight?: number;
            }) | undefined;
            report.forEach(stat => {
              if (stat.type === 'outbound-rtp' && (stat.kind === 'video' || stat.mediaType === 'video')) outbound = stat;
            });
            if (!outbound) return;
            const frames = outbound.framesEncoded;
            let fps = outbound.framesPerSecond;
            if (typeof frames === 'number') {
              if (fps == null && previous && outbound.timestamp > previous.timestamp) {
                fps = Math.max(0, (frames - previous.frames) * 1000 / (outbound.timestamp - previous.timestamp));
              }
              previous = { frames, timestamp: outbound.timestamp };
            }
            if (fps != null && Number.isFinite(fps)) {
              const width = outbound.frameWidth || displayTrack.getSettings().width || sourceWidth;
              const height = outbound.frameHeight || displayTrack.getSettings().height || sourceHeight;
              setScreenQualityLabel(width + ' × ' + height + ' · ' + Math.round(fps) + ' FPS');
            }
          }).catch(() => undefined);
        }, 2000);
      }

      // Sample sender/ICE statistics for diagnosis without flooding the console.
      if (!androidNative) screenStatsTimerRef.current = window.setInterval(() => {
        const pc = peerConnectionRef.current;
        if (!pc || !isCallCurrent(attempt) || screenStreamRef.current !== displayStream) return;
        void pc.getStats().then(async (report) => {
          if (!isCallCurrent(attempt) || screenStreamRef.current !== displayStream) return;
          // Keep the diagnostics compatible with the DOM typings shipped by the
          // project's TypeScript version. Some WebRTC stats interfaces are not
          // exposed consistently across TypeScript/lib.dom releases.
          type ScreenOutboundStats = RTCOutboundRtpStreamStats & {
            kind?: string;
            bytesSent?: number;
            framesPerSecond?: number;
            framesEncoded?: number;
            qualityLimitationReason?: string;
          };
          type ScreenRemoteInboundStats = RTCStats & {
            kind?: string;
            packetsLost?: number;
            fractionLost?: number;
          };
          type ScreenCandidateStats = RTCStats & { candidateType?: string };
          let outbound: ScreenOutboundStats | undefined;
          let remoteInbound: ScreenRemoteInboundStats | undefined;
          let selectedPair: RTCIceCandidatePairStats | undefined;
          report.forEach((stat) => {
            if (stat.type === 'outbound-rtp') {
              const videoStat = stat as ScreenOutboundStats;
              if (videoStat.kind === 'video') outbound = videoStat;
            }
            if (stat.type === 'remote-inbound-rtp') {
              const videoStat = stat as ScreenRemoteInboundStats;
              if (videoStat.kind === 'video') remoteInbound = videoStat;
            }
            if (stat.type === 'candidate-pair') {
              const pair = stat as RTCIceCandidatePairStats;
              if (pair.state === 'succeeded' && pair.nominated) selectedPair = pair;
            }
          });
          if (!outbound) return;
          const previous = screenStatsPreviousRef.current;
          const bytesSent = outbound.bytesSent ?? 0;
          // Never infer poor quality from a low frame rate: a static screen
          // may send almost no frames while remaining perfectly sharp.
          // Only an explicit encoder/bandwidth limitation justifies a change.
          const limitation = outbound.qualityLimitationReason;
          const limited = limitation === 'cpu' || limitation === 'bandwidth';
          if (limited) {
            screenBadSamplesRef.current += 1;
            screenGoodSamplesRef.current = 0;
          } else if (limitation === 'none' || limitation == null) {
            screenGoodSamplesRef.current += 1;
            screenBadSamplesRef.current = 0;
          } else {
            screenBadSamplesRef.current = Math.max(0, screenBadSamplesRef.current - 1);
            screenGoodSamplesRef.current = 0;
          }
          // React on the second consecutive bad sample (the first sample
          // after a tier change is skewed by the switch itself): under a
          // loaded PC the encoder reports `cpu` continuously, and waiting
          // for a third sample meant several seconds of stutter and a
          // growing sender queue before the resolution came down.
          let nextLevel = screenQualityLevelRef.current;
          if (screenBadSamplesRef.current >= 2 && nextLevel < SCREEN_SHARE_TIERS.length - 1) nextLevel += 1;
          else if (screenGoodSamplesRef.current >= 10 && nextLevel > 0) nextLevel -= 1;
          if (nextLevel !== screenQualityLevelRef.current && !screenAdaptationBusyRef.current) {
            screenAdaptationBusyRef.current = true;
            screenQualityLevelRef.current = nextLevel;
            screenBadSamplesRef.current = 0;
            screenGoodSamplesRef.current = 0;
            const tier = screenShareTier(nextLevel, sourceWidth, sourceHeight);
            setScreenQualityLabel(tier.label);
            const sender = pc.getSenders().find((item) => item.track?.kind === 'video');
            if (sender) {
              try {
                const parameters = sender.getParameters();
                parameters.encodings = (parameters.encodings?.length ? parameters.encodings : [{}]).map((encoding) => ({
                  ...encoding, maxBitrate: tier.bitrate, maxFramerate: tier.fps, scaleResolutionDownBy: tier.scaleResolutionDownBy,
                }));
                await sender.setParameters(parameters);
                const activeTrack = screenStreamRef.current?.getVideoTracks()[0];
                if (activeTrack) await activeTrack.applyConstraints({ frameRate: { ideal: tier.fps, max: tier.fps } }).catch(() => undefined);
              } catch (adaptError) {
                console.warn('OpenCord adaptive screen quality update failed.', adaptError);
              }
            }
            screenAdaptationBusyRef.current = false;
          }
          const elapsedSeconds = previous ? (outbound.timestamp - previous.timestamp) / 1000 : 0;
          const bitrateKbps = previous && elapsedSeconds > 0 ? Math.max(0, (bytesSent - previous.bytesSent) * 8 / elapsedSeconds / 1000) : 0;
          screenStatsPreviousRef.current = { timestamp: outbound.timestamp, bytesSent };
          // Diagnostics are never worth CPU on a loaded machine: skip the
          // report entirely while the document is hidden, and emit at most
          // one line per 15 seconds otherwise.
          if (typeof document !== 'undefined' && document.hidden) return;
          const now = Date.now();
          if (now - screenDebugLoggedAtRef.current < 15_000) return;
          screenDebugLoggedAtRef.current = now;
          const localCandidate = selectedPair ? report.get(selectedPair.localCandidateId) as ScreenCandidateStats | undefined : undefined;
          const remoteCandidate = selectedPair ? report.get(selectedPair.remoteCandidateId) as ScreenCandidateStats | undefined : undefined;
          console.debug('[OpenCord screen-share]', {
            fps: outbound.framesPerSecond ?? null,
            adaptiveQuality: screenQualityLevelRef.current,
            bitrateKbps: Math.round(bitrateKbps),
            framesEncoded: outbound.framesEncoded ?? null,
            qualityLimitation: outbound.qualityLimitationReason ?? 'unknown',
            remotePacketsLost: remoteInbound?.packetsLost ?? null,
            remoteFractionLost: remoteInbound?.fractionLost ?? null,
            candidateRoute: localCandidate?.candidateType && remoteCandidate?.candidateType ? `${localCandidate.candidateType} → ${remoteCandidate.candidateType}` : 'unknown',
            rttMs: selectedPair?.currentRoundTripTime != null ? Math.round(selectedPair.currentRoundTripTime * 1000) : null,
          });
        }).catch((error) => console.debug('OpenCord screen-share stats unavailable.', error));
      }, 2000);
    } catch (error) {
      displayTrack.onended = null;
      if (!isCallCurrent(attempt)) {
        displayStream.getTracks().forEach(track => track.stop());
        stopOwnCapture();
        if (preparedAudioContext) void preparedAudioContext.close().catch(() => undefined);
        return;
      }
      const previous = screenSenderParametersRef.current;
      if (previous) {
        try { await restoreVideoSenderParameters(videoSender, previous); } catch (restoreError) { console.warn('OpenCord could not roll back screen-share sender parameters.', restoreError); }
      }
      if (!isCallCurrent(attempt)) { stopOwnCapture(); return; }
      if (screenAudioSenderRef.current) await screenAudioSenderRef.current.replaceTrack(null).catch(() => undefined);
      if (!isCallCurrent(attempt)) { stopOwnCapture(); return; }
      screenAudioGainRef.current = null;
      if (screenAudioContextRef.current) await screenAudioContextRef.current.close().catch(() => undefined);
      if (!isCallCurrent(attempt)) { stopOwnCapture(); return; }
      screenAudioContextRef.current = null;
      screenStreamRef.current = null;
      setScreenAudioAvailable(false);
      setScreenAudioWarning('');
      screenSenderParametersRef.current = null;
      displayStream.getTracks().forEach((track) => track.stop());
      stopOwnCapture();
      // A failure after replaceTrack must not leave the peer looking at a
      // stopped screen track: restore the camera track (or silence) first.
      const cameraTrack = cameraEnabledRef.current ? localStreamRef.current?.getVideoTracks()[0] ?? null : null;
      try { await videoSender.replaceTrack(cameraTrack); } catch (restoreError) { console.warn('OpenCord could not restore camera after failed screen share.', restoreError); }
      if (!isCallCurrent(attempt)) return;
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = localStreamRef.current;
        void localVideoRef.current.play().catch(() => undefined);
      }
      throw error;
    } finally {
      if (isCallCurrent(attempt)) {
        screenStartBusy.current = false; setVisualMediaPending(false);
        if (displayRevoked && screenStreamRef.current === displayStream) void stopScreenShare();
      }
    }
  }, [screenAudioEnabled, screenAudioVolume, stopScreenShare, sendSignal, isCallCurrent]);


  useEffect(() => {
    const unlock = () => unlockCallAudio();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock);
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  useEffect(() => {
    if (!callSoundsEnabled) {
      stopCallLoop();
      return;
    }
    if (call.status === 'incoming') startCallLoop('incoming', callSoundsVolume);
    else if (call.status === 'outgoing') startCallLoop('outgoing', callSoundsVolume);
    else {
      stopCallLoop();
      if (call.status === 'error') playCallTone('error', callSoundsVolume);
    }
    return () => stopCallLoop();
  }, [call.status, callSoundsEnabled, callSoundsVolume]);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen<CallSignalEvent>('call-event', ({ payload }) => {
      if (!active || !accountIdRef.current || payload.event !== 'call.signal') return;
      const current = callRef.current;
      if (payload.signalType === 'invite') {
        const invitePayload = payload.payload as { media?: CallMedia };
        const media: CallMedia = invitePayload.media === 'video' ? 'video' : 'audio';
        const incoming: CallState = { callId: payload.callId, status: 'incoming', error: '', media, conversationId: payload.conversationId, peerId: payload.fromUserId };
        if (payload.callId === current.callId || waitingRef.current?.callId === payload.callId) return;
        if (current.status !== 'idle') {
          if (waitingRef.current) {
            void sendSignal(payload.fromUserId, payload.callId, 'reject', { reason: 'busy' }, payload.conversationId).catch(() => undefined);
            return;
          }
          const owner = accountIdRef.current;
          waitingRef.current = incoming; setWaitingCall(incoming);
          if (callSoundsEnabledRef.current) playCallTone('waiting', callSoundsVolumeRef.current);
          waitingTimer.current = window.setTimeout(() => {
            if (waitingRef.current !== incoming || accountIdRef.current !== owner) return;
            clearWaitingCall();
            void sendSignal(incoming.peerId, incoming.callId, 'reject', { reason: 'busy' }, incoming.conversationId).catch(() => undefined);
          }, 30000);
          return;
        }
        installIncomingCall(incoming);
        return;
      }
      const waiting = waitingRef.current;
      if (waiting && waiting.callId === payload.callId && waiting.conversationId === payload.conversationId && waiting.peerId === payload.fromUserId && (payload.signalType === 'end' || payload.signalType === 'reject')) {
        clearWaitingCall(); return;
      }
      const attempt = activeAttemptRef.current;
      if (!isCallCurrent(attempt) || payload.callId !== attempt.callId ||
          payload.conversationId !== current.conversationId || payload.fromUserId !== current.peerId) return;
      if (payload.signalType === 'screen_state') {
        if (current.status === 'incoming') return;
        const sharing = (payload.payload as { sharing?: unknown } | null)?.sharing === true;
        const camera = (payload.payload as { camera?: unknown } | null)?.camera === true;
        remoteVisualIntentRef.current = sharing || camera; setRemoteVisualIntent(sharing || camera);
        if (sharing || camera) {
          remoteVideoStopGuardRef.current = null;
          setRemoteHasVideo(true);
        } else {
          remoteVideoStopGuardRef.current = performance.now();
          setRemoteHasVideo(false);
        }
        return;
      }
      if (payload.signalType === 'reject' || payload.signalType === 'end') {
        if (callSoundsEnabledRef.current) playCallTone(payload.signalType === 'reject' ? 'rejected' : 'ended', callSoundsVolumeRef.current);
        callRef.current = IDLE_CALL;
        callConversationIdRef.current = '';
        callPeerIdRef.current = '';
        closeMedia();
        setCall(IDLE_CALL);
        return;
      }
      // An incoming offer must not cause getUserMedia before the local user
      // accepts. Current unified clients send their offer only after acceptance.
      if (current.status === 'incoming' && payload.signalType !== 'ice') return;
      void (async () => {
        try {
          const pc = peerConnectionRef.current;
          const assertLive = () => { if (!isCallCurrent(attempt)) throw new StaleCallError(); };
          switch (payload.signalType) {
            case 'accept': {
              if (current.status !== 'outgoing') return;
              setStatus('connecting');
              if (callSoundsEnabledRef.current) playCallTone('accepted', callSoundsVolumeRef.current);
              const connection = await createPeerConnection(attempt);
              assertLive();
              const offer = await connection.createOffer();
              assertLive();
              await connection.setLocalDescription(offer);
              assertLive();
              await sendSignal(current.peerId, payload.callId, 'offer', { type: offer.type, sdp: offer.sdp }, current.conversationId);
              assertLive();
              if (connection.connectionState !== 'connected') setStatus('connecting');
              break;
            }
            case 'offer': {
              const connection = pc ?? await createPeerConnection(attempt);
              assertLive();
              const sdp = payload.payload as { type?: RTCSdpType; sdp?: string };
              if (!sdp.sdp || !sdp.type) throw new Error('Получено некорректное SDP-предложение.');
              await connection.setRemoteDescription(new RTCSessionDescription({ type: sdp.type, sdp: sdp.sdp }));
              assertLive();
              bindNegotiatedMediaSenders(connection, cameraVideoSenderRef, screenAudioSenderRef, true);
              await flushRemoteCandidates(connection);
              assertLive();
              const answer = await connection.createAnswer();
              assertLive();
              await connection.setLocalDescription(answer);
              assertLive();
              await sendSignal(current.peerId, payload.callId, 'answer', { type: answer.type, sdp: answer.sdp }, current.conversationId);
              assertLive();
              if (connection.connectionState !== 'connected') setStatus('connecting');
              break;
            }
            case 'answer': {
              if (!pc) return;
              const sdp = payload.payload as { type?: RTCSdpType; sdp?: string };
              if (!sdp.sdp || !sdp.type) throw new Error('Получен некорректный SDP-ответ.');
              await pc.setRemoteDescription(new RTCSessionDescription({ type: sdp.type, sdp: sdp.sdp }));
              assertLive();
              bindNegotiatedMediaSenders(pc, cameraVideoSenderRef, screenAudioSenderRef, false);
              await flushRemoteCandidates(pc);
              break;
            }
            case 'ice': {
              const ice = payload.payload as { candidate?: RTCIceCandidateInit };
              if (!ice.candidate) return;
              if (pc?.remoteDescription) await pc.addIceCandidate(new RTCIceCandidate(ice.candidate));
              else remoteCandidatesRef.current.push(ice.candidate);
              break;
            }
          }
        } catch (error) {
          if (!(error instanceof StaleCallError)) failCall(attempt, error instanceof Error ? error.message : String(error));
        }
      })();
    }).then((stop) => { if (active) unlisten = stop; else stop(); }).catch(() => {
      // No current call should be left capturing if the event stream fails.
      if (active) failCall(activeAttemptRef.current, 'Не удалось подписаться на события звонков.');
    });
    return () => {
      active = false;
      unlisten?.();
      if (waitingTimer.current !== null) window.clearTimeout(waitingTimer.current);
      waitingTimer.current = null; waitingRef.current = null;
      const current = callRef.current;
      const attempt = activeAttemptRef.current;
      if (current.callId && current.peerId && attempt?.accountId === accountIdRef.current) {
        void sendSignal(current.peerId, current.callId, 'end', {}, current.conversationId).catch(() => undefined);
      }
      callRef.current = IDLE_CALL;
      callConversationIdRef.current = '';
      callPeerIdRef.current = '';
      closeMedia();
      mountedRef.current = false;
    };
    // Stable across navigation, including communities: only the pinned
    // account/attempt owns capture and signalling.
  }, [closeMedia, createPeerConnection, flushRemoteCandidates, sendSignal, clearWaitingCall, installIncomingCall, isCallCurrent, setStatus, failCall]);

  useEffect(() => {
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = remoteStream;
      remoteAudioRef.current.muted = !speakerEnabled;
      remoteAudioRef.current.volume = remoteVolume;
      const audioElement = remoteAudioRef.current as HTMLAudioElement & { setSinkId?: (sinkId: string) => Promise<void>; sinkId?: string };
      const sink = window.OpenCordAudio ? '' : audioOutputId;
      if (audioElement.setSinkId && audioElement.sinkId !== sink && (sink || audioElement.sinkId)) void audioElement.setSinkId(sink).catch(() => undefined);
      const attempt = activeAttemptRef.current;
      if (remoteStream) void remoteAudioRef.current.play().catch((error) => {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        failCall(attempt, 'Браузер заблокировал воспроизведение звука.');
      });
    }
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = remoteStream;
      // The dedicated <audio> element owns playback and volume; the video
      // element must stay muted to avoid double audio and ignored mute.
      remoteVideoRef.current.muted = true;
      if (remoteStream?.getVideoTracks().length) void remoteVideoRef.current.play().catch(() => undefined);
    }
    if (localVideoRef.current) {
      const localPreview = screenStreamRef.current ?? localStream;
      localVideoRef.current.srcObject = localPreview;
      // The self tile mounts only after screenSharing/cameraEnabled flips to
      // true.  By then startScreenShare() has already run, so this effect is
      // the only place that can attach the capture stream to the new video.
      if (localPreview?.getVideoTracks().length) void localVideoRef.current.play().catch(() => undefined);
    }
  }, [audioOutputId, cameraEnabled, localStream, remoteStream, remoteVolume, screenSharing, speakerEnabled, failCall]);

  useEffect(() => {
    const tracks = remoteStream?.getVideoTracks() ?? [];
    const video = remoteVideoRef.current;
    const attempt = activeAttemptRef.current;
    const pc = peerConnectionRef.current;
    let disposed = false;
    let frameCallback: number | null = null;
    let confirmedAt = 0;
    let observedStopAt: number | null = null;
    let postStopProofAt = 0;
    let sampling = false;
    const decodedCounts = new Map<string, number>();
    const stillCurrent = () => !disposed && isCallCurrent(attempt) && peerConnectionRef.current === pc;

    // A reserved receive-only video transceiver can be live and even unmuted
    // before transmitting a single video frame. Neither track flags nor a
    // video element's stale dimensions/metadata prove a visual call.
    const updateFromTrack = () => {
      if (!stillCurrent()) return;
      if (remoteVisualIntentRef.current) { setRemoteHasVideo(true); return; }
      if (remoteVideoStopGuardRef.current !== null) { confirmedAt = 0; setRemoteHasVideo(false); return; }
      const live = tracks.some(track => track.readyState === 'live');
      const unmuted = tracks.some(track => track.readyState === 'live' && !track.muted);
      if (!live || (!unmuted && performance.now() - confirmedAt > 2000)) confirmedAt = 0;
      setRemoteHasVideo(confirmedAt > 0);
    };

    const confirmFrame = () => {
      if (!stillCurrent() || !tracks.some(track => track.readyState === 'live')) return;
      const now = performance.now();
      const stoppedAt = remoteVideoStopGuardRef.current;
      if (stoppedAt !== null) {
        // Do not resurrect stopped video from a frame already queued for
        // rendering, or one delayed packet. Require renewed frame delivery.
        if (stoppedAt !== observedStopAt) { observedStopAt = stoppedAt; postStopProofAt = 0; }
        if (now - stoppedAt < 750) return;
        if (!postStopProofAt) { postStopProofAt = now; return; }
        if (now - postStopProofAt < 120) return;
        remoteVideoStopGuardRef.current = null;
      }
      confirmedAt = now;
      setRemoteHasVideo(true);
    };

    const sampleDecoded = async () => {
      if (!stillCurrent() || !pc || sampling) return;
      sampling = true;
      try {
        const report = await pc.getStats();
        if (!stillCurrent()) return;
        let newFrames = false;
        report.forEach(raw => {
          const stat = raw as RTCStats & { kind?: string; mediaType?: string; framesDecoded?: number };
          if (stat.type !== 'inbound-rtp' || (stat.kind !== 'video' && stat.mediaType !== 'video') || typeof stat.framesDecoded !== 'number') return;
          const previous = decodedCounts.get(stat.id);
          // First sample proves a frame only on a fresh/non-stopped stream.
          // After explicit stop, establish the baseline before counting a delta.
          if ((previous === undefined && remoteVideoStopGuardRef.current === null && stat.framesDecoded > 0) ||
              (previous !== undefined && stat.framesDecoded > previous)) newFrames = true;
          decodedCounts.set(stat.id, stat.framesDecoded);
        });
        if (newFrames) confirmFrame();
        else updateFromTrack();
      } catch { /* a decoded frame callback can still provide proof */ }
      finally { sampling = false; }
    };

    updateFromTrack();
    const stateTimer = tracks.length ? window.setInterval(updateFromTrack, 500) : null;
    const statsTimer = tracks.length && pc ? window.setInterval(() => void sampleDecoded(), 1000) : null;
    if (statsTimer !== null) void sampleDecoded();
    tracks.forEach(track => {
      track.addEventListener('mute', updateFromTrack);
      track.addEventListener('unmute', updateFromTrack);
      track.addEventListener('ended', updateFromTrack);
    });
    const retryPlayback = () => {
      if (!stillCurrent() || !video || video.srcObject !== remoteStream) return;
      if (video.paused) void video.play().catch(() => undefined);
    };
    video?.addEventListener('loadedmetadata', retryPlayback);
    video?.addEventListener('loadeddata', retryPlayback);
    video?.addEventListener('canplay', retryPlayback);
    const watchFrames = () => {
      if (!stillCurrent() || !video?.requestVideoFrameCallback || tracks.every(track => track.readyState !== 'live')) return;
      frameCallback = video.requestVideoFrameCallback((_now, metadata) => {
        frameCallback = null;
        // RTP timestamp identifies a genuinely received WebRTC video frame.
        // On WebViews lacking this metadata, inbound framesDecoded is the
        // fallback; synthetic/stale playing and resize events are not evidence.
        if (video.srcObject === remoteStream && typeof (metadata as VideoFrameCallbackMetadata & { rtpTimestamp?: number }).rtpTimestamp === 'number') confirmFrame();
        watchFrames();
      });
    };
    watchFrames();
    return () => {
      disposed = true;
      if (stateTimer !== null) window.clearInterval(stateTimer);
      if (statsTimer !== null) window.clearInterval(statsTimer);
      tracks.forEach(track => {
        track.removeEventListener('mute', updateFromTrack);
        track.removeEventListener('unmute', updateFromTrack);
        track.removeEventListener('ended', updateFromTrack);
      });
      video?.removeEventListener('loadedmetadata', retryPlayback);
      video?.removeEventListener('loadeddata', retryPlayback);
      video?.removeEventListener('canplay', retryPlayback);
      if (frameCallback !== null) video?.cancelVideoFrameCallback?.(frameCallback);
    };
  }, [remoteStream, isCallCurrent]);

  // Captured system audio arrives on the reserved second audio transceiver.
  // It is played by its own hidden <audio> element with an independent
  // playback volume, so the remote microphone track cannot mask it.
  useEffect(() => {
    const audio = remoteScreenAudioRef.current;
    if (!audio) return;
    audio.srcObject = remoteScreenAudioStream;
    audio.volume = remoteScreenVolume;
    const sinkAudio = audio as HTMLAudioElement & { setSinkId?: (sinkId: string) => Promise<void>; sinkId?: string };
    const sink = window.OpenCordAudio ? '' : audioOutputId;
    if (sinkAudio.setSinkId && sinkAudio.sinkId !== sink && (sink || sinkAudio.sinkId)) void sinkAudio.setSinkId(sink).catch(() => undefined);
    if (remoteScreenAudioStream) void audio.play().catch(() => undefined);
  }, [audioOutputId, remoteScreenAudioStream, remoteScreenVolume]);

  useEffect(() => {
    const tracks = remoteScreenAudioStream?.getAudioTracks() ?? [];
    const update = () => setRemoteScreenAudioActive(tracks.some((track) => track.readyState === 'live' && !track.muted));
    update();
    tracks.forEach((track) => {
      track.addEventListener('mute', update);
      track.addEventListener('unmute', update);
      track.addEventListener('ended', update);
    });
    return () => tracks.forEach((track) => {
      track.removeEventListener('mute', update);
      track.removeEventListener('unmute', update);
      track.removeEventListener('ended', update);
    });
  }, [remoteScreenAudioStream]);

  useEffect(() => () => { closeMedia(); disposeCallAudio(); }, [closeMedia]);

  // Do not ring forever; a timer from a previous call may not end a new one.
  useEffect(() => {
    if (call.status !== 'outgoing') return;
    const attempt = activeAttemptRef.current;
    const timer = window.setTimeout(() => {
      if (!isCallCurrent(attempt) || callRef.current.status !== 'outgoing') return;
      failCall(attempt, 'Собеседник не ответил. Вызов отменён.');
    }, 45_000);
    return () => window.clearTimeout(timer);
  }, [call.status, call.callId, isCallCurrent, failCall]);
  // Live round-trip latency of the selected ICE candidate pair.  The value
  // comes from WebRTC's own STUN connectivity checks, so it is available for
  // both encrypted peer-to-peer and relayed calls without extra traffic.
  useEffect(() => {
    if (call.status !== 'connected') {
      if (mountedRef.current) setPingMs(null);
      return;
    }
    const pc = peerConnectionRef.current;
    if (!pc || typeof pc.getStats !== 'function') return;
    let cancelled = false;
    const sample = async () => {
      try {
        const report = await pc.getStats();
        let roundTripSeconds: number | null = null;
        let fallbackSeconds: number | null = null;
        report.forEach((raw) => {
          const stat = raw as RTCStats & { currentRoundTripTime?: number; roundTripTime?: number; nominated?: boolean; selectedCandidatePairId?: string };
          if (stat.type === 'candidate-pair' && stat.nominated === true && typeof stat.currentRoundTripTime === 'number') {
            roundTripSeconds = stat.currentRoundTripTime;
          }
          if ((stat.type === 'remote-inbound-rtp' || stat.type === 'remote-outbound-rtp') && typeof stat.roundTripTime === 'number') {
            fallbackSeconds = stat.roundTripTime;
          }
        });
        const seconds = roundTripSeconds ?? fallbackSeconds;
        if (!cancelled && mountedRef.current) setPingMs(seconds == null ? null : Math.max(0, Math.round(seconds * 1000)));
      } catch {
        if (!cancelled && mountedRef.current) setPingMs(null);
      }
    };
    void sample();
    const timer = window.setInterval(() => { if (typeof document === 'undefined' || !document.hidden) void sample(); }, 2500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [call.status]);

  return {
    call, waitingCall, declineWaiting, acceptWaiting, muted, speakerEnabled, cameraEnabled, remoteHasVideo, cameraError, remoteAudioRef, remoteScreenAudioRef, remoteVideoRef, localVideoRef,
    start, accept, reject: () => finishCall('reject'), end: () => finishCall('end'),
    toggleMute, toggleSpeaker, toggleCamera, switchCamera, cameraFacing, androidAudioRoute, androidActualAudioRoute, androidRoutePending, androidRouteError, selectAndroidAudioRoute, screenSharing, startScreenShare, stopScreenShare,
    screenAudioEnabled, setScreenAudioEnabled, screenAudioVolume, screenAudioAvailable, screenAudioWarning, changeScreenAudioVolume, screenQualityLabel,
    remoteScreenAudioActive, remoteScreenVolume, changeRemoteScreenVolume, pingMs,
    devices, audioInputId, audioOutputId, videoInputId, remoteVolume, audioProcessing, videoQuality,
    callSoundsEnabled, callSoundsVolume, setCallSoundsEnabled, setCallSoundsVolume,
    refreshDevices, selectAudioInput, selectAudioOutput, selectCamera, changeRemoteVolume, updateAudioProcessing, changeVideoQuality,
  };
}
