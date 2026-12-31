import { useEffect, useRef, useState } from 'react';
import { QrCode, ScanLine } from 'lucide-react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { Modal } from '../ui';
import { t } from '../../localization';

export function parseFriendQr(value: string): string | null {
  const match = /^opencord:\/\/friend\/([a-zA-Z][a-zA-Z0-9._-]{2,63})$/.exec(value.trim());
  return match?.[1] ?? null;
}

export function ProfileQr({ username, onScan, onClose }: { username: string; onScan: (username: string) => void; onClose: () => void }) {
  const [mode, setMode] = useState<'show' | 'scan'>('show');
  const [image, setImage] = useState('');
  const [error, setError] = useState('');
  const video = useRef<HTMLVideoElement>(null);
  const scanCallback = useRef(onScan); scanCallback.current = onScan;
  const ownPayload = 'opencord://friend/' + username;

  useEffect(() => {
    let active = true;
    if (!parseFriendQr(ownPayload)) { setError(t('friends.qrInvalid')); return; }
    void QRCode.toDataURL(ownPayload, { width: 260, margin: 3, errorCorrectionLevel: 'M' }).then(data => { if (active) setImage(data); }).catch(() => { if (active) setError(t('friends.qrInvalid')); });
    return () => { active = false; };
  }, [ownPayload]);

  useEffect(() => {
    if (mode !== 'scan') return;
    let active = true;
    let stream: MediaStream | null = null;
    let timer: number | null = null;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const close = () => { stream?.getTracks().forEach(track => track.stop()); if (timer !== null) clearInterval(timer); };
    const start = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 640 }, height: { ideal: 480 } } });
        if (!active) { close(); return; }
        if (!video.current || !context) throw new Error();
        video.current.srcObject = stream;
        await video.current.play();
        timer = window.setInterval(() => {
          const el = video.current;
          if (!active || !el || !el.videoWidth || !el.videoHeight) return;
          const scale = Math.min(1, 640 / Math.max(el.videoWidth, el.videoHeight));
          canvas.width = Math.max(1, Math.round(el.videoWidth * scale)); canvas.height = Math.max(1, Math.round(el.videoHeight * scale));
          context.drawImage(el, 0, 0, canvas.width, canvas.height);
          const data = context.getImageData(0, 0, canvas.width, canvas.height);
          const qr = jsQR(data.data, data.width, data.height, { inversionAttempts: 'attemptBoth' });
          if (!qr) return;
          const found = parseFriendQr(qr.data);
          if (!found || found === username) { setError(t('friends.qrInvalid')); return; }
          active = false; close(); scanCallback.current(found);
        }, 250);
      } catch { if (active) { setError(t('friends.qrCameraError')); close(); } }
    };
    void start();
    return () => { active = false; close(); };
  }, [mode, username]);

  return <Modal title={t('friends.qrTitle')} closeLabel={t('common.close')} onClose={onClose}>
    <div className="profile-qr">
      <div className="profile-qr-tabs"><button type="button" className={mode === 'show' ? 'friend-action friend-action--primary' : 'friend-action'} onClick={() => { setError(''); setMode('show'); }}><QrCode size={16}/> {t('friends.qrShow')}</button><button type="button" className={mode === 'scan' ? 'friend-action friend-action--primary' : 'friend-action'} onClick={() => { setError(''); setMode('scan'); }}><ScanLine size={16}/> {t('friends.qrScan')}</button></div>
      {mode === 'show' ? <>{image && <img alt={t('friends.qrShow')} src={image}/>}<strong>@{username}</strong></> : <video ref={video} autoPlay muted playsInline/>}
      <p>{t('friends.qrHint')}</p>
      {error && <p role="alert">{error}</p>}
    </div>
  </Modal>;
}
