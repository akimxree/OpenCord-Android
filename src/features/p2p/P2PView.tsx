import { useCallback, useEffect, useRef, useState } from 'react';
import { Radio } from 'lucide-react';
import { loadIdentity, type P2PIdentity } from './crypto';
import { P2P_LIMITS, P2P_PERMISSIONS, PERMISSION_LABELS, type ChatEntry, type IncomingFile, type RosterMember, type RoleDef, type P2PPermission } from './protocol';
import { P2PSession, type AccountProfile, type SessionEvents } from './session';
import { P2PMedia, type MediaSnapshot } from './media';
import { getLocale, useLocale } from '../../localization';
import './p2p.css';

const tr=(ru:string,en:string):string=>getLocale()==='ru'?ru:en;
const EN_PERMISSION_LABELS:Record<P2PPermission,string>={manageRoles:'Manage roles',kick:'Remove members',mute:'Mute members',chat:'Send messages',speak:'Speak',screen:'Share screen'};
const permissionLabel=(id:P2PPermission)=>getLocale()==='ru'?PERMISSION_LABELS[id]:EN_PERMISSION_LABELS[id];

type Mode = 'home' | 'host' | 'guest';
type RoomTab = 'members' | 'connect' | 'roles';
type RoleTone = 'owner' | 'admin' | 'moderator' | 'member' | 'custom';

function formatTime(ts: number): string {
  try { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch { return ''; }
}

function initialsOf(name: string): string {
  const trimmed = name.trim();
  return trimmed ? Array.from(trimmed)[0]!.toLocaleUpperCase() : '?';
}

function roleTone(roleId: string): RoleTone {
  return roleId === 'owner' || roleId === 'admin' || roleId === 'moderator' || roleId === 'member' ? roleId : 'custom';
}

/** The highest role decides the badge shown on a member card. */
function primaryRole(member: RosterMember): string {
  const weight = (id: string): number => id === 'owner' ? 0 : id === 'admin' ? 1 : id === 'moderator' ? 2 : id === 'member' ? 9 : 3;
  return [...member.roles].sort((a, b) => weight(a) - weight(b))[0] ?? 'member';
}

function formatDuration(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, '0');
  const seconds = Math.floor(totalSeconds % 60).toString().padStart(2, '0');
  return minutes + ':' + seconds;
}

function RemoteVideo({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (element) { element.srcObject = stream; void element.play().catch(() => undefined); }
    return () => { if (ref.current) ref.current.srcObject = null; };
  }, [stream]);
  if (!stream.getVideoTracks().some((track) => track.readyState === 'live')) return null;
  return <video ref={ref} className="p2p-remote-video" data-testid="p2p-remote-video" autoPlay playsInline muted />;
}

function RemoteAudio({ stream, muted }: { stream: MediaStream; muted: boolean }) {
  const ref = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (element) { element.srcObject = stream; void element.play().catch(() => undefined); }
    return () => { if (ref.current) ref.current.srcObject = null; };
  }, [stream]);
  useEffect(() => { if (ref.current) ref.current.muted = muted; }, [muted]);
  if (!stream.getAudioTracks().some((track) => track.readyState === 'live')) return null;
  return <audio ref={ref} autoPlay data-testid="p2p-remote-audio" />;
}

