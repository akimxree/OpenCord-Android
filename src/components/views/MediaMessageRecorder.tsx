import { useEffect, useRef, useState } from 'react';
import { Mic, Video, Square, Send } from 'lucide-react';
import { Modal } from '../ui';
import { t } from '../../localization';

export type RecordingKind = 'voice' | 'video';
const MAX_BYTES = 16 * 1024 * 1024;

export function MediaMessageRecorder({ kind, onSend, onClose }: { kind: RecordingKind; onSend: (file: File) => Promise<void>; onClose: () => void }) {
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const previewUrlRef = useRef('');
  const active = useRef(false);
  const cancelled = useRef(false);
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
  };
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false; cancelled.current = true;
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
    if (state !== 'ready') return;
    setError(''); setElapsed(0); setState('starting'); cancelled.current = false;
    try {
      const mimeType = kind === 'voice' ? 'audio/webm;codecs=opus' : 'video/webm;codecs=vp8,opus';
      if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported(mimeType)) throw new Error(t('chat.mediaRecorderUnavailable'));
      const media = await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === 'video' ? { facingMode: 'user', width: { ideal: 480 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } } : false });
      if (!active.current || cancelled.current) { media.getTracks().forEach(track => track.stop()); return; }
      stream.current = media;
      if (preview.current) { preview.current.srcObject = media; void preview.current.play().catch(() => undefined); }
      const current = new MediaRecorder(media, { mimeType, audioBitsPerSecond: 32000, ...(kind === 'video' ? { videoBitsPerSecond: 700000 } : {}) });
      recorder.current = current;
      const chunks: Blob[] = [];
      let size = 0;
      current.ondataavailable = event => {
        if (event.data.size) { size += event.data.size; if (size > MAX_BYTES) { cancelled.current = true; if (current.state === 'recording') current.stop(); if (active.current) { setError(t('chat.recordingTooLarge')); setState('ready'); } release(); return; } chunks.push(event.data); }
      };
      current.onerror = () => { cancelled.current = true; release(); if (active.current) { setError(t('chat.mediaRecorderUnavailable')); setState('ready'); } };
      current.onstop = () => {
        release();
        if (!active.current || cancelled.current) return;
        if (!size) { setError(t('chat.mediaRecorderUnavailable')); setState('ready'); return; }
        const type = kind === 'voice' ? 'audio/webm' : 'video/webm';
        const recording = new File(chunks, `${kind === 'voice' ? 'voice' : 'video-message'}-${crypto.randomUUID()}.webm`, { type });
        const object = URL.createObjectURL(recording);
        if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = object; setFile(recording); setUrl(object); setState('preview');
      };
      current.start(500); setState('recording'); startedAt.current = Date.now();
      stopTimer.current = window.setInterval(() => { const seconds = Math.floor((Date.now() - startedAt.current) / 1000); setElapsed(seconds); if (seconds >= limit) stop(); }, 250);
    } catch (problem) { release(); if (active.current) { setError(problem instanceof Error ? problem.message : t('chat.mediaRecorderUnavailable')); setState('ready'); } }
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
