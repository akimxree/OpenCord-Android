import { useEffect, useRef, useState } from 'react';
import { Mic, Video, Square, Send } from 'lucide-react';
import { Modal } from '../ui';
import { t } from '../../localization';

export type RecordingKind = 'voice' | 'video';
const MAX_BYTES = 16 * 1024 * 1024;
// 720p at a stable 30 FPS, with a target payload of ~14.7 MB for a full
// 60-second message (1.9 Mb/s video + 64 kb/s audio). Keep the 16 MiB
// hard cap independently because encoders may exceed the bitrate target.
const VIDEO_BITRATE = 1_900_000;
const AUDIO_BITRATE = 64_000;
const VOICE_BITRATE = 48_000;
const VIDEO_MIME_TYPES = [
  'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm',
  'video/mp4;codecs=avc1.42001E,mp4a.40.2', 'video/mp4',
];
const VOICE_MIME_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4'];

function recordingMime(kind: RecordingKind, value: string): { type: string; extension: string } | null {
  const type = value.split(';')[0].trim().toLowerCase();
  if (type === (kind === 'video' ? 'video/webm' : 'audio/webm')) return { type, extension: 'webm' };
  if (type === (kind === 'video' ? 'video/mp4' : 'audio/mp4')) return { type, extension: kind === 'video' ? 'mp4' : 'm4a' };
  return null;
}

export function MediaMessageRecorder({ kind, onSend, onClose }: { kind: RecordingKind; onSend: (file: File) => Promise<void>; onClose: () => void }) {
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const previewUrlRef = useRef('');
  const active = useRef(false);
  const cancelled = useRef(false);
  const starting = useRef(false);
  const generation = useRef(0);
  const stopTimer = useRef<number | null>(null);
  const startedAt = useRef(0);
  const [elapsed, setElapsed] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState('');
  const [state, setState] = useState<'ready' | 'starting' | 'recording' | 'stopping' | 'preview' | 'sending'>('ready');
  const [error, setError] = useState('');
  const limit = kind === 'video' ? 60 : 120;
  const release = () => {
    if (stopTimer.current !== null) clearInterval(stopTimer.current);
    stopTimer.current = null;
    stream.current?.getTracks().forEach(track => track.stop());
    stream.current = null;
    if (preview.current) preview.current.srcObject = null;
  };
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false; cancelled.current = true; generation.current += 1; starting.current = false;
      if (recorder.current?.state !== 'inactive') try { recorder.current?.stop(); } catch { /* already stopped */ }
      release();
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    };
  }, []);
  const stop = () => {
    const current = recorder.current;
    if (current?.state === 'recording') { setState('stopping'); current.stop(); }
  };
  const start = async () => {
    if (state !== 'ready' || starting.current) return;
    starting.current = true;
    const session = ++generation.current;
    const valid = () => active.current && !cancelled.current && generation.current === session;
    setError(''); setElapsed(0); setState('starting'); cancelled.current = false;
    try {
      if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) throw new Error(t('chat.mediaRecorderUnavailable'));
      const mimes = kind === 'video' ? VIDEO_MIME_TYPES : VOICE_MIME_TYPES;
      const supported = mimes.filter(mime => {
        try { return typeof MediaRecorder.isTypeSupported !== 'function' || MediaRecorder.isTypeSupported(mime); }
        catch { return false; }
      });
      // A few WebViews advertise no explicit codecs but accept their platform
      // default. Try that last, still require a recognized output container.
      // Ideal constraints negotiate with the actual camera rather than rejecting
      // lower-capability devices. Do not retry denied permissions.
      const media = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: { ideal: 1 }, sampleRate: { ideal: 48_000 } },
        video: kind === 'video' ? { facingMode: { ideal: 'user' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } } : false,
      });
      if (!valid()) { media.getTracks().forEach(track => track.stop()); return; }
      stream.current = media;
      const videoTrack = media.getVideoTracks()[0];
      if (videoTrack && 'contentHint' in videoTrack) {
        try { videoTrack.contentHint = 'motion'; } catch { /* optional browser setting */ }
      }
      if (preview.current) { preview.current.srcObject = media; void preview.current.play().catch(() => undefined); }

      let started = false;
      for (const mimeType of [...supported, undefined]) {
        let current: MediaRecorder;
        try {
          current = new MediaRecorder(media, {
            ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: kind === 'video' ? AUDIO_BITRATE : VOICE_BITRATE,
            ...(kind === 'video' ? { videoBitsPerSecond: VIDEO_BITRATE } : {}),
          });
        } catch { continue; } // A support advertisement is not a constructor guarantee.
        const chunks: Blob[] = [];
        let size = 0;
        current.ondataavailable = event => {
          if (!valid() || recorder.current !== current || !event.data.size) return;
          size += event.data.size;
          if (size > MAX_BYTES) {
            cancelled.current = true; if (current.state === 'recording') current.stop();
            if (active.current) { setError(t('chat.recordingTooLarge')); setState('ready'); }
            release(); return;
          }
          chunks.push(event.data);
        };
        current.onerror = () => {
          if (!valid() || recorder.current !== current) return;
          cancelled.current = true; release();
          if (active.current) { setError(t('chat.mediaRecorderUnavailable')); setState('ready'); }
        };
        current.onstop = () => {
          if (generation.current !== session || recorder.current !== current) return;
          release();
          if (!valid()) return;
          // Preserve the actual encoded container. In particular never label
          // an MP4 fallback as a .webm attachment.
          const encoded = recordingMime(kind, current.mimeType || chunks[0]?.type || mimeType || '');
          if (!size || !encoded) { setError(t('chat.mediaRecorderUnavailable')); setState('ready'); return; }
          const recording = new File(chunks, `${kind === 'voice' ? 'voice' : 'video-message'}-${crypto.randomUUID()}.${encoded.extension}`, { type: encoded.type });
          const object = URL.createObjectURL(recording);
          if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
          previewUrlRef.current = object; setFile(recording); setUrl(object); setState('preview');
        };
        recorder.current = current;
        try {
          current.start(500);
          started = true;
          break;
        } catch {
          current.ondataavailable = current.onerror = current.onstop = null;
          recorder.current = null;
        }
      }
      if (!started) throw new Error(t('chat.mediaRecorderUnavailable'));
      setState('recording'); startedAt.current = Date.now();
      stopTimer.current = window.setInterval(() => {
        const seconds = Math.floor((Date.now() - startedAt.current) / 1000);
        setElapsed(Math.min(limit, seconds)); if (seconds >= limit) stop();
      }, 250);
    } catch (problem) {
      if (generation.current !== session) return;
      release();
      if (active.current) { setError(problem instanceof Error ? problem.message : t('chat.mediaRecorderUnavailable')); setState('ready'); }
    } finally { if (generation.current === session) starting.current = false; }
  };
  const send = async () => {
    if (!file || state !== 'preview') return;
    setState('sending');
    try { await onSend(file); if (active.current) onClose(); }
    catch (problem) { if (active.current) { setError(String(problem)); setState('preview'); } }
  };
  return <Modal title={t(kind === 'voice' ? 'chat.voiceMessage' : 'chat.videoMessage')} onClose={onClose} closeLabel={t('common.close')}>
    <section className="media-message-recorder">
      {kind === 'video' && state !== 'preview' && state !== 'sending' && <video ref={preview} autoPlay muted playsInline/>}
      {(state === 'preview' || state === 'sending') && (kind === 'video' ? <video src={url} controls playsInline/> : <audio src={url} controls/>)}
      <p>{t('chat.recordingDuration', { seconds: elapsed, limit })}</p>
      {state === 'ready' && <button className="oc-btn oc-btn--primary" onClick={() => void start()}>{kind === 'voice' ? <Mic size={16}/> : <Video size={16}/>} {t('chat.recordStart')}</button>}
      {state === 'recording' && <button className="oc-btn oc-btn--danger" onClick={stop}><Square size={16}/> {t('chat.recordStop')}</button>}
      {state === 'preview' && <button className="oc-btn oc-btn--primary" onClick={() => void send()}><Send size={16}/> {t('common.send')}</button>}
      {(state === 'starting' || state === 'stopping' || state === 'sending') && <p role="status">{t('common.loading')}</p>}
      {error && <p role="alert">{error}</p>}
      <p>{t('chat.recordingReview')}</p>
    </section>
  </Modal>;
}
