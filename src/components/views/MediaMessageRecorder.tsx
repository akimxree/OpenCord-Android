import { useCameraZoom } from '../../features/media-message/cameraZoom';
import { useEffect, useRef, useState } from 'react';
import { Mic, Video, Square, Send, SwitchCamera } from 'lucide-react';
import { Modal } from '../ui';
import { t, useLocale, localizeError } from '../../localization';
import { MediaPlayer } from '../ui/MediaPlayer';
import { RECORDING_LIMITS } from '../../features/chat/recordingLimits';
import { OneViewToggle } from '../../features/protected-message/OneViewMedia';
import { useAndroidProtectedWindow } from '../../features/protected-message/androidProtectedWindow';
import './MediaMessageRecorder.css';

export type RecordingKind = 'voice' | 'video';
type CameraFacing = 'user' | 'environment';
const AUDIO_CONSTRAINTS: MediaTrackConstraints = {channelCount:{ideal:1},sampleRate:{ideal:48_000}};
const videoConstraints=(facing:CameraFacing,exact:boolean):MediaTrackConstraints=>({
  facingMode:exact?{exact:facing}:{ideal:facing},
  width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:30,max:30},
});
const stopTracks=(media:MediaStream|null)=>media?.getTracks().forEach(track=>track.stop());
// Full HD at 30 FPS: a 90-second clip targets ~43.8 MB (3.8 Mb/s
// video + 96 kb/s audio), preserving headroom inside the 50 MiB ceiling.
// Voice remains 48 kb/s (~3.6 MB over ten minutes) under its 8 MiB ceiling.
const SIZE_STOP_HEADROOM = 1024 * 1024;
const VIDEO_BITRATE = 3_800_000;
const AUDIO_BITRATE = 96_000;
const VOICE_BITRATE = 48_000;
const WEBM_VIDEO = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm'];
const MP4_VIDEO = ['video/mp4;codecs=avc1.420028,mp4a.40.2', 'video/mp4'];
// Android's native Chromium may provide an efficient platform H.264 encoder;
// prefer it where supported, but do not assume availability or hardware use.
function videoMimeTypes(): string[] {
  const android = /Android/i.test(navigator.userAgent) || new URLSearchParams(location.search).get('platform') === 'android';
  return android ? [...MP4_VIDEO, ...WEBM_VIDEO] : [...WEBM_VIDEO, ...MP4_VIDEO];
}
const VOICE_MIME_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4'];

function recordingMime(kind: RecordingKind, value: string): { type: string; extension: string } | null {
  const type = value.split(';')[0].trim().toLowerCase();
  if (type === (kind === 'video' ? 'video/webm' : 'audio/webm')) return { type, extension: 'webm' };
  if (type === (kind === 'video' ? 'video/mp4' : 'audio/mp4')) return { type, extension: kind === 'video' ? 'mp4' : 'm4a' };
  return null;
}