export function P2PView({ account, onClose }: { account: AccountProfile; onClose: () => void }) {
  useLocale();
  const [identity, setIdentity] = useState<P2PIdentity | null>(null);
  const [identityError, setIdentityError] = useState('');
  const [mode, setMode] = useState<Mode>('home');
  const [hostTitle, setHostTitle] = useState(tr("Моё сообщество","My community"));
  const [hostMax, setHostMax] = useState(6);
  const [inviteInput, setInviteInput] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [offerCode, setOfferCode] = useState('');
  const [offerInput, setOfferInput] = useState('');
  const [answerInput, setAnswerInput] = useState('');
  const [answerCode, setAnswerCode] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [roster, setRoster] = useState<RosterMember[]>([]);
  const [roleDefs, setRoleDefs] = useState<RoleDef[]>([]);
  const [files, setFiles] = useState<IncomingFile[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [media, setMedia] = useState<MediaSnapshot | null>(null);
  const [newRoleName, setNewRoleName] = useState('');
  const [newRolePerms, setNewRolePerms] = useState<P2PPermission[]>(['chat', 'speak']);
  const [tab, setTab] = useState<RoomTab>('members');
  const [expandedMember, setExpandedMember] = useState<string | null>(null);
  const [voiceSeconds, setVoiceSeconds] = useState(0);
  const sessionRef = useRef<P2PSession | null>(null);
  const mediaRef = useRef<P2PMedia | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadIdentity().then((value) => { if (!cancelled) setIdentity(value); }).catch((err: unknown) => { if (!cancelled) setIdentityError(String((err as Error)?.message || err)); });
    return () => { cancelled = true; };
  }, []);

  function stopRoom(): void {
    mediaRef.current?.dispose();
    mediaRef.current = null;
    sessionRef.current?.close();
    sessionRef.current = null;
  }

  function resetRoom(): void {
    stopRoom();
    setMode('home'); setInviteCode(''); setOfferCode(''); setAnswerCode(''); setOfferInput(''); setAnswerInput('');
    setMessages([]); setRoster([]); setRoleDefs([]); setFiles([]); setStatus(''); setMedia(null);
    setDraft(''); setTab('members'); setExpandedMember(null); setVoiceSeconds(0);
  }

  useEffect(() => () => { stopRoom(); }, []);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [messages]);

  const events = useCallback((): SessionEvents => ({
    onStatus: (text: string) => setStatus(text),
    onMessage: (entry: ChatEntry) => setMessages((current) => (current.some((item) => item.id === entry.id) ? current : [...current, entry])),
    onRoster: (members: RosterMember[], roles: RoleDef[]) => {
      setRoster(members); setRoleDefs(roles);
      sessionRef.current?.noteRoster(members);
      mediaRef.current?.syncMembers(members.map((member) => ({ pub: member.pub, inVoice: !!member.inVoice, muted: !!member.muted })));
      setExpandedMember((current) => (current && members.some((member) => member.pub === current) ? current : null));
    },
    onFile: (file: IncomingFile) => setFiles((current) => [...current, file]),
    onSignal: (inner: Record<string, unknown>) => { void mediaRef.current?.handleSignal(inner); },
    onKicked: (reason: string) => {
      resetRoom();
      setError(reason ? tr("Вас исключили из сообщества: ","You were removed from the community: ") + reason : tr("Вас исключили из сообщества.","You were removed from the community."));
    },
    onError: (text: string) => setError(text),
  }), []);

  const fail = (err: unknown) => setError(String((err as Error)?.message || err));

  const copy = (text: string, what: string) => {
    if (!text) return;
    navigator.clipboard?.writeText(text).then(() => setStatus(what + tr(" скопирован."," copied."))).catch(() => setError(tr("Не удалось скопировать: выделите код и нажмите Ctrl+C.","Could not copy. Select the code and use Copy.")));
  };

  const closeAll = () => { resetRoom(); onClose(); };

  const createHost = async () => {
    if (!identity) return;
    setBusy(true); setError(''); setStatus('');
    try {
      const { session, inviteCode: code } = await P2PSession.host(identity, account, hostTitle, hostMax, events());
      sessionRef.current = session;
      const manager = new P2PMedia({ identity, send: (inner) => { void session.sendSignal(inner); }, onChange: (snapshot) => setMedia(snapshot), onError: (text) => setError(text) });
      mediaRef.current = manager;
      manager.syncMembers([{ pub: identity.pub, inVoice: false, muted: false }]);
      setMedia(manager.snapshot());
      setInviteCode(code); setMode('host'); setTab('members'); setStatus(tr("Сообщество создано. Передайте приглашение участникам.","Community created. Share the invitation with participants."));
    } catch (err) { fail(err); } finally { setBusy(false); }
  };

  const acceptOffer = async () => {
    const session = sessionRef.current;
    if (!session) return;
    setBusy(true); setError(''); setStatus('');
    try {
      const code = await session.acceptOfferCode(offerInput);
      setAnswerCode(code); setOfferInput('');
    } catch (err) { fail(err); } finally { setBusy(false); }
  };

  const startGuest = async () => {
    if (!identity) return;
    setBusy(true); setError(''); setStatus('');
    try {
      const { session, offerCode: offer } = await P2PSession.guest(identity, account, inviteInput, events());
      sessionRef.current = session;
      const manager = new P2PMedia({ identity, send: (inner) => { void session.sendSignal(inner); }, onChange: (snapshot) => setMedia(snapshot), onError: (text) => setError(text) });
      mediaRef.current = manager;
      setMedia(manager.snapshot());
      setOfferCode(offer); setMode('guest'); setTab('members'); setStatus(tr("Код подключения готов. Передайте его владельцу сообщества.","The connection code is ready. Send it to the community owner."));
    } catch (err) { fail(err); } finally { setBusy(false); }
  };

  const finishJoin = async () => {
    const session = sessionRef.current;
    if (!session) return;
    setBusy(true); setError(''); setStatus('');
    try { await session.completeJoin(answerInput); setAnswerInput(''); } catch (err) { fail(err); } finally { setBusy(false); }
  };

  const toggleVoice = async () => {
    const manager = mediaRef.current; const session = sessionRef.current;
    if (!manager || !session) return;
    setError('');
    try {
      if (manager.isInVoice()) { manager.leaveVoice(); await session.setVoiceState(false, manager.isSharing()); setStatus(tr("Вы вышли из голосового канала.","You left the voice channel.")); }
      else { await manager.joinVoice(); await session.setVoiceState(true, manager.isSharing()); setStatus(tr("Голосовой канал подключён.","Voice channel connected.")); }
    } catch (err) { fail(err); }
  };

  const toggleScreen = async () => {
    const manager = mediaRef.current; const session = sessionRef.current;
    if (!manager || !session) return;
    setError('');
    try {
      if (manager.isSharing()) { manager.stopScreen(); await session.setVoiceState(manager.isInVoice(), false); setStatus(tr("Демонстрация экрана остановлена.","Screen sharing stopped.")); }
      else { await manager.startScreen(); await session.setVoiceState(manager.isInVoice(), true); setStatus(tr("Демонстрация экрана началась.","Screen sharing started.")); }
    } catch (err) { fail(err); }
  };

  const toggleMic = () => { const manager = mediaRef.current; if (!manager) return; manager.setMicMuted(!manager.snapshot().micMuted); };

  const send = async () => {
    const session = sessionRef.current;
    if (!session || !draft.trim()) return;
    setError('');
    try { await session.sendText(draft); setDraft(''); } catch (err) { fail(err); }
  };

  const sendFile = async (file: File | null) => {
    const session = sessionRef.current;
    if (!session || !file) return;
    setError('');
    try { await session.sendFile(file); setStatus(tr("Файл «","File “") + file.name + tr("» отправлен.","” sent.")); } catch (err) { fail(err); }
  };

  const adminAction = async (action: () => Promise<void>) => { setError(''); try { await action(); } catch (err) { fail(err); } };

  const createRole = async () => {
    const session = sessionRef.current; if (!session) return;
    setError('');
    try { await session.createRole(newRoleName, newRolePerms); setNewRoleName(''); setNewRolePerms(['chat', 'speak']); setStatus(tr("Роль создана.","Role created.")); }
    catch (err) { fail(err); }
  };

  const myMember = roster.find((member) => member.pub === identity?.pub);
  const myMuted = !!myMember?.muted;
  const myPerm = (permission: P2PPermission): boolean => {
    if (!identity) return false;
    if (mode === 'host') return true;
    const roles = myMember?.roles ?? [];
    return roleDefs.some((role) => roles.includes(role.id) && role.permissions.includes(permission));
  };
  const roleName = (id: string): string => getLocale()==='en'&&['owner','admin','moderator','member'].includes(id)?({owner:'Owner',admin:'Administrator',moderator:'Moderator',member:'Member'} as Record<string,string>)[id]:roleDefs.find((role)=>role.id===id)?.name??id;
  const isMemberMuted = (pub: string): boolean => !!roster.find((member) => member.pub === pub)?.muted;

  useEffect(() => {
    if (!myMuted) return;
    const manager = mediaRef.current; const session = sessionRef.current;
    if (!manager) return;
    if (manager.isInVoice()) { manager.leaveVoice(); void session?.setVoiceState(false, manager.isSharing()); }
    if (manager.isSharing()) { manager.stopScreen(); void session?.setVoiceState(false, false); }
  }, [myMuted]);

  const inVoice = !!media?.inVoice;
  const sharing = !!media?.sharing;
  const localScreen = sharing ? mediaRef.current?.getScreenStream() ?? null : null;
  const voiceMembers = roster.filter((member) => member.inVoice);
  const voiceCount = voiceMembers.length;

  useEffect(() => {
    if (!inVoice) { setVoiceSeconds(0); return; }
    const timer = window.setInterval(() => setVoiceSeconds((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [inVoice]);

  /* ------------------------------------------------------------ chat */

  const chat = (
    <section className="p2p-chat">
      <div className="p2p-log" ref={logRef} data-testid="p2p-log">
        <div className="p2p-chat-notice"><span aria-hidden="true">🔒</span><span>{tr("Сообщения шифруются ключом сообщества (AES-GCM) и подписываются ключом устройства. История хранится только на этом устройстве.","Messages are encrypted with the community key (AES-GCM) and signed with your device key. History stays on this device.")}</span></div>
        <div className="p2p-messages">
          {messages.map((entry) => (
            <div key={entry.id} className="p2p-msg" data-testid="p2p-message">
              <span className="p2p-msg-avatar" aria-hidden="true">{initialsOf(entry.name)}</span>
              <div className="p2p-msg-body">
                <div className="p2p-msg-meta"><strong>{entry.name}</strong><span>{formatTime(entry.ts)}</span></div>
                <div className="p2p-msg-text">{entry.text}</div>
              </div>
            </div>
          ))}
          {files.map((file) => (
            <div key={file.id} className="p2p-msg p2p-file">
              <span className="p2p-msg-avatar" aria-hidden="true">{tr("Ф","F")}</span>
              <div className="p2p-msg-body">
                <div className="p2p-msg-meta"><strong>{tr("Файл","File")}</strong><span>{file.size}{tr(" байт"," bytes")}</span></div>
                <a href={file.url} download={file.name}>{file.name}</a>
              </div>
            </div>
          ))}
        </div>
      </div>
      <form className="p2p-compose" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <label className="p2p-file-label">{tr("+ Файл","+ File")}<input type="file" disabled={myMuted} onChange={(event) => { const file = event.target.files?.[0] ?? null; event.target.value = ''; void sendFile(file); }} /></label>
        <input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={myMuted ? tr("Вы заглушены администратором","Muted by an administrator") : tr("Сообщество…","Community…")} maxLength={P2P_LIMITS.maxText} aria-label={tr("Сообщество","Community")} disabled={myMuted} />
        <button type="submit" disabled={!draft.trim() || myMuted}>{tr("Отправить","Send")}</button>
      </form>
    </section>
  );

  /* ------------------------------------------------------------ voice */

  const remoteStreams = (
    <div className="p2p-streams" data-testid="p2p-streams">
      {localScreen && <div className="p2p-stream-card has-video" data-testid="p2p-local-screen"><RemoteVideo stream={localScreen} /><span className="p2p-stream-name">{tr("Ваш экран","Your screen")}</span></div>}
      {(media?.peers ?? []).map((peer) => peer.streams.map((stream, index) => {
        const hasVideo = stream.getVideoTracks().some((track) => track.readyState === 'live');
        const hasAudio = stream.getAudioTracks().some((track) => track.readyState === 'live');
        if (!hasVideo && !hasAudio) return null;
        const name = roster.find((member) => member.pub === peer.pub)?.name ?? tr("Участник","Participant");
        return (
          <div key={peer.pub + ':' + index} className={'p2p-stream-card' + (hasVideo ? ' has-video' : ' has-audio-only')} data-testid="p2p-stream-card">
            {hasVideo && <RemoteVideo stream={stream} />}
            {hasAudio && <RemoteAudio stream={stream} muted={isMemberMuted(peer.pub)} />}
            <span className="p2p-stream-name">{hasVideo ? name + tr(" — экран"," — screen") : name}</span>
          </div>
        );
      }))}
    </div>
  );

  const voiceCard = (
    <section className="p2p-voice" data-testid="p2p-voicebar">
      <div className="p2p-voice-top">
        <div className="p2p-voice-head">
          <strong className="p2p-voice-title">{tr("Голосовой канал","Voice channel")}</strong>
          <div className="p2p-voice-meta">
            <span className={'p2p-voice-state' + (inVoice ? ' is-live' : '')} data-testid="p2p-voice-state">{inVoice ? tr("Голос подключён","Voice connected") : tr("Не подключён","Not connected")}</span>
            <span className="p2p-voice-sep" aria-hidden="true">·</span>
            <span className="p2p-voice-count" data-testid="p2p-voice-count">{tr("в голосе: ","In voice: ")}{voiceCount}</span>
          </div>
        </div>
        {inVoice ? (
          <span className="p2p-voice-timer" aria-hidden="true">{formatDuration(voiceSeconds)}</span>
        ) : (
          <div className="p2p-voice-actions">
            <button type="button" className="p2p-ghost" data-testid="p2p-screen-toggle" disabled={myMuted} onClick={() => void toggleScreen()}>{tr("Показать экран","Share screen")}</button>
            <button type="button" className="p2p-voice-toggle" data-testid="p2p-voice-toggle" disabled={myMuted} onClick={() => void toggleVoice()}>{tr("Войти в голос","Join voice")}</button>
          </div>
        )}
      </div>
      {inVoice && (
        <>
          <div className="p2p-voice-grid">
            {voiceMembers.map((member) => {
              const muted = !!member.muted || (member.pub === identity?.pub && !!media?.micMuted);
              return (
                <div key={member.pub} className={'p2p-voice-tile' + (muted ? ' is-muted' : '')}>
                  <span className="p2p-avatar p2p-avatar--lg" aria-hidden="true">{initialsOf(member.name)}<i className="p2p-avatar-dot is-live" /></span>
                  <strong>{member.name}</strong>
                  <small>{muted ? tr("микрофон выключен","Microphone off") : tr("говорит","Speaking")}</small>
                </div>
              );
            })}
          </div>
          {remoteStreams}
          <div className="p2p-voice-controls">
            <button type="button" className="p2p-ghost p2p-btn-sm" data-testid="p2p-mic-toggle" onClick={toggleMic}>{media?.micMuted ? tr("Включить микрофон","Unmute mic") : tr("Микрофон","Microphone")}</button>
            <button type="button" className={'p2p-ghost p2p-btn-sm' + (sharing ? ' is-sharing' : '')} data-testid="p2p-screen-toggle" disabled={myMuted} onClick={() => void toggleScreen()}>{sharing ? tr("Остановить показ","Stop sharing") : tr("Показать экран","Share screen")}</button>
            <button type="button" className="p2p-ghost p2p-btn-sm p2p-leave-voice" data-testid="p2p-voice-toggle" disabled={myMuted} onClick={() => void toggleVoice()}>{tr("Отключиться","Disconnect")}</button>
          </div>
        </>
      )}
    </section>
  );

  /* ------------------------------------------------------------ members tab */

  const participants = (
    <div className="p2p-participants" data-testid="p2p-members">
      <ul className="p2p-member-list">
        {roster.map((member) => {
          const isSelf = member.pub === identity?.pub;
          const isOwner = member.roles.includes('owner');
          const canManageRoles = myPerm('manageRoles') && !isSelf && !isOwner;
          const canAct = !isSelf && !isOwner && (canManageRoles || myPerm('mute') || myPerm('kick'));
          const isOpen = expandedMember === member.pub;
          const topRole = primaryRole(member);
          const muted = !!member.muted || (isSelf && !!media?.micMuted);
          return (
            <li key={member.pub} className={'p2p-member' + (isOpen ? ' is-expanded' : '')} data-testid="p2p-participant">
              <button type="button" className="p2p-member-row" aria-expanded={canAct ? isOpen : undefined} onClick={() => { if (canAct) setExpandedMember(isOpen ? null : member.pub); }}>
                <span className="p2p-avatar" aria-hidden="true">{initialsOf(member.name)}<i className={'p2p-avatar-dot' + (member.inVoice ? ' is-live' : '')} /></span>
                <span className="p2p-member-info">
                  <strong>{member.name}{isSelf && <em>{tr(" (вы)"," (you)")}</em>}</strong>
                  {member.username && <small>@{member.username}</small>}
                </span>
                <span className={'p2p-role-chip p2p-role-chip--' + roleTone(topRole)} data-testid="p2p-role-chip">{roleName(topRole)}</span>
              </button>
              {(muted || member.sharing) && (
                <div className="p2p-member-flags">
                  {muted && <span className="p2p-flag p2p-flag--muted">{tr("заглушён","Muted")}</span>}
                  {member.sharing && <span className="p2p-flag">{tr("демонстрация экрана","Screen sharing")}</span>}
                </div>
              )}
              {isOpen && canAct && (
                <div className="p2p-admin-actions">
                  {canManageRoles && (
                    <div className="p2p-role-assign">
                      <span className="p2p-admin-title">{tr("Роли","Roles")}</span>
                      {roleDefs.filter((role) => role.id !== 'owner').map((role) => (
                        <label key={role.id} className="p2p-role-option">
                          <input type="checkbox" checked={member.roles.includes(role.id)} onChange={(event) => { const rest = member.roles.filter((id) => id !== role.id && id !== 'owner'); const next = event.target.checked ? Array.from(new Set([...rest, role.id])) : (rest.length ? rest : ['member']); void adminAction(() => sessionRef.current!.setMemberRoles(member.pub, next)); }} />
                          <span>{roleName(role.id)}</span>
                        </label>
                      ))}
                    </div>
                  )}
                  <div className="p2p-member-buttons">
                    {myPerm('mute') && <button type="button" className="p2p-ghost p2p-btn-sm" data-testid="p2p-member-mute" onClick={() => void adminAction(() => sessionRef.current!.setMuted(member.pub, !member.muted))}>{member.muted ? tr("Снять заглушку","Unmute") : tr("Заглушить","Mute")}</button>}
                    {myPerm('kick') && <button type="button" className="p2p-ghost p2p-btn-sm p2p-danger" data-testid="p2p-member-kick" onClick={() => void adminAction(() => sessionRef.current!.kickMember(member.pub))}>{tr("Исключить","Remove")}</button>}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <p className="p2p-hint">{tr("Нажмите на участника, чтобы изменить роль, заглушить или исключить.","Tap a participant to change roles, mute or remove them.")}</p>
    </div>
  );

  /* ------------------------------------------------------------ connect tab */

  const hostConnection = (
    <div className="p2p-connect">
      <section className="p2p-step">
        <div className="p2p-step-head"><span className="p2p-step-num">1</span><strong>{tr("Отправьте приглашение","Send the invitation")}</strong></div>
        <textarea value={inviteCode} readOnly rows={1} spellCheck={false} className="p2p-code" data-testid="p2p-invite-code" aria-label={tr("Код приглашения","Invitation code")} />
        <button type="button" className="p2p-copy" onClick={() => copy(inviteCode, tr("Код приглашения","Invitation code"))}>{tr("Копировать приглашение","Copy invitation")}</button>
      </section>
      <section className="p2p-step">
        <div className="p2p-step-head"><span className="p2p-step-num">2</span><strong>{tr("Вставьте код участника (offer)","Paste the participant code (offer)")}</strong></div>
        <textarea value={offerInput} onChange={(event) => setOfferInput(event.target.value)} placeholder={tr("Участник пришлёт код ocp2p1:…","The participant sends an ocp2p1:… code")} rows={2} spellCheck={false} aria-label={tr("Код участника (offer)","Participant code (offer)")} />
        <button type="button" className="p2p-copy p2p-copy--quiet" onClick={() => void acceptOffer()} disabled={busy || !offerInput.trim()} data-testid="p2p-accept-offer">{tr("Создать код ответа","Create answer code")}</button>
      </section>
      <section className="p2p-step">
        <div className="p2p-step-head"><span className="p2p-step-num">3</span><strong>{tr("Отправьте ему ответ","Send the answer")}</strong></div>
        {answerCode ? (
          <>
            <textarea value={answerCode} readOnly rows={1} spellCheck={false} className="p2p-code" data-testid="p2p-answer-code" aria-label={tr("Код ответа","Answer code")} />
            <button type="button" className="p2p-copy" onClick={() => copy(answerCode, tr("Код ответа","Answer code"))}>{tr("Копировать ответ","Copy answer")}</button>
          </>
        ) : <p className="p2p-step-hint">{tr("Код ответа появится здесь после шага 2.","The answer code appears here after step 2.")}</p>}
      </section>
    </div>
  );

  const guestConnection = (
    <div className="p2p-connect">
      <section className="p2p-step">
        <div className="p2p-step-head"><span className="p2p-step-num">1</span><strong>{tr("Отправьте код подключения (offer)","Send the connection code (offer)")}</strong></div>
        <textarea value={offerCode} readOnly rows={1} spellCheck={false} className="p2p-code" data-testid="p2p-offer-code" aria-label={tr("Код подключения","Connection code")} />
        <button type="button" className="p2p-copy" onClick={() => copy(offerCode, tr("Код подключения","Connection code"))}>{tr("Копировать код подключения","Copy connection code")}</button>
      </section>
      <section className="p2p-step">
        <div className="p2p-step-head"><span className="p2p-step-num">2</span><strong>{tr("Вставьте ответ владельца (answer)","Paste the owner’s answer")}</strong></div>
        <textarea value={answerInput} onChange={(event) => setAnswerInput(event.target.value)} placeholder={tr("Вставьте код ocp2p1:…, который прислал владелец","Paste the ocp2p1:… code from the owner")} rows={2} spellCheck={false} aria-label={tr("Код ответа владельца","Owner answer code")} />
        <button type="button" className="p2p-copy" onClick={() => void finishJoin()} disabled={busy || !answerInput.trim()} data-testid="p2p-complete-join">{tr("Подключиться","Connect")}</button>
      </section>
    </div>
  );

  /* ------------------------------------------------------------ roles tab */

  const rolesPanel = (
    <div className="p2p-roles">
      <div className="p2p-role-list">
        {roleDefs.map((role) => (
          <div key={role.id} className={'p2p-role-card p2p-role-card--' + roleTone(role.id)}>
            <span className={'p2p-role-tag p2p-role-tag--' + roleTone(role.id)}>{roleName(role.id)}</span>
            <p>{role.permissions.map((item) => permissionLabel(item)).join(', ')}</p>
          </div>
        ))}
      </div>
      {myPerm('manageRoles') && (
        <form className="p2p-role-form" onSubmit={(event) => { event.preventDefault(); void createRole(); }}>
          <h4>{tr("Новая роль","New role")}</h4>
          <input data-testid="p2p-role-name" value={newRoleName} onChange={(event) => setNewRoleName(event.target.value)} placeholder={tr("Название роли","Role name")} maxLength={32} aria-label={tr("Название новой роли","New role name")} />
          <div className="p2p-perm-list">{P2P_PERMISSIONS.map((permission) => <label key={permission} className="p2p-role-option"><input type="checkbox" data-testid={'p2p-perm-' + permission} checked={newRolePerms.includes(permission)} onChange={(event) => setNewRolePerms((current) => event.target.checked ? Array.from(new Set([...current, permission])) : current.filter((item) => item !== permission))} /><span>{permissionLabel(permission)}</span></label>)}</div>
          <button type="submit" className="p2p-primary" data-testid="p2p-role-create" disabled={!newRoleName.trim()}>{tr("Создать роль","Create role")}</button>
        </form>
      )}
    </div>
  );

  const tabs: { id: RoomTab; label: string; badge?: string }[] = [
    { id: 'members', label: tr("Участники","Members"), badge: String(roster.length) },
    { id: 'connect', label: tr("Подключение","Connection") },
    { id: 'roles', label: tr("Роли","Roles"), badge: String(roleDefs.length) },
  ];

  return (
    <div className="p2p-overlay" role="region" aria-label={tr("Сообщество","Community")} data-testid="p2p-overlay">
      <div className="p2p-panel">
        <header className="p2p-header">
          <div className="p2p-brand">
            <span className="p2p-brand-icon" aria-hidden="true"><Radio size={18} /></span>
            <div className="p2p-brand-text">
              <span className="p2p-eyebrow">OPENCORD / COMMUNITY</span>
              <h2 className="p2p-title">{mode === 'home' ? tr("Сообщества","Communities") : tr("Сообщество","Community")}</h2>
              <span className="p2p-sub">{tr("Закрытая P2P-комната без сервера OpenCord","Private P2P room without the OpenCord server")}</span>
            </div>
          </div>
          <div className="p2p-header-actions">
            {mode !== 'home' && <button type="button" className="p2p-ghost p2p-ghost--accent" onClick={() => resetRoom()}>{tr("Покинуть сообщество","Leave community")}</button>}
            <button type="button" className="p2p-ghost" onClick={closeAll}>{mode === 'home' ? tr("К переписке","Back to chat") : tr("← К переписке","← Back to chat")}</button>
          </div>
        </header>
        {identityError && <div className="auth-error" role="alert">{identityError}</div>}
        {mode === 'home' && (
          <div className="p2p-home">
            <p className="p2p-note">{tr("Сообщество работает внутри вашего аккаунта: имя и @username берутся из профиля. Голос, демонстрация экрана, чат, участники, роли и модерация доступны в одном окне.","The community uses your account profile and @username. Voice, screen sharing, chat, members, roles and moderation are in one place.")}</p>
            <p className="p2p-account">{tr("Вы входите как ","You are signed in as ")}<strong>{account.displayName}</strong>{account.username ? ' (@' + account.username + ')' : ''}</p>
            <div className="p2p-home-grid">
              <section className="p2p-card">
                <h3>{tr("Создать сообщество","Create community")}</h3>
                <label className="p2p-field"><span>{tr("Название сообщества","Community name")}</span><input value={hostTitle} onChange={(event) => setHostTitle(event.target.value)} maxLength={P2P_LIMITS.maxTitle} /></label>
                <label className="p2p-field"><span>{tr("Участников (2–10)","Participants (2–10)")}</span>
                  <select value={hostMax} onChange={(event) => setHostMax(Number(event.target.value))}>{Array.from({ length: 9 }, (_, i) => i + 2).map((n) => <option key={n} value={n}>{n}</option>)}</select>
                </label>
                <button type="button" className="p2p-primary" onClick={() => void createHost()} disabled={busy || !identity} data-testid="p2p-create">{tr("Создать сообщество","Create community")}</button>
              </section>
              <section className="p2p-card">
                <h3>{tr("Войти по приглашению","Join by invitation")}</h3>
                <label className="p2p-field"><span>{tr("Код приглашения","Invitation code")}</span>
                  <textarea value={inviteInput} onChange={(event) => setInviteInput(event.target.value)} placeholder={tr("Вставьте код приглашения ocp2p1:…","Paste the invitation code ocp2p1:…")} rows={3} spellCheck={false} aria-label={tr("Код приглашения","Invitation code")} />
                </label>
                <button type="button" className="p2p-primary" onClick={() => void startGuest()} disabled={busy || !identity || !inviteInput.trim()} data-testid="p2p-join">{tr("Войти в сообщество","Join community")}</button>
              </section>
            </div>
          </div>
        )}
        {mode !== 'home' && (
          <div className="p2p-room">
            <main className="p2p-main">
              {voiceCard}
              {chat}
            </main>
            <aside className="p2p-side">
              <div className="p2p-tabs" role="tablist" aria-label={tr("Разделы сообщества","Community sections")}>
                {tabs.map((item) => (
                  <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={'p2p-tab' + (tab === item.id ? ' is-active' : '')} data-testid={'p2p-tab-' + item.id} onClick={() => setTab(item.id)}>
                    {item.label}{item.badge !== undefined && <span className="p2p-tab-badge">{item.badge}</span>}
                  </button>
                ))}
              </div>
              <div className="p2p-tabpanel" role="tabpanel">
                {tab === 'members' && participants}
                {tab === 'connect' && (mode === 'host' ? hostConnection : guestConnection)}
                {tab === 'roles' && rolesPanel}
              </div>
              {tab === 'members' && <button type="button" className="p2p-invite" onClick={() => setTab('connect')}>{tr("+ Пригласить участника","+ Invite member")}</button>}
              {status && <div className="p2p-status" role="status">✓ {status}</div>}
            </aside>
          </div>
        )}
        {error && <div className="auth-error" role="alert">{error}</div>}
      </div>
    </div>
  );
}