export type RecordingDelivery={viewOnce:boolean;durationMs:number;clientId:string};
export function MediaMessageRecorder({ kind, onSend, onClose, oneViewAvailable=false }: { kind: RecordingKind; onSend: (file: File, options:RecordingDelivery) => Promise<void>; onClose: () => void; oneViewAvailable?:boolean }) {
  const locale=useLocale();
  const [viewOnce,setViewOnce]=useState(false);const protectedReady=useAndroidProtectedWindow(viewOnce);const protectedClientId=useRef<string|null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const previewUrlRef = useRef('');
  const active = useRef(false);
  const cancelled = useRef(false);
  const starting = useRef(false);
  const generation = useRef(0);
  const stopTimer = useRef<number | null>(null);
  const deadlineTimer = useRef<number | null>(null);
  const stoppedAt = useRef<number | null>(null);
  const startedAt = useRef(0);
  const [elapsed, setElapsed] = useState(0);
  const [recordedDuration,setRecordedDuration]=useState(0);
  const [captureInfo,setCaptureInfo]=useState('');
  const [cameraFacing,setCameraFacing]=useState<CameraFacing>('user');
  const [cameraPreview,setCameraPreview]=useState(false);
  const explicitlySelectedCamera=useRef(false);
  const [sizeLimited,setSizeLimited]=useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState('');
  const [state, updateState] = useState<'ready' | 'switching' | 'starting' | 'recording' | 'stopping' | 'preview' | 'sending'>('ready');
  const stateRef=useRef<typeof state>('ready');
  const setState=(next:typeof state)=>{stateRef.current=next;updateState(next);};
  const [error, setError] = useState('');
  const zoom=useCameraZoom(setError);
  const trackCleanup=useRef<(()=>void)|null>(null);
  const {seconds:limit,maxBytes}=RECORDING_LIMITS[kind];
  const release = () => {
    if (stopTimer.current !== null) clearInterval(stopTimer.current);
    stopTimer.current = null;
    if(deadlineTimer.current!==null)clearTimeout(deadlineTimer.current);
    deadlineTimer.current=null;
    trackCleanup.current?.();trackCleanup.current=null;zoom.attach(null);
    stopTracks(stream.current);
    stream.current = null;
    if (preview.current) preview.current.srcObject = null;
    if(active.current)setCameraPreview(false);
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
    if (stateRef.current==='recording' && (current?.state === 'recording' || current?.state === 'paused')) {
      stoppedAt.current ??= performance.now();
      setElapsed(Math.min(limit,Math.floor((stoppedAt.current-startedAt.current)/1000)));
      setState('stopping');
      try { current.stop(); } catch { cancelled.current=true;setError(t('chat.mediaRecorderUnavailable'));setState('ready');release(); }
    }
  };
  const configureCamera=async(media:MediaStream,requested:CameraFacing,exact:boolean,valid:()=>boolean)=>{
    const videoTrack=media.getVideoTracks()[0];
    if(!videoTrack||videoTrack.readyState!=='live')throw new Error(t('chat.cameraSwitchFailed'));
    const first=videoTrack.getSettings();
    if(exact&&first.facingMode&&first.facingMode!==requested)throw new Error(t('chat.cameraSwitchFailed'));
    if('contentHint' in videoTrack)try{videoTrack.contentHint='motion';}catch{/* optional */}
    // Retain negotiated camera capability fallback, not strict resolution.
    try{
      const caps=videoTrack.getCapabilities?.();
      const maxW=caps?.width?.max??0,maxH=caps?.height?.max??0;
      const lowPixels=(first.width??0)*(first.height??0)<1920*1080;
      const lowFps=(first.frameRate??30)<27&&(caps?.frameRate?.max??0)>=30;
      if((lowPixels&&maxW*maxH>=1920*1080)||lowFps){
        const portrait=(first.height??0)>(first.width??0);
        await videoTrack.applyConstraints({width:{ideal:portrait?1080:1920},height:{ideal:portrait?1920:1080},frameRate:{ideal:30,max:30}});
      }
    }catch{/* use negotiated lower-capability camera */}
    if(!valid()){stopTracks(media);return false;}
    if(videoTrack.readyState!=='live'||stream.current!==media)throw new Error(t('chat.cameraSwitchFailed'));
    const settings=videoTrack.getSettings();
    if(exact&&settings.facingMode&&settings.facingMode!==requested)throw new Error(t('chat.cameraSwitchFailed'));
    const actual=settings.facingMode==='user'||settings.facingMode==='environment'?settings.facingMode:requested;
    setCameraFacing(actual);
    setCaptureInfo([settings.width&&settings.height?`${settings.width}×${settings.height}`:'',settings.frameRate?`${Math.round(settings.frameRate)} FPS`:''].filter(Boolean).join(' · '));
    if(preview.current){preview.current.srcObject=media;void preview.current.play().catch(()=>undefined);}
    setCameraPreview(true);
    zoom.attach(videoTrack);
    // A granted camera may still be starting during a rapid lens switch.
    // Wait for this exact preview source to produce a decoded frame.
    const element=preview.current;
    const deadline=performance.now()+4000;
    while(valid()&&stream.current===media&&videoTrack.readyState==='live'){
      if(element?.srcObject===media&&element.readyState>=2&&element.videoWidth>0&&element.videoHeight>0)return true;
      if(performance.now()>=deadline)throw new Error(t('chat.cameraSwitchFailed'));
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    if(!valid()){stopTracks(media);return false;}
    throw new Error(t('chat.cameraSwitchFailed'));
  };
  const openExactCamera=async(facing:CameraFacing,valid:()=>boolean)=>{
    const devices=navigator.mediaDevices;
    if(!devices?.getUserMedia||devices.getSupportedConstraints?.().facingMode!==true)throw new Error(t('chat.cameraSwitchFailed'));
    // Exact facing mode is deliberate: a device with only one camera must
    // not silently claim to have switched to the other.
    const media=await devices.getUserMedia({video:videoConstraints(facing,true),audio:false});
    if(!valid()){stopTracks(media);return false;}
    stream.current=media;
    return configureCamera(media,facing,true,valid);
  };
  const switchCamera=async()=>{
    if(kind!=='video'||stateRef.current!=='ready'||starting.current||zoom.isBusy())return;
    const devices=navigator.mediaDevices;
    if(!devices?.getUserMedia||devices.getSupportedConstraints?.().facingMode!==true){
      setError(t('chat.cameraSwitchFailed'));return;
    }
    const previous=cameraFacing;
    const hadPreview=Boolean(stream.current?.getVideoTracks().some(track=>track.readyState==='live'));
    const requested:CameraFacing=previous==='user'?'environment':'user';
    starting.current=true;cancelled.current=false;
    const session=++generation.current,valid=()=>active.current&&!cancelled.current&&generation.current===session;
    setState('switching');setError('');setCaptureInfo('');
    // Mobile camera services often cannot run both lenses simultaneously.
    // The preview has no mic, so releasing it here cannot interrupt audio.
    release();
    try{
      if(await openExactCamera(requested,valid))explicitlySelectedCamera.current=true;
    }catch{
      if(!valid())return;
      release();setCameraFacing(previous);setError(t('chat.cameraSwitchFailed'));
      if(hadPreview){
        try{await openExactCamera(previous,valid);}
        catch{if(valid()){release();setCaptureInfo('');setError(t('chat.cameraSwitchRestoreFailed'));}}
      }
    }finally{
      if(valid()){starting.current=false;setState('ready');}
    }
  };
  const start = async () => {
    if (stateRef.current !== 'ready' || starting.current || zoom.isBusy()) return;
    starting.current = true;
    const session = ++generation.current;
    const valid = () => active.current && !cancelled.current && generation.current === session;
    setError(''); setElapsed(0); setCaptureInfo('');setSizeLimited(false);setRecordedDuration(0);stoppedAt.current=null; setState('starting'); cancelled.current = false;
    try {
      if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) throw new Error(t('chat.mediaRecorderUnavailable'));
      const mimes = kind === 'video' ? videoMimeTypes() : VOICE_MIME_TYPES;
      const supported = mimes.filter(mime => {
        try { return typeof MediaRecorder.isTypeSupported !== 'function' || MediaRecorder.isTypeSupported(mime); }
        catch { return false; }
      });
      // A few WebViews advertise no explicit codecs but accept their platform
      // default. Try that last, still require a recognized output container.
      // Ideal constraints negotiate with the actual camera rather than rejecting
      // lower-capability devices. Do not retry denied permissions.
      let media:MediaStream;
      const existingVideo=kind==='video'?stream.current?.getVideoTracks().find(track=>track.readyState==='live'):undefined;
      if(existingVideo){
        // Keep the selected camera track live; request only microphone
        // access when the user explicitly starts the recording.
        const microphone=await navigator.mediaDevices.getUserMedia({audio:AUDIO_CONSTRAINTS,video:false});
        if(!valid()){stopTracks(microphone);return;}
        if(existingVideo.readyState!=='live'||!microphone.getAudioTracks().some(track=>track.readyState==='live')){
          stopTracks(microphone);throw new Error(t('chat.mediaRecorderUnavailable'));
        }
        try{microphone.getVideoTracks().forEach(track=>track.stop());media=new MediaStream([existingVideo,...microphone.getAudioTracks()]);}
        catch(problem){stopTracks(microphone);throw problem;}
      }else{
        release();
        media=await navigator.mediaDevices.getUserMedia({
          audio:AUDIO_CONSTRAINTS,
          video:kind==='video'?videoConstraints(cameraFacing,explicitlySelectedCamera.current):false,
        });
      }
      if(!valid()){stopTracks(media);return;}
      stream.current=media;
      if(!media.getAudioTracks().some(track=>track.readyState==='live'))throw new Error(t('chat.mediaRecorderUnavailable'));
      if(kind==='video'&&!await configureCamera(media,cameraFacing,explicitlySelectedCamera.current,valid))return;
      if(!valid()||stream.current!==media||!media.getTracks().every(track=>track.readyState==='live'))throw new Error(t('chat.mediaRecorderUnavailable'));
      const captureEnded=()=>{if(!valid()||stream.current!==media)return;cancelled.current=true;try{if(recorder.current?.state!=='inactive')recorder.current?.stop();}catch{}release();if(active.current){setError(t('chat.mediaRecorderUnavailable'));setState('ready');}};
      for(const track of media.getTracks())track.addEventListener('ended',captureEnded);
      trackCleanup.current=()=>{for(const track of media.getTracks())track.removeEventListener('ended',captureEnded);};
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
          if (size > maxBytes) {
            cancelled.current = true; chunks.length=0; if (current.state !== 'inactive') try{current.stop();}catch{/* release below */}
            if (active.current) { setError(t('chat.recordingTooLarge')); setState('ready'); }
            release(); return;
          }
          chunks.push(event.data);
          // Keep the accepted clip if a variable-rate encoder approaches the
          // hard cap early, but still reject an oversized final chunk.
          if(size>=maxBytes-SIZE_STOP_HEADROOM&&current.state==='recording'){
            setSizeLimited(true);stop();
          }
        };
        current.onerror = () => {
          if (!valid() || recorder.current !== current) return;
          cancelled.current = true; chunks.length=0; if(current.state!=='inactive')try{current.stop();}catch{/* release below */} release();
          if (active.current) { setError(t('chat.mediaRecorderUnavailable')); setState('ready'); }
        };
        current.onstop = () => {
          if (generation.current !== session || recorder.current !== current) return;
          const tracksLive=media.getTracks().every(track=>track.readyState==='live');
          release();recorder.current=null;
          if (!valid()) return;
          if(!tracksLive){setError(t('chat.mediaRecorderUnavailable'));setState('ready');return;}
          // Preserve the actual encoded container. In particular never label
          // an MP4 fallback as a .webm attachment.
          const encoded = recordingMime(kind, current.mimeType || chunks[0]?.type || mimeType || '');
          if (!size || !encoded || size > maxBytes) { setError(t('chat.mediaRecorderUnavailable')); setState('ready'); return; }
          const recording = new File(chunks, `${kind === 'voice' ? 'voice' : 'video-message'}-${crypto.randomUUID()}.${encoded.extension}`, { type: encoded.type });
          const object = URL.createObjectURL(recording);
          if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
          previewUrlRef.current = object; setFile(recording); setUrl(object);setRecordedDuration(Math.max(0.1,Math.min(limit,((stoppedAt.current??performance.now())-startedAt.current)/1000))); setState('preview');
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
      startedAt.current = performance.now(); setState('recording');
      deadlineTimer.current=window.setTimeout(stop,limit*1000);
      stopTimer.current = window.setInterval(() => {
        const seconds = Math.floor((performance.now() - startedAt.current) / 1000);
        setElapsed(Math.min(limit, seconds)); if (seconds >= limit) stop();
      }, 250);
    } catch (problem) {
      if (generation.current !== session) return;
      release();
      if (active.current) { setError(problem instanceof Error ? problem.message : t('chat.mediaRecorderUnavailable')); setState('ready'); }
    } finally { if (generation.current === session) starting.current = false; }
  };
  const send = async () => {
    if (!file || stateRef.current !== 'preview' || viewOnce&&!protectedReady) return;
    setState('sending');
    try { if(!protectedClientId.current)protectedClientId.current=crypto.randomUUID();await onSend(file,{viewOnce,durationMs:Math.round(recordedDuration*1000),clientId:protectedClientId.current}); if (active.current) onClose(); }
    catch (problem) { if (active.current) { setError(localizeError(problem instanceof Error?problem.message:String(problem))); setState('preview'); } }
  };
  return <Modal title={t(kind === 'voice' ? 'chat.voiceMessage' : 'chat.videoMessage')} onClose={onClose} closeLabel={t('common.close')}
    size="md" className="media-message-modal" footer={<div className="media-recorder-actions">
      {state === 'ready' && <button className="oc-btn oc-btn--primary" disabled={zoom.isBusy()} onClick={()=>void start()}>{kind==='voice'?<Mic size={18}/>:<Video size={18}/>} {t('chat.recordStart')}</button>}
      {state === 'recording' && <button className="oc-btn oc-btn--danger" onClick={stop}><Square size={18}/> {t('chat.recordStop')}</button>}
      {state === 'preview' && <button className="oc-btn oc-btn--primary" disabled={viewOnce&&!protectedReady} onClick={()=>void send()}><Send size={18}/> {t('common.send')}</button>}
      {(state==='switching'||state==='starting'||state==='stopping'||state==='sending')&&<p role="status">{t('common.loading')}</p>}
    </div>}>
    <section className="media-message-recorder" data-kind={kind} data-state={state}>
      {kind==='video'&&state!=='preview'&&state!=='sending'&&<>
        <div className="media-recorder-camera" data-facing={cameraFacing} data-live={cameraPreview}><video ref={preview} autoPlay muted playsInline/></div>
        <div className="media-recorder-camera-options">
          <span className="media-recorder-camera-facing" aria-live="polite">{t(cameraFacing==='user'?'chat.frontCamera':'chat.rearCamera')}</span>
          <button type="button" className="oc-btn media-recorder-switch-camera" disabled={state!=='ready'||zoom.isBusy()} onClick={()=>void switchCamera()} aria-label={t(cameraFacing==='user'?'chat.switchRearCamera':'chat.switchFrontCamera')}><SwitchCamera size={18}/>{t(cameraFacing==='user'?'chat.switchRearCamera':'chat.switchFrontCamera')}</button>
        </div>
        {zoom.render(state!=='ready'&&state!=='recording')}
      </>}

      {oneViewAvailable&&state==='preview'&&<OneViewToggle kind={kind} value={viewOnce} onChange={setViewOnce}/>}{(state==='preview'||state==='sending')&&(!viewOnce||protectedReady)&&<MediaPlayer src={url} kind={kind==='video'?'video':'audio'} durationHint={recordedDuration}/>}
      <p className="media-recorder-duration">{t('chat.recordingDuration',{seconds:elapsed,limit})}</p>
      <p className="media-recorder-limit">{t('chat.recordingLimitHint',{seconds:limit,mib:maxBytes/(1024*1024)})}</p>
      {kind==='video'&&<p className="media-recorder-quality">{captureInfo ? (locale==='ru'?'Камера: ':'Camera: ')+captureInfo : (locale==='ru'?'1080p · до 30 кадров/с при поддержке камеры':'1080p · up to 30 FPS when supported by the camera')}</p>}
      {sizeLimited&&<p role="status">{locale==='ru'?'Запись остановлена досрочно из-за ограничения размера.':'Recording stopped early to stay within the file size limit.'}</p>}
      {error&&<p role="alert">{error}</p>}
      <p>{t('chat.recordingReview')}</p>
    </section>
  </Modal>;
}