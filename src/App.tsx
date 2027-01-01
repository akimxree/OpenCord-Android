import {createProtectedExpiryClock} from './features/protected-message/expiryClock';
import { ComposerReplyTransition } from './components/ui/ComposerReplyTransition';
import { RemoteSessionGate } from './components/call/remoteSessionGate';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { MessageMutationGate,useVersionedState,type MutationScope } from './features/chat/messageMutation';
import { openUrl } from '@tauri-apps/plugin-opener';
import { formatLastSeen } from './lib/formatLastSeen';
import { playSurfaceEntrance } from './lib/surfaceEntrance';
import { useProtectedMessages } from './features/protected-message/useProtectedMessages';
import { useAndroidProtectedWindow } from './features/protected-message/androidProtectedWindow';
import { protectedTextSend, protectedMediaSend } from './features/protected-message/protectedClient';
import { protectedMessageExpired, validOneViewBlob } from './features/protected-message/types';
import { TtlMessageDialog, TtlComposerChip, TtlBadge } from './features/protected-message/TtlMessageDialog';
import { OneViewCard, OneViewOpenDialog, OneViewViewer } from './features/protected-message/OneViewMedia';
import { ForwardDialog, SelectionBar, SelectionToggle, ForwardedLabel, selectableMessage, isProtectedMessage, MAX_SELECTION, encodeForwarded, type ForwardItem } from './features/chat/forwardSelection';
import { copyableUserText, copyUserMessage } from './features/chat/copyMessage';
import { preserveAndroidComposerFocus, dismissFocusedAndroidComposer } from './lib/composerFocus';
import { DevBadge, rolesForUsername } from './components/ui/DevBadge';

declare global { interface Window { OpenCordPush?: { getToken: () => string; requestNotificationPermission?: () => void; getDeviceLabel?: () => string; clearConversationNotifications?: (conversationId: string) => void; getPendingConversationId?: () => string; clearPendingConversationId?: () => void } } }
let pushRegistration: { userId: string; promise: Promise<void> } | null = null;
let registeredFcmToken = '';
let registeredPushUserId = '';
let activePushUserId = '';

const waitForAndroidPushToken = async (
  attempts = 30,
  intervalMs = 1000,
): Promise<string> => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const token = window.OpenCordPush?.getToken?.().trim();

    if (token) return token;

    if (attempt < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  throw new Error('FCM token was not available after 30 seconds');
};

const registerAndroidPush = async (userId: string): Promise<void> => {
  if (!userId) return;
  activePushUserId = userId;
  if (pushRegistration?.userId === userId) return pushRegistration.promise;

  const registration = { userId, promise: Promise.resolve() };
  registration.promise = (async () => {
    // A permission denied by the user on the login screen used to leave push
    // silently unavailable until they found the system setting. Re-check after
    // authentication; Android itself decides whether the prompt can be shown.
    window.OpenCordPush?.requestNotificationPermission?.();
    const token = await waitForAndroidPushToken();

    if (activePushUserId !== userId) return;
    if (token === registeredFcmToken && userId === registeredPushUserId) return;

    const notifyMessages = localStorage.getItem('opencord-notify-messages') !== 'false';
    await invoke('push_register_current_device', { fcmToken: token, notifyMessages });
    registeredFcmToken = token;
    registeredPushUserId = userId;

    console.info('Android push token registered');
  })();
  pushRegistration = registration;

  try {
    await registration.promise;
  } finally {
    if (pushRegistration === registration) pushRegistration = null;
  }
};
const unregisterAndroidPush = async () => {
  activePushUserId = '';
  const token = window.OpenCordPush?.getToken?.().trim();
  try {
    if (token && registeredPushUserId) await invoke('push_unregister_current_device', { fcmToken: token });
  } finally {
    // A later login with the same FCM token (or another account) must register
    // again even while this process stays alive.
    registeredFcmToken = '';
    registeredPushUserId = '';
  }
};
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  ArrowLeft, Bell, Check, ChevronDown, ChevronRight, FileText, Hand, Menu,
  Image as ImageIcon, Info, MessageCircle,
  Paperclip, PanelLeft, Phone, Search, Send, Settings2, ShieldCheck, Smile, Download, File, FileImage, Film, LoaderCircle,
  X, LogOut, LockKeyhole, Pencil, Trash2, Minus, Reply, Pin, PinOff, Copy,
  Users, Smartphone, Radio, Mic, Video, CalendarClock,
} from 'lucide-react';
import { Avatar, Modal, StatusIndicator } from './components/ui';
import { P2PView, type CommunityScheduleEndpoint } from './features/p2p/P2PView';
import { ScheduleMessageDialog } from './features/scheduling/ScheduleMessageDialog';
import { ScheduledMessagesView } from './features/scheduling/ScheduledMessagesView';
import { useScheduledMessages } from './features/scheduling/useScheduledMessages';
import { type ScheduledTarget, type ScheduledMessage, type ScheduledDraft, nextInitialDue } from './features/scheduling/types';
import { CommunityMessageCard } from './features/p2p/CommunityMessageCard';
import { loadCommunityControls, isCurrentControl, communityControlLabel, validControl, type CommunityReceipt } from './features/p2p/communityTransport';
import './App.css';
import './styles/designer-overrides.css';
import './styles/premium.css';
import './styles/android-layout-fixes.css';
import {
  AuditModal, ConfirmDeleteModal, PasswordModal, PeerProfileModal, SafetyModal, UpdatesModal, HistoryTransferModal,
  type FriendUser, type FriendsOverview, type RemoteAuditEntry,
} from './components/modals/AppModals';
import { CallPanel } from './components/call/CallPanel';
import { REMOTE_PERMISSIONS, type RemotePermissions, type RemotePhase } from './components/call/RemoteAssist';
import { useVoiceCall } from './hooks/useVoiceCall';
import { AudioVideoSettings } from './components/call/AudioVideoSettings';
import { DeviceRecoveryModal, type RecoveryResult } from './components/modals/DeviceRecoveryModal';
import { CallChatPanel } from './features/call-chat/CallChatPanel';
import { AttachmentGallery, type GalleryTab } from './features/chat/AttachmentGallery';
import { MediaPlayer } from './components/ui/MediaPlayer';
import { DeferredRecordedVideo } from './features/chat/DeferredRecordedVideo';
import { isDeferredRecordedVideo } from './features/chat/recordedVideo';
import { RECORDING_LIMITS } from './features/chat/recordingLimits';
import { sequenceTracks, usePlaybackPreferences, useSequentialPlayback } from './features/chat/sequentialPlayback';
import './styles/hotfix-052.css';
import './styles/hotfix-054-identity.css';
import { useMediaQuery, useSheetDrag, useSheetFocus } from './hooks/useSheet';
import { FriendsView } from './components/views/FriendsView';
import { MediaMessageRecorder, type RecordingKind } from './components/views/MediaMessageRecorder';
import { NotificationsView } from './components/views/NotificationsView';
import { LanguageSwitch } from './localization/LanguageSwitch';
import { t, useLocale, getLocale, localizeError, localizeCallError, e2eeDisplayText, isE2eeUndecryptableText, type MessageKey } from './localization';
import {
  disposeUiSounds, loadUiSoundPreferences, playUiSound, saveUiSoundPreferences, unlockUiSounds,
  type UiSoundCategory, type UiSoundEvent, type UiSoundPreferences,
} from './features/sounds/uiSounds';
import './features/sounds/uiSounds.css';
import {
  CLIPBOARD_IMAGE_TYPES, MAX_CLIPBOARD_IMAGE_BYTES, formatBytes, formatMessageTime, formatMessageDate, messagePreviewText, messageArrivalMotion, hasMessageArrivalMotion,
  type ApiMessage, type Attachment, type AttachmentUploadResult, type AuthUser, type ConversationSummary, type ConversationPreferences, type DirectConversation,
  type InboxNotification, type Message, type MessageActionEvent, type MessageCreatedEvent,
  type Peer, type PendingClipboardImage, type PresenceSnapshot, type PresenceUpdatedEvent, type Reaction, type OutboxEntry,
} from './features/chat/types';
import './components/call/CallSupport.css';
import './components/call/CallExperience.css';
import './styles/motion-050.css';

type PresenceTone = 'online' | 'do-not-disturb' | 'playing' | 'offline';
// A known presence snapshot explicitly owns its timestamp. Null means the
// server does not expose last-seen; never replace it with a cached value.
function withPresence<T extends { id:string; status:string; lastSeenAt?:string|null }>(peer:T,snapshot:PresenceSnapshot|undefined):T {
  return snapshot ? { ...peer, status:snapshot.status, lastSeenAt:snapshot.lastSeenAt??null } : peer;
}
function presenceTone(status: string | undefined): PresenceTone { return status === 'dnd' ? 'do-not-disturb' : status === 'playing' ? 'playing' : status === 'online' ? 'online' : 'offline'; }
function presenceLabel(tone: PresenceTone): string { return tone === 'do-not-disturb' ? t('peer.dnd') : tone === 'playing' ? t('peer.playing') : tone === 'online' ? t('peer.online') : t('peer.offline'); }
function isUndecryptablePlaceholder(text: string): boolean {
  return isE2eeUndecryptableText(text);
}
function conversationPreviewText(message: ApiMessage | null | undefined): string {
  if (!message) return '';
  if(message.messageLifecycle&&!message.deletedAt)return t('chat.protectedMessage');
  if (message.deletedAt) return t('chat.deleted');
  if (validControl(message.communityControl)) return communityControlLabel(message.communityControl.kind,getLocale());
  const content = e2eeDisplayText(message.content.trim());
  if (content.startsWith('📎 ')) return t('inbox.attachSent');
  return content.length > 120 ? content.slice(0, 120) + '…' : content;
}
const EMOJI_CHOICES = ['😀', '😂', '😊', '😍', '🥳', '😎', '🤔', '😅', '😢', '😡', '👍', '👎', '👏', '🙏', '🤝', '🔥', '❤️', '💙', '✨', '🎉', '✅', '👀', '🤯', '😴'];
type CallSignalEventPayload = { event: string; callId: string; conversationId: string; fromUserId: string; signalType: string; payload: Record<string, unknown> };
const CALL_CHAT_SETTINGS = { open: 'opencord.call.chatOpen', width: 'opencord.call.chatWidth' };

/** Android gets its own Telegram-style shell; ?platform=android forces it for review. */
function detectAndroidRuntime() {
  if (typeof window === 'undefined') return false;
  const forced = new URLSearchParams(window.location.search).get('platform');
  if (forced === 'android') return true;
  if (forced === 'desktop') return false;
  return /Android/i.test(navigator.userAgent) || typeof window.OpenCordPush !== "undefined" || typeof window.OpenCordAudio !== "undefined";
}

function clipboardExtension(mimeType: string) {
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'image/gif') return 'gif';
  if (mimeType === 'image/bmp') return 'bmp';
  return 'png';
}

function pickAndroidImage(maxBytes: number): Promise<{ bytes: number[]; mimeType: string } | null> {
  return new Promise((resolve, reject) => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = 'image/png,image/jpeg,image/webp';
    picker.style.position = 'fixed';
    picker.style.left = '-10000px';
    picker.addEventListener('cancel', () => { picker.remove(); resolve(null); }, { once: true });
    picker.addEventListener('change', async () => {
      const file = picker.files?.[0];
      picker.remove();
      if (!file) { resolve(null); return; }
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
        reject(new Error('Поддерживаются только PNG, JPEG и WebP.'));
        return;
      }
      if (file.size === 0 || file.size > maxBytes) {
        reject(new Error(`Файл должен быть размером не более ${formatBytes(maxBytes)}.`));
        return;
      }
      try {
        const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
        resolve({ bytes, mimeType: file.type });
      } catch {
        reject(new Error('Не удалось прочитать выбранное изображение.'));
      }
    }, { once: true });
    document.body.appendChild(picker);
    picker.click();
  });
}

async function uploadAndroidAttachment(file: File, conversationId: string, accountId:string, onProgress: (value: number) => void, recorded = false, isCurrent = () => true): Promise<AttachmentUploadResult> {
  const maxBytes = 100 * 1024 * 1024 - 64;
  if (!file.size) throw new Error('Пустые файлы нельзя отправлять.');
  if (file.size > maxBytes) throw new Error('Файл превышает ограничение OpenCord в 100 MiB.');
  if (!isCurrent()) throw new Error(t('chat.recordingUnavailable'));
  const uploadId = await invoke<string>('android_attachment_upload_begin', {
    filename: file.name,accountId,conversationId,
    mimeType: file.type || 'application/octet-stream',
    size: file.size,
  });
  let completed = false;
  try {
    const chunkSize = 256 * 1024;
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      if (!isCurrent()) throw new Error(t('chat.recordingUnavailable'));
      const end = Math.min(offset + chunkSize, file.size);
      const chunk = Array.from(new Uint8Array(await file.slice(offset, end).arrayBuffer()));
      await invoke('android_attachment_upload_chunk', { uploadId, offset, chunk });
      onProgress(Math.floor((end / file.size) * 35));
    }
    if (!isCurrent()) throw new Error(t('chat.recordingUnavailable'));
    const result = await invoke<AttachmentUploadResult>('android_attachment_upload_finish', {
      uploadId,
      conversationId,
      filename: file.name,
      mimeType: file.type || 'application/octet-stream',
      expectedSize: file.size, recorded,
    });
    completed = true;
    return result;
  } finally {
    if (!completed) {
      try { await invoke('android_attachment_upload_cancel', { uploadId }); } catch { /* best-effort cleanup */ }
    }
  }
}

function pickAndroidAttachment(): Promise<File | null> {
  return new Promise((resolve) => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.style.position = 'fixed';
    picker.style.left = '-10000px';
    picker.addEventListener('cancel', () => { picker.remove(); resolve(null); }, { once: true });
    picker.addEventListener('change', () => {
      const file = picker.files?.[0] ?? null;
      picker.remove();
      resolve(file);
    }, { once: true });
    document.body.appendChild(picker);
    picker.click();
  });
}

function readFileAsBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(t('toast.clipboardReadFailed')));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      if (comma < 0) reject(new Error(t('toast.clipboardBadData')));
      else resolve(result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

function isOfflineError(error: unknown) {
  const text = String(error);
  return text.includes('Проверьте соединение')
    || text.includes('Не удалось связаться')
    || text.includes('Не удалось отправить сообщение')
    || text.includes('Не удалось подключиться')
    || text.includes('Network') || text.includes('network');
}

function outboxToMessage(entry: OutboxEntry): Message {
  return {
    id: entry.clientId, text: entry.content, time: formatMessageTime(entry.createdAt), mine: true,
    createdAt: entry.createdAt, replyToMessageId: entry.replyToMessageId ?? null,
    replyToAuthor: entry.replyToAuthor ?? null, replyToContent: entry.replyToContent ?? null,
    reactions: [], receipts: [], pending: true,
  };
}

function mergeOutboxMessages(current: Message[], entries: OutboxEntry[], conversationId: string | null, arrivalMotionUntil?: number): Message[] {
  const ids = new Set(current.map((item) => item.id));
  const missing = entries.filter((entry) => conversationId !== null && entry.conversationId === conversationId && !ids.has(entry.clientId)).map(entry => ({ ...outboxToMessage(entry), arrivalMotionUntil }));
  if (missing.length === 0) return current;
  return [...current, ...missing].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function WindowChrome({ hidden = false }: { hidden?: boolean }) {
  useLocale();
  const appWindow = getCurrentWindow();
  if (hidden) return null;
  return <header className="oc-titlebar" aria-label={t('window.panel')}>
    <div className="oc-titlebar-drag" onMouseDown={(event) => {
      if (event.button === 0) void appWindow.startDragging();
    }} />
    <div className="oc-window-controls">
      <button type="button" aria-label={t('common.minimize')} title={t('common.minimize')} onMouseDown={(event) => event.stopPropagation()} onClick={() => { void appWindow.minimize(); }}><Minus size={14}/></button>
      <button type="button" className="oc-window-close" aria-label={t('common.close')} title={t('common.close')} onMouseDown={(event) => event.stopPropagation()} onClick={() => { void appWindow.close(); }}><X size={15}/></button>
    </div>
  </header>;
}

export default function App() {
  const locale = useLocale();
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [officialRoleScope,setOfficialRoleScope]=useState<{owner:string;epoch:number}|null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authBusy, setAuthBusy] = useState(false);
  const authBusyRef=useRef(false);
  const authOperationRef=useRef(0);
  const initialAuthRestoreRef=useRef<Promise<AuthUser|null>|null>(null);
  const [authError, setAuthError] = useState('');
  const [deviceRecoveryNotice,setDeviceRecoveryNotice]=useState('');
  const [recoveryLoginLocked,setRecoveryLoginLocked]=useState(false);
  const [recoveryCancelConfirm,setRecoveryCancelConfirm]=useState(false);
  const [authRetryAt, setAuthRetryAt] = useState(0);
  const [authRetrySeconds, setAuthRetrySeconds] = useState(0);
  useEffect(() => { if (!authRetryAt) return; const tick = () => setAuthRetrySeconds(Math.max(0, Math.ceil((authRetryAt - Date.now()) / 1000))); tick(); const timer = window.setInterval(tick, 1000); return () => clearInterval(timer); }, [authRetryAt]);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [authMode, setAuthMode] = useState<'login' | 'register' | 'recover'>('login');
  const [displayNameDraft, setDisplayNameDraft] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [peer, setPeer] = useState<Peer | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  // Inbox list: every direct conversation of the account (null until loaded).
  const [conversations, setConversations] = useState<ConversationSummary[] | null>(null);
  const [conversationPreferences, setConversationPreferences] = useState<Record<string, ConversationPreferences>>({}); const [galleryTarget,setGalleryTarget]=useState<{id:string;owner:string;epoch:number;tab:GalleryTab}|null>(null); const [pinnedPreviewById,setPinnedPreviewById]=useState<Record<string,ApiMessage|null>>({}); const [pinPreviewId,setPinPreviewId]=useState<string|null>(null);
  const prefsRef = useRef(conversationPreferences); const prefsRevisionRef = useRef<Record<string, number>>({}); const navigationEpochRef = useRef(0);
  const [conversationMenu, setConversationMenu] = useState<{id:string; name:string} | null>(null); const conversationPressRef = useRef<{timer:number; x:number; y:number} | null>(null); const conversationSuppressClickRef = useRef(0); const conversationMenuArmedRef = useRef(true); const messageMenuArmedRef = useRef(true); const [clearHistoryConfirm, setClearHistoryConfirm] = useState<{id:string; scope:'mine'|'both';hideChat?:boolean} | null>(null);
  const [prefsBusy, setPrefsBusy] = useState(false);
  const [clearHistoryError, setClearHistoryError] = useState('');
  const [recordingTarget, setRecordingTarget] = useState<{kind: RecordingKind; id: string} | null>(null);
  const [messagesLoading, setMessagesLoading] = useState(false);
  type ChatOpening = {userId:string;owner:string;epoch:number;error?:string};
  const [chatOpening,setChatOpening]=useState<ChatOpening|null>(null);
  const chatOpeningRef=useRef<ChatOpening|null>(null);
  const updateChatOpening=(value:ChatOpening|null)=>{chatOpeningRef.current=value;setChatOpening(value);};
  const [needsFriend, setNeedsFriend] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [messagesError, setMessagesError] = useState('');
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [attachmentsByMessage, setAttachmentsByMessage] = useState<Record<string, Attachment[]>>({});
  const [attachmentPreviews, setAttachmentPreviews] = useState<Record<string, string>>({});
  // Live mirror of the previews for callbacks that are registered once
  // (the websocket listener effect) and would otherwise close over the
  // first-render state and re-download every preview on each refresh.
  const attachmentPreviewsRef = useRef(attachmentPreviews);
  attachmentPreviewsRef.current = attachmentPreviews;
  const attachmentPreviewInFlightRef = useRef<Set<string>>(new Set());
  const [selectedPreview, setSelectedPreview] = useState<{ url: string; name: string } | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [wsConnected, setWsConnected] = useState(false);
  const [draft, setDraft] = useState('');
  const [editingMessageId, setEditingMessageId,editMessageRevision] = useVersionedState<string | null>(null);
  const [editingDraft, setEditingDraft,editDraftRevision] = useVersionedState('');
  const [replyTarget, setReplyTarget] = useState<Message | null>(null);
  const [dismissedHoverActionsFor, setDismissedHoverActionsFor] = useState<string | null>(null);
  const [selectedIds,setSelectedIds]=useState<string[]|null>(null);
  const canCopyLatest=useRef<(message:Message)=>boolean>(()=>false);
  const canForwardLatest=useRef<(message:Message)=>string|true|false>(()=>false);
  const [pendingAttachmentForward,setPendingAttachmentForward]=useState<{clientId:string;conversationId:string;sourceMessageId:string;filename:string}|null>(null);
  const pendingForwardScope=useRef<{owner:string;epoch:number}|null>(null);
  const [pendingForwardBusy,setPendingForwardBusy]=useState(false);const pendingForwardLock=useRef(false);const [discardPendingForward,setDiscardPendingForward]=useState(false);
  const [forwardJob,setForwardJob]=useState<{items:ForwardItem[];source:string;valid:()=>boolean}|null>(null);
  const [forwardCommunity,setForwardCommunity]=useState<{roomId:string;label:string;send:(text:string,clientId:string)=>Promise<void>}|null>(null);
  const [messageMenu, setMessageMenu] = useState<{ id: string; x: number; y: number; emojiOpen: boolean } | null>(null);
  const [deleteConfirmMessageId, setDeleteConfirmMessageId,deleteUiRevision] = useVersionedState<string | null>(null);
  // On narrow windows the details panel is an overlay drawer, so it starts
  // collapsed there and opens via the header toggle instead of covering chat.
  const [infoOpen, setInfoOpen] = useState(() => typeof window === 'undefined' || window.innerWidth >= 1280);
  // Narrow-window navigation: the inbox is docked on wide windows and becomes
  // an anchored, dismissible sheet below 960px.
  const [inboxOpen, setInboxOpen] = useState(false);
  const [isAndroidRuntime] = useState(detectAndroidRuntime);
  const [androidScreen, setAndroidScreen] = useState<'list' | 'chat'>('list');
  const [androidDrawerOpen, setAndroidDrawerOpen] = useState(false);
  const inboxModal = useMediaQuery('(max-width: 959px)');
  const detailsModal = useMediaQuery('(max-width: 1279px)');
  const detailsBottom = useMediaQuery('(max-width: 620px)');
  const compactComposer = useMediaQuery('(max-width: 620px)');
  // Android's Telegram-style chat list replaces the narrow overlay Inbox sheet.
  const inboxSheetModal = inboxModal && !isAndroidRuntime;
  const inboxTriggerRef = useRef<HTMLButtonElement>(null);
  const inboxPanelRef = useRef<HTMLElement>(null);
  const detailsTriggerRef = useRef<HTMLButtonElement>(null);
  const detailsPanelRef = useRef<HTMLElement>(null);
  const androidRailRef = useRef<HTMLElement>(null);
  const androidMenuButtonRef = useRef<HTMLButtonElement>(null);
  const navigationSwipeOriginRef = useRef<{x:number;y:number;id:number;locked:boolean} | null>(null);
  const messageSwipeOriginRef = useRef<{x:number;y:number;id:number; message: Message; element: HTMLElement; locked:boolean} | null>(null);
  const longPressRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickUntilRef = useRef(0);
  const pushOpenInFlightRef = useRef(false);
  const detailsWasModalRef = useRef(detailsModal);

  useEffect(() => {
    if (inboxSheetModal) setInboxOpen(false);
  }, [inboxSheetModal]);
  useEffect(() => {
    if (detailsWasModalRef.current === detailsModal) return;
    detailsWasModalRef.current = detailsModal;
    setInfoOpen(!detailsModal);
  }, [detailsModal]);
  const voiceCall = useVoiceCall({ peerId: peer?.id, conversationId, accountId: authUser?.id ?? null });
  const [notice, setNotice] = useState('');
  const [notifications, setNotifications] = useState<InboxNotification[]>([]);
  const [audioVideoSettingsOpen, setAudioVideoSettingsOpen] = useState(false);
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [deviceRecoveryTarget,setDeviceRecoveryTarget]=useState<{accountId:string;conversationId:string;epoch:number}|null>(null);
  const [safetyCode, setSafetyCode] = useState('');
  const [safetyError, setSafetyError] = useState('');
  const [safetyLoading, setSafetyLoading] = useState(false);
  const [safetyProtocol, setSafetyProtocol] = useState('');
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<{ available: boolean; currentVersion: string; latestVersion: string; notes: string; url: string; sha256: string; pubDate: string } | null>(null);
  const [updateError, setUpdateError] = useState('');
  const [updateLoading, setUpdateLoading] = useState(false);
  const [activeView, setActiveView] = useState<'chat' | 'friends' | 'notifications' | 'community' | 'scheduled'>('chat');
  // Keep the P2P community mounted after the first visit so switching to
  // another rail tab does not tear down the room, its voice call or its chat.
  const [communityMounted, setCommunityMounted] = useState(false);
  const [communityInbox, setCommunityInbox] = useState<{owner:string;epoch:number;receipts:CommunityReceipt[]} | null>(null);
  const [selectedCommunityInvite,setSelectedCommunityInvite] = useState<string|null>(null);
  const communityReloadSequence=useRef(0);
  const [windowFocused, setWindowFocused] = useState(() => document.visibilityState === 'visible' && document.hasFocus());
  const [friendsOverview, setFriendsOverview] = useState<FriendsOverview | null>(null);
  const [friendsQuery, setFriendsQuery] = useState('');
  const [friendsResults, setFriendsResults] = useState<FriendUser[]>([]);
  const [friendsError, setFriendsError] = useState('');
  const [friendsLoading, setFriendsLoading] = useState(false);
  const [updateDownloading, setUpdateDownloading] = useState(false);
  const [updateDownloadPath, setUpdateDownloadPath] = useState('');
  const [historyTransferOpen, setHistoryTransferOpen] = useState(false);
  const [conversationVersion, setConversationVersion] = useState(0);
  const [updateDownloadError, setUpdateDownloadError] = useState('');
  useEffect(() => {
    if (!authUser?.id) return;
    let active = true;
    void invoke<{ available: boolean; currentVersion: string; latestVersion: string; notes: string; url: string; sha256: string; pubDate: string }>('check_updates')
      .then((result) => { if (active && result.available) { setUpdateCheck(result); setUpdateError(''); setUpdateDownloadPath(''); setUpdateDownloadError(''); setUpdatesOpen(true); setNotifications(current => current.some(item => item.id === 'update-' + result.latestVersion) ? current : [{kind: 'update' as const, id: 'update-' + result.latestVersion, conversationId: '', senderName: t('notifications.updateItem'), preview: result.latestVersion, createdAt: new Date().toISOString(), read: false}, ...current].slice(0, 30)); } })
      .catch(() => {});
    return () => { active = false; };
  }, [authUser?.id]);
  const checkUpdates = async () => {
    setUpdatesOpen(true); setUpdateCheck(null); setUpdateError(''); setUpdateDownloadPath(''); setUpdateDownloadError(''); setUpdateLoading(true);
    try { setUpdateCheck(await invoke<{ available: boolean; currentVersion: string; latestVersion: string; notes: string; url: string; sha256: string; pubDate: string }>('check_updates')); }
    catch (error) { setUpdateError(localizeError(String(error))); }
    finally { setUpdateLoading(false); }
  };
  const downloadUpdate = async () => {
    setUpdateDownloading(true); setUpdateDownloadError(''); setUpdateDownloadPath('');
    try { const result = await invoke<{ path: string }>('download_update'); setUpdateDownloadPath(result.path); }
    catch (error) { setUpdateDownloadError(localizeError(String(error))); }
    finally { setUpdateDownloading(false); }
  };
  const openUpdateRelease = async () => {
    if (!updateCheck?.url) return;
    setUpdateDownloadError('');
    try { await openUrl(updateCheck.url); } catch (error) { setUpdateDownloadError(String(error)); }
  };
  const launchUpdate = async () => {
    try {
      // The E2EE ratchet and plaintext vault use single-use message keys, so
      // they must be on disk before the installer can terminate this process.
      await invoke('local_cache_flush');
      await invoke('launch_update_installer', { path: updateDownloadPath });
      window.alert(t('updates.installerStarted'));
      await invoke('quit_for_update');
    }
    catch (error) { setUpdateDownloadError(localizeError(String(error))); }
  };
  const showSafetyNumber = async () => {
    if (!conversationId) return;
    setSafetyOpen(true); setSafetyCode(''); setSafetyProtocol(''); setSafetyError(''); setSafetyLoading(true);
    try { const result = await invoke<{ code: string }>('conversation_safety_number', { conversationId }); setSafetyCode(result.code); try { const status = await invoke<{ protocol: string }>('e2ee_session_status', { conversationId }); setSafetyProtocol(status.protocol); } catch { setSafetyProtocol('none'); } }
    catch (error) { setSafetyError(localizeError(String(error))); }
    finally { setSafetyLoading(false); }
  };
  const openDeviceRecovery=()=>{
    const accountId=authUserIdRef.current,conversation=conversationIdRef.current,epoch=authSessionEpochRef.current;
    if(!accountId||!conversation||!sessionIsCurrent(epoch,accountId)||activeCall)return;
    setSafetyOpen(false);setAudioVideoSettingsOpen(false);setInfoOpen(false);
    setDeviceRecoveryTarget({accountId,conversationId:conversation,epoch});
  };
  const currentDeviceRecovery=(target:NonNullable<typeof deviceRecoveryTarget>)=>sessionIsCurrent(target.epoch,target.accountId)&&conversationIdRef.current===target.conversationId&&!activeCall;
  const finishDeviceRecovery=(target:NonNullable<typeof deviceRecoveryTarget>,result:RecoveryResult)=>{
    if(!sessionIsCurrent(target.epoch,target.accountId))return;
    // Native has prepared the selected old registration and removed/forgotten
    // the previous credential. Do not call auth_logout or revoke any device.
    authOperationRef.current++;authBusyRef.current=false;setAuthBusy(false);
    setDeviceRecoveryTarget(null);setSafetyOpen(false);setAudioVideoSettingsOpen(false);setMessagesError('');setAuthError('');setAuthMode('login');setPassword('');
    setUsername(authUser?.username??'');setRecoveryLoginLocked(true);setRecoveryCancelConfirm(false);setDeviceRecoveryNotice(t(result.credentialRemoved?'deviceRecovery.loginNotice':'deviceRecovery.loginNoticeCredential'));
    setAuthUser(null);
  };
  const resetE2eeSession = async () => {
    if (!window.confirm(t('safety.resetConfirm'))) return;
    try { await invoke('e2ee_reset_session', { conversationId }); window.alert(t('safety.resetDone')); }
    catch (error) { setSafetyError(localizeError(String(error))); }
  };
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [profileDraft, setProfileDraft] = useState('');
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileError, setProfileError] = useState('');
  const [profileBioDraft, setProfileBioDraft] = useState('');
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [passwordCurrent, setPasswordCurrent] = useState('');
  const [passwordNew, setPasswordNew] = useState('');
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const [passwordDone, setPasswordDone] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryError, setRecoveryError] = useState('');
  const [auditOpen, setAuditOpen] = useState(false);
  const [auditEntries, setAuditEntries] = useState<RemoteAuditEntry[]>([]);
  const [auditError, setAuditError] = useState('');
  const [auditLoading, setAuditLoading] = useState(false);
  const [showBioDraft, setShowBioDraft] = useState(true);
  const [showAvatarDraft, setShowAvatarDraft] = useState(true);
  const [showBannerDraft, setShowBannerDraft] = useState(true);
  const [showLastSeenDraft, setShowLastSeenDraft] = useState(true);
  const [ownAvatarUrl, setOwnAvatarUrl] = useState<string | null>(null);
  const [peerAvatarUrl, setPeerAvatarUrl] = useState<string | null>(null);
  // Avatars for every peer shown in the inbox and the Friends view (the
  // single peerAvatarUrl above only covered the open chat).
  const [avatars, setAvatars] = useState<Record<string, string | null>>({});
  const avatarsRef = useRef<Record<string, string | null>>({});
  const avatarPendingRef = useRef<Set<string>>(new Set());
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [ownBannerUrl, setOwnBannerUrl] = useState<string | null>(null);
  const [peerBannerUrl, setPeerBannerUrl] = useState<string | null>(null);
  const [bannerUploading, setBannerUploading] = useState(false);
  const [peerProfile, setPeerProfile] = useState<{ id: string; username: string; displayName: string; status: string; bio: string; lastSeenAt?: string | null } | null>(null);
  const [peerProfileError, setPeerProfileError] = useState('');
  useEffect(() => { setProfileDraft(authUser?.displayName ?? ''); setProfileBioDraft(authUser?.bio ?? ''); setShowBioDraft(authUser?.showBio ?? true); setShowAvatarDraft(authUser?.showAvatar ?? true); setShowBannerDraft(authUser?.showBanner ?? true); setShowLastSeenDraft(authUser?.showLastSeen ?? true); setProfileError(''); }, [authUser?.displayName, authUser?.bio, authUser?.showBio, authUser?.showAvatar, authUser?.showBanner, authUser?.showLastSeen]);
  useEffect(() => { if (!authUser?.id) { setOwnAvatarUrl(null); return; } let active = true; void invoke<string | null>('profile_avatar_get', { userId: authUser.id }).then((url) => { if (active) setOwnAvatarUrl(url); }).catch(() => {}); return () => { active = false; }; }, [authUser?.id]);
  useEffect(() => { if (!peer?.id) { setPeerAvatarUrl(null); return; } let active = true; void invoke<string | null>('profile_avatar_get', { userId: peer.id }).then((url) => { if (active) setPeerAvatarUrl(url); }).catch(() => {}); return () => { active = false; }; }, [peer?.id, conversationId]);
  // Load avatars for every peer visible in the inbox and the Friends view
  // once per session and keep them in a map, so switching chats no longer
  // drops the picture of the peer that was just opened.
  useEffect(() => {
    const ids: string[] = [];
    if (peer?.id) ids.push(peer.id);
    for (const item of conversations ?? []) ids.push(item.peer.id);
    if (friendsOverview) {
      for (const list of [friendsOverview.friends, friendsOverview.incoming, friendsOverview.outgoing, friendsOverview.blocked]) {
        for (const user of list) ids.push(user.id);
      }
    }
    for (const user of friendsResults) ids.push(user.id);
    for (const id of ids) {
      if (!id || id in avatarsRef.current || avatarPendingRef.current.has(id)) continue;
      avatarPendingRef.current.add(id);
      void invoke<string | null>('profile_avatar_get', { userId: id }).then((url) => {
        const value = url ?? null;
        avatarsRef.current[id] = value;
        setAvatars((current) => (current[id] === value ? current : { ...current, [id]: value }));
      }).catch(() => { /* retried when the lists change again */ }).finally(() => { avatarPendingRef.current.delete(id); });
    }
  }, [conversations, friendsOverview, friendsResults, peer?.id]);
  useEffect(() => { if (!authUser?.id) { setOwnBannerUrl(null); return; } let active = true; void invoke<string | null>('profile_banner_get', { userId: authUser.id }).then((url) => { if (active) setOwnBannerUrl(url); }).catch(() => {}); return () => { active = false; }; }, [authUser?.id]);
  useEffect(() => { if (!peer?.id) { setPeerBannerUrl(null); return; } let active = true; void invoke<string | null>('profile_banner_get', { userId: peer.id }).then((url) => { if (active) setPeerBannerUrl(url); }).catch(() => {}); return () => { active = false; }; }, [peer?.id, conversationId]);
  const notificationsOpen = activeView === 'notifications';
  const [notifyPromptDismissed, setNotifyPromptDismissed] = useState(() => {
    try { return localStorage.getItem('opencord.notifyPromptDismissed') === '1'; } catch { return true; }
  });
  const [presence, setPresence] = useState(() => localStorage.getItem('opencord-presence') || 'online');
  const [notifyMessages, setNotifyMessages] = useState(() => localStorage.getItem('opencord-notify-messages') !== 'false');
  const [notifyCalls, setNotifyCalls] = useState(() => localStorage.getItem('opencord-notify-calls') !== 'false');
  const [notifySounds, setNotifySounds] = useState(() => localStorage.getItem('opencord-notify-sounds') !== 'false');
  const [uiSoundPreferences, setUiSoundPreferences] = useState<UiSoundPreferences>(loadUiSoundPreferences);
  const [query, setQuery] = useState('');
  const [callChatOpen, setCallChatOpen] = useState(() => localStorage.getItem(CALL_CHAT_SETTINGS.open) === 'true');
  const [callChatWidth, setCallChatWidth] = useState(() => {
    const saved = Number(localStorage.getItem(CALL_CHAT_SETTINGS.width));
    return Number.isFinite(saved) && saved >= 280 && saved <= 640 ? saved : 360;
  });
  const [mediaPickerOpen, setMediaPickerOpen] = useState(false); const [callChatUnread, setCallChatUnread] = useState(0);
  const [callMinimized, setCallMinimized] = useState(false);
  const [callChatResizing, setCallChatResizing] = useState(false);
  const activeCall = voiceCall.call.status !== 'idle';
  const displayCall = activeCall && !callMinimized && (conversationId === voiceCall.call.conversationId || voiceCall.call.status === 'incoming');
  const callChatVisible = callChatOpen && displayCall && conversationId === voiceCall.call.conversationId;
  const { preferences: playbackPreferences, sequencePreferences, update: updatePlaybackPreference } = usePlaybackPreferences(authUser?.id);
  const playbackTracks = useMemo(()=>sequenceTracks(messages,attachmentsByMessage),[messages,attachmentsByMessage]);
  const playbackScope = authUser && conversationId && (callChatVisible || (!displayCall && activeView === 'chat' && (!isAndroidRuntime || androidScreen === 'chat'))) ? JSON.stringify([authUser.id,conversationId,callChatVisible?'call':'direct']) : null;
  const bindPlayback = useSequentialPlayback(playbackScope,playbackTracks,sequencePreferences);
  const featureViewOpen = activeView !== 'chat' && !displayCall;
  const androidSurface = displayCall ? 'chat' : activeView !== 'chat' ? activeView : androidScreen;
  const workspaceMotionRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!isAndroidRuntime || !authUser || (displayCall && androidSurface === 'chat')) return;
    const root=workspaceMotionRef.current;
    const target=androidSurface==='list'?root?.querySelector<HTMLElement>('.inbox-panel'):androidSurface==='chat'?root?.querySelector<HTMLElement>('.conversation-stage'):root?.querySelector<HTMLElement>('.oc-feature-host:not([hidden]) :is(.feature-view,.p2p-panel,.oc-scheduled-page)');
    return playSurfaceEntrance(target??null, androidSurface==='list'||androidSurface==='chat'?'fade':'surface');
  }, [authUser?.id, isAndroidRuntime, androidSurface]);
  const dialogIsActive = Boolean(conversationId && windowFocused && activeView === 'chat' && (!isAndroidRuntime || androidScreen === 'chat') && (!displayCall || callChatOpen));
  const inboxDrawerOpen = inboxSheetModal && inboxOpen;
  const detailsDrawerOpen = detailsModal && infoOpen && !callChatVisible && !featureViewOpen;
  // Modal sheet behavior only applies while the panel is an overlay; on wide
  // windows both panels stay docked and the conversation keeps its own focus flow.
  useSheetFocus({ open: inboxDrawerOpen, modal: inboxSheetModal, onClose: () => setInboxOpen(false), panelRef: inboxPanelRef, triggerRef: inboxTriggerRef });
  useSheetFocus({ open: detailsDrawerOpen, modal: detailsModal, onClose: () => setInfoOpen(false), panelRef: detailsPanelRef, triggerRef: detailsTriggerRef });
  useSheetFocus({ open: isAndroidRuntime && androidDrawerOpen, modal: isAndroidRuntime && androidDrawerOpen, onClose: () => setAndroidDrawerOpen(false), panelRef: androidRailRef, triggerRef: androidMenuButtonRef });
  const inboxDrag = useSheetDrag({ panelRef: inboxPanelRef, axis: 'x', sign: -1, onDismiss: () => setInboxOpen(false) });
  const detailsDrag = useSheetDrag({ panelRef: detailsPanelRef, axis: detailsBottom ? 'y' : 'x', sign: 1, onDismiss: () => setInfoOpen(false) });
  useEffect(() => { if (inboxDrawerOpen) inboxPanelRef.current?.style.removeProperty('--oc-drag'); }, [inboxDrawerOpen]);
  useEffect(() => { if (detailsDrawerOpen) detailsPanelRef.current?.style.removeProperty('--oc-drag'); }, [detailsDrawerOpen]);
  useEffect(() => {
    if (!androidDrawerOpen && !messageMenu) return;
    const onKeyDown = (event: { key: string }) => {
      if (event.key !== 'Escape') return;
      if (androidDrawerOpen) setAndroidDrawerOpen(false);
      if (messageMenu) setMessageMenu(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [androidDrawerOpen, messageMenu]);
  useEffect(() => () => { if (longPressRef.current !== null) window.clearTimeout(longPressRef.current); }, []);
  useEffect(() => { setMessageMenu(null);setSelectedIds(null);setForwardJob(null); }, [conversationId, activeView, callChatVisible,authUser?.id]);
  useEffect(()=>{pendingForwardScope.current=null;setPendingAttachmentForward(null);setDiscardPendingForward(false);if(!authUser?.id)return;const owner=authUser.id,epoch=authSessionEpochRef.current;void invoke<{clientId:string;conversationId:string;sourceMessageId:string;filename:string}|null>("attachments_forward_pending",{ownerId:owner}).then(value=>{if(authUserIdRef.current===owner&&authSessionEpochRef.current===epoch){pendingForwardScope.current={owner,epoch};setPendingAttachmentForward(value);}}).catch(()=>{});},[authUser?.id]);
  const [clipboardImage, setClipboardImage] = useState<PendingClipboardImage | null>(null);
  const [sendingClipboardImage, setSendingClipboardImage] = useState(false);
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  // Android system Back (hardware key or predictive navigation gesture) is
  // enabled only for actual in-app return paths; never intercept root Back.
  useEffect(() => {
    if (!isAndroidRuntime) return;
    const bridge = (window as Window & { OpenCordNavigation?: { setCanGoBack: (enabled:boolean)=>void } }).OpenCordNavigation;
    if (!bridge) return;
    let last: boolean | undefined;
    const topModalClose = () => { const nodes = document.querySelectorAll<HTMLButtonElement>('.oc-modal-backdrop .oc-dialog__close'); return nodes[nodes.length-1]; };
    const canHandle = () => Boolean(topModalClose() || (authUser && (messageMenu || selectedIds!==null || androidDrawerOpen || inboxDrawerOpen || detailsDrawerOpen || callChatVisible || mediaPickerOpen || emojiPickerOpen || activeView !== 'chat' || androidScreen === 'chat' || activeCall)));
    const sync = () => { const enabled = canHandle(); if (last !== enabled) { last=enabled; try { bridge.setCanGoBack(enabled); } catch { /* bridge unavailable during teardown */ } } };
    const onBack = (event: Event) => {
      if (!canHandle()) return;
      const modal = topModalClose();
      if (modal) { conversationMenuArmedRef.current=true; modal.click(); }
      else if (messageMenu) setMessageMenu(null);
      else if(selectedIds!==null)setSelectedIds(null);
      else if (mediaPickerOpen) setMediaPickerOpen(false);
      else if (emojiPickerOpen) setEmojiPickerOpen(false);
      else if (androidDrawerOpen) setAndroidDrawerOpen(false);
      else if (inboxDrawerOpen) setInboxOpen(false);
      else if (detailsDrawerOpen) setInfoOpen(false);
      else if (callChatVisible) setCallChatOpen(false);
      else if (activeView !== 'chat') { setActiveView('chat'); setAndroidScreen('list'); }
      else if (androidScreen === 'chat' || displayCall) { if (activeCall) setCallMinimized(true); setAndroidScreen('list'); setCallChatOpen(false); }
      else if (activeCall) document.querySelector<HTMLButtonElement>('.active-call-banner button')?.click();
      event.preventDefault();
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body,{childList:true,subtree:true});
    window.addEventListener('opencord-native-back',onBack);
    return () => { observer.disconnect(); window.removeEventListener('opencord-native-back',onBack); try { bridge.setCanGoBack(false); } catch {} };
  },[isAndroidRuntime,authUser?.id,messageMenu,selectedIds,androidDrawerOpen,inboxDrawerOpen,detailsDrawerOpen,callChatVisible,mediaPickerOpen,emojiPickerOpen,activeView,androidScreen,activeCall,displayCall]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // The long placeholder ("… Ctrl+V вставит изображение") slips under the
  // send button in narrow windows; fall back to the short text whenever the
  // textarea is narrower than the full placeholder.
  const [compactPlaceholder, setCompactPlaceholder] = useState(compactComposer);
  useEffect(() => {
    const textarea = inputRef.current;
    if (!textarea || typeof ResizeObserver === 'undefined') { setCompactPlaceholder(compactComposer); return; }
    const check = () => {
      const style = window.getComputedStyle(textarea);
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d');
      if (!context) return;
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const needed = context.measureText(t('composer.placeholder')).width;
      const available = textarea.clientWidth - parseFloat(style.paddingLeft || '0') - parseFloat(style.paddingRight || '0');
      setCompactPlaceholder(compactComposer || available < needed + 4);
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [compactComposer, locale, conversationId, detailsModal, activeView]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const callChatScrollRef = useRef<HTMLDivElement>(null);
  const messageIdsRef = useRef<Set<string>>(new Set());
  const readReportedRef = useRef<Set<string>>(new Set());
  const conversationIdRef = useRef<string | null>(null);
  const nearBottomRef = useRef(true);
  const scrollContextRef = useRef('');
  const scrollCountRef = useRef(0);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const jumpScrollRef=useRef<{element:HTMLDivElement;quietTimer:number;frame:number}|null>(null);
  useEffect(() => { conversationIdRef.current = conversationId; }, [conversationId]);
  const pendingSendRef = useRef<{ key: string; clientId: string } | null>(null);
  const [outbox, setOutbox] = useState<OutboxEntry[]>([]);
  const outboxRef = useRef<OutboxEntry[]>([]);
  const outboxLoadedRef = useRef(false);
  const outboxBusyRef = useRef(false);
  const flushOutboxRef = useRef<() => void>(() => {});
  const wsConnectedRef = useRef(wsConnected);
  const messagesRef = useRef<Message[]>([]);
  const reconcileActionsRef = useRef<() => void>(() => {});
  const loadOlderHistoryRef = useRef<() => void>(() => {});
  const loadFriendsRef = useRef<() => Promise<void>>(async () => {});
  const conversationsRef = useRef<ConversationSummary[] | null>(null);
  const loadConversationsRef = useRef<() => Promise<void>>(async () => {});
  const openFriendChatRef = useRef<(peerId: string, explicit?: boolean) => Promise<void>>(async () => {});
  const [remoteScreenSharing, setRemoteScreenSharing] = useState(false);
  const [remotePhase, setRemotePhase] = useState<RemotePhase>('idle');
  const [remoteGranted, setRemoteGranted] = useState<RemotePermissions | null>(null);
  const [remoteIncoming, setRemoteIncoming] = useState<{ fromUserId: string; permissions: RemotePermissions } | null>(null);
  const [remoteSelection, setRemoteSelection] = useState<RemotePermissions>({ view: false, mouse: false, keyboard: false, files: false });
  const remoteSeqRef = useRef(0);
  const remoteInputQueueRef = useRef<Array<Record<string, unknown>>>([]);
  const remoteInputBusyRef = useRef(false);
  const remoteInputEpochRef = useRef(0);
  const remoteSessionGate=useRef(new RemoteSessionGate());
  const remoteNativeGeneration=useRef<number|undefined>(undefined);
  const remotePhaseRef = useRef<RemotePhase>('idle');
  remotePhaseRef.current = remotePhase;
  const remoteStopRef = useRef<() => Promise<void>>(async () => {});
  const remoteNoticeAtRef = useRef(0);
  const sendRemoteSignalRef = useRef<((signalType: string, payload: Record<string, unknown>) => Promise<boolean>) | null>(null);
  const peerRef = useRef<Peer | null>(peer);
  const presenceSnapshotRef = useRef<Record<string, PresenceSnapshot>>({});
  const presenceRevisionRef = useRef<Record<string,number>>({});
  const presenceRefreshRef = useRef(0);
  const peerProfileRequestRef = useRef(0);
  const notificationPrefsRef = useRef({ notifyMessages, presence, notifySounds });
  const uiSoundPreferencesRef = useRef(uiSoundPreferences);
  const callChatOpenRef = useRef(callChatOpen);
  const callStatusRef = useRef(voiceCall.call.status);
  const localScreenSharingRef = useRef(voiceCall.screenSharing); localScreenSharingRef.current = voiceCall.screenSharing;
  const activeCallConversationRef = useRef(voiceCall.call.conversationId); activeCallConversationRef.current = voiceCall.call.conversationId;
  const callMinimizedRef = useRef(callMinimized); callMinimizedRef.current = callMinimized;
  const activeViewRef = useRef(activeView);
  const androidScreenRef = useRef(androidScreen);
  // Motion applies to live insertions on the visible timeline only; loading
  // history, returning to a section, receipts and old outbox restore are static.
  const liveMessageMotion = () => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || document.visibilityState !== 'visible' || activeViewRef.current !== 'chat' || (isAndroidRuntime && androidScreenRef.current !== 'chat')) return undefined;
    if (!callMinimizedRef.current && activeCallConversationRef.current === conversationIdRef.current && callStatusRef.current !== 'idle' && !callChatOpenRef.current) return undefined;
    return messageArrivalMotion();
  };
  const authUserIdRef = useRef<string | null>(authUser?.id ?? null);
  const authSessionEpochRef = useRef(0);
  // Update before any effects so an old account's responses cannot commit
  // between the auth render and passive-effect cleanup. Logout -> same-user
  // login also changes the epoch, not just the user id.
  if (authUserIdRef.current !== (authUser?.id ?? null)) {
    authUserIdRef.current = authUser?.id ?? null;
    authSessionEpochRef.current += 1;
  }
  const sessionIsCurrent = (epoch: number, owner: string | null | undefined) => Boolean(owner && authUserIdRef.current === owner && authSessionEpochRef.current === epoch);
  const [protectedCapabilityState,setProtectedCapabilityState]=useState<{scope:string;ready:boolean}|null>(null),[ttlSeconds,setTtlSeconds]=useState<number|null>(null),[deliveryOptions,setDeliveryOptions]=useState(false),[ttlDialog,setTtlDialog]=useState(false),[oneViewOpen,setOneViewOpen]=useState<string|null>(null),[directViewLease,setDirectViewLease]=useState(false);
  const [photo,setPhoto]=useState<{blob:Blob;url:string;clientId:string}|null>(null),[protectedSending,setProtectedSending]=useState(false);
  const protectedBusy=useRef(false),protectedAttempt=useRef<{key:string;id:string}|null>(null);
  const protectedScope=JSON.stringify([authUser?.id,authSessionEpochRef.current,conversationId,callChatVisible]);
  const capabilityOwnerScope=authUser?.id?JSON.stringify([authUser.id,authSessionEpochRef.current]):null;
  const protectedCapability=Boolean(capabilityOwnerScope&&protectedCapabilityState?.scope===capabilityOwnerScope&&protectedCapabilityState.ready);
  const capabilityRequest=useRef<{scope:string;connected:boolean;pending:boolean;promise:Promise<{supported:boolean;ready:boolean}>}|null>(null);
  useEffect(()=>{const owner=authUser?.id,scope=capabilityOwnerScope;if(!owner||!scope){capabilityRequest.current=null;setProtectedCapabilityState(null);return;}let request=capabilityRequest.current;if(request?.scope===scope&&!wsConnected&&!request.pending)return;if(!request||request.scope!==scope||request.connected!==wsConnected||!request.pending){const next={scope,connected:wsConnected,pending:true,promise:invoke<{supported:boolean;ready:boolean}>('protected_capabilities',{ownerId:owner})};next.promise=next.promise.finally(()=>{next.pending=false;});capabilityRequest.current=request=next;}let active=true;const exact=request;void exact.promise.then(v=>{if(active&&capabilityRequest.current===exact)setProtectedCapabilityState({scope,ready:v?.supported===true&&v?.ready===true});}).catch(()=>{if(active&&capabilityRequest.current===exact)setProtectedCapabilityState({scope,ready:false});});return()=>{active=false;};},[capabilityOwnerScope,wsConnected]);
  useEffect(()=>{setTtlSeconds(null);setDeliveryOptions(false);setTtlDialog(false);setOneViewOpen(null);setDirectViewLease(false);setPhoto(null);protectedAttempt.current=null;},[protectedScope]);
  useEffect(()=>()=>{if(photo)URL.revokeObjectURL(photo.url);},[photo]);
  const protectedVisible=Boolean(protectedCapability&&playbackScope&&!voiceCall.screenSharing);
  const protectedUploadContext=useRef<{scope:string|null;photoId:string|null;recording:typeof recordingTarget}>({scope:null,photoId:null,recording:null});
  protectedUploadContext.current={scope:protectedVisible?protectedScope:null,photoId:photo?.clientId??null,recording:recordingTarget};
  const protectedExpiryClock=useMemo(createProtectedExpiryClock,[]);
  const captureNeeded=Boolean(protectedVisible&&(directViewLease||messages.some(m=>m.messageLifecycle?.kind==="ttl"&&!m.deletedAt&&!protectedMessageExpired(m.messageLifecycle,protectedExpiryClock())))||photo);
  const captureReady=useAndroidProtectedWindow(captureNeeded);
  const protectedState=useProtectedMessages({ownerId:authUser?.id??null,conversationId,scopeKey:protectedScope,messages,visible:protectedVisible,exposureReady:captureReady,clock:protectedExpiryClock});
  const directViewerWasOpen=useRef(false),directLeaseWasReady=useRef(false);
  useEffect(()=>{if(!protectedVisible){setOneViewOpen(null);setDirectViewLease(false);setPhoto(null);return;}if(!directViewLease){directLeaseWasReady.current=false;directViewerWasOpen.current=false;return;}if(captureReady)directLeaseWasReady.current=true;else if(directLeaseWasReady.current){setOneViewOpen(null);setDirectViewLease(false);protectedState.closeViewer();return;}if(protectedState.viewer)directViewerWasOpen.current=true;else if(directViewerWasOpen.current){setDirectViewLease(false);directViewerWasOpen.current=false;}},[protectedVisible,directViewLease,captureReady,protectedState.viewer]);
  const visibleMessages=messages.filter(m=>m.messageLifecycle?.kind!=='ttl'||!protectedMessageExpired(m.messageLifecycle,protectedState.now));
  const renderProtected=(m:Message)=>{if(!m.messageLifecycle)return null;const life=m.messageLifecycle;const ru=locale==='ru';if(m.deletedAt)return <span>{t('chat.deleted')}</span>;if(life.kind==='ttl'){const state=protectedState.texts[m.id];return <div className="oc-protected-text" onContextMenu={e=>e.preventDefault()}><TtlBadge expiresAt={life.expiresAt} now={protectedState.now}/><span>{captureReady&&state?.state==='ready'?state.text:(ru?'Защищённое сообщение':'Protected message')}</span></div>;}const kind=life.mediaKind;if(!kind)return <span>{ru?'Защищённое сообщение':'Protected message'}</span>;const meta=protectedState.metadata[m.id];return <OneViewCard kind={kind} mine={m.mine} consumed={Boolean(life.consumedAt||meta?.messageLifecycle.consumedAt)} expired={protectedMessageExpired(life,protectedState.now)||protectedMessageExpired(meta?.messageLifecycle,protectedState.now)&&!meta?.messageLifecycle.consumedAt} available={Boolean(meta?.availableOnDevice&&meta.readyToOpen)} busy={protectedState.busy===m.id} onOpen={()=>{setDirectViewLease(true);setOneViewOpen(m.id);}}/>;};
  const authRecheckRef=useRef<{owner:string;epoch:number;operation:number;promise:Promise<void>}|null>(null);
  const revalidateAuthSession=(error:string)=>{
    // An endpoint-specific HTTP 401 may instead mean that action/device is
    // unauthorized. Only the native, authoritative /auth/me result can end
    // the session; a network failure must not discard a valid local account.
    if(!/HTTP 401|Сессия истекла|Session expired/i.test(error))return;
    const owner=authUserIdRef.current,epoch=authSessionEpochRef.current,operation=authOperationRef.current;
    if(!owner||authBusyRef.current)return;
    const old=authRecheckRef.current;
    if(old?.owner===owner&&old.epoch===epoch&&old.operation===operation)return;
    const valid=()=>sessionIsCurrent(epoch,owner)&&authOperationRef.current===operation&&!authBusyRef.current;
    const promise=invoke<AuthUser|null>('auth_restore').then(user=>{if(valid()&&user===null)setAuthUser(null);}).catch(()=>{/* Network/temporary errors preserve session. */}).finally(()=>{if(authRecheckRef.current?.promise===promise)authRecheckRef.current=null;});
    authRecheckRef.current={owner,epoch,operation,promise};
  };
  const communityReceipts=communityInbox&&sessionIsCurrent(communityInbox.epoch,communityInbox.owner)?communityInbox.receipts:[];
  const reloadCommunityControls=async()=>{
    const owner=authUserIdRef.current,epoch=authSessionEpochRef.current,sequence=++communityReloadSequence.current;
    if(!owner)return;
    try{
      const receipts=await loadCommunityControls(owner);
      if(!sessionIsCurrent(epoch,owner)||sequence!==communityReloadSequence.current)return;
      setCommunityInbox({owner,epoch,receipts});
      if(receipts.length)setCommunityMounted(true);
    }catch{/* Native store unavailable: no unverified control becomes actionable. */}
  };
  useEffect(()=>{
    setCommunityInbox(null);setSelectedCommunityInvite(null);setCommunityMounted(false);
    if(authUser?.id)void reloadCommunityControls();
  },[authUser?.id]);
  const openCommunity=()=>{
    setCommunityMounted(true);setActiveView('community');setPreferencesOpen(false);
    setAndroidDrawerOpen(false);setInboxOpen(false);void loadFriendsRef.current();void reloadCommunityControls();
  };
  const openCommunityInvite=(messageId:string)=>{
    const receipt=communityReceipts.find(r=>r.messageId===messageId&&r.control.kind==='invite'&&r.control.targetId===authUser?.id&&isCurrentControl(r.control));
    if(!receipt)return;
    setSelectedCommunityInvite(messageId);openCommunity();
  };
  const renderCommunityMessage=(message:Message)=>{
    const receipt=communityReceipts.find(r=>r.messageId===message.id&&r.conversationId===conversationId);
    return receipt&&!message.deletedAt&&!message.editedAt?<CommunityMessageCard receipt={receipt} accountId={authUser!.id} onAccept={()=>openCommunityInvite(receipt.messageId)}/>:null;
  };
  const discoverCommunityControls=(items:ApiMessage[])=>{
    if(items.some(item=>validControl(item.communityControl)))void reloadCommunityControls();
  };
  useEffect(()=>{
    const owner=authUser?.id,epoch=authSessionEpochRef.current;
    let active=true;setOfficialRoleScope(null);
    if(owner)void invoke<boolean>('official_role_origin').then(allowed=>{
      if(active&&allowed===true&&sessionIsCurrent(epoch,owner))setOfficialRoleScope({owner,epoch});
    }).catch(()=>{/* absence of local origin proof must not display the check */});
    return()=>{active=false;};
  },[authUser?.id]);
  const showOfficialRole=officialRoleScope!==null&&sessionIsCurrent(officialRoleScope.epoch,officialRoleScope.owner);

  useEffect(() => { updateChatOpening(null);setDeviceRecoveryTarget(null);setGalleryTarget(null);setPinnedPreviewById({});setPinPreviewId(null);setConversationPreferences({}); prefsRef.current = {}; prefsRevisionRef.current = {}; navigationEpochRef.current += 1; presenceSnapshotRef.current = {}; presenceRevisionRef.current = {}; presenceRefreshRef.current += 1; peerProfileRequestRef.current += 1; setNotifications([]); setFriendsOverview(null); setFriendsResults([]); setFriendsQuery(""); setFriendsError(""); setFriendsLoading(false); setPrefsBusy(false); setMessageMenu(null); setConversationMenu(null); setClearHistoryConfirm(null); setPeerProfile(null); setRecordingTarget(null); setSelectedPreview(null); setReplyTarget(null); setDraft(""); setAttachmentsByMessage({}); setAttachmentPreviews({}); attachmentPreviewsRef.current={}; setActiveView("chat"); setAndroidScreen("list"); setPreferencesOpen(false); }, [authUser?.id]);
  useEffect(() => { peerRef.current = peer; setPeerProfile(current => current && current.id !== peer?.id ? null : current); }, [peer]);
  useEffect(() => {
    if (!authUser || !conversationId) return;
    let active = true;
    const revision = prefsRevisionRef.current[conversationId] ?? 0;
    void invoke<ConversationPreferences | null>('conversation_preferences_get', { conversationId }).then(prefs => {
      if (!active || !prefs || !Array.isArray(prefs.pinnedMessageIds) || revision !== (prefsRevisionRef.current[conversationId] ?? 0)) return;
      setPrefsFor(conversationId, prefs);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [authUser?.id, conversationId]);
  useEffect(() => { conversationsRef.current = conversations; }, [conversations]);
  useEffect(() => { messagesRef.current = messages; }, [messages]);
  const clearBoundary = conversationId ? conversationPreferences[conversationId]?.clearedAt : null;
  const pinnedIds=conversationId ? conversationPreferences[conversationId]?.pinnedMessageIds ?? [] : [];
  const pinnedKey=pinnedIds.join('|');
  useEffect(()=>{setGalleryTarget(null);setPinnedPreviewById({});setPinPreviewId(null);},[conversationId,authUser?.id,clearBoundary]);
  useEffect(()=>{
    if(!conversationId||!authUser||!pinnedKey)return;
    const owner=authUser.id,epoch=authSessionEpochRef.current,id=conversationId;
    let active=true;
    const valid=()=>active&&sessionIsCurrent(epoch,owner)&&conversationIdRef.current===id;
    const missing=pinnedKey.split('|').filter(mid=>!messagesRef.current.some(message=>message.id===mid));
    void (async()=>{for(let index=0;index<missing.length;index+=4){
      if(!valid())return;
      await Promise.all(missing.slice(index,index+4).map(async messageId=>{
        let preview:ApiMessage|null=null;
        try{preview=await invoke<ApiMessage>('message_get',{conversationId:id,messageId,accountId:owner});if(preview?.id!==messageId||preview.deletedAt)preview=null;}catch{/* Older backend or unavailable pin. */}
        if(valid())setPinnedPreviewById(previous=>({...previous,[messageId]:preview}));
      }));
    }})();
    return()=>{active=false;};
  },[conversationId,authUser?.id,pinnedKey,clearBoundary]);
  useEffect(() => {
    if (!clearBoundary) return;
    const boundary = Date.parse(clearBoundary);
    if (!Number.isFinite(boundary)) return;
    const visible = messages.filter(message => message.pending || Date.parse(message.createdAt) > boundary);
    if (visible.length !== messages.length) {
      const removed = new Set(messages.filter(message => !message.pending && Date.parse(message.createdAt) <= boundary).map(message => message.id));
      for (const id of removed) messageIdsRef.current.delete(id);
      const oldAttachmentIds = new Set(Object.entries(attachmentsByMessage).filter(([id]) => removed.has(id)).flatMap(([,items]) => items.map(item => item.id)));
      setAttachmentsByMessage(current => Object.fromEntries(Object.entries(current).filter(([id]) => !removed.has(id))));
      setAttachmentPreviews(current => Object.fromEntries(Object.entries(current).filter(([id]) => !oldAttachmentIds.has(id))));
      setReplyTarget(current => current && removed.has(current.id) ? null : current);
      setEditingMessageId(current => current && removed.has(current) ? null : current);
      setMessageMenu(current => current && removed.has(current.id) ? null : current);
      setSelectedPreview(null);
      setMessages(visible);
    }
  }, [clearBoundary, messages, attachmentsByMessage]);
  useEffect(() => {
    setMessages((current) => current.map((item) => ({ ...item, time: formatMessageTime(item.createdAt) })));
  }, [locale]);
  useEffect(() => {
    const userId = authUser?.id; const cacheEpoch=authSessionEpochRef.current;
    if (!userId || !peer || !conversationId) return;
    const cachePeer = peer;
    const cacheConversationId = conversationId;
    const boundary = conversationPreferences[conversationId]?.clearedAt;
    const cacheMessages = boundary ? messages.filter(message => Date.parse(message.createdAt) > Date.parse(boundary)) : messages;
    const timer = window.setTimeout(() => {
      const cache: DirectConversation = {
        conversationId: cacheConversationId,
        peer: { ...cachePeer, lastSeenAt: null },
        messages: cacheMessages.filter((item) => !item.pending).map((item) => ({
          id: item.id,
          senderId: item.mine ? userId : cachePeer.id,
          messageLifecycle:item.messageLifecycle, forwarded:item.forwarded, content:item.messageLifecycle?"[Protected message]":item.text,
          createdAt: item.createdAt,
          editedAt: item.editedAt ?? null,
          deletedAt: item.deletedAt ?? null,
          replyToMessageId: item.replyToMessageId ?? null,
          replyToAuthor: item.replyToAuthor ?? null,
          replyToContent: item.replyToContent ?? null,
        })),
      };
      if(sessionIsCurrent(cacheEpoch,userId))void invoke('local_history_save', { cache, accountId:userId }).catch(() => {});
    }, 500);
    return () => window.clearTimeout(timer);
  }, [authUser?.id, peer, conversationId, messages, conversationPreferences]);
  useEffect(() => { notificationPrefsRef.current = { notifyMessages, presence, notifySounds }; }, [notifyMessages, presence, notifySounds]);
  useEffect(() => { uiSoundPreferencesRef.current = uiSoundPreferences; }, [uiSoundPreferences]);
  useEffect(() => {
    const unlock = () => unlockUiSounds();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock);
    return () => { window.removeEventListener('pointerdown', unlock); window.removeEventListener('keydown', unlock); disposeUiSounds(); };
  }, []);
  useEffect(() => {
    // «Входящие звонки» off also silences the existing call ringtone loop.
    if (!notifyCalls && voiceCall.callSoundsEnabled) voiceCall.setCallSoundsEnabled(false);
  }, [notifyCalls, voiceCall.callSoundsEnabled, voiceCall.setCallSoundsEnabled]);
  useEffect(() => { wsConnectedRef.current = wsConnected; if (wsConnected) flushOutboxRef.current(); }, [wsConnected]);
  // Remote control belongs to the call, not to a single WebRTC tick: a transient
  // "connecting" (ICE restart, heavy load) must not tear down the session or hide
  // the Delete hint. Only a really ended or failed call resets remote state.
  useEffect(() => { if (voiceCall.call.status !== 'connected' && voiceCall.call.status !== 'connecting') { if (remotePhase !== 'idle' || remoteIncoming) { void invoke('remote_input_call_ended', voiceCall.call.callId ? { callId: voiceCall.call.callId } : {}).catch(() => {}); void invoke('remote_control_log', { event: 'auto_stop', peerId: peer?.id ?? '', permissions: [] }).catch(() => {}); } remoteInputEpochRef.current += 1; remoteInputQueueRef.current = []; remoteSeqRef.current = 0;remoteSessionGate.current.clear();remotePhaseRef.current='idle';setRemoteScreenSharing(false); setRemotePhase('idle'); setRemoteGranted(null); setRemoteIncoming(null); } }, [voiceCall.call.status, remotePhase, remoteIncoming, voiceCall.call.callId]);
  useEffect(() => {
    if (!voiceCall.screenSharing && (remotePhase === 'active-owner' || remoteIncoming)) void remoteStopRef.current();
  }, [voiceCall.screenSharing, remotePhase, remoteIncoming]);
  useEffect(() => {
    if ((voiceCall.call.status !== 'connected' && voiceCall.call.status !== 'connecting') || (remotePhase === 'idle' && !remoteIncoming)) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.repeat || (event.code !== 'Delete' && event.key !== 'Delete')) return;
      event.preventDefault();
      event.stopPropagation();
      void remoteStopRef.current();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [voiceCall.call.status, remotePhase, remoteIncoming]);
  useEffect(() => {
    if (!authUser) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void listen<CallSignalEventPayload>('call-event', ({ payload }) => {
      if (!active || payload.event !== 'call.signal') return;
      if (!voiceCall.call.callId || payload.callId !== voiceCall.call.callId || payload.conversationId !== voiceCall.call.conversationId || payload.fromUserId !== voiceCall.call.peerId) return;
      if (payload.signalType === 'screen_state') {
        // The owner reports share start/stop as a soft signal: the controller
        // auto-stops when the shared screen disappears (call ends are handled
        // by the call status effect and by the owner's remote_stop signal).
        const sharing = (payload.payload as { sharing?: unknown } | null)?.sharing === true;
        setRemoteScreenSharing(sharing);
        if (!sharing && (remotePhaseRef.current === 'active-controller' || remotePhaseRef.current === 'requesting')) {
          void sendRemoteSignalRef.current?.('remote_stop',remoteSessionGate.current.payload(payload.callId));remoteSessionGate.current.clear(payload.callId);remotePhaseRef.current='idle';
          if (payload.callId) void invoke('remote_input_call_ended', { callId: payload.callId }).catch(() => {});
          remoteInputEpochRef.current += 1; remoteInputQueueRef.current = []; remoteSeqRef.current = 0;
          setRemotePhase('idle'); setRemoteGranted(null); setRemoteIncoming(null);
          logRemoteEvent('auto_stop', remoteGranted);
          notifyRemoteThrottled('call.err.shareEnded');
        }
        return;
      }
      if (payload.signalType.startsWith('remote_')) {
        void (async () => {
          const envelope = payload.payload ?? {};
          const body = typeof envelope.body === 'string' ? envelope.body : '';
          const signature = typeof envelope.signature === 'string' ? envelope.signature : '';
          if (!body || !signature) return;
          const signalEpoch = remoteInputEpochRef.current;
          const canonical = `opencord-remote-v1|${payload.callId}|${payload.conversationId}|${payload.fromUserId}|${payload.signalType}|${body}`;
          const valid = await invoke<boolean>('remote_verify_peer_signal', { conversationId: voiceCall.call.conversationId, payload: canonical, signature }).catch(() => false);
          if (!valid) { notifyRemoteThrottled('call.err.remoteSignature'); return; }
          let data: Record<string, unknown>;
          try { data = JSON.parse(body) as Record<string, unknown>; } catch { return; }
        if (!active || signalEpoch !== remoteInputEpochRef.current) return;
        if(payload.signalType!=='remote_request'&&!remoteSessionGate.current.matches(payload.callId,data.sessionId,payload.signalType==='remote_consent'))return;
        if (payload.signalType === 'remote_request') {
          if (isAndroidRuntime) {
            void sendRemoteSignalRef.current?.('remote_consent', { ...(typeof data.sessionId==='string'?{sessionId:data.sessionId}:{}),accepted: false, permissions: { view: false, mouse: false, keyboard: false, files: false } });
            return;
          }
          if (callStatusRef.current !== 'connected' || !localScreenSharingRef.current || remotePhaseRef.current !== 'idle') return;
          const requested = data.permissions as Partial<RemotePermissions> | undefined;
          if (!requested) return;
          const permissions: RemotePermissions = { view: requested.view === true, mouse: requested.mouse === true, keyboard: requested.keyboard === true, files: requested.files === true };
          if (!REMOTE_PERMISSIONS.some((key) => permissions[key])||!remoteSessionGate.current.accept(payload.callId,data.sessionId)) return;
          remoteNativeGeneration.current=++remoteInputEpochRef.current;void invoke('remote_input_begin', { id: payload.callId, requesterId: payload.fromUserId, permissions,generation:remoteNativeGeneration.current }).catch(() => {});
          setRemoteIncoming({ fromUserId: payload.fromUserId, permissions });
          setRemoteSelection(permissions);
        } else if (payload.signalType === 'remote_consent') {
          if (remotePhaseRef.current !== 'requesting') return;
          const raw = data.permissions as Partial<RemotePermissions> | undefined;
          const granted: RemotePermissions = { view: raw?.view === true, mouse: raw?.mouse === true, keyboard: raw?.keyboard === true, files: raw?.files === true, unicodeKeyboard: raw?.keyboard === true && data.unicodeKeyboard === true };
          if (data.accepted === true && REMOTE_PERMISSIONS.some((key) => granted[key])) {
            const generation=remoteNativeGeneration.current;void invoke('remote_input_grant', { callId: payload.callId, permissions: granted,generation }).then(() => { if (!active || signalEpoch !== remoteInputEpochRef.current || remotePhaseRef.current !== 'requesting') { void invoke('remote_input_stop', { callId: payload.callId,generation }).catch(() => undefined); return; } remoteInputEpochRef.current += 1; remoteInputQueueRef.current = []; remoteSeqRef.current = 0; remotePhaseRef.current = 'active-controller'; setRemotePhase('active-controller'); setRemoteGranted(granted); announce(t('call.remoteActiveHint')); }).catch(() => { if(signalEpoch!==remoteInputEpochRef.current)return;remoteSessionGate.current.clear(payload.callId);remotePhaseRef.current='idle';setRemotePhase('idle'); setRemoteGranted(null); });
          } else {remoteSessionGate.current.clear(payload.callId);remotePhaseRef.current='idle';void invoke('remote_input_deny', { callId: payload.callId,generation:remoteNativeGeneration.current }).catch(() => {}); setRemotePhase('idle'); setRemoteGranted(null); }
        } else if (payload.signalType === 'remote_stop') {
          if (remotePhaseRef.current !== 'idle') logRemoteEvent('auto_stop', remoteGranted);
          remoteSessionGate.current.clear(payload.callId);remotePhaseRef.current='idle';void invoke('remote_input_stop', { callId: payload.callId,generation:remoteNativeGeneration.current }).catch(() => {});
          remoteInputEpochRef.current += 1; remoteInputQueueRef.current = []; remoteSeqRef.current = 0;
          setRemotePhase('idle'); setRemoteGranted(null); setRemoteIncoming(null);
        } else if (payload.signalType === 'remote_input_drop') {
          // The owner dropped an input event (rate limit or rejected command);
          // tell the controller once per burst instead of spamming.
          notifyRemoteThrottled('remote.dropFeedback');
        } else if (payload.signalType === 'remote_input') {
          if (isAndroidRuntime || remotePhaseRef.current !== 'active-owner' || !localScreenSharingRef.current) return;
          const seq = typeof data.seq === 'number' ? data.seq : null;
          const action = data.action as Record<string, unknown> | undefined;
          const ignore = (reason: string) => {
            void sendRemoteSignalRef.current?.('remote_input_drop', { reason });
            void invoke('remote_control_log', { event: 'input_ignored', peerId: payload.fromUserId, permissions: [] }).catch(() => {});
          };
          if (seq !== null && action) void invoke<boolean>('remote_input_execute', { callId: payload.callId, seq, action,generation:remoteNativeGeneration.current }).then((executed) => { if (!executed) ignore('rate'); }).catch((error) => {
            const text = String(error);
            if (text.includes('не по порядку')) ignore('sequence');
            else if (text.includes('не разрешено')) ignore('permission');
            else ignore('inactive');
          });
        }
        })();
        return;
      }
      return;
    }).then((stop) => { if (active) unlisten = stop; else stop(); }).catch(() => {});
    return () => { active = false; unlisten?.(); };
  }, [authUser?.id, voiceCall.call.callId, voiceCall.call.conversationId, voiceCall.call.peerId]);
  useEffect(() => {
    const retry = () => flushOutboxRef.current();
    window.addEventListener('online', retry);
    window.addEventListener('focus', retry);
    return () => { window.removeEventListener('online', retry); window.removeEventListener('focus', retry); };
  }, []);
  useEffect(() => {
    outboxLoadedRef.current = false;
    if (!authUser) { outboxRef.current = []; setOutbox([]); return; }
    let active = true; const epoch=authSessionEpochRef.current, owner=authUser.id;
    invoke<OutboxEntry[]>('local_outbox_load', {accountId:authUser.id})
      .then((entries) => {
        if (!active || !sessionIsCurrent(epoch,owner))return;
        const valid = (entries ?? []).filter((entry) => entry && entry.clientId && entry.content && entry.conversationId);
        outboxRef.current = valid;
        outboxLoadedRef.current = true;
        setOutbox(valid);
        if (valid.length) setMessages((current) => mergeOutboxMessages(current, valid, conversationIdRef.current));
        if (wsConnectedRef.current) flushOutboxRef.current();
      })
      .catch(() => { if(active&&sessionIsCurrent(epoch,owner))outboxLoadedRef.current = true; });
    return () => { active = false; };
  }, [authUser?.id]);
  useEffect(() => {
    if (!authUser || !outboxLoadedRef.current) return;
    const epoch=authSessionEpochRef.current, owner=authUser.id;
    const timer = window.setTimeout(() => {
      if(sessionIsCurrent(epoch,owner))void invoke('local_outbox_save', { entries: outbox, accountId:owner }).catch(() => {});
    }, 200);
    return () => window.clearTimeout(timer);
  }, [outbox, authUser?.id]);
  useEffect(() => {
    if (!authUser || outbox.length === 0) return;
    // While the app is open, keep retrying the local queue in the background.
    const timer = window.setInterval(() => flushOutboxRef.current(), 15_000);
    return () => window.clearInterval(timer);
  }, [authUser?.id, outbox.length]);
  useEffect(() => { callChatOpenRef.current = callChatOpen; }, [callChatOpen]);
  useEffect(() => { activeViewRef.current = activeView; }, [activeView]);
  useEffect(() => { androidScreenRef.current = androidScreen; }, [androidScreen]);

  useEffect(() => {
    const syncFocus = () => setWindowFocused(document.visibilityState === 'visible' && document.hasFocus());
    window.addEventListener('focus', syncFocus);
    window.addEventListener('blur', syncFocus);
    document.addEventListener('visibilitychange', syncFocus);
    return () => {
      window.removeEventListener('focus', syncFocus);
      window.removeEventListener('blur', syncFocus);
      document.removeEventListener('visibilitychange', syncFocus);
    };
  }, []);
  useEffect(() => {
    if (!authUser) return;
    if (!dialogIsActive || !conversationId) {
      void invoke('presence_activity', { conversationId: null, active: false }).catch(() => {});
      return;
    }
    const heartbeat = () => { void invoke('presence_activity', { conversationId, active: true }).catch(() => {}); };
    heartbeat();
    const timer = window.setInterval(heartbeat, 30_000);
    return () => {
      window.clearInterval(timer);
      void invoke('presence_activity', { conversationId: null, active: false }).catch(() => {});
    };
  }, [authUser?.id, conversationId, dialogIsActive]);
  useEffect(() => { if (callChatOpen && voiceCall.call.status !== 'idle') setCallChatUnread(0); }, [callChatOpen, voiceCall.call.status]);
  useEffect(() => {
    callStatusRef.current = voiceCall.call.status;
    if (voiceCall.call.status === 'idle') { setCallChatOpen(false); setCallChatUnread(0); setCallMinimized(false); }
    if (voiceCall.call.status === 'incoming') { const id = voiceCall.call.callId; setNotifications(current => current.some(item => item.id === id) ? current : [{kind:'call' as const, id, conversationId: voiceCall.call.conversationId, senderName: t('notifications.callItem'), preview: t('call.incoming'), createdAt: new Date().toISOString(), read:false}, ...current].slice(0,30)); setCallMinimized(false); if (voiceCall.call.conversationId !== conversationId) void openFriendChatRef.current(voiceCall.call.peerId, false); }
  }, [voiceCall.call.status]);
  useEffect(() => { try { localStorage.setItem(CALL_CHAT_SETTINGS.width, String(callChatWidth)); } catch { /* Layout preference stays in memory. */ } }, [callChatWidth]);
  useEffect(() => { try { localStorage.setItem(CALL_CHAT_SETTINGS.open, String(callChatOpen)); } catch { /* Layout preference stays in memory. */ } }, [callChatOpen]);
  useEffect(() => () => { if (clipboardImage) URL.revokeObjectURL(clipboardImage.previewUrl); }, [clipboardImage]);

  useEffect(() => {
    if (!authUser || !isAndroidRuntime) return;
    void invoke('push_set_notify_messages', { notifyMessages }).catch(() => {});
    void registerAndroidPush(authUser.id).catch((error) => console.warn('Push registration failed:', error));
  }, [authUser?.id, isAndroidRuntime, notifyMessages]);
  useEffect(() => {
    if (!isAndroidRuntime) return;
    const label = window.OpenCordPush?.getDeviceLabel?.().trim();
    if (label) void invoke('device_identity_set_label', { name: label + ' - OpenCord' }).catch(() => {});
  }, [isAndroidRuntime]);

  const playSound = (event: UiSoundEvent) => playUiSound(event, uiSoundPreferencesRef.current, notificationPrefsRef.current.notifySounds);
  const setUiSoundCategory = (category: UiSoundCategory, value: boolean) => {
    setUiSoundPreferences((current) => {
      const next = { ...current, categories: { ...current.categories, [category]: value } };
      saveUiSoundPreferences(next);
      return next;
    });
  };
  const setUiSoundVolume = (volume: number) => {
    setUiSoundPreferences((current) => {
      const next = { ...current, volume: Math.max(0, Math.min(1, volume)) };
      saveUiSoundPreferences(next);
      return next;
    });
  };

  const loadAttachmentsForMessage = async (messageId: string) => {if(messagesRef.current.some(m=>m.id===messageId&&m.messageLifecycle))return; const targetId = conversationIdRef.current, epoch=authSessionEpochRef.current, owner=authUserIdRef.current; const valid = () => sessionIsCurrent(epoch,owner) && targetId === conversationIdRef.current && messageIdsRef.current.has(messageId);
    try {
      const attachments = await invoke<Attachment[]>('attachments_list', { messageId }); if (!valid()) return;
      setAttachmentsByMessage((current) => ({ ...current, [messageId]: attachments }));
      await Promise.all(attachments.filter((item) =>
        (item.mimeType.startsWith('image/') || item.mimeType.startsWith('video/') || item.mimeType.startsWith('audio/')) && item.sizeBytes <= 20 * 1024 * 1024
      ).map(async (item) => {
        if (attachmentPreviewsRef.current[item.id] || attachmentPreviewInFlightRef.current.has(item.id)) return;
        attachmentPreviewInFlightRef.current.add(item.id);
        try {
          const preview = await invoke<string>('attachments_preview', { attachmentId: item.id, mimeType: item.mimeType, accountId: owner }); if (!valid()) return;
          attachmentPreviewsRef.current = { ...attachmentPreviewsRef.current, [item.id]: preview };
          setAttachmentPreviews((current) => ({ ...current, [item.id]: preview }));
        } catch {
          // Large or unsupported media stays available as a regular downloadable file card.
        } finally {
          attachmentPreviewInFlightRef.current.delete(item.id);
        }
      }));
    } catch (error) {
      if (valid()) setMessagesError(String(error));
    }
  };

  useEffect(() => {
    if (!isAndroidRuntime) return;
    const syncPush = () => {
      const userId = authUserIdRef.current;
      if (document.visibilityState === 'visible' && userId) void registerAndroidPush(userId).catch((error) => console.warn('Push registration failed:', error));
    };
    document.addEventListener('visibilitychange', syncPush);
    window.addEventListener('opencord-push-token', syncPush);
    return () => { document.removeEventListener('visibilitychange', syncPush); window.removeEventListener('opencord-push-token', syncPush); };
  }, [isAndroidRuntime]);

  // Android WebView can keep the visual viewport or the app shell panned after
  // the login keyboard closes, or after focus leaves an off-screen drawer item.
  // Reset before paint whenever authentication, the Android screen or the
  // active feature view changes so the first header is immediately anchored.
  useLayoutEffect(() => {
    if (!isAndroidRuntime || !authUser) return;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const reset = () => {
      window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
      const workspace = document.querySelector<HTMLElement>('.oc-workspace');
      if (workspace) {
        workspace.scrollTop = 0;
        workspace.scrollLeft = 0;
      }
    };
    reset();
    let firstFrame = 0;
    let secondFrame = 0;
    firstFrame = window.requestAnimationFrame(() => {
      reset();
      secondFrame = window.requestAnimationFrame(reset);
    });
    const settle = window.setTimeout(reset, 250);
    return () => { window.cancelAnimationFrame(firstFrame); window.cancelAnimationFrame(secondFrame); window.clearTimeout(settle); };
  }, [authUser?.id, androidScreen, activeView, featureViewOpen, isAndroidRuntime]);

  useEffect(() => {
    let active = true;
    // StrictMode replays effects. Keep the one native restore operation; its side effects are not cancellable.
    const restore=initialAuthRestoreRef.current??=invoke<AuthUser|null>('auth_restore');
    restore.then((user) => { if (active) { setAuthUser(user); if (user) { setPresence(user.status === 'dnd' ? 'busy' : user.status === 'offline' ? 'offline' : 'online'); if (isAndroidRuntime) void registerAndroidPush(user.id).catch((error) => console.warn('Push registration failed:', error)); } } })
      .catch((error) => { if(active){
        const raw=String(error),pending=/OPENCORD_DEVICE_RECOVERY_PENDING:([^\r\n]{1,64})$/.exec(raw);
        if(pending){setUsername(pending[1]);setAuthMode('login');setRecoveryLoginLocked(true);setDeviceRecoveryNotice(t('deviceRecovery.loginNotice'));setAuthError('');}
        else setAuthError(raw);
      } })
      .finally(() => { if (active) setAuthLoading(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!isAndroidRuntime || !authUser || !conversationId) return;
    let active = true;
    const consumePushTarget = async () => {
      const target = window.OpenCordPush?.getPendingConversationId?.().trim();
      if (!target || pushOpenInFlightRef.current) return;
      if (target === conversationId) {
        window.OpenCordPush?.clearPendingConversationId?.();
        setActiveView('chat');
        setAndroidScreen('chat');
        setAndroidDrawerOpen(false);
        setPreferencesOpen(false);
        return;
      }
      pushOpenInFlightRef.current = true;
      const epoch = ++navigationEpochRef.current;
      setMessagesLoading(true);
      setMessagesError('');
      try {
        const presenceBefore = { ...presenceRevisionRef.current };
        const conversation = await invoke<DirectConversation>('messages_conversation', { conversationId: target });
        if (!active || epoch !== navigationEpochRef.current) return;
        discoverCommunityControls(conversation.messages);
        const mapped = conversation.messages.map((item) => ({
          id: item.id, messageLifecycle:item.messageLifecycle,forwarded:item.forwarded,text:item.messageLifecycle?"[Protected message]":item.content, isCommunityControl: Boolean(item.communityControl), time: formatMessageTime(item.createdAt),
          mine: item.senderId === authUser.id, createdAt: item.createdAt,
          editedAt: item.editedAt, deletedAt: item.deletedAt, replyToMessageId: item.replyToMessageId,
          replyToAuthor: item.replyToAuthor, replyToContent: item.replyToContent, reactions: item.reactions ?? [], receipts: item.receipts ?? [],
        }));
        setPeer(reconcilePeerPresence(conversation.peer,presenceBefore));
        conversationIdRef.current = conversation.conversationId; setConversationId(conversation.conversationId);
        messageIdsRef.current = new Set(mapped.map((item) => item.id));
        setMessages(mapped);
        setHasMoreHistory(conversation.messages.length >= 50);
        setAttachmentsByMessage({});
        setAttachmentPreviews({});
        setActiveView('chat');
        setAndroidScreen('chat');
        setAndroidDrawerOpen(false);
        setPreferencesOpen(false);
        void invoke('local_history_save', { cache: { ...conversation,messages:conversation.messages.map(m=>m.messageLifecycle?{...m,content:"[Protected message]",replyToContent:null}:m),peer:{ ...conversation.peer,lastSeenAt:null } }, accountId:authUser!.id }).catch(() => {});
        window.OpenCordPush?.clearPendingConversationId?.();
        await Promise.all(mapped.filter((item) => item.text.startsWith('📎 ')).map((item) => loadAttachmentsForMessage(item.id)));
      } catch (error) {
        if (active && epoch === navigationEpochRef.current) setMessagesError(String(error));
        // Keep the pending target so opening can be retried after connectivity returns.
      } finally {
        pushOpenInFlightRef.current = false;
        if (active && epoch === navigationEpochRef.current) setMessagesLoading(false);
      }
    };
    void consumePushTarget();
    const onResume = () => { if (document.visibilityState === 'visible') void consumePushTarget(); };
    window.addEventListener('focus', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      active = false;
      window.removeEventListener('focus', onResume);
      document.removeEventListener('visibilitychange', onResume);
    };
  }, [authUser?.id, conversationId, isAndroidRuntime]);

  useEffect(() => {
    if (!authUser) {
      setMessages([]);
      setPeer(null);
      setConversationId(null);
      setConversations(null);
      conversationsRef.current = null;
      messageIdsRef.current.clear();
      readReportedRef.current.clear();
      return;
    }
    let active = true;
    const epoch = ++navigationEpochRef.current;
    const latest = () => active && epoch === navigationEpochRef.current;
    setMessagesLoading(true);
    setMessagesError('');
    void loadConversationsRef.current();
    const presenceBefore = { ...presenceRevisionRef.current };
    invoke<DirectConversation>('messages_direct')
      .then(async (conversation) => {
        if (!latest()) return;
        setPeer(reconcilePeerPresence(conversation.peer,presenceBefore));
        conversationIdRef.current = conversation.conversationId; setConversationId(conversation.conversationId);
        setNeedsFriend(false);
        discoverCommunityControls(conversation.messages);
        const mapped = conversation.messages.map((item) => ({
          id: item.id,
          messageLifecycle:item.messageLifecycle,forwarded:item.forwarded,text:item.messageLifecycle?"[Protected message]":item.content, isCommunityControl: Boolean(item.communityControl),
          time: formatMessageTime(item.createdAt),
          mine: item.senderId === authUser.id,
          createdAt: item.createdAt, editedAt: item.editedAt, deletedAt: item.deletedAt, replyToMessageId: item.replyToMessageId, replyToAuthor: item.replyToAuthor, replyToContent: item.replyToContent, reactions: item.reactions ?? [], receipts: item.receipts ?? [],
        }));
        messageIdsRef.current = new Set(mapped.map((item) => item.id));
        setMessages(mapped);
        setHasMoreHistory(conversation.messages.length >= 50);
        void invoke('local_history_save', { cache: { ...conversation,messages:conversation.messages.map(m=>m.messageLifecycle?{...m,content:"[Protected message]",replyToContent:null}:m),peer:{ ...conversation.peer,lastSeenAt:null } }, accountId:authUser!.id }).catch(() => {});
        setMessages((current) => mergeOutboxMessages(current, outboxRef.current, conversation.conversationId));
        const focused = document.visibilityState === 'visible' && document.hasFocus();
        const incomingIds = mapped.filter((message) => !message.mine && !message.deletedAt).map((message) => message.id);
        if (incomingIds.length) {
          void invoke('messages_mark_delivered_batch', { messageIds: incomingIds }).then(() => {
            if (!focused) return undefined;
            return invoke('messages_mark_read_batch', { messageIds: incomingIds }).then(() => { incomingIds.forEach((id) => readReportedRef.current.add(id)); });
          }).catch(() => { /* Receipt updates retry on focus or history refresh. */ });
        }
        setAttachmentsByMessage({});
        setAttachmentPreviews({});
        await Promise.all(mapped.filter((item) => item.text.startsWith('📎 ')).map((item) => loadAttachmentsForMessage(item.id)));
      })
      .catch(async (error) => {
        if (!latest()) return;
        // Friends-only DM policy: no accepted friend means there is no conversation yet.
        if (String(error).includes('Сервер отклонил запрос')) {
          setMessages([]); setPeer(null); conversationIdRef.current = null; setConversationId(null); messageIdsRef.current.clear();
          setMessagesError(''); setNeedsFriend(true); setAttachmentsByMessage({}); setAttachmentPreviews({});
          return;
        }
        // Server is unreachable: fall back to the last locally cached copy of
        // this conversation (attachments/receipts will refresh after reconnect).
        try {
          const cached = await invoke<DirectConversation | null>('local_history_load', {accountId:authUser.id});
          if (!latest()) return;
          if (!cached) { setMessagesError(String(error)); return; }
          setPeer(withPresence({ ...cached.peer,lastSeenAt:null },presenceSnapshotRef.current[cached.peer.id]));
          conversationIdRef.current = cached.conversationId; setConversationId(cached.conversationId);
          const mapped = cached.messages.map((item) => ({
            id: item.id, messageLifecycle:item.messageLifecycle,forwarded:item.forwarded,text:item.messageLifecycle?"[Protected message]":item.content, isCommunityControl: Boolean(item.communityControl), time: formatMessageTime(item.createdAt),
            mine: item.senderId === authUser.id, createdAt: item.createdAt,
            editedAt: item.editedAt, deletedAt: item.deletedAt, replyToMessageId: item.replyToMessageId,
            replyToAuthor: item.replyToAuthor, replyToContent: item.replyToContent, reactions: item.reactions ?? [], receipts: item.receipts ?? [],
          }));
          messageIdsRef.current = new Set(mapped.map((item) => item.id));
          setMessages(mapped);
          setHasMoreHistory(cached.messages.length >= 50);
          setMessagesError('');
        } catch { if (latest()) setMessagesError(String(error)); }
      })
      .finally(() => { if (latest()) setMessagesLoading(false); });
    return () => { active = false; };
  }, [authUser?.id, conversationVersion]);

  useEffect(() => {
    if (!authUser) {
      presenceSnapshotRef.current = {};
      setWsConnected(false);
      void invoke('ws_stop').catch(() => {});
      return;
    }

    let active = true;
    let unlistenMessage: (() => void) | undefined;
    let unlistenStatus: (() => void) | undefined;
    let unlistenPresence: (() => void) | undefined;
    let unlistenMessageActions: (() => void) | undefined;
    let unlistenFriends: (() => void) | undefined;
    let unlistenPreferences: (() => void) | undefined;

    const refreshHistory = async () => {
      // Read the live conversation id: this callback is registered once when
      // the socket connects, when React state may still hold the initial null.
      const historyConversationId = conversationIdRef.current;
      if (!historyConversationId) return;
      try {
        const history = await invoke<ApiMessage[]>('messages_history', { before: null, conversationId: historyConversationId });
        if (!active || conversationIdRef.current !== historyConversationId) return;
        discoverCommunityControls(history);
        const incoming = history.filter((item) => !messageIdsRef.current.has(item.id));
        history.forEach((item) => messageIdsRef.current.add(item.id));
        setMessages((current) => {
          const byId = new Map<string, Message>(current.map((item) => [item.id, item]));
          for (const item of history) {
            const previous = byId.get(item.id);
            const incomingIsUndecryptable =
              isUndecryptablePlaceholder(item.content) ||
              item.content.startsWith('OCE2E1:') ||
              item.content.startsWith('OCMDE1:') || item.content.startsWith('OCMDE2:');
            const previousHasPlaintext = !!previous &&
              previous.text.length > 0 &&
              !isUndecryptablePlaceholder(previous.text) &&
              !previous.text.startsWith('OCE2E1:') &&
              !previous.text.startsWith('OCMDE1:') && !previous.text.startsWith('OCMDE2:');
            // Never downgrade plaintext that is already on screen to the decrypt
            // placeholder. A placeholder only means THIS revision could not be
            // opened here — the old text is still the best correct content.
            const preservePlaintext = previousHasPlaintext && incomingIsUndecryptable &&
              !item.deletedAt;

            byId.set(item.id, {
              id: item.id,
              messageLifecycle:item.messageLifecycle??previous?.messageLifecycle,forwarded:item.forwarded??previous?.forwarded,text:item.messageLifecycle||previous?.messageLifecycle?"[Protected message]":preservePlaintext ? previous!.text : item.content, isCommunityControl: Boolean(item.communityControl) || (preservePlaintext && previous?.isCommunityControl),
              time: formatMessageTime(item.createdAt),
              mine: item.senderId === authUser.id,
              createdAt: item.createdAt,
              editedAt: item.editedAt,
              deletedAt: item.deletedAt,
              replyToMessageId: item.replyToMessageId,
              replyToAuthor: item.replyToAuthor,
              replyToContent: item.replyToContent,
              reactions: item.reactions ?? previous?.reactions ?? [],
              receipts: item.receipts ?? previous?.receipts ?? [],
            });
          }
          return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        });
        await Promise.all(incoming.filter((item) => item.content.startsWith('📎 ')).map((item) => loadAttachmentsForMessage(item.id)));
      } catch (error) {
        if (active && conversationIdRef.current === historyConversationId) setMessagesError(String(error));
      }
    };

  const loadOlderHistory = async () => {
    if (historyLoading) return;
    const oldest = messagesRef.current.filter((item) => !item.pending).reduce<string | null>((min, item) => min === null || item.createdAt < min ? item.createdAt : min, null);
    if (!oldest) { setHasMoreHistory(false); return; }
    setHistoryLoading(true);
    try {
      const older = await invoke<ApiMessage[]>('messages_history', { before: oldest, conversationId });
      if (conversationIdRef.current !== conversationId) return;
      discoverCommunityControls(older);
      if (!older.length) { setHasMoreHistory(false); return; }
      const mapped = older.filter((item) => !messageIdsRef.current.has(item.id)).map((item) => ({
        id: item.id, messageLifecycle:item.messageLifecycle,forwarded:item.forwarded,text:item.messageLifecycle?"[Protected message]":item.content, isCommunityControl: Boolean(item.communityControl), time: formatMessageTime(item.createdAt),
        mine: item.senderId === authUser.id, createdAt: item.createdAt,
        editedAt: item.editedAt, deletedAt: item.deletedAt, replyToMessageId: item.replyToMessageId,
        replyToAuthor: item.replyToAuthor, replyToContent: item.replyToContent, reactions: item.reactions ?? [], receipts: item.receipts ?? [],
      }));
      mapped.forEach((item) => messageIdsRef.current.add(item.id));
      if (mapped.length) setMessages((current) => [...mapped, ...current].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
      setHasMoreHistory(older.length >= 50);
    } catch (error) {
      if (conversationIdRef.current === conversationId) setMessagesError(String(error));
    } finally {
      if (conversationIdRef.current === conversationId) setHistoryLoading(false);
    }
  };

  loadOlderHistoryRef.current = () => { void loadOlderHistory(); };

  const refreshPresence = async () => {
      const refresh = ++presenceRefreshRef.current;
      const revisions = { ...presenceRevisionRef.current };
      try {
        const snapshot = await invoke<PresenceSnapshot[]>('presence_list');
        if (!active || refresh !== presenceRefreshRef.current || !Array.isArray(snapshot)) return;
        for (const item of snapshot) {
          if ((revisions[item.userId]??0) !== (presenceRevisionRef.current[item.userId]??0)) continue;
          applyPresenceToLists(item.userId,item.status,item.lastSeenAt??null);
        }
      } catch (error) {
        if (active) console.warn('Presence reconciliation failed:', error);
      }
    };

    const setup = async () => {
      unlistenMessage = await listen<MessageCreatedEvent>('message-created', (event) => {
        const payload = event.payload;
        if (!active) return;
        if(payload.message?.communityControl||payload.event==="message.updated"||payload.event==="message.deleted")void reloadCommunityControls();
        const belongsToCurrent = Boolean(payload.conversationId && payload.conversationId === conversationIdRef.current);
        // Keep the inbox preview and ordering in sync for every conversation,
        // including the ones that are not open right now.
        if (payload.message?.id && payload.conversationId) {
          const known = !!conversationsRef.current?.some((item) => item.conversationId === payload.conversationId);
          if (known) setConversations((current) => current ? current.map((item) => item.conversationId === payload.conversationId ? { ...item, lastMessage: payload.message, updatedAt: payload.message.createdAt } : item) : current);
          else if (payload.event === 'message.created') void loadConversationsRef.current();
        }
        if (payload.event === 'message.updated' || payload.event === 'message.deleted') {
          if (!belongsToCurrent) return;
          setMessages((current) => current.map((item) => {
            if (item.id !== payload.message.id) return item;
            const incomingText = payload.message.content;
            // An edit/update that arrives as a placeholder (it could not be decrypted
            // on this device for this revision) must not replace plaintext already shown.
            const keepPlaintext = isUndecryptablePlaceholder(incomingText)
              && !isUndecryptablePlaceholder(item.text)
              && !payload.message.deletedAt;
            return { ...item, messageLifecycle:payload.message.messageLifecycle??item.messageLifecycle,forwarded:payload.message.forwarded??item.forwarded,text:payload.message.messageLifecycle||item.messageLifecycle?"[Protected message]":keepPlaintext ? item.text : incomingText, isCommunityControl: Boolean(payload.message.communityControl) || (keepPlaintext && item.isCommunityControl), editedAt: payload.message.editedAt, deletedAt: payload.message.deletedAt, replyToMessageId: payload.message.replyToMessageId ?? item.replyToMessageId, replyToAuthor: payload.message.replyToAuthor ?? item.replyToAuthor, replyToContent: payload.message.replyToContent ?? item.replyToContent };
          }));
          if (payload.event === 'message.deleted') setAttachmentsByMessage((current) => { const next = { ...current }; delete next[payload.message.id]; return next; });
          // Attachment messages start as the plain "📎 name" row and are finalized by an
          // E2EE metadata edit (OCATT1 marker with the file key). That edit arrives as
          // message.updated, so refresh the attachment list and previews here.
          if (payload.event === 'message.updated' && payload.message.content.startsWith('📎 ') && !payload.message.deletedAt) void loadAttachmentsForMessage(payload.message.id);
          return;
        }
        if (payload.event !== 'message.created' || (belongsToCurrent && messageIdsRef.current.has(payload.message.id))) return;
        const clearedAt = prefsRef.current[payload.conversationId]?.clearedAt;
        if (clearedAt && Date.parse(payload.message.createdAt) <= Date.parse(clearedAt)) return;

        if (belongsToCurrent) messageIdsRef.current.add(payload.message.id);
        const currentPeer = peerRef.current;
        const focusedNow = document.visibilityState === 'visible' && document.hasFocus();
        const chatSurfaceActive = activeViewRef.current === 'chat' && (!isAndroidRuntime || androidScreenRef.current === 'chat');
        const callForCurrent = belongsToCurrent && !callMinimizedRef.current && activeCallConversationRef.current === payload.conversationId && callStatusRef.current !== 'idle';
        const callChatClosed = callForCurrent && !callChatOpenRef.current;
        const activeDialog = belongsToCurrent && focusedNow && chatSurfaceActive && (!callForCurrent || callChatOpenRef.current);
        const serverSuppressed = payload.notify === false;
        const shouldNotify = payload.message.senderId !== authUser.id
          && !serverSuppressed && !activeDialog && !callChatClosed
          && notificationPrefsRef.current.notifyMessages
          && notificationPrefsRef.current.presence !== 'busy';
        if (belongsToCurrent && payload.message.senderId !== authUser.id && callChatClosed) {
          setCallChatUnread((count) => Math.min(999, count + 1));
        }
        if (shouldNotify) {
          const senderName = belongsToCurrent ? (currentPeer?.displayName || currentPeer?.username || t('toast.newMessage')) : t('toast.newMessage');
          const preview = payload.message.messageLifecycle?"[Protected message]":validControl(payload.message.communityControl)?communityControlLabel(payload.message.communityControl.kind,getLocale()):payload.message.content.startsWith('📎 ') ? t('inbox.attachSent') : e2eeDisplayText(payload.message.content);
          setNotifications((current) => [{
            id: payload.message.id,
            kind: 'message' as const,
            conversationId: payload.conversationId || conversationIdRef.current || '',
            senderName,
            preview: preview.slice(0, 120),
            createdAt: payload.message.createdAt,
            read: false,
          }, ...current].slice(0, 30));
          announce(t('inbox.newMessage', { name: senderName }));
        }
        if (!belongsToCurrent) return;
        const arrivalMotionUntil = liveMessageMotion();
        setMessages((current) => [...current, {
          id: payload.message.id, arrivalMotionUntil,
          messageLifecycle:payload.message.messageLifecycle,forwarded:payload.message.forwarded,text:payload.message.messageLifecycle?"[Protected message]":payload.message.content, isCommunityControl: Boolean(payload.message.communityControl),
          time: formatMessageTime(payload.message.createdAt),
          mine: payload.message.senderId === authUser.id,
          createdAt: payload.message.createdAt, editedAt: payload.message.editedAt, deletedAt: payload.message.deletedAt, replyToMessageId: payload.message.replyToMessageId, replyToAuthor: payload.message.replyToAuthor, replyToContent: payload.message.replyToContent, reactions: payload.message.reactions ?? [], receipts: payload.message.receipts ?? [],
        }].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
        if (payload.message.senderId !== authUser.id) {
          if (!serverSuppressed && !activeDialog && !callChatClosed) playSound(focusedNow ? 'messageIncoming' : 'notification');
          void invoke('messages_mark_delivered_batch', { messageIds: [payload.message.id] }).then(() => {
            if (activeDialog && payload.conversationId === conversationIdRef.current) {
              return invoke('messages_mark_read_batch', { messageIds: [payload.message.id] }).then(() => { readReportedRef.current.add(payload.message.id); });
            }
            return undefined;
          }).catch(() => {});
        }
        if (payload.message.content.startsWith('📎 ')) void loadAttachmentsForMessage(payload.message.id);
      });

      unlistenMessageActions = await listen<MessageActionEvent>('message-action-event', (event) => {
        if (!active) return;
        const action = event.payload;
        if (action.event === 'message.reaction_added' && action.userId && action.emoji) {
          setMessages((current) => current.map((item) => item.id === action.messageId
            ? { ...item, reactions: [...item.reactions.filter((reaction) => !(reaction.userId === action.userId && reaction.emoji === action.emoji)), { userId: action.userId!, emoji: action.emoji!, createdAt: action.createdAt || new Date().toISOString() }] }
            : item));
        } else if (action.event === 'message.reaction_removed' && action.userId && action.emoji) {
          setMessages((current) => current.map((item) => item.id === action.messageId
            ? { ...item, reactions: item.reactions.filter((reaction) => !(reaction.userId === action.userId && reaction.emoji === action.emoji)) }
            : item));
        } else if (action.event === 'message.receipt_updated' && action.recipientId) {
          setMessages((current) => current.map((item) => item.id === action.messageId
            ? { ...item, receipts: [...item.receipts.filter((receipt) => receipt.recipientId !== action.recipientId), { recipientId: action.recipientId!, deliveredAt: action.deliveredAt, readAt: action.readAt }] }
            : item));
          if (action.recipientId === authUser.id && action.readAt && action.conversationId) {
            setNotifications((current) => current.filter((item) => item.conversationId !== action.conversationId));
            (window as unknown as { OpenCordPush?: { clearConversationNotifications?: (id: string) => void } }).OpenCordPush?.clearConversationNotifications?.(action.conversationId);
          }
        }
      });

      unlistenPresence = await listen<PresenceUpdatedEvent>('presence-updated', (event) => {
        if (!active) return;
        applyPresenceToLists(event.payload.userId,event.payload.status,event.payload.lastSeenAt??null);
      });

      unlistenFriends = await listen<{ kind: string; fromUserId: string }>('friends-changed', (event) => {
        if (!active) return;
        void loadFriendsRef.current();
        void loadConversationsRef.current();
        if (event.payload.kind === 'request' && event.payload.fromUserId !== authUser.id) {
          const id = 'friend-' + event.payload.fromUserId;
          setNotifications(current => [{kind: 'friend' as const, id, conversationId: '', senderName: t('notifications.friendItem'), preview: t('friends.incomingToast'), createdAt: new Date().toISOString(), read: false}, ...current.filter(item => item.id !== id)].slice(0, 30));
          announce(t('friends.incomingToast'));
        }
      });

      unlistenPreferences = await listen<{conversationId:string;recipientId:string;preferences:ConversationPreferences|null}>('conversation-preferences', ({payload}) => {
        if (!active || payload.recipientId !== authUser.id || !payload.conversationId) return;
        // The socket only signals a change. Fetch authenticated preferences
        // before any destructive local filtering; never use an event cutoff.
        const id = payload.conversationId;
        const revision = prefsRevisionRef.current[id] ?? 0;
        void invoke<ConversationPreferences|null>('conversation_preferences_get', {conversationId:id}).then(prefs => {
          if (!active || !prefs || revision !== (prefsRevisionRef.current[id] ?? 0)) return;
          setPrefsFor(id, prefs);
          if (conversationIdRef.current === id) { void refreshHistory(); if (prefs.hiddenAt && !messagesRef.current.some(message => Date.parse(message.createdAt) > Date.parse(prefs.hiddenAt!))) { setAndroidScreen('list'); setCallChatOpen(false); setCallMinimized(true); } }
          void loadConversationsRef.current();
        }).catch(() => undefined);
      });
      unlistenStatus = await listen<string>('ws-status', (event) => {
        if (!active) return;
        const connected = event.payload === 'connected';
        setWsConnected(connected);
        if (connected) { void refreshHistory(); void refreshPresence(); void loadConversationsRef.current(); reconcileActionsRef.current(); }
      });

      if (active) {
        try {
          await invoke('ws_start');
        } catch (error) {
          setMessagesError(String(error));
        }
      }
    };

    void setup();

    return () => {
      active = false;
      unlistenMessage?.();
      unlistenStatus?.();
      unlistenPresence?.();
      unlistenMessageActions?.();
      unlistenFriends?.();
      unlistenPreferences?.();
      void invoke('ws_stop').catch(() => {});
    };
  }, [authUser?.id]);

  const settleJumpScroll=(element:HTMLDivElement,interrupted=false)=>{
    const pending=jumpScrollRef.current;if(!pending||pending.element!==element)return;
    window.clearTimeout(pending.quietTimer);cancelAnimationFrame(pending.frame);jumpScrollRef.current=null;
    if(interrupted)element.scrollTo({top:element.scrollTop,behavior:'auto'});
    const distance=element.scrollHeight-element.scrollTop-element.clientHeight;
    nearBottomRef.current=distance<48;setShowJumpToBottom(distance>=48&&!messagesLoading);
  };
  const armJumpQuiet=(element:HTMLDivElement)=>{
    const pending=jumpScrollRef.current;if(!pending||pending.element!==element)return;
    window.clearTimeout(pending.quietTimer);pending.quietTimer=window.setTimeout(()=>settleJumpScroll(element),240);
  };
  const scrollChatToBottom = (behavior: ScrollBehavior = 'auto') => {
    const element = scrollRef.current;if(!element)return;
    element.scrollTo({top:element.scrollHeight,behavior});nearBottomRef.current=true;setShowJumpToBottom(false);
  };
  const jumpToLatest=(event:MouseEvent<HTMLButtonElement>)=>{
    const element=scrollRef.current;if(!element||!showJumpToBottom)return;
    if(jumpScrollRef.current){window.clearTimeout(jumpScrollRef.current.quietTimer);cancelAnimationFrame(jumpScrollRef.current.frame);}
    // Dismiss at the actual click, before a long history render or smooth-scroll
    // layout can delay React's state commit. State and CSS remain authoritative.
    const button=event.currentTarget;button.dataset.visible='false';button.disabled=true;button.tabIndex=-1;button.setAttribute('aria-hidden','true');
    const pending={element,quietTimer:0,frame:0};jumpScrollRef.current=pending;setShowJumpToBottom(false);nearBottomRef.current=true;
    pending.frame=requestAnimationFrame(()=>{if(jumpScrollRef.current!==pending)return;scrollChatToBottom(matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth');armJumpQuiet(element);});
  };
  const onTimelineScroll=(element:HTMLDivElement)=>{
    const distance=element.scrollHeight-element.scrollTop-element.clientHeight;
    if(jumpScrollRef.current?.element===element){
      if(distance<48)settleJumpScroll(element);else{nearBottomRef.current=true;setShowJumpToBottom(false);armJumpQuiet(element);}return;
    }
    nearBottomRef.current=distance<48;setShowJumpToBottom(distance>=48&&!messagesLoading);
  };
  useEffect(()=>{window.clearTimeout(jumpScrollRef.current?.quietTimer);cancelAnimationFrame(jumpScrollRef.current?.frame??0);jumpScrollRef.current=null;setShowJumpToBottom(false);return()=>{window.clearTimeout(jumpScrollRef.current?.quietTimer);cancelAnimationFrame(jumpScrollRef.current?.frame??0);jumpScrollRef.current=null;};},[conversationId,activeView,androidScreen,callChatVisible]);
  // Initial history arrives asynchronously after the peer/conversation is
  // selected. Scroll after React has committed the messages and the WebView
  // has measured their bubbles, otherwise Android can remain at scrollTop=0.
  // Follow new messages only while the user is already at the bottom.
  useEffect(() => {
    if (messagesLoading || !messages.length || callChatOpen || (isAndroidRuntime && androidScreen !== 'chat')) return;
    const contextKey = String(conversationId) + '|' + (peer?.id ?? '');
    const contextChanged = scrollContextRef.current !== contextKey;

    scrollContextRef.current = contextKey;
    scrollCountRef.current = messages.length;
    if (!contextChanged && !nearBottomRef.current) return;
    let firstFrame = 0;
    let secondFrame = 0;
    firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        scrollChatToBottom('auto');
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
    };
  }, [messagesLoading, conversationId, peer?.id, messages.length, callChatOpen, androidScreen]);

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const onViewportResize = () => {
      if (nearBottomRef.current) window.requestAnimationFrame(() => scrollChatToBottom('auto'));
    };
    viewport.addEventListener('resize', onViewportResize);
    return () => viewport.removeEventListener('resize', onViewportResize);
  }, []);

  useEffect(() => {
    revalidateAuthSession(messagesError);
  }, [messagesError]);

  // A message is "read" only while the window is visible and focused. Pending
  // incoming messages are acknowledged when the user returns to the window.
  useEffect(() => {
    if (!authUser) return;
    const flushRead = () => {
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
      const unreadIds = messages.filter((message) => !message.mine && !message.deletedAt && !readReportedRef.current.has(message.id)).map((message) => message.id);
      if (!unreadIds.length) return;
      unreadIds.forEach((id) => readReportedRef.current.add(id));
      void invoke('messages_mark_read_batch', { messageIds: unreadIds }).catch(() => { unreadIds.forEach((id) => readReportedRef.current.delete(id)); });
    };
    window.addEventListener('focus', flushRead);
    document.addEventListener('visibilitychange', flushRead);
    return () => {
      window.removeEventListener('focus', flushRead);
      document.removeEventListener('visibilitychange', flushRead);
    };
  }, [messages, authUser?.id]);

  const submitLogin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (authBusyRef.current || Date.now() < authRetryAt) return;
    if (authMode === 'register' && (!/^[a-z][a-z0-9._-]{2,31}$/.test(username) || !/^[\x20-\x7e]{12,128}$/.test(password))) { setAuthError(t('auth.registerRequirements')); return; }
    if (authMode === 'register' && !displayNameDraft.trim()) { setAuthError(t('auth.displayNameRequired')); return; }
    if (authMode === 'recover' && (!recoveryCode.trim() || password.length < 12)) { setAuthError(t('auth.recoverRequirements')); return; }
    authBusyRef.current=true;const operation=++authOperationRef.current;
    setAuthBusy(true);
    // The form submit has now been accepted. It is safe to dismiss the IME;
    // moving the button before the synthesized click was the first-tap bug.
    const focused=document.activeElement;
    if(focused instanceof HTMLInputElement&&event.currentTarget.contains(focused))dismissFocusedAndroidComposer(focused);
    setAuthError('');
    try {
      if (authMode === 'recover') {
        await invoke('auth_recover', { username, code: recoveryCode, newPassword: password });
        if(authOperationRef.current!==operation)return;
        setAuthMode('login'); setRecoveryCode(''); setPassword(''); setAuthError(t('auth.recoverDone'));
        return;
      }
      const user = authMode === 'register'
        ? await invoke<AuthUser>('auth_register', { username, password, displayName: displayNameDraft.trim() })
        : await invoke<AuthUser>('auth_login', { username, password });
      if(authOperationRef.current!==operation)return;
      setAuthUser(user); setPresence(user.status === 'dnd' ? 'busy' : user.status === 'offline' ? 'offline' : 'online'); if (isAndroidRuntime) void registerAndroidPush(user.id).catch((error) => console.warn('Push registration failed:', error));
      setPassword(''); setDisplayNameDraft(''); setDeviceRecoveryNotice('');setRecoveryLoginLocked(false);setRecoveryCancelConfirm(false);
    } catch (error) { if(authOperationRef.current!==operation)return; const retry = /^OPENCORD_RETRY_AFTER:(\d+)$/.exec(String(error)); if (retry) { const seconds = Number(retry[1]); setAuthRetryAt(Date.now() + seconds * 1000); setAuthRetrySeconds(seconds); setAuthError(''); } else setAuthError(String(error)); } finally { if(authOperationRef.current===operation){authBusyRef.current=false;setAuthBusy(false);} }
  };
  const cancelPreparedRecovery=async()=>{
    if(!recoveryLoginLocked||!recoveryCancelConfirm||authBusyRef.current)return;
    authBusyRef.current=true;const operation=++authOperationRef.current;setAuthBusy(true);setAuthError('');
    try{
      const restored=await invoke<boolean>('device_recovery_cancel',{confirm:true});
      if(authOperationRef.current!==operation)return;
      if(restored!==true)throw new Error(t('deviceRecovery.cancelFailed'));
      setRecoveryLoginLocked(false);setRecoveryCancelConfirm(false);setDeviceRecoveryNotice(t('deviceRecovery.cancelDone'));setPassword('');
    }catch(error){if(authOperationRef.current===operation)setAuthError(String(error));}
    finally{if(authOperationRef.current===operation){authBusyRef.current=false;setAuthBusy(false);}}
  };
  const signOut = async () => {
    if(authBusyRef.current)return;authBusyRef.current=true;const operation=++authOperationRef.current;
    setAuthBusy(true);
    setAuthError('');
    try {
      if (voiceCall.call.status !== 'idle') await voiceCall.end();
      if (isAndroidRuntime) { try { await unregisterAndroidPush(); } catch (error) { console.warn('Push unregister failed:', error); } }
      await invoke('auth_logout');
      if(authOperationRef.current!==operation)return;
      setAuthUser(null);
      setPassword('');
      setClipboardImage(null);
      setEmojiPickerOpen(false);
    } catch (error) {
      setAuthError(String(error));
    } finally {
      if(authOperationRef.current===operation){authBusyRef.current=false;setAuthBusy(false);}
    }
  };

  const scheduleScope = `${authUser?.id??''}:${authSessionEpochRef.current}`;
  const [scheduleEditor,setScheduleEditor]=useState<{target:ScheduledTarget;label:string;initialText:string;editing?:ScheduledMessage;scope:string;onSaved?:()=>void}|null>(null);
  const [communityScheduleEndpoint,setCommunityScheduleEndpoint]=useState<CommunityScheduleEndpoint|null>(null);
  useEffect(()=>{setScheduleEditor(null);setCommunityScheduleEndpoint(null);},[scheduleScope]);
  const scheduled=useScheduledMessages({accountId:authUser?.id??null,scopeKey:scheduleScope,directOnline:wsConnected,
    communityRoomId:communityScheduleEndpoint?.roomId??null,
    dispatchDirect:async row=>{
      if(row.target.kind!=='direct'||!row.occurrence||!authUser||!wsConnectedRef.current)throw Error('Schedule unavailable');
      const owner=authUser.id,epoch=authSessionEpochRef.current,targetId=row.target.conversationId;
      if(!sessionIsCurrent(epoch,owner))throw Error('Account changed');
      const sent=await invoke<ApiMessage>('messages_send',{conversationId:targetId,content:row.text,replyToMessageId:null,clientId:row.occurrence.clientId,ownerId:owner});
      if(!sessionIsCurrent(epoch,owner))throw Error('Account changed');
      if(conversationIdRef.current===targetId){
        const alreadyArrived=messageIdsRef.current.has(sent.id);messageIdsRef.current.add(sent.id);
        const arrivalMotionUntil=alreadyArrived?undefined:liveMessageMotion();
        setMessages(items=>items.some(item=>item.id===sent.id)?items:[...items,{id:sent.id,forwarded:sent.forwarded,messageLifecycle:sent.messageLifecycle,text:sent.messageLifecycle?"[Protected message]":sent.content,isCommunityControl:Boolean(sent.communityControl),time:formatMessageTime(sent.createdAt),mine:true,createdAt:sent.createdAt,editedAt:sent.editedAt,deletedAt:sent.deletedAt,replyToMessageId:sent.replyToMessageId,replyToAuthor:sent.replyToAuthor,replyToContent:sent.replyToContent,reactions:sent.reactions??[],receipts:sent.receipts??[],arrivalMotionUntil}].sort((a,b)=>a.createdAt.localeCompare(b.createdAt)));
      }
      void loadConversationsRef.current();
    },dispatchCommunity:async row=>{
      if(row.target.kind!=='community'||!row.occurrence||!communityScheduleEndpoint||row.target.roomId!==communityScheduleEndpoint.roomId)throw Error('Community unavailable');
      await communityScheduleEndpoint.send(row.text,row.occurrence.clientId,row.occurrence.dueAt);
    }});
  const messageMutations=useRef(new MessageMutationGate()).current;
  const mutationSurface=JSON.stringify([activeView,isAndroidRuntime?androidScreen:'desktop',callChatVisible]);
  const mutationSurfaceRef=useRef({value:mutationSurface,generation:0});
  if(mutationSurfaceRef.current.value!==mutationSurface)mutationSurfaceRef.current={value:mutationSurface,generation:mutationSurfaceRef.current.generation+1};

  if (authLoading) return <main className="auth-screen" onContextMenu={(event) => event.preventDefault()}><WindowChrome hidden={isAndroidRuntime} /><div className="auth-card"><div className="auth-brand"><img className="oc-logo-img" src="/opencord-icon.png" alt="OpenCord" /></div><span className="auth-eyebrow">{t('auth.eyebrowLoading')}</span><h1>OpenCord<span>.</span></h1><p>{t('auth.checking')}</p><div className="auth-loader" /></div></main>;
  if (!authUser) return <main className="auth-screen" onContextMenu={(event) => event.preventDefault()}><WindowChrome hidden={isAndroidRuntime} /><form className="auth-card" aria-busy={authBusy} onSubmit={submitLogin}>
    <div className="auth-brand"><img className="oc-logo-img" src="/opencord-icon.png" alt="OpenCord" /></div><span className="auth-eyebrow">{t('auth.eyebrow')}</span>
    <h1>{t(('auth.heading.' + authMode + '.lead') as MessageKey)} <em>{t(('auth.heading.' + authMode + '.em') as MessageKey)}</em></h1><p>{t(authMode === 'recover' ? 'auth.recoverSubtitle' : authMode === 'register' ? 'auth.registerSubtitle' : 'auth.subtitle')}</p>
    {authMode === 'register' && <label className="auth-field"><span>{t('auth.label.displayName')}</span><input value={displayNameDraft} onChange={(event) => setDisplayNameDraft(event.target.value)} placeholder={t('auth.displayNamePlaceholder')} required maxLength={64} /></label>}<label className="auth-field"><span>{t('auth.label.username')}</span><input autoComplete="username" autoCapitalize="none" spellCheck={false} readOnly={recoveryLoginLocked} value={username} onChange={(event) => setUsername(event.target.value)} placeholder={t('auth.usernamePlaceholder')} required maxLength={authMode === 'register' ? 32 : 64} /></label>
    {authMode === 'recover' && <label className="auth-field"><span>{t('auth.label.recoveryCode')}</span><input value={recoveryCode} onChange={(event) => setRecoveryCode(event.target.value)} placeholder={t('auth.recoveryCodePlaceholder')} required maxLength={32} /></label>}<label className="auth-field"><span>{t('auth.label.password')}</span><input type="password" autoComplete={authMode === 'login' ? 'current-password' : 'new-password'} value={password} onChange={(event) => setPassword(event.target.value)} placeholder={t(authMode === 'login' ? 'auth.passwordPlaceholder' : 'auth.passwordNewPlaceholder')} required /></label>
    {authMode === 'register' && <aside className="auth-requirements" role="note">{t('auth.registerRequirements')}</aside>}
    {authRetrySeconds > 0 && <div className="auth-error" role="status">{t('auth.retryAfter', { seconds: authRetrySeconds })}</div>}
    {deviceRecoveryNotice&&<div className="auth-recovery-notice" role="status">{deviceRecoveryNotice}</div>}
    {recoveryLoginLocked&&<div className="auth-recovery-actions">{recoveryCancelConfirm?<><p role="note">{t('deviceRecovery.cancelWarning')}</p><button type="button" className="oc-btn oc-btn--danger" disabled={authBusy} onClick={()=>void cancelPreparedRecovery()}>{t('deviceRecovery.cancelConfirm')}</button><button type="button" className="oc-btn" disabled={authBusy} onClick={()=>setRecoveryCancelConfirm(false)}>{t('common.cancel')}</button></>:<button type="button" className="auth-switch" disabled={authBusy} onClick={()=>setRecoveryCancelConfirm(true)}>{t('deviceRecovery.cancelAction')}</button>}</div>}
    {authError && <div className="auth-error" role="alert">{localizeError(authError)}</div>}
    <button className="auth-submit" type="submit" onPointerDown={event=>{const input=document.activeElement;if(input instanceof HTMLInputElement&&event.currentTarget.form?.contains(input))preserveAndroidComposerFocus(event,input);}} onMouseDown={event=>{const input=document.activeElement;if(input instanceof HTMLInputElement&&event.currentTarget.form?.contains(input))preserveAndroidComposerFocus(event,input);}} disabled={authBusy || authRetrySeconds > 0 || !username.trim() || !password}>{authBusy ? t(authMode === 'recover' ? 'auth.recovering' : authMode === 'register' ? 'auth.registering' : 'auth.signingIn') : t(authMode === 'recover' ? 'auth.recover' : authMode === 'register' ? 'auth.register' : 'auth.signIn')} <LockKeyhole size={15} /></button>
    {authMode === 'login' && <button type="button" className="auth-switch" disabled={authBusy||recoveryLoginLocked} onClick={() => { setAuthMode('recover'); setAuthError(''); }}>{t('auth.forgotPassword')}</button>}<button type="button" className="auth-switch" disabled={authBusy||recoveryLoginLocked} onClick={() => { setAuthMode(authMode === 'login' ? 'register' : 'login'); setAuthError(''); }}>{t(authMode === 'login' ? 'auth.haveNoAccount' : 'auth.haveAccount')}</button><LanguageSwitch /><div className="auth-foot"><ShieldCheck size={13} /> {t(isAndroidRuntime ? 'auth.footerAndroid' : 'auth.footer')}</div>
  </form></main>;

  const announce = (text: string) => { const localized = localizeCallError(text); setNotice(localized); window.setTimeout(() => setNotice(''), 2200); revalidateAuthSession(text); };
  const changePresence = async (value: string) => {
    const serverStatus = value === 'busy' ? 'dnd' : value === 'offline' ? 'offline' : 'online';
    try { await invoke('presence_set', { status: serverStatus });
      setPresence(value); localStorage.setItem('opencord-presence', value);
      if (authUser) setAuthUser({ ...authUser, status: serverStatus });
      announce(t('toast.statusSynced', { status: t(value === 'online' ? 'presence.online' : value === 'busy' ? 'presence.busy' : 'presence.invisible') }));
    } catch (error) { announce(t('toast.statusFailed', { error: String(error) })); }
  };
  const updateNotification = (key: 'messages' | 'calls' | 'sounds', value: boolean) => {
    if (key === 'messages') { setNotifyMessages(value); localStorage.setItem('opencord-notify-messages', String(value)); }
    if (key === 'calls') { setNotifyCalls(value); localStorage.setItem('opencord-notify-calls', String(value)); }
    if (key === 'sounds') { setNotifySounds(value); localStorage.setItem('opencord-notify-sounds', String(value)); }
  };
  const flushOutbox = async () => { const epoch=authSessionEpochRef.current, owner=authUser?.id;
    if (!authUser || !wsConnectedRef.current || outboxBusyRef.current || outboxRef.current.length === 0) return;
    outboxBusyRef.current = true;
    try {
      for (const entry of [...outboxRef.current]) {
        try {
          const sent = await invoke<ApiMessage>('messages_send', { conversationId: entry.conversationId, content: entry.content, replyToMessageId: entry.replyToMessageId ?? null, clientId: entry.clientId });
          if (!sessionIsCurrent(epoch,owner)) return;
          if (conversationIdRef.current === entry.conversationId) {
          messageIdsRef.current.delete(entry.clientId);
          messageIdsRef.current.add(sent.id);
          setMessages((current) => {
            const withoutPending = current.filter((item) => item.id !== entry.clientId);
            if (withoutPending.some((item) => item.id === sent.id)) return withoutPending;
            return [...withoutPending, { id: sent.id, messageLifecycle:sent.messageLifecycle,forwarded:sent.forwarded,text:sent.messageLifecycle?"[Protected message]":sent.content, isCommunityControl: Boolean(sent.communityControl), time: formatMessageTime(sent.createdAt), mine: true, createdAt: sent.createdAt, editedAt: sent.editedAt, deletedAt: sent.deletedAt, replyToMessageId: sent.replyToMessageId, replyToAuthor: sent.replyToAuthor ?? entry.replyToAuthor ?? null, replyToContent: sent.replyToContent ?? entry.replyToContent ?? null, reactions: sent.reactions ?? [], receipts: sent.receipts ?? [] }].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
          });
          } else void loadConversationsRef.current();
          const remaining = outboxRef.current.filter((item) => item.clientId !== entry.clientId);
          outboxRef.current = remaining;
          setOutbox(remaining);
        } catch (error) {
          if (!isOfflineError(error) && conversationIdRef.current === entry.conversationId) setMessagesError(String(error));
          break;
        }
      }
    } finally { outboxBusyRef.current = false; }
  };
  flushOutboxRef.current = () => { void flushOutbox(); };
  const reconcileMessageActions = async () => {
    // Message actions (reactions/receipts) arrive embedded in messages_direct / messages_history.
  };
  reconcileActionsRef.current = () => { void reconcileMessageActions(); };
  const notifyRemoteThrottled = (key: 'remote.dropFeedback' | 'call.err.shareEnded' | 'call.err.remoteExpired' | 'call.err.remoteSignature' | 'call.err.signalRateLimited') => {
    const now = Date.now();
    if (now - remoteNoticeAtRef.current < 4000) return;
    remoteNoticeAtRef.current = now;
    announce(t(key));
  };
  const logRemoteEvent = (event: string, permissions?: RemotePermissions | null) => {
    void invoke('remote_control_log', { event, peerId: voiceCall.call.peerId || peer?.id || '', permissions: permissions ? REMOTE_PERMISSIONS.filter((key) => permissions[key]) : [] }).catch(() => {});
  };
  // Transport result for one remote-control signal. Remote input is sent as a
  // stream of separate signed HTTP requests, so the server's rate limiter can
  // temporarily answer 429 while a pointer is moving. That is a transient
  // condition: the session must survive it and retry the same sequence number,
  // otherwise remote control "drops out" after a few seconds of heavy use.
  type RemoteSignalResult = { ok: boolean; rateLimited: boolean; message: string };
  const sendRemoteSignalDetailed = async (signalType: string, remotePayload: Record<string, unknown>): Promise<RemoteSignalResult> => {
    const callConversationId = voiceCall.call.conversationId || conversationId;
    const callPeerId = voiceCall.call.peerId || peer?.id;
    if (!voiceCall.call.callId || !callPeerId || !callConversationId || !authUser) return { ok: false, rateLimited: false, message: 'call.err.remoteNotActive' };
    try {
      if (signalType.startsWith('remote_')) {
        const body = JSON.stringify({...remoteSessionGate.current.payload(voiceCall.call.callId),...remotePayload});
        const canonical = `opencord-remote-v1|${voiceCall.call.callId}|${callConversationId}|${authUser.id}|${signalType}|${body}`;
        const signature = await invoke<string>('remote_sign_signal', { payload: canonical });
        await invoke('call_signal', { callId: voiceCall.call.callId, conversationId: callConversationId, targetUserId: callPeerId, signalType, payload: { body, signature } });
      } else {
        await invoke('call_signal', { callId: voiceCall.call.callId, conversationId: callConversationId, targetUserId: callPeerId, signalType, payload: remotePayload });
      }
      return { ok: true, rateLimited: false, message: '' };
    } catch (error) {
      const text = String(error);
      const rateLimited = text.includes('Слишком много') || text.includes('Too many requests') || text.includes('HTTP 429');
      return { ok: false, rateLimited, message: text };
    }
  };
  const sendRemoteSignal = async (signalType: string, remotePayload: Record<string, unknown>): Promise<boolean> => {
    const result = await sendRemoteSignalDetailed(signalType, remotePayload);
    if (!result.ok) {
      if (result.rateLimited) notifyRemoteThrottled('call.err.signalRateLimited');
      else if (result.message !== 'call.err.remoteNotActive') announce(localizeCallError(result.message));
    }
    return result.ok;
  };
  sendRemoteSignalRef.current = sendRemoteSignal;
  const remoteScreenActive = remoteScreenSharing && voiceCall.remoteHasVideo;
  const requestRemoteControl = async () => {
    if (voiceCall.call.status !== 'connected' || remotePhase !== 'idle' || !voiceCall.call.callId || !remoteScreenActive) return;
    const permissions: RemotePermissions = { view: true, mouse: true, keyboard: true, files: !isAndroidRuntime };
    const callId=voiceCall.call.callId; if(!remoteSessionGate.current.begin(callId)){announce(t('call.err.remoteUnavailable'));return;}
    try {
      remoteInputEpochRef.current += 1; remoteInputQueueRef.current = []; remoteSeqRef.current = 0;
      const epoch=remoteInputEpochRef.current;remoteNativeGeneration.current=epoch;remotePhaseRef.current = 'requesting'; setRemotePhase('requesting');
      await invoke('remote_input_begin', { id: callId, requesterId: authUser.id, permissions,generation:epoch });
      if(epoch!==remoteInputEpochRef.current||!remoteSessionGate.current.has(callId)){await invoke('remote_input_stop',{callId,generation:epoch}).catch(()=>undefined);return;}
      if (!await sendRemoteSignal('remote_request', { permissions })) { await invoke('remote_input_stop', { callId,generation:epoch }).catch(() => undefined); if(epoch===remoteInputEpochRef.current){remoteSessionGate.current.clear(callId);remotePhaseRef.current='idle';setRemotePhase('idle');}return; }
      logRemoteEvent('request', permissions);
    } catch (error) {remoteSessionGate.current.clear(callId);remotePhaseRef.current='idle';setRemotePhase('idle');announce(localizeError(String(error))); }
  };
  const grantRemoteControl = async () => {
    if (isAndroidRuntime) return;
    if (!voiceCall.screenSharing || !remoteIncoming || !REMOTE_PERMISSIONS.some((key) => remoteSelection[key])) return;
    try {
      await invoke('remote_input_grant', { callId: voiceCall.call.callId, permissions: remoteSelection,generation:remoteNativeGeneration.current });
      await sendRemoteSignal('remote_consent', { accepted: true, permissions: remoteSelection });
      setRemotePhase('active-owner'); setRemoteGranted(remoteSelection); setRemoteIncoming(null);
      announce(t('call.remoteActiveHint'));
      logRemoteEvent('consent_granted', remoteSelection);
    } catch (error) { announce(localizeError(String(error))); }
  };
  const denyRemoteControl = async () => {
    if (!remoteIncoming) return;
    try { await invoke('remote_input_deny', { callId: voiceCall.call.callId,generation:remoteNativeGeneration.current }); } catch { /* session may already be gone */ }
    await sendRemoteSignal('remote_consent', { accepted: false, permissions: { view: false, mouse: false, keyboard: false, files: false } });
    remoteInputEpochRef.current += 1; remoteInputQueueRef.current = []; remoteSeqRef.current = 0;
    setRemoteIncoming(null);
    logRemoteEvent('consent_denied', null);
  };
  const stopRemoteControl = async () => {
    const callId=voiceCall.call.callId;const generation=remoteNativeGeneration.current;remoteNativeGeneration.current=undefined;const session=remoteSessionGate.current.payload(callId);const wasActive = remotePhaseRef.current !== 'idle' || Boolean(remoteIncoming)||remoteSessionGate.current.has(callId);remoteSessionGate.current.clear(callId);
    remoteInputEpochRef.current += 1; remoteInputQueueRef.current = []; remoteSeqRef.current = 0;
    remotePhaseRef.current = 'idle'; setRemotePhase('idle'); setRemoteGranted(null); setRemoteIncoming(null);
    try { await invoke('remote_input_stop', { callId,generation }); } catch { /* no active Tauri session */ }
    if (wasActive) { await sendRemoteSignal('remote_stop', session); logRemoteEvent('stop', remoteGranted); }
  };
  remoteStopRef.current = stopRemoteControl;
  const drainRemoteInputQueue = async (epoch: number): Promise<void> => {
    if (remoteInputBusyRef.current) return;
    remoteInputBusyRef.current = true;
    // Pacing: the server allows 1200 remote_input signals per 10 seconds per
    // sender. Sending pointer moves as fast as the browser produces them
    // (hundreds per second) used to trip the limiter and kill the session.
    // ~80 events/s stays well below the limit and still feels smooth.
    const MIN_SEND_INTERVAL_MS = 16;
    let consecutiveFailures = 0;
    let nextSendAt = 0;
    const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
    try {
      while (remoteInputEpochRef.current === epoch && remotePhaseRef.current === 'active-controller') {
        const queue = remoteInputQueueRef.current;
        if (queue.length === 0) break;
        // While waiting for the limiter window to slide, stale pointer moves
        // collapse into the newest one; clicks and keys keep their order.
        while (queue.length > 1 && queue[0].kind === 'mouseMove' && queue[1].kind === 'mouseMove') queue.shift();
        const wait = nextSendAt - Date.now();
        if (wait > 0) { await sleep(wait); continue; }
        const action = queue[0];
        const seq = remoteSeqRef.current;
        // Peek before consuming: the sequence number is only advanced after the
        // signal actually reached the server, so a retry never leaves a gap.
        const result = await sendRemoteSignalDetailed('remote_input', { seq, action });
        if (remoteInputEpochRef.current !== epoch || remotePhaseRef.current !== 'active-controller') break;
        if (!result.ok) {
          consecutiveFailures += 1;
          if (result.rateLimited) {
            // Transient: the server window is full. Back off and retry the same
            // event with the same seq instead of dropping the remote session.
            nextSendAt = Date.now() + Math.min(2000, 250 * 2 ** Math.min(3, consecutiveFailures - 1));
            continue;
          }
          if (consecutiveFailures >= 6) {
            // The transport is definitively gone: close the session on both
            // sides and tell the user why.
            void sendRemoteSignalDetailed('remote_stop', remoteSessionGate.current.payload(voiceCall.call.callId));
            remoteSessionGate.current.clear(voiceCall.call.callId);remotePhaseRef.current='idle';
            remoteInputEpochRef.current += 1;
            remoteInputQueueRef.current = [];
            remoteSeqRef.current = 0;
            setRemotePhase('idle');
            setRemoteGranted(null);
            setRemoteIncoming(null);
            announce(localizeCallError(result.message || 'call.err.remoteUnavailable'));
            break;
          }
          nextSendAt = Date.now() + Math.min(2000, 250 * consecutiveFailures);
          continue;
        }
        consecutiveFailures = 0;
        queue.shift();
        remoteSeqRef.current = seq + 1;
        nextSendAt = Date.now() + MIN_SEND_INTERVAL_MS;
      }
    } finally {
      remoteInputBusyRef.current = false;
      if (remoteInputQueueRef.current.length > 0 && remotePhaseRef.current === 'active-controller') {
        void drainRemoteInputQueue(remoteInputEpochRef.current);
      }
    }
  };
  const sendRemoteInput = (action: Record<string, unknown>) => {
    if (remotePhaseRef.current !== 'active-controller' || !voiceCall.call.callId||!remoteSessionGate.current.has(voiceCall.call.callId)) return;
    if (action.kind === 'unicodeKey') {
      if (!remoteGranted?.keyboard || !remoteGranted.unicodeKeyboard || typeof action.text !== 'string' || !/^[A-Za-zА-Яа-яЁё]$/.test(action.text)) return;
    } else if (!(action.kind === 'key' ? remoteGranted?.keyboard : remoteGranted?.mouse)) return;
    const queue = remoteInputQueueRef.current;
    const last = queue.length - 1;
    // queue[0] may already be in flight (its seq was pinned), so only newer
    // pending moves are coalesced — never the event that is being sent.
    const oldestPending = remoteInputBusyRef.current ? 1 : 0;
    if (action.kind === 'mouseMove' && last >= oldestPending && queue[last].kind === 'mouseMove') queue[last] = action;
    else queue.push(action);
    void drainRemoteInputQueue(remoteInputEpochRef.current);
  };
  const openAudit = async () => {
    setAuditOpen(true); setAuditLoading(true); setAuditError('');
    try { setAuditEntries(await invoke<RemoteAuditEntry[]>('remote_audit_list')); }
    catch (error) { setAuditError(localizeError(String(error))); }
    finally { setAuditLoading(false); }
  };
  const generateRecoveryCodes = async () => {
    setRecoveryBusy(true); setRecoveryError('');
    try { setRecoveryCodes(await invoke<string[]>('recovery_codes_generate')); }
    catch (error) { setRecoveryError(localizeError(String(error))); }
    finally { setRecoveryBusy(false); }
  };
  const changePassword = async () => {
    if (passwordNew.length < 8) { setPasswordError(t('password.tooShort')); return; }
    setPasswordSaving(true); setPasswordError(''); setPasswordDone(false);
    try { await invoke('password_change', { currentPassword: passwordCurrent, newPassword: passwordNew }); setPasswordCurrent(''); setPasswordNew(''); setPasswordDone(true); }
    catch (error) { setPasswordError(localizeError(String(error))); }
    finally { setPasswordSaving(false); }
  };
  const uploadBanner = async () => {
    setBannerUploading(true); setProfileError('');
    try {
      let uploaded: boolean;
      if (isAndroidRuntime) {
        const selected = await pickAndroidImage(4 * 1024 * 1024);
        if (!selected) return;
        uploaded = await invoke<boolean>('profile_banner_upload_bytes', selected);
      } else {
        uploaded = await invoke<boolean>('profile_banner_upload');
      }
      if (uploaded && authUser) { const url = await invoke<string | null>('profile_banner_get', { userId: authUser.id }); setOwnBannerUrl(url); }
    }
    catch (error) { setProfileError(localizeError(String(error))); }
    finally { setBannerUploading(false); }
  };
  const uploadAvatar = async () => {
    setAvatarUploading(true); setProfileError('');
    try {
      let uploaded: boolean;
      if (isAndroidRuntime) {
        const selected = await pickAndroidImage(2 * 1024 * 1024);
        if (!selected) return;
        uploaded = await invoke<boolean>('profile_avatar_upload_bytes', selected);
      } else {
        uploaded = await invoke<boolean>('profile_avatar_upload');
      }
      if (uploaded && authUser) { const url = await invoke<string | null>('profile_avatar_get', { userId: authUser.id }); setOwnAvatarUrl(url); }
    }
    catch (error) { setProfileError(localizeError(String(error))); }
    finally { setAvatarUploading(false); }
  };
  const saveProfile = async () => {
    if (!authUser) return; const epoch=authSessionEpochRef.current, owner=authUser.id;
    const name = profileDraft.trim();
    const bio = profileBioDraft.trim();
    const privacyChanged = showBioDraft !== (authUser.showBio ?? true) || showAvatarDraft !== (authUser.showAvatar ?? true) || showBannerDraft !== (authUser.showBanner ?? true) || showLastSeenDraft !== (authUser.showLastSeen ?? true);
    if (!name || (name === authUser.displayName && bio === (authUser.bio ?? '') && !privacyChanged)) return;
    setProfileSaving(true); setProfileError('');
    try { const updated = await invoke<NonNullable<typeof authUser>>('profile_update', { displayName: name, bio, showBio: showBioDraft, showAvatar: showAvatarDraft, showBanner: showBannerDraft, showLastSeen: showLastSeenDraft }); if(!sessionIsCurrent(epoch,owner))return; setAuthUser(updated); setProfileDraft(updated.displayName); setProfileBioDraft(updated.bio ?? ''); setShowBioDraft(updated.showBio ?? true); setShowAvatarDraft(updated.showAvatar ?? true); setShowBannerDraft(updated.showBanner ?? true); setShowLastSeenDraft(updated.showLastSeen ?? true); }
    catch (error) { if(sessionIsCurrent(epoch,owner))setProfileError(localizeError(String(error))); }
    finally { if(sessionIsCurrent(epoch,owner))setProfileSaving(false); }
  };
  const loadFriends = async () => {
    const epoch=authSessionEpochRef.current, owner=authUser?.id;
    if (!sessionIsCurrent(epoch,owner)) return;
    setFriendsError('');
    try { const overview=await invoke<FriendsOverview>('friends_overview'); if(sessionIsCurrent(epoch,owner)) { const merge=(user:FriendUser)=>withPresence(user,presenceSnapshotRef.current[user.id]); setFriendsOverview({ ...overview,friends:overview.friends.map(merge),incoming:overview.incoming.map(merge),outgoing:overview.outgoing.map(merge),blocked:overview.blocked.map(merge) }); } }
    catch (error) { if(sessionIsCurrent(epoch,owner))setFriendsError(localizeError(String(error))); }
  };
  loadFriendsRef.current = loadFriends;
  // Presence events arrive for every user; patch the visible lists in place so
  // the friends tab and the inbox never keep a stale status.
  const applyPresenceToLists = (userId: string, status: string, lastSeenAt: string | null) => {
    const snapshot = {userId,status,lastSeenAt};
    presenceSnapshotRef.current[userId] = snapshot;
    presenceRevisionRef.current[userId] = (presenceRevisionRef.current[userId]??0)+1;
    setPeer(current=>current?.id===userId ? withPresence(current,snapshot) : current);
    setPeerProfile(current=>current?.id===userId ? withPresence(current,snapshot) : current);
    const patchFriend = (user: FriendUser): FriendUser => user.id === userId ? { ...user, status } : user;
    setFriendsOverview((current) => current ? { ...current, friends: current.friends.map(patchFriend), incoming: current.incoming.map(patchFriend), outgoing: current.outgoing.map(patchFriend), blocked: current.blocked.map(patchFriend) } : current);
    setFriendsResults((current) => current.map(patchFriend));
    setConversations((current) => current ? current.map((item) => item.peer.id === userId ? { ...item, peer: { ...item.peer, status, lastSeenAt } } : item) : current);
  };
  // A fresh authenticated REST response that explicitly withholds last-seen
  // is also authoritative. Do not let an older allowed snapshot revive it.
  // If a newer live presence update arrived during this request, keep it.
  const reconcilePeerPresence = <T extends Peer>(peer:T,before:Record<string,number>):T => {
    const known=presenceSnapshotRef.current[peer.id];
    const newer=(presenceRevisionRef.current[peer.id]??0)!==(before[peer.id]??0);
    if(peer.lastSeenAt===null&&!newer&&!(known?.status==='offline'&&known.lastSeenAt==null)&&(!known||known.status!==peer.status||known.lastSeenAt!=null)) {
      applyPresenceToLists(peer.id,peer.status,null);
    }
    return withPresence(peer,presenceSnapshotRef.current[peer.id]);
  };
  const loadConversations = async () => {
    const epoch=authSessionEpochRef.current, owner=authUser?.id;
    if (!sessionIsCurrent(epoch,owner)) return;
    try {
      const revisions = { ...prefsRevisionRef.current };
      const presenceBefore = { ...presenceRevisionRef.current };
      const list = await invoke<ConversationSummary[]>('conversations_list');
      if (!sessionIsCurrent(epoch,owner) || !Array.isArray(list)) return;
      discoverCommunityControls(list.flatMap(item=>item.lastMessage?[item.lastMessage]:[]));
      for (const item of list) {
        const id = item.conversationId;
        if ((revisions[id] ?? 0) !== (prefsRevisionRef.current[id] ?? 0)) continue;
        if (typeof item.pinned === 'boolean' && Array.isArray(item.pinnedMessageIds)) setPrefsFor(id, {
          pinned: item.pinned, clearedAt: item.clearedAt ?? null, pinnedMessageIds: item.pinnedMessageIds, hiddenAt: item.hiddenAt ?? null,
        });
      }
      setConversations(list.map((item) => ({
        ...item,
        peer: reconcilePeerPresence(item.peer,presenceBefore),
      })));
    } catch {
      // Older backend or offline mode: keep the current conversation card as a fallback.
    }
  };
  loadConversationsRef.current = loadConversations;
  const openFriends = async () => {
    const epoch=authSessionEpochRef.current, owner=authUser?.id;
    setActiveView('friends'); setPreferencesOpen(false); setAndroidDrawerOpen(false); setInboxOpen(false);
    setFriendsOverview(null); setFriendsResults([]); setFriendsQuery(''); setFriendsError(''); setFriendsLoading(true);
    await loadFriends(); if(sessionIsCurrent(epoch,owner)) setFriendsLoading(false);
  };
  const setPrefsFor = (id: string, value: ConversationPreferences) => {
    if (!value || !Array.isArray(value.pinnedMessageIds)) throw new Error(t('chat.preferencesUnavailable'));
    const previous = prefsRef.current[id];
    if (previous?.clearedAt && (!value.clearedAt || Date.parse(value.clearedAt) < Date.parse(previous.clearedAt))) return;
    prefsRevisionRef.current[id] = (prefsRevisionRef.current[id] ?? 0) + 1; prefsRef.current = { ...prefsRef.current, [id]: value };
    setConversationPreferences(current => ({ ...current, [id]: value }));
  };
  const toggleConversationPin = async () => { const epoch=authSessionEpochRef.current, owner=authUser?.id;
    const id = conversationId;
    if (!id || prefsBusy) return;
    setPrefsBusy(true); prefsRevisionRef.current[id] = (prefsRevisionRef.current[id] ?? 0) + 1;
    try { const response=await invoke<ConversationPreferences>('conversation_preferences_pin', { conversationId: id, pinned: !prefsRef.current[id]?.pinned }); if(sessionIsCurrent(epoch,owner))setPrefsFor(id,response); }
    catch (error) { if(sessionIsCurrent(epoch,owner))announce(String(error)); }
    finally { if(sessionIsCurrent(epoch,owner))setPrefsBusy(false); }
  };
  const togglePinnedMessage = async (message: Message) => {if(message.messageLifecycle)return; const epoch=authSessionEpochRef.current, owner=authUser?.id;
    const id = conversationId;
    if (!id || message.pending || message.deletedAt || prefsBusy) return;
    setPrefsBusy(true); setMessageMenu(null); prefsRevisionRef.current[id] = (prefsRevisionRef.current[id] ?? 0) + 1;
    try { const response=await invoke<ConversationPreferences>('conversation_message_pin', { messageId: message.id, pinned: !prefsRef.current[id]?.pinnedMessageIds.includes(message.id) }); if(sessionIsCurrent(epoch,owner))setPrefsFor(id,response); }
    catch (error) { if(sessionIsCurrent(epoch,owner))announce(String(error)); }
    finally { if(sessionIsCurrent(epoch,owner))setPrefsBusy(false); }
  };
  const clearCurrentHistory = async () => { const epoch=authSessionEpochRef.current, owner=authUser?.id;
    const confirmed = clearHistoryConfirm;
    const id = confirmed?.id;
    if (!confirmed) return;
    if (!id || prefsBusy || uploading || sending || outboxRef.current.some(item => item.conversationId === id)) { setClearHistoryError(t("chat.preferencesUnavailable")); return; }
    setPrefsBusy(true); setClearHistoryError(''); prefsRevisionRef.current[id] = (prefsRevisionRef.current[id] ?? 0) + 1;
    try {
      const result = await invoke<ConversationPreferences>(confirmed.scope === 'both' ? 'conversation_preferences_clear_both' : 'conversation_preferences_clear', confirmed.scope === 'both' ? { conversationId: id, confirmBoth: true, ...(confirmed.hideChat ? {hideChat:true} : {}) } : { conversationId: id, ...(confirmed.hideChat ? {hideChat:true} : {}) });
      if(!sessionIsCurrent(epoch,owner))return;
      setPrefsFor(id, result);
      if (conversationIdRef.current === id) { setHasMoreHistory(false); if (confirmed.hideChat && result.hiddenAt) { setAndroidScreen('list'); setCallChatOpen(false); if (activeCall) setCallMinimized(true); } }
      setClearHistoryConfirm(null);
      void loadConversationsRef.current();
    } catch (error) { if(sessionIsCurrent(epoch,owner))setClearHistoryError(localizeError(String(error))); }
    finally { if(sessionIsCurrent(epoch,owner))setPrefsBusy(false); }
  };
  const searchFriends = async (value = friendsQuery, exact = false) => { const epoch=authSessionEpochRef.current, owner=authUser?.id;
    const query = value.trim(); if (!query) return;
    setFriendsLoading(true); setFriendsError('');
    try { const results = await invoke<FriendUser[]>('friends_search', { query }); if(sessionIsCurrent(epoch,owner))setFriendsResults((exact ? results.filter(user => user.username === query) : results).map(user=>withPresence(user,presenceSnapshotRef.current[user.id]))); }
    catch (error) { if(sessionIsCurrent(epoch,owner))setFriendsError(localizeError(String(error))); }
    finally { if(sessionIsCurrent(epoch,owner))setFriendsLoading(false); }
  };
  const addFriendFromQr = async (username: string) => { const epoch=authSessionEpochRef.current, owner=authUser?.id;
    if (!authUser || username === authUser.username) return;
    setFriendsLoading(true); setFriendsError('');
    try {
      const results = await invoke<FriendUser[]>('friends_search', { query: username });
      if(!sessionIsCurrent(epoch,owner))return; const friend = results.find(item => item.username === username);
      if (!friend || friend.id === authUser.id) throw new Error(t('friends.qrInvalid'));
      const overview = await invoke<FriendsOverview>('friends_overview'); if(!sessionIsCurrent(epoch,owner))return;
      if (overview.blocked.some(item => item.id === friend.id)) throw new Error(t('friends.qrInvalid'));
      if (!overview.friends.some(item => item.id === friend.id) && !overview.outgoing.some(item => item.id === friend.id)) {
        if(!sessionIsCurrent(epoch,owner))return; await invoke(overview.incoming.some(item => item.id === friend.id) ? 'friends_accept' : 'friends_request', { userId: friend.id, accountId: owner });
      }
      if(!sessionIsCurrent(epoch,owner))return; setFriendsQuery(''); setFriendsResults([]); await loadFriends();
    } catch (error) { if(sessionIsCurrent(epoch,owner))setFriendsError(localizeError(String(error))); }
    finally { if(sessionIsCurrent(epoch,owner))setFriendsLoading(false); }
  };
  const openFriendChat = async (userId: string, explicit = true) => {
    const accountEpoch=authSessionEpochRef.current, owner=authUser?.id;
    if(!owner||!sessionIsCurrent(accountEpoch,owner))return;
    const previous=chatOpeningRef.current;
    if(isAndroidRuntime&&previous?.userId===userId&&previous.owner===owner&&previous.epoch===navigationEpochRef.current&&!previous.error)return;
    const epoch = ++navigationEpochRef.current; const valid=()=>sessionIsCurrent(accountEpoch,owner)&&epoch===navigationEpochRef.current;
    if(isAndroidRuntime)updateChatOpening({userId,owner,epoch});
    window.OpenCordPush?.clearPendingConversationId?.();
    setHistoryLoading(false); setMessagesLoading(true); setFriendsError('');
    // Keep the call panel mounted, but show the selected conversation separately.
    if (activeCall && userId !== voiceCall.call.peerId) { setCallMinimized(true); setCallChatOpen(false); }
    if (activeCall && userId === voiceCall.call.peerId) { setCallMinimized(false); setCallChatOpen(false); }
    setReplyTarget(null); setDraft(''); setEditingMessageId(null); setMediaPickerOpen(false); clearClipboardImage(); setClearHistoryConfirm(null); setRecordingTarget(null);
    try {
      const presenceBefore = { ...presenceRevisionRef.current };
      const conversation = await invoke<DirectConversation>('messages_direct', { userId });
      if (!valid()) return;
      if (explicit) {
        const id = conversation.conversationId;
        const observed = await invoke<ConversationPreferences|null>('conversation_preferences_get', {conversationId:id}).catch(() => null);
        if (!valid()) return;
        if (observed?.hiddenAt) {
          prefsRevisionRef.current[id] = (prefsRevisionRef.current[id] ?? 0) + 1;
          const reopened = await invoke<ConversationPreferences>('conversation_preferences_unhide', {conversationId:id});
          if (!valid()) return;
          setPrefsFor(id, reopened);
        } else if (observed) setPrefsFor(id, observed);
      }
      discoverCommunityControls(conversation.messages);
        const mapped = conversation.messages.map((item) => ({
        id: item.id, messageLifecycle:item.messageLifecycle,forwarded:item.forwarded,text:item.messageLifecycle?"[Protected message]":item.content, isCommunityControl: Boolean(item.communityControl), time: formatMessageTime(item.createdAt), mine: item.senderId === authUser!.id,
        createdAt: item.createdAt, editedAt: item.editedAt, deletedAt: item.deletedAt,
        replyToMessageId: item.replyToMessageId, replyToAuthor: item.replyToAuthor, replyToContent: item.replyToContent,
        reactions: item.reactions ?? [], receipts: item.receipts ?? [],
      }));
      if(isAndroidRuntime&&chatOpeningRef.current?.epoch===epoch)updateChatOpening(null);
      setPeer(reconcilePeerPresence(conversation.peer,presenceBefore));
      conversationIdRef.current = conversation.conversationId; setConversationId(conversation.conversationId);
      messageIdsRef.current = new Set(mapped.map((item) => item.id));
      readReportedRef.current.clear();
      setMessages(mapped);
      setMessages((current) => mergeOutboxMessages(current, outboxRef.current, conversation.conversationId));
      setHasMoreHistory(conversation.messages.length >= 50);
      setMessagesError('');
      setNeedsFriend(false);
      setActiveView('chat');
      setAndroidScreen('chat');
      setInboxOpen(false);
      setAttachmentsByMessage({});
      setAttachmentPreviews({});
      void invoke('local_history_save', { cache: { ...conversation,messages:conversation.messages.map(m=>m.messageLifecycle?{...m,content:"[Protected message]",replyToContent:null}:m),peer:{ ...conversation.peer,lastSeenAt:null } }, accountId:authUser!.id }).catch(() => {});
      const focusedNow = document.visibilityState === 'visible' && document.hasFocus();
      const incomingIds = mapped.filter((message) => !message.mine && !message.deletedAt).map((message) => message.id);
      if (incomingIds.length) {
        void invoke('messages_mark_delivered_batch', { messageIds: incomingIds }).then(() => focusedNow
          ? invoke('messages_mark_read_batch', { messageIds: incomingIds }).then(() => { incomingIds.forEach((id) => readReportedRef.current.add(id)); })
          : undefined).catch(() => {});
      }
      await Promise.all(mapped.filter((item) => item.text.startsWith('📎 ')).map((item) => loadAttachmentsForMessage(item.id)));
      void loadConversationsRef.current();
    } catch (error) { if (valid()) {const text=localizeError(String(error));setFriendsError(text);if(isAndroidRuntime)updateChatOpening({userId,owner,epoch,error:text});announce(String(error));} }
    finally { if (valid()) setMessagesLoading(false); }
  };
  openFriendChatRef.current = openFriendChat;
  const friendAction = async (command: string, userId: string) => {
    const epoch=authSessionEpochRef.current, owner=authUser?.id; if(!sessionIsCurrent(epoch,owner))return;setFriendsError('');
    if (command === 'open_direct') { void openFriendChat(userId); return; }
    try { await invoke(command, { userId, accountId:owner }); if(!sessionIsCurrent(epoch,owner))return; await loadFriends(); if(sessionIsCurrent(epoch,owner)&&(command === 'friends_request' || command === 'friends_block')) setFriendsResults((current) => current.filter((item) => item.id !== userId)); }
    catch (error) { if(sessionIsCurrent(epoch,owner))setFriendsError(localizeError(String(error))); }
  };
  const closePeerProfile = () => { peerProfileRequestRef.current += 1; setPeerProfile(null); };
  const openPeerProfile = async () => {
    const epoch=authSessionEpochRef.current, owner=authUser?.id; if (!peer?.id || !sessionIsCurrent(epoch,owner)) return;
    const id=peer.id, nav=navigationEpochRef.current, revision=presenceRevisionRef.current[id]??0;
    const request=++peerProfileRequestRef.current;
    const valid=()=>sessionIsCurrent(epoch,owner)&&request===peerProfileRequestRef.current&&nav===navigationEpochRef.current&&peerRef.current?.id===id;
    setPeerProfileError(''); setPeerProfile(withPresence({ id,username:peer.username,displayName:peerName,status:peer.status,bio:'',lastSeenAt:peer.lastSeenAt??null },presenceSnapshotRef.current[id]));
    try {
      const profile = await invoke<{ id:string;username:string;displayName:string;status:string;bio:string;lastSeenAt?:string|null }>('profile_get',{userId:id});
      if(!valid()||profile?.id!==id)return;
      const newer=(presenceRevisionRef.current[id]??0)!==revision;
      const known=presenceSnapshotRef.current[id];
      if(profile.lastSeenAt===null&&!newer&&!(known?.status==='offline'&&known.lastSeenAt==null)&&(!known||known.status!==profile.status||known.lastSeenAt!=null))applyPresenceToLists(id,profile.status,null);
      const snapshot=presenceSnapshotRef.current[id];
      const status=snapshot&&(newer||(snapshot.status==='offline'&&snapshot.lastSeenAt==null))?snapshot.status:profile.status;
      const lastSeenAt=snapshot?snapshot.lastSeenAt??null:profile.lastSeenAt??null;
      setPeerProfile(current=>current?.id===id?{...profile,status,lastSeenAt}:current);
    } catch (error) { if(valid())setPeerProfileError(localizeError(String(error))); }
  };
  const protectedSendError=(error:unknown)=>{const raw=String(error);if(raw.includes('Protected retry was retired locally.'))return locale==='ru'?'Повторная отправка удалена из локального ожидания. Сообщение могло быть доставлено. Проверьте переписку перед новой отправкой.':'Protected retry was retired locally. Delivery may have occurred; check the conversation before sending again.';if(raw.includes('Protected retry could not be retired locally.'))return locale==='ru'?'Не удалось удалить локальное ожидание. Сообщение могло быть доставлено. Проверьте переписку перед повтором.':'Protected retry could not be retired locally. Delivery may have occurred; check the conversation before retrying.';return locale==='ru'?'Доставка не подтверждена. Попробуйте снова.':'Delivery not confirmed. Try again.';};
  const protectedSend=async()=>{if(!protectedCapability||!ttlSeconds||!authUser||!conversationId||!draft.trim()||protectedBusy.current)return;const owner=authUser.id,target=conversationId,epoch=authSessionEpochRef.current,text=draft.trim(),seconds=ttlSeconds,key=JSON.stringify([protectedScope,text,seconds]);if(protectedAttempt.current?.key!==key)protectedAttempt.current={key,id:crypto.randomUUID()};const id=protectedAttempt.current.id;protectedBusy.current=true;setProtectedSending(true);try{const sent=await protectedTextSend<ApiMessage>({conversationId:target,ownerId:owner,clientId:id,content:text,ttlSeconds:seconds});if(!sessionIsCurrent(epoch,owner)||conversationIdRef.current!==target)return;if(sent.messageLifecycle?.kind!=='ttl')throw Error('Protected send not confirmed');setMessages(items=>items.some(m=>m.id===sent.id)?items:[...items,{id:sent.id,text:'[Protected message]',messageLifecycle:sent.messageLifecycle,time:formatMessageTime(sent.createdAt),mine:true,createdAt:sent.createdAt,reactions:[],receipts:[]}]);setDraft(v=>v.trim()===text?'':v);setTtlSeconds(null);protectedAttempt.current=null;void loadConversationsRef.current();}catch(error){if(sessionIsCurrent(epoch,owner)&&conversationIdRef.current===target)announce(protectedSendError(error));}finally{protectedBusy.current=false;setProtectedSending(false);}};
  const sendProtectedMedia=async(blob:Blob,kind:'photo'|'voice'|'video',clientId:string,durationMs?:number)=>{if(!protectedCapability||!authUser||!conversationId||protectedBusy.current)throw Error('Protected send unavailable');const owner=authUser.id,target=conversationId,epoch=authSessionEpochRef.current,scope=protectedScope,recording=recordingTarget;const current=()=>sessionIsCurrent(epoch,owner)&&conversationIdRef.current===target&&protectedUploadContext.current.scope===scope&&document.visibilityState==="visible"&&(kind==="photo"?protectedUploadContext.current.photoId===clientId:protectedUploadContext.current.recording===recording&&!!recording);if(!current())throw Error("Protected send scope changed");protectedBusy.current=true;setProtectedSending(true);try{const sent=await protectedMediaSend<ApiMessage>({conversationId:target,ownerId:owner,clientId,kind,blob,durationMs,isCurrent:current});if(!current()||sent.messageLifecycle?.kind!=='view_once')throw Error('Protected send not confirmed');setMessages(items=>items.some(m=>m.id===sent.id)?items:[...items,{id:sent.id,text:'[Protected message]',messageLifecycle:sent.messageLifecycle,time:formatMessageTime(sent.createdAt),mine:true,createdAt:sent.createdAt,reactions:[],receipts:[]}]);}catch(error){throw Error(protectedSendError(error));}finally{protectedBusy.current=false;setProtectedSending(false);}};
  const send = async () => { if(ttlSeconds!==null){await protectedSend();return;} const epoch=authSessionEpochRef.current, owner=authUser?.id;
    if (sending || sendingClipboardImage || uploading || messagesLoading) return;
    const text = draft.trim();
    if (!text && clipboardImage) { await sendClipboardImage(); return; }
    if (!text || !conversationId) return;
    setSending(true);
    setMessagesError('');
    const replyId = replyTarget?.id ?? null;
    const sendKey = `${conversationId}|${replyId ?? ''}|${text}`;
    // Reuse the same idempotency key when the user retries the same logical
    // send after a network/API error, so the server cannot create a duplicate.
    if (!pendingSendRef.current || pendingSendRef.current.key !== sendKey) {
      pendingSendRef.current = { key: sendKey, clientId: crypto.randomUUID() };
    }
    const clientId = pendingSendRef.current.clientId;
    try {
      const sent = await invoke<ApiMessage>('messages_send', { conversationId, content: text, replyToMessageId: replyId, clientId });
      if (!sessionIsCurrent(epoch,owner) || conversationIdRef.current !== conversationId) { void loadConversationsRef.current(); return; }
      messageIdsRef.current.add(sent.id);
      const arrivalMotionUntil = liveMessageMotion();
      setMessages((items) => items.some((item) => item.id === sent.id) ? items : [...items, {
        id: sent.id, arrivalMotionUntil,
        messageLifecycle:sent.messageLifecycle,forwarded:sent.forwarded,text:sent.messageLifecycle?"[Protected message]":sent.content, isCommunityControl: Boolean(sent.communityControl),
        time: formatMessageTime(sent.createdAt),
        mine: true,
        createdAt: sent.createdAt, editedAt: sent.editedAt, deletedAt: sent.deletedAt, replyToMessageId: sent.replyToMessageId, replyToAuthor: sent.replyToAuthor ?? (replyTarget ? (replyTarget.mine ? authUser.displayName : peerName) : null), replyToContent: sent.replyToContent ?? (replyTarget ? messagePreview(replyTarget) : null), reactions: sent.reactions ?? [], receipts: sent.receipts ?? [],
      }].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
      setDraft('');
      setReplyTarget(null);
      pendingSendRef.current = null;
      playSound('messageOutgoing');
      // Android send controls keep the already focused textarea throughout the
      // request. Never reopen the IME after an ACK if the user closed it.
      if (!isAndroidRuntime) requestAnimationFrame(() => { if (conversationIdRef.current === conversationId) inputRef.current?.focus(); });
    } catch (error) {
      if (!sessionIsCurrent(epoch,owner)) return;
      if (isOfflineError(error)) {
        // Offline queue: persist the logical message keyed by clientId and show
        // it as pending; it will be retried idempotently after reconnect.
        const entry: OutboxEntry = {
          clientId, conversationId, content: text, replyToMessageId: replyId,
          replyToAuthor: replyId ? (replyTarget ? (replyTarget.mine ? authUser.displayName : peerName) : null) : null,
          replyToContent: replyId ? (replyTarget ? messagePreview(replyTarget) : null) : null,
          createdAt: new Date().toISOString(),
        };
        const next = [...outboxRef.current.filter((item) => item.clientId !== clientId), entry];
        outboxRef.current = next;
        setOutbox(next);
        if (conversationIdRef.current === conversationId) { messageIdsRef.current.add(clientId); const arrivalMotionUntil=liveMessageMotion(); setMessages((current) => mergeOutboxMessages(current, [entry], conversationIdRef.current, arrivalMotionUntil)); setDraft(''); setReplyTarget(null); pendingSendRef.current = null; }
      } else {
        playSound('sendError');
        setMessagesError(String(error));
        announce(String(error));
      }
    } finally {
      setSending(false);
    }
  };
  const mutationScope=():MutationScope|null=>{
    const owner=authUserIdRef.current,conversation=conversationIdRef.current;
    if(!owner||!conversation||authBusyRef.current||owner!==authUser?.id||conversation!==conversationId)return null;
    return {owner,conversation,authEpoch:authSessionEpochRef.current,authOperation:authOperationRef.current,navigation:navigationEpochRef.current,surface:mutationSurfaceRef.current.generation};
  };
  const saveEdit = async () => {
    const messageId=editingMessageId,content=editingDraft,scope=mutationScope();if(!messageId||!content.trim()||!scope)return;
    const row=messagesRef.current.find(message=>message.id===messageId);if(!row?.mine||row.deletedAt||row.pending||row.messageLifecycle)return;
    const editRevision=editMessageRevision.current,draftRevision=editDraftRevision.current;
    const ticket=messageMutations.begin('edit',messageId,scope);if(!ticket)return;
    const valid=()=>messageMutations.current(ticket,mutationScope());
    try {
      const updated=await invoke<ApiMessage>('messages_edit',{messageId,content,conversationId:scope.conversation});
      if(!valid()||updated.id!==messageId)return;
      setMessages(current=>current.map(item=>item.id===updated.id?{...item,forwarded:updated.forwarded,messageLifecycle:updated.messageLifecycle,text:updated.messageLifecycle?'[Protected message]':updated.content,isCommunityControl:Boolean(updated.communityControl),editedAt:updated.editedAt}:item));
      void reloadCommunityControls();if(editMessageRevision.current===editRevision&&editDraftRevision.current===draftRevision){setEditingMessageId(null);setEditingDraft('');}
      announce(t('toast.messageEdited'));
    }catch(error){if(valid())announce(String(error));}finally{messageMutations.finish(ticket);}
  };
  const deleteMessage = async (messageId: string) => {
    const scope=mutationScope();if(!scope)return;const row=messagesRef.current.find(message=>message.id===messageId);if(!row?.mine||row.deletedAt||row.pending||row.messageLifecycle)return;
    const deleteRevision=deleteUiRevision.current,startedMenu=messageMenu;
    const ticket=messageMutations.begin('delete',messageId,scope);if(!ticket)return;const valid=()=>messageMutations.current(ticket,mutationScope());
    try{
      const deleted=await invoke<ApiMessage>('messages_delete',{messageId});if(!valid()||deleted.id!==messageId)return;
      setMessages(current=>current.map(item=>item.id===deleted.id?{...item,forwarded:deleted.forwarded,messageLifecycle:deleted.messageLifecycle,text:deleted.messageLifecycle?'[Protected message]':deleted.content,deletedAt:deleted.deletedAt}:item));
      setAttachmentsByMessage(current=>{const next={...current};delete next[messageId];return next;});
      void reloadCommunityControls();setMessageMenu(current=>current===startedMenu?null:current);if(deleteUiRevision.current===deleteRevision)setDeleteConfirmMessageId(null);
      announce(t('toast.messageDeleted'));
    }catch(error){if(valid())announce(String(error));}finally{messageMutations.finish(ticket);}
  };
  const openMessageMenuAt = (message: Message, x: number, y: number) => {if(message.messageLifecycle)return;
    if (message.deletedAt) return; messageMenuArmedRef.current = true;
    setMessageMenu({
      id: message.id,
      x: Math.max(8, Math.min(x, window.innerWidth - 210)),
      y: Math.max(8, Math.min(y, window.innerHeight - 150)),
      emojiOpen: false,
    });
  };
  const openMessageMenu = (event: MouseEvent, message: Message) => {
    event.preventDefault(); event.stopPropagation();
    const touchOrigin = ((event.nativeEvent as PointerEvent).pointerType === 'touch' || (event.nativeEvent as PointerEvent).pointerType === 'pen' || performance.now() < suppressClickUntilRef.current); openMessageMenuAt(message, event.clientX, event.clientY); if (touchOrigin) messageMenuArmedRef.current = false;
  };
  const copyTextForMessage = (message:Message) => message.messageLifecycle || message.deletedAt || message.isCommunityControl
    || communityReceipts.some(receipt=>receipt.messageId===message.id&&receipt.conversationId===conversationId)
    || (attachmentsByMessage[message.id]?.length ?? 0)>0 || editingMessageId===message.id
    ? null : copyableUserText(message.text);
  const canCopyMessage=(message:Message)=>selectableMessage(message)&&copyTextForMessage(message)!==null;
  canCopyLatest.current=canCopyMessage;
  const mayForward=(message:Message):string|true|false=>{if(canCopyMessage(message))return true;if(message.deletedAt||message.pending||isProtectedMessage(message)||communityReceipts.some(row=>row.messageId===message.id&&row.conversationId===conversationId))return false;const rows=attachmentsByMessage[message.id]??[];const a=rows[0];return rows.length===1&&a.originalFilename!=='encrypted-file'&&a.sizeBytes>0&&a.sizeBytes<=100*1024*1024&&message.text===('📎 '+a.originalFilename)?a.id:false;};
  canForwardLatest.current=mayForward;
  const selectMessage=(message:Message)=>{if(!mayForward(message))return;setSelectedIds(previous=>previous?.includes(message.id)?previous.filter(id=>id!==message.id):[...(previous??[]),message.id].slice(0,MAX_SELECTION));setMessageMenu(null);};
  const selectedDirect=()=>messagesRef.current.filter(item=>selectedIds?.includes(item.id)&&mayForward(item));
  const selectedItems=()=>selectedDirect().map(item=>{const kind=mayForward(item);return {id:item.id,text:item.text,sourceConversationId:conversationId??undefined,sourceAttachmentId:typeof kind==='string'?kind:undefined,senderDisplayName:item.forwarded?item.forwarded.senderDisplayName??'':(item.mine?authUser?.displayName??'':peerName)};});
  const multiCopy=async()=>{const eligible=selectedItems();if(eligible.length!==selectedIds?.length){announce(locale==='ru'?'Часть сообщений недоступна. Выберите заново.':'Some messages are unavailable. Select again.');return;}const rows=eligible.filter(row=>!row.sourceAttachmentId);if(!rows.length)return;try{await copyUserMessage(rows.map(row=>row.text).join('\n\n'));announce(t('toast.messageCopied'));setSelectedIds(null);}catch{announce(t('toast.messageCopyFailed'));}};
  const requestForward=(items:ForwardItem[],source:string,validate:()=>boolean)=>{if(items.length&&items.length<=MAX_SELECTION){const owner=authUserIdRef.current,epoch=authSessionEpochRef.current;setForwardJob({items,source,valid:()=>authUserIdRef.current===owner&&authSessionEpochRef.current===epoch&&validate()});}};
  const forwardDirect=()=>{const rows=selectedItems(),source=conversationId;if(rows.some(row=>row.sourceAttachmentId)&&pendingAttachmentForward&&pendingForwardCurrent()){announce(locale==='ru'?'Сначала завершите ожидающую пересылку.':'Resolve the pending attachment forward first.');return;}if(!source||!rows.length||rows.length!==selectedIds?.length){announce(locale==='ru'?'Часть сообщений недоступна. Выберите заново.':'Some messages are unavailable. Select again.');return;}requestForward(rows,source,()=>conversationIdRef.current===source&&rows.every(row=>messagesRef.current.some(m=>m.id===row.id&&m.text===row.text&&canForwardLatest.current(m)===(row.sourceAttachmentId??true))));};
  const selectionBar=()=>selectedIds!==null?<SelectionBar count={selectedDirect().length} copyCount={selectedItems().filter(row=>!row.sourceAttachmentId).length} onCopy={()=>void multiCopy()} onForward={forwardDirect} onCancel={()=>setSelectedIds(null)}/>:null;
  const refreshPendingForward=async()=>{const owner=authUserIdRef.current,epoch=authSessionEpochRef.current;if(!owner)return;try{const value=await invoke<typeof pendingAttachmentForward>('attachments_forward_pending',{ownerId:owner});if(authUserIdRef.current===owner&&authSessionEpochRef.current===epoch){pendingForwardScope.current={owner,epoch};setPendingAttachmentForward(value);}}catch{}};
  const pendingForwardCurrent=()=>pendingForwardScope.current?.owner===authUser?.id&&pendingForwardScope.current?.epoch===authSessionEpochRef.current;
  const resolvePendingForward=async(discard:boolean)=>{const owner=authUserIdRef.current,epoch=authSessionEpochRef.current,id=pendingAttachmentForward?.clientId;if(!owner||!id||!pendingForwardCurrent()||pendingForwardLock.current)return;pendingForwardLock.current=true;setPendingForwardBusy(true);try{await invoke(discard?'attachments_forward_discard':'attachments_forward_resume',{ownerId:owner,clientId:id,...(discard?{confirm:true}:{})});if(authUserIdRef.current===owner&&authSessionEpochRef.current===epoch){announce(discard?(locale==='ru'?'Ожидающая пересылка удалена с устройства.':'Pending forward discarded locally.'):(locale==='ru'?'Пересылка подтверждена.':'Forward confirmed.'));setDiscardPendingForward(false);void loadConversationsRef.current();}}catch{if(authUserIdRef.current===owner&&authSessionEpochRef.current===epoch)announce(locale==='ru'?'Пересылка не подтверждена. Повторите позже.':'Delivery is not confirmed. Retry later.');}finally{pendingForwardLock.current=false;setPendingForwardBusy(false);void refreshPendingForward();}};
  const pendingForwardBanner=()=>pendingAttachmentForward&&pendingForwardCurrent()&&!forwardJob?<div className="oc-selection-bar" role="status" data-testid="pending-attachment-forward"><strong>{locale==='ru'?'Ожидает подтверждения':'Awaiting confirmation'}: {pendingAttachmentForward.filename}</strong><small className="oc-selection-eligible">{locale==='ru'?'Получатель: ':'Destination: '}{conversations?.find(row=>row.conversationId===pendingAttachmentForward.conversationId)?.peer.displayName??(locale==='ru'?'личный чат':'private chat')}</small><button type="button" className="oc-btn" disabled={pendingForwardBusy} onClick={()=>void resolvePendingForward(false)} data-testid="resume-attachment-forward">{locale==='ru'?'Повторить':'Retry'}</button><button type="button" className="oc-btn" disabled={pendingForwardBusy} onClick={()=>setDiscardPendingForward(true)}>{locale==='ru'?'Удалить ожидание':'Discard pending'}</button></div>:null;
  const openMessageMenuFromKeyboard = (event:KeyboardEvent<HTMLElement>, message:Message) => {if(message.messageLifecycle)return;
    if (event.target!==event.currentTarget || (event.key!=='ContextMenu' && !(event.shiftKey&&event.key==='F10'))) return;
    event.preventDefault(); event.stopPropagation();
    const rect=event.currentTarget.getBoundingClientRect();
    openMessageMenuAt(message,rect.left,rect.bottom);
  };
  const cancelMessageLongPress = () => {
    if (longPressRef.current !== null) {
      window.clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
    longPressOriginRef.current = null;
  };
  const endMessageSwipe = (event?: ReactPointerEvent<HTMLElement>) => {
    if (suppressClickUntilRef.current === Number.POSITIVE_INFINITY) suppressClickUntilRef.current = performance.now() + 100; const origin = messageSwipeOriginRef.current;
    messageSwipeOriginRef.current = null;
    origin?.element.style.removeProperty('--reply-swipe'); origin?.element.style.removeProperty('--reply-progress'); origin?.element.classList.remove('reply-swipe-ready','reply-swipe-dragging');
    cancelMessageLongPress();
    if (event && origin && origin.locked && event.pointerId === origin.id && event.clientX - origin.x >= 52 && Math.abs(event.clientY - origin.y) <= Math.max(30,(event.clientX-origin.x)*0.45)) {
      suppressClickUntilRef.current = performance.now() + 400;
      beginReply(origin.message);
    }
  };
  const moveMessageLongPress = (event: ReactPointerEvent<HTMLElement>) => {
    const swipe = messageSwipeOriginRef.current;
    if (swipe && swipe.id === event.pointerId) {
      const dx = event.clientX - swipe.x, dy = Math.abs(event.clientY - swipe.y);
      if (!swipe.locked && (dy > 14 && dy >= Math.abs(dx) || dx < -14)) { endMessageSwipe(); return; }
      if (!swipe.locked && dx > 12 && dx > dy * 1.65) { swipe.locked = true; swipe.element.classList.add('reply-swipe-dragging'); cancelMessageLongPress(); try { swipe.element.setPointerCapture(event.pointerId); } catch { /* synthetic events have no active pointer */ } }
      if (swipe.locked) { const distance=Math.max(0,Math.min(72,dx));swipe.element.style.setProperty('--reply-swipe',distance+'px');swipe.element.style.setProperty('--reply-progress',String(Math.min(1,distance/52))); swipe.element.classList.toggle('reply-swipe-ready', dx >= 52); }
    }
    const origin = longPressOriginRef.current;
    if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 12) cancelMessageLongPress();
  };
  // Telegram's Android gesture: press and hold a bubble to reveal reactions
  // and message actions instead of relying on desktop hover controls.
  const startMessageLongPress = (event: ReactPointerEvent<HTMLElement>, message: Message) => {if(message.messageLifecycle||selectedIds!==null)return;
    if (!isAndroidRuntime || (event.pointerType !== 'touch' && event.pointerType !== 'pen') || event.clientX <= 24) return;
    if ((event.target as HTMLElement).closest('button, a, input, textarea')) return;
    cancelMessageLongPress();
    const pointerY = event.clientY; const originElement = event.currentTarget; const originPointer = event.pointerId;
    messageSwipeOriginRef.current = { x: event.clientX, y: event.clientY, id: event.pointerId, message, element: event.currentTarget, locked:false };
    longPressOriginRef.current = { x: event.clientX, y: event.clientY };
    longPressRef.current = window.setTimeout(() => {
      longPressRef.current = null;
      longPressOriginRef.current = null;
      messageSwipeOriginRef.current = null;
      // The release that follows a long-press would otherwise click straight
      // through the freshly opened sheet and close it again.
      suppressClickUntilRef.current = Number.POSITIVE_INFINITY; try { originElement.setPointerCapture(originPointer); } catch { /* release guard remains active */ }
      if (typeof navigator.vibrate === 'function') navigator.vibrate(8);
      openMessageMenuAt(message, window.innerWidth - 180, pointerY); messageMenuArmedRef.current = false;
    }, 430);
  };
  const dismissNotifyPrompt = () => {
    setNotifyPromptDismissed(true);
    try { localStorage.setItem('opencord.notifyPromptDismissed', '1'); } catch { /* session only */ }
  };
  const markNotificationsRead = () => setNotifications((items) => items.map((item) => ({ ...item, read: true })));
  const openNotifications = () => {
    dismissNotifyPrompt();
    setPreferencesOpen(false);
    setAndroidDrawerOpen(false);
    setInboxOpen(false);
    setActiveView('notifications');
  };
  const toggleNotifications = () => {
    if (activeView === 'notifications') { setActiveView('chat'); return; }
    openNotifications();
  };

  const toggleReaction = async (message: Message, emoji: string) => {if(message.messageLifecycle)return;
    const existing = message.reactions.some((reaction) => reaction.userId === authUser?.id && reaction.emoji === emoji);
    try {
      if (existing) await invoke('messages_reaction_remove', { messageId: message.id, emoji });
      else await invoke('messages_reaction_add', { messageId: message.id, emoji });
      const reactions = await invoke<Reaction[]>('messages_reactions', { messageId: message.id });
      setMessages((current) => current.map((item) => item.id === message.id ? { ...item, reactions } : item));
    } catch (error) { announce(t('toast.reactionFailed', { error: String(error) })); }
  };
  const beginReply = (message: Message) => {if(message.messageLifecycle)return;
    setReplyTarget(message); setMessageMenu(null);
    const input=inputRef.current, target=conversationIdRef.current;
    requestAnimationFrame(() => { if (input && inputRef.current===input && conversationIdRef.current===target && document.activeElement!==input) input.focus({preventScroll:true}); });
  };
  const messagePreview = (message: Message) => e2eeDisplayText(messagePreviewText(message));
  const clearClipboardImage = () => { if (!sendingClipboardImage) setClipboardImage(null); };
  const insertEmoji = (emoji: string) => {
    setDraft((current) => current + emoji);
    setEmojiPickerOpen(false);
    if (!isAndroidRuntime) requestAnimationFrame(() => inputRef.current?.focus());
  };
  const handleClipboardPaste = async (event: ClipboardEvent<HTMLTextAreaElement>) => {if(ttlSeconds!==null){event.preventDefault();return;}
    const items = Array.from(event.clipboardData?.items ?? []);
    const imageItem = items.find((item) => item.kind === 'file' && item.type.startsWith('image/'));
    if (!imageItem) return; // Regular text paste is handled by the textarea.
    event.preventDefault();
    if (sendingClipboardImage) { announce(t('toast.waitClipboard')); return; }
    const file = imageItem.getAsFile();
    if (!file) { announce(t('toast.clipboardReadFailed')); return; }
    if (!(CLIPBOARD_IMAGE_TYPES as readonly string[]).includes(file.type)) {
      announce(t('toast.formatUnsupported', { mime: file.type || '—' }));
      return;
    }
    if (file.size === 0) { announce(t('toast.clipboardEmpty')); return; }
    if (file.size > MAX_CLIPBOARD_IMAGE_BYTES) {
      announce(t('toast.imageTooLarge', { size: formatBytes(file.size) }));
      return;
    }
    try {
      const dataBase64 = await readFileAsBase64(file);
      const name = `clipboard-${new Date().toISOString().replace(/[:.]/g, '-')}.${clipboardExtension(file.type)}`;
      setClipboardImage({ name, mimeType: file.type, sizeBytes: file.size, dataBase64, previewUrl: URL.createObjectURL(file) });
      setEmojiPickerOpen(false);
      announce(t('toast.imagePasted'));
    } catch (error) {
      announce(error instanceof Error ? error.message : t('toast.imagePasteFailed'));
    }
  };

  const applyUploadedAttachment = async (result: AttachmentUploadResult, targetId: string) => {
    const uploadOwner=authUserIdRef.current,uploadEpoch=authSessionEpochRef.current;
    const uploadCurrent=()=>sessionIsCurrent(uploadEpoch,uploadOwner)&&conversationIdRef.current===targetId;
    if (!uploadCurrent()) { void loadConversationsRef.current(); return; }
    const item = result.message;
    if (!messageIdsRef.current.has(item.id)) {
      messageIdsRef.current.add(item.id);
      const arrivalMotionUntil = liveMessageMotion();
      setMessages((current) => [...current, {
        id: item.id, arrivalMotionUntil,
        messageLifecycle:item.messageLifecycle,forwarded:item.forwarded,text:item.messageLifecycle?"[Protected message]":item.content, isCommunityControl: Boolean(item.communityControl),
        time: formatMessageTime(item.createdAt),
        mine: true,
        createdAt: item.createdAt, editedAt: item.editedAt, deletedAt: item.deletedAt, replyToMessageId: item.replyToMessageId, reactions: [], receipts: [],
      }].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    }
    setAttachmentsByMessage((current) => ({ ...current, [item.id]: [result.attachment] }));
    if ((result.attachment.mimeType.startsWith('image/') || result.attachment.mimeType.startsWith('video/') || result.attachment.mimeType.startsWith('audio/')) && result.attachment.sizeBytes <= 20 * 1024 * 1024) {
      try {
        const preview = await invoke<string>('attachments_preview', { attachmentId: result.attachment.id, mimeType: result.attachment.mimeType, accountId:authUserIdRef.current });
        if (uploadCurrent() && messageIdsRef.current.has(item.id)) setAttachmentPreviews((current) => ({ ...current, [result.attachment.id]: preview }));
      } catch {
        // Keep the downloadable attachment card if preview generation is unavailable.
      }
    }
    announce(t('toast.fileSent', { name: result.attachment.originalFilename }));
    playSound('fileSuccess');
  };

  const sendClipboardImage = async () => {
    if (!clipboardImage || !conversationId || sendingClipboardImage) return;
    setSendingClipboardImage(true);
    setMessagesError('');
    try {
      const result = await invoke<AttachmentUploadResult>('attachments_upload_clipboard', {
        conversationId,
        filename: clipboardImage.name,
        mimeType: clipboardImage.mimeType,
        dataBase64: clipboardImage.dataBase64,
      });
      await applyUploadedAttachment(result, conversationId);
      if (conversationIdRef.current === conversationId) setClipboardImage(null);
    } catch (error) {
      playSound('sendError');
      announce(t('toast.imageSendFailed', { error: String(error) }));
    } finally {
      setSendingClipboardImage(false);
    }
  };

  const toggleCallChat = () => {
    setCallChatOpen((open) => {
      const next = !open;
      if (next) setCallChatUnread(0);
      return next;
    });
    setPreferencesOpen(false); setActiveView('chat'); setAndroidScreen('chat'); setEmojiPickerOpen(false);
  };

  const beginCallChatResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = callChatWidth;
    setCallChatResizing(true);
    const onMove = (moveEvent: PointerEvent) => {
      setCallChatWidth(Math.min(620, Math.max(280, Math.round(startWidth + (startX - moveEvent.clientX)))));
    };
    const onUp = () => {
      setCallChatResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      document.body.classList.remove('oc-call-chat-resizing');
    };
    document.body.classList.add('oc-call-chat-resizing');
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const onCallChatResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') { event.preventDefault(); setCallChatWidth((width) => Math.min(620, width + 16)); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); setCallChatWidth((width) => Math.max(280, width - 16)); }
    else if (event.key === 'Home') { event.preventDefault(); setCallChatWidth(280); }
    else if (event.key === 'End') { event.preventDefault(); setCallChatWidth(620); }
  };

  const uploadAttachment = async () => {
    if (!conversationId || uploading) return;
    const owner=authUserIdRef.current, epoch=authSessionEpochRef.current;if(!owner)return;
    const valid=()=>sessionIsCurrent(epoch,owner)&&conversationIdRef.current===conversationId;
    const chooserComposer=inputRef.current;
    setUploading(true);
    setUploadProgress(0);
    let unlistenProgress: (() => void) | undefined;
    try {
      unlistenProgress = await listen<number>('attachment-upload-progress', (event) => setUploadProgress(event.payload));
      let result: AttachmentUploadResult | null;
      if (isAndroidRuntime) {
        // The native chooser is intentionally a separate surface; do not
        // reopen the keyboard on return/cancel or after upload.
        if (conversationIdRef.current !== conversationId) return;
        dismissFocusedAndroidComposer(chooserComposer);
        const file = await pickAndroidAttachment();
        if (!file||!valid()) return;
        result = await uploadAndroidAttachment(file, conversationId, owner, setUploadProgress,false,valid);
      } else {
        result = await invoke<AttachmentUploadResult | null>('attachments_upload', { conversationId });
      }
      if (!result||!valid()) return;
      await applyUploadedAttachment(result, conversationId);
    } catch (error) {
      playSound('sendError');
      announce(String(error));
    } finally {
      unlistenProgress?.();
      setUploading(false);
      setUploadProgress(0);
    }
  };

  const sendRecordedMessage = async (file: File, targetId: string) => {
    if (!targetId || conversationIdRef.current !== targetId || uploading) throw new Error(t('chat.recordingUnavailable'));
    const kind=file.type.startsWith('video/')?'video':file.type.startsWith('audio/')?'voice':null;
    if(!kind||!file.size||file.size>RECORDING_LIMITS[kind].maxBytes)throw new Error(t('chat.recordingTooLarge'));
    setUploading(true); setUploadProgress(0);
    try {
      const owner=authUserIdRef.current, epoch=authSessionEpochRef.current;if(!owner)throw new Error(t('chat.recordingUnavailable'));
      const valid=()=>sessionIsCurrent(epoch,owner)&&conversationIdRef.current===targetId;
      const result = await uploadAndroidAttachment(file, targetId, owner, setUploadProgress, true, valid);
      if (valid()) await applyUploadedAttachment(result, targetId);
      else void loadConversationsRef.current();
    } finally { setUploading(false); setUploadProgress(0); }
  };

  const downloadAttachment = async (attachment: Attachment) => { const owner=authUserIdRef.current; if(!owner)return;
    try {
      const saved = await invoke<boolean>('attachments_download', {
        attachmentId: attachment.id,
        filename: attachment.originalFilename, accountId: owner,
      });
      if (saved) announce(t('toast.fileSaved', { name: attachment.originalFilename }));
    } catch (error) {
      announce(String(error));
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') { setEmojiPickerOpen(false); return; }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); }
  };
  const peerName = peer?.displayName || peer?.username || t('peer.connecting');
  const peerStatus = peer?.status === 'dnd' ? 'do-not-disturb' : peer?.status === 'playing' ? 'playing' : peer?.status === 'online' ? 'online' : 'offline';
  const peerStatusLabel = peerStatus === 'do-not-disturb' ? t('peer.dnd') : peerStatus === 'playing' ? t('peer.playing') : peerStatus === 'online' ? t('peer.online') : t('peer.offline');
  const peerLastSeenLabel = peerStatus === 'online' || !peer?.lastSeenAt ? '' : formatLastSeen(peer.lastSeenAt, locale);
  // Inbox rows: server-side conversation summaries merged with the live
  // messages of the open chat. When the list endpoint is unavailable the
  // current conversation is still shown so the sidebar never goes blank.
  const avatarFor = (userId?: string | null): string | undefined => {
    if (!userId) return undefined;
    const cached = avatars[userId];
    if (cached) return cached;
    if (peer && userId === peer.id && peerAvatarUrl) return peerAvatarUrl;
    if (authUser && userId === authUser.id && ownAvatarUrl) return ownAvatarUrl;
    return undefined;
  };
  const inboxList = (() => {
    const activeLast: Message | undefined = messages[messages.length - 1];
    const rows = (conversations ?? []).map((item) => {
      const isActive = item.conversationId === conversationId;
      const preview = isActive && activeLast ? (activeLast.deletedAt ? t('chat.deleted') : e2eeDisplayText(activeLast.text)) : conversationPreviewText(item.lastMessage);
      const stamp = isActive && activeLast ? activeLast.createdAt : (item.lastMessage?.createdAt ?? item.updatedAt ?? '');
      return { key: item.conversationId, peerId: item.peer.id, peer: item.peer, preview, stamp, time: stamp ? formatMessageTime(stamp) : '', isActive };
    });
    if (peer && !rows.some((row) => row.peerId === peer.id)) {
      rows.unshift({
        key: conversationId ?? 'current', peerId: peer.id, peer,
        preview: activeLast ? (activeLast.deletedAt ? t('chat.deleted') : e2eeDisplayText(activeLast.text)) : '',
        stamp: activeLast?.createdAt ?? '', time: activeLast?.time ?? '', isActive: true,
      });
    }
    const needle = query.trim().toLowerCase();
    return rows
      .filter(row => { const hidden = conversationPreferences[row.key]?.hiddenAt; return !hidden || Date.parse(row.stamp) > Date.parse(hidden); }).filter((row) => !needle || (row.peer.displayName || '').toLowerCase().includes(needle) || (row.peer.username || '').toLowerCase().includes(needle))
      .sort((a, b) => Number(Boolean(conversationPreferences[b.key]?.pinned)) - Number(Boolean(conversationPreferences[a.key]?.pinned)) || b.stamp.localeCompare(a.stamp));
  })();

  const openGallery=(tab:GalleryTab='all')=>{
    if(!conversationId||!authUser)return;
    setInfoOpen(false);setGalleryTarget({id:conversationId,owner:authUser.id,epoch:authSessionEpochRef.current,tab});
  };
  const jumpToPin=(id:string)=>{
    const target=document.getElementById('message-'+id);
    const history=callChatVisible?callChatScrollRef.current:scrollRef.current;
    if(target&&history?.contains(target)&&target.getClientRects().length){
      // Scroll only the visible history. scrollIntoView also pans the stage
      // and the WebView document when the keyboard reduces the viewport.
      const bounds=history.getBoundingClientRect(),messageBounds=target.getBoundingClientRect();
      const alignment=Math.max(0,(history.clientHeight-messageBounds.height)/2);
      const top=Math.max(0,Math.min(history.scrollHeight-history.clientHeight,history.scrollTop+messageBounds.top-bounds.top-alignment));
      history.scrollTo({top,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
      target.classList.add('pinned-jump-highlight');window.setTimeout(()=>target.classList.remove('pinned-jump-highlight'),1100);
    }else setPinPreviewId(id);
  };
  const renderPinnedBar=()=>pinnedIds.length>0&&<div className="pinned-message-strip" role="region" aria-label={t('chat.pinnedMessages')}>
    <span className="pinned-strip-heading"><Pin size={16}/><span>{t('chat.pinnedMessages')}</span><b>{pinnedIds.length}</b></span>
    <div className="pinned-strip-scroll">{pinnedIds.map(id=>{
      const loaded=messages.find(item=>item.id===id);const preview=pinnedPreviewById[id];
      return <button key={id} type="button" className="pinned-strip-item" aria-label={loaded?messagePreview(loaded):preview?e2eeDisplayText(preview.content):t('chat.pinnedPreview')} onClick={()=>jumpToPin(id)}>
        <Pin size={13}/><span>{loaded?messagePreview(loaded):preview?e2eeDisplayText(preview.content):preview===null?t('chat.originalUnavailable'):t('chat.pinLoading')}</span>
      </button>;
    })}</div>
  </div>;
  const renderActiveCallBanner=()=>activeCall&&!displayCall&&<aside className="active-call-banner" role="status">
    <div className="active-call-caption"><span className="active-call-icon"><Phone size={17}/></span><strong>{t('call.continuing')}</strong></div>
    <div className="active-call-actions"><button type="button" className="oc-btn oc-btn--primary" onClick={()=>{if(voiceCall.call.peerId===peer?.id){setCallMinimized(false);setAndroidScreen('chat');setActiveView('chat');}else void openFriendChat(voiceCall.call.peerId);}}>{t('call.returnToCall')}</button>
      {remotePhase!=='idle'&&<button type="button" className="oc-btn" onClick={()=>void stopRemoteControl()}>{t('remote.stop')}</button>}
      <button type="button" className="oc-btn oc-btn--danger" onClick={()=>void voiceCall.end()}>{t('call.end')}</button>
    </div>
  </aside>;
  const keepComposerFocus = {
    onPointerDownCapture: (event: ReactPointerEvent<HTMLDivElement>) => { if ((event.target as Element).closest('button')) preserveAndroidComposerFocus(event,inputRef.current); },
    onMouseDownCapture: (event: MouseEvent<HTMLDivElement>) => { if ((event.target as Element).closest('button')) preserveAndroidComposerFocus(event,inputRef.current); },
  };
  const startRecording = (kind: RecordingKind) => {
    if (!conversationId) return;
    dismissFocusedAndroidComposer(inputRef.current); setMediaPickerOpen(false); setEmojiPickerOpen(false);
    setRecordingTarget({kind,id:conversationId});
  };
  const scheduleLabel=(target:ScheduledTarget)=>target.kind==='direct'?(conversations?.find(item=>item.conversationId===target.conversationId)?.peer.displayName??(conversationId===target.conversationId?peerName:t('nav.messages'))):(communityScheduleEndpoint?.roomId===target.roomId?communityScheduleEndpoint.label:(locale==='ru'?'Сообщество':'Community'));
  const openScheduleEditor=()=>{if(ttlSeconds!==null||!conversationId||!authUser||replyTarget||clipboardImage)return;dismissFocusedAndroidComposer(inputRef.current);setMediaPickerOpen(false);setEmojiPickerOpen(false);setScheduleEditor({target:{kind:'direct',conversationId},label:peerName,initialText:draft,scope:scheduleScope});};
  const openScheduleView=()=>{setActiveView('scheduled');setPreferencesOpen(false);setAndroidDrawerOpen(false);setInboxOpen(false);void scheduled.refresh();};
  const saveSchedule=async(value:ScheduledDraft)=>{
    const editor=scheduleEditor;if(!editor||editor.scope!==scheduleScope)throw Error('Account changed');
    const epoch=authSessionEpochRef.current,owner=authUser?.id;
    if(!sessionIsCurrent(epoch,owner))throw Error('Account changed');
    if(editor.editing){await scheduled.edit(editor.editing,value);}
    else{await scheduled.create(value);if(!sessionIsCurrent(epoch,owner))throw Error('Account changed');if(value.target.kind==='direct'&&conversationIdRef.current===value.target.conversationId)setDraft(current=>current===editor.initialText?'':current);editor.onSaved?.();}
    if(sessionIsCurrent(epoch,owner))announce(locale==='ru'?'Расписание сохранено':'Schedule saved');
  };
  const renderChatComposer = () => selectedIds!==null?<>{pendingForwardBanner()}{selectionBar()}</>:<div className="composer-zone" {...keepComposerFocus}>{pendingForwardBanner()}
    <ComposerReplyTransition target={replyTarget?{id:replyTarget.id,text:messagePreview(replyTarget)}:null} scope={JSON.stringify([authUser?.id,conversationId,callChatVisible])} title={t('composer.replyTitle')} cancelLabel={t('composer.cancelReply')} onCancel={()=>setReplyTarget(null)}/>
    {ttlSeconds!==null&&<TtlComposerChip seconds={ttlSeconds} onRemove={()=>{setTtlSeconds(null);protectedAttempt.current=null;}} onEdit={()=>setTtlDialog(true)}/>}{clipboardImage && <div className="composer-clipboard-preview" role="status" aria-label={t('composer.clipboardAria')}>
      <img src={clipboardImage.previewUrl} alt={t('composer.clipboardAlt')} />
      <div className="composer-clipboard-preview-info"><strong>{clipboardImage.name}</strong><span>{formatBytes(clipboardImage.sizeBytes)} · {clipboardImage.mimeType}</span></div>
      <div className="composer-clipboard-preview-actions">
        <button type="button" className="is-send" title={t('composer.sendImage')} aria-label={t('composer.sendImage')} disabled={!conversationId || sendingClipboardImage || uploading} onClick={() => void sendClipboardImage()}>{sendingClipboardImage ? <LoaderCircle size={15} className="attachment-spinner" /> : <Send size={15} />}</button>
        <button type="button" title={t('composer.removeImage')} aria-label={t('composer.removeImageTitle')} disabled={sendingClipboardImage} onClick={clearClipboardImage}><X size={15} /></button>
      </div>
    </div>}
    <div className="composer-shell">
      <div className="composer-tools">
        {conversationId && ttlSeconds===null && !draft.trim() && !clipboardImage && !activeCall && (isAndroidRuntime ? <span className="composer-media-wrap"><button type="button" className="composer-tool composer-media-toggle" aria-label={t('chat.voiceMessage')+' / '+t('chat.videoMessage')} aria-expanded={mediaPickerOpen} disabled={uploading} onClick={() => {setEmojiPickerOpen(false);setMediaPickerOpen(open=>!open);}}><Mic size={19}/></button>{mediaPickerOpen && <div className="composer-media-picker" role="dialog" aria-label={t('chat.voiceMessage')+' / '+t('chat.videoMessage')}><button type="button" className="composer-media-choice" onClick={() => startRecording('voice')}><Mic size={18}/>{t('chat.voiceMessage')}</button><button type="button" className="composer-media-choice" onClick={() => startRecording('video')}><Video size={18}/>{t('chat.videoMessage')}</button></div>}</span> : <><button type="button" className="composer-tool" aria-label={t('chat.voiceMessage')} title={t('chat.voiceMessage')} disabled={uploading} onClick={() => startRecording('voice')}><Mic size={17}/></button><button type="button" className="composer-tool" aria-label={t('chat.videoMessage')} title={t('chat.videoMessage')} disabled={uploading} onClick={() => startRecording('video')}><Video size={17}/></button></>)}
        <button type="button" className="composer-tool" aria-label={t('composer.attach')} title={t('composer.attach')} onClick={() => void uploadAttachment()} disabled={ttlSeconds!==null||!conversationId || uploading || sendingClipboardImage}>{uploading ? <LoaderCircle size={17} className="attachment-spinner" /> : <Paperclip size={17} />}</button>
        <button type="button" className="composer-tool composer-tool--schedule" aria-label={locale==='ru'?'Запланировать сообщение':'Schedule a message'} title={locale==='ru'?'Запланировать сообщение':'Schedule a message'} disabled={!conversationId||Boolean(replyTarget)||Boolean(clipboardImage)||uploading||sending||sendingClipboardImage||Boolean(editingMessageId)} onClick={()=>{if(protectedCapability){dismissFocusedAndroidComposer(inputRef.current);setDeliveryOptions(true);}else openScheduleEditor();}}><CalendarClock size={17}/></button>
        <span className="composer-emoji-wrap">
          <button type="button" className="composer-tool" aria-label={t('composer.chooseEmoji')} title={t('composer.emojiTitle')} aria-expanded={emojiPickerOpen} onClick={() => {setMediaPickerOpen(false);setEmojiPickerOpen((open) => !open);}}><Smile size={17} /></button>
          {emojiPickerOpen && <div className="composer-emoji-picker" role="dialog" aria-label={t('composer.emojiPicker')}>{EMOJI_CHOICES.map((emoji) => <button type="button" key={emoji} aria-label={t('composer.emojiLabel', { emoji })} onClick={() => insertEmoji(emoji)}>{emoji}</button>)}</div>}
        </span>
      </div>
      <textarea ref={inputRef} readOnly={protectedSending} value={draft} onFocus={() => { nearBottomRef.current = true; window.requestAnimationFrame(() => scrollChatToBottom('auto')); }} onChange={(event) => setDraft(event.target.value)} onKeyDown={onKeyDown} onPaste={(event) => void handleClipboardPaste(event)} placeholder={isAndroidRuntime ? t('composer.placeholderMobile') : compactPlaceholder ? t('composer.placeholderCompact') : t('composer.placeholder')} rows={1} aria-label={t('composer.aria')} />
      <button type="button" className="composer-send" disabled={protectedSending||(!draft.trim() && !clipboardImage) || sending || sendingClipboardImage || uploading || !conversationId} aria-label={t('composer.sendAria')} onClick={() => void send()}><Send size={16} /><span>{sending || sendingClipboardImage ? t('composer.sending') : t('common.send')}</span></button>
    </div>
    {uploading && <div className="attachment-upload-progress" role="status"><div><span>{t('composer.uploading')}</span><strong>{uploadProgress}%</strong></div><i><b style={{ width: `${uploadProgress}%` }} /></i></div>}
    <div className="composer-footnote"><span>{t('composer.footnoteEnter')}</span><span>{t('composer.footnoteShift')}</span><span className="composer-lock"><ShieldCheck size={12} /> {t('composer.footnotePrivate')}</span></div>
  </div>;

  const swipeOrigin = navigationSwipeOriginRef;
  const onNavigationPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!isAndroidRuntime || event.pointerType !== 'touch' || event.clientX > 24 || (event.target as HTMLElement).closest('button,input,textarea,select,.remote-input-surface,.oc-dialog,.video-call-panel')) return;
    swipeOrigin.current = { x:event.clientX, y:event.clientY, id:event.pointerId, locked:false };
  };
  const onNavigationPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const start = swipeOrigin.current;
    if (!start || start.id !== event.pointerId) return;
    const dx = event.clientX-start.x, dy = Math.abs(event.clientY-start.y);
    if (!start.locked && (dy > 15 && dy >= Math.abs(dx) || dx < -14)) { swipeOrigin.current=null; return; }
    if (!start.locked && dx > 16 && dx > dy * 1.65) { start.locked=true; try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* synthetic event */ } }
  };
  const onNavigationPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const start = swipeOrigin.current; swipeOrigin.current = null;
    if (!start || !start.locked || start.id !== event.pointerId || event.clientX - start.x < 64 || Math.abs(event.clientY - start.y) > 42) return;
    if (activeView === 'chat' && androidScreen === 'chat') {
      if (callChatVisible) { setCallChatOpen(false); return; }
      if (activeCall) setCallMinimized(true);
      setAndroidScreen('list'); setInfoOpen(false);
    } else setAndroidDrawerOpen(true);
  };
  const showNotifyPrompt = !isAndroidRuntime && !notifyPromptDismissed && activeView === 'chat' && !audioVideoSettingsOpen && !updatesOpen && !safetyOpen && !preferencesOpen;
  return <main ref={workspaceMotionRef} className={`oc-workspace${infoOpen && !callChatVisible && !featureViewOpen ? ' oc-workspace--with-context' : ''}${callChatVisible ? ' oc-workspace--call-chat' : ''}${featureViewOpen ? ' oc-workspace--feature-view' : ''} ${isAndroidRuntime ? `oc-runtime--android android-screen--${androidSurface}${androidDrawerOpen ? ' android-drawer-open' : ''}` : 'oc-runtime--desktop'}`} data-android-screen={isAndroidRuntime ? androidSurface : undefined} onPointerDown={onNavigationPointerDown} onPointerMove={onNavigationPointerMove} onPointerUp={onNavigationPointerUp} onPointerCancel={() => { navigationSwipeOriginRef.current = null; }} onContextMenu={(event) => { if (!(event.target as HTMLElement).closest('.stream-message')) event.preventDefault(); }} onClick={() => { if (messageMenu && messageMenuArmedRef.current && performance.now() >= suppressClickUntilRef.current) setMessageMenu(null); }}>
    <WindowChrome />
    {voiceCall.waitingCall && <aside className="waiting-call-banner" role="alertdialog" aria-label={t('call.waitingIncoming')}><Phone size={17}/><div><strong>{t('call.waitingIncoming')}</strong><span>{conversations?.find(item => item.peer.id === voiceCall.waitingCall?.peerId)?.peer.displayName || t('peer.connecting')}</span></div><button className="oc-btn" onClick={() => void voiceCall.declineWaiting()}>{t('call.declineShort')}</button><button className="oc-btn oc-btn--primary" onClick={() => { const waiting = voiceCall.waitingCall; if (waiting) void voiceCall.acceptWaiting().then(() => { if (waiting.peerId !== peer?.id) void openFriendChatRef.current(waiting.peerId, false); }); }}>{activeCall ? t('call.endAndAccept') : t('call.acceptShort')}</button></aside>}
    {!isAndroidRuntime && renderActiveCallBanner()}
    {preferencesOpen && <Modal
      title={t('account.title')}
      eyebrow="OPENCORD / ACCOUNT"
      description={t('account.subtitle')}
      closeLabel={t('common.close')}
      onClose={() => setPreferencesOpen(false)}
      size="xl"
      className="oc-dialog--account"
      padded={false}
      icon={<Settings2 size={20} />}
      titleDot={false}
    >
      <div className="account-window">
        <div className="account-main">
          <section className="account-hero">
            <div className="account-banner" style={ownBannerUrl ? { backgroundImage: `url(${ownBannerUrl})` } : undefined} />
            <div className="account-identity">
              <Avatar src={ownAvatarUrl ?? undefined} name={authUser.displayName} size="xl" />
              <div><strong>{authUser.displayName}</strong><DevBadge username={authUser.username} /><small>@{authUser.username}</small></div>
              <div className="account-media-actions">
                <button type="button" className="oc-btn" disabled={avatarUploading} onClick={() => void uploadAvatar()}>{avatarUploading ? t('common.loading') : t('profile.changeAvatar')}</button>
                <button type="button" className="oc-btn" disabled={bannerUploading} onClick={() => void uploadBanner()}>{bannerUploading ? t('common.loading') : t('profile.changeBanner')}</button>
              </div>
            </div>
          </section>
          <div className="account-columns">
            <div className="account-column">
              <form className="account-card" onSubmit={(event) => { event.preventDefault(); void saveProfile(); }}>
                <div className="account-card-head"><strong>{t('account.profileSection')}</strong><small>{t('account.profileHint')}</small></div>
                <label className="account-field"><span>{t('profile.displayName')}</span><input value={profileDraft} maxLength={64} onChange={(event) => setProfileDraft(event.target.value)} placeholder={t('profile.displayName')} /></label>
                <label className="account-field"><span>{t('profile.bio')}</span><textarea rows={3} maxLength={500} value={profileBioDraft} onChange={(event) => setProfileBioDraft(event.target.value)} placeholder={t('profile.bio')} /></label>
                <button type="submit" className="oc-btn oc-btn--primary" disabled={profileSaving || !profileDraft.trim() || (profileDraft.trim() === authUser.displayName && profileBioDraft.trim() === (authUser.bio ?? '') && showBioDraft === (authUser.showBio ?? true) && showAvatarDraft === (authUser.showAvatar ?? true) && showBannerDraft === (authUser.showBanner ?? true) && showLastSeenDraft === (authUser.showLastSeen ?? true))}>{profileSaving ? t('common.loading') : t('profile.save')}</button>
                {profileError && <p className="presence-error">{profileError}</p>}
              </form>
              <section className="account-card">
                <div className="account-card-head"><strong>{t('account.privacy')}</strong><small>{t('account.privacyHint')}</small></div>
                <div className="account-privacy-grid">
                  <label className="account-check"><input type="checkbox" checked={showBioDraft} onChange={(event) => setShowBioDraft(event.target.checked)} /><span>{t('profile.showBio')}</span></label>
                  <label className="account-check"><input type="checkbox" checked={showAvatarDraft} onChange={(event) => setShowAvatarDraft(event.target.checked)} /><span>{t('profile.showAvatar')}</span></label>
                  <label className="account-check"><input type="checkbox" checked={showBannerDraft} onChange={(event) => setShowBannerDraft(event.target.checked)} /><span>{t('profile.showBanner')}</span></label>
                  <label className="account-check"><input type="checkbox" checked={showLastSeenDraft} onChange={(event) => setShowLastSeenDraft(event.target.checked)} /><span>{t('profile.showLastSeen')}</span></label>
                </div>
              </section>
            </div>
            <div className="account-column">
              <section className="account-card account-links">
                <button type="button" className="account-link" onClick={() => { setPreferencesOpen(false); setPasswordOpen(true); setPasswordError(''); setPasswordDone(false); setRecoveryCodes([]); setRecoveryError(''); }}>
                  <span className="account-link-icon"><LockKeyhole size={17} /></span>
                  <span><strong>{t('password.change')}</strong><small>{t('account.passwordHint')}</small></span>
                  <ChevronRight size={16} />
                </button>
                <button type="button" className="account-link" onClick={() => { setPreferencesOpen(false); void openAudit(); }}>
                  <span className="account-link-icon"><ShieldCheck size={17} /></span>
                  <span><strong>{t('audit.title')}</strong><small>{t('account.auditHint')}</small></span>
                  <ChevronRight size={16} />
                </button>
                <button type="button" className="account-link" onClick={() => { setPreferencesOpen(false); setHistoryTransferOpen(true); }}>
                  <span className="account-link-icon"><Smartphone size={17} /></span>
                  <span><strong>{t('transfer.open')}</strong><small>{t('transfer.openHint')}</small></span>
                  <ChevronRight size={16} />
                </button>
                <button type="button" className="account-link" onClick={() => { setPreferencesOpen(false); openNotifications(); }}>
                  <span className="account-link-icon"><Bell size={17} /></span>
                  <span><strong>{t('presence.notificationSettings')}</strong><small>{t('account.notificationsHint')}</small></span>
                  <ChevronRight size={16} />
                </button>
                <div className="account-link account-language-row">
                  <span className="account-link-icon"><Settings2 size={17} /></span>
                  <span><strong>{t('language.label')}</strong></span>
                  <LanguageSwitch />
                </div>
              </section>
              <button type="button" className="account-signout" onClick={() => { setPreferencesOpen(false); void signOut(); }}><LogOut size={16} /> {t('nav.signOut')}</button>
            </div>
          </div>
        </div>
      </div>
    </Modal>}
    <div className={`oc-sheet-scrim${inboxDrawerOpen ? ' is-open' : ''}`} aria-hidden="true" onClick={() => { if (inboxDrawerOpen) setInboxOpen(false); }} />
    <div className={`oc-sheet-scrim${detailsDrawerOpen ? ' is-open' : ''}`} aria-hidden="true" onClick={() => { if (detailsDrawerOpen) setInfoOpen(false); }} />
    {isAndroidRuntime && androidSurface === 'list' && <header className="android-appbar">
      <button ref={androidMenuButtonRef} type="button" className="android-appbar-button" aria-label={t('android.openMenu')} aria-controls="oc-primary-rail" aria-expanded={androidDrawerOpen} onClick={() => { setActiveView('chat'); setPreferencesOpen(false); setAndroidDrawerOpen(true); }}><Menu size={22} /></button>
      <div className="android-appbar-title"><span>{t('android.chats')}</span><small>{wsConnected ? t('inbox.live') : t('inbox.reconnecting')}</small></div>
      <button type="button" className="android-appbar-button android-appbar-bell" aria-label={t('nav.notifications')} aria-expanded={notificationsOpen} onClick={toggleNotifications}><Bell size={20} />{notifications.some((item) => !item.read) && <i className="notification-badge" />}</button>
    </header>}
    {isAndroidRuntime && androidDrawerOpen && <div className="android-drawer-scrim" aria-hidden="true" onClick={() => setAndroidDrawerOpen(false)} />}
    {audioVideoSettingsOpen && <AudioVideoSettings devices={voiceCall.devices} audioInputId={voiceCall.audioInputId} audioOutputId={voiceCall.audioOutputId} videoInputId={voiceCall.videoInputId} remoteVolume={voiceCall.remoteVolume} callSoundsEnabled={voiceCall.callSoundsEnabled} callSoundsVolume={voiceCall.callSoundsVolume} audioProcessing={voiceCall.audioProcessing} videoQuality={voiceCall.videoQuality} onClose={() => setAudioVideoSettingsOpen(false)} onAudioInput={voiceCall.selectAudioInput} onAudioOutput={voiceCall.selectAudioOutput} onCamera={voiceCall.selectCamera} onVolume={voiceCall.changeRemoteVolume} onCallSoundsEnabled={voiceCall.setCallSoundsEnabled} onCallSoundsVolume={voiceCall.setCallSoundsVolume} playbackPreferences={playbackPreferences} onPlaybackPreference={updatePlaybackPreference} onProcessing={voiceCall.updateAudioProcessing} onQuality={voiceCall.changeVideoQuality} onRefresh={voiceCall.refreshDevices} onRecoverDevice={conversationId&&!activeCall?openDeviceRecovery:undefined} />}
    {auditOpen && <AuditModal entries={auditEntries} loading={auditLoading} error={auditError} currentUserId={authUser.id} onClose={() => setAuditOpen(false)} />}
    {passwordOpen && <PasswordModal current={passwordCurrent} next={passwordNew} saving={passwordSaving} error={passwordError} done={passwordDone} busy={recoveryBusy} recoveryError={recoveryError} recoveryCodes={recoveryCodes} onCurrent={setPasswordCurrent} onNext={setPasswordNew} onSubmit={() => void changePassword()} onGenerate={() => void generateRecoveryCodes()} onClose={() => setPasswordOpen(false)} />}
    {updatesOpen && <UpdatesModal loading={updateLoading} error={updateError} check={updateCheck} downloading={updateDownloading} downloadPath={updateDownloadPath} downloadError={updateDownloadError} onCheck={() => void checkUpdates()} onDownload={() => void downloadUpdate()} onLaunch={() => void launchUpdate()} onOpenRelease={() => void openUpdateRelease()} onClose={() => setUpdatesOpen(false)} />}
      {historyTransferOpen && <HistoryTransferModal onClose={() => setHistoryTransferOpen(false)} onImported={() => setConversationVersion((value) => value + 1)} />}
    {deviceRecoveryTarget&&currentDeviceRecovery(deviceRecoveryTarget)&&<DeviceRecoveryModal key={deviceRecoveryTarget.accountId+'|'+deviceRecoveryTarget.conversationId+'|'+deviceRecoveryTarget.epoch} accountId={deviceRecoveryTarget.accountId} conversationId={deviceRecoveryTarget.conversationId} isCurrent={()=>currentDeviceRecovery(deviceRecoveryTarget)} onClose={()=>setDeviceRecoveryTarget(null)} onPrepared={result=>finishDeviceRecovery(deviceRecoveryTarget,result)}/>}
    {safetyOpen && <SafetyModal loading={safetyLoading} error={safetyError} code={safetyCode} protocol={safetyProtocol} onReset={() => void resetE2eeSession()} onRecoverDevice={conversationId&&!activeCall?openDeviceRecovery:undefined} onClose={() => setSafetyOpen(false)} />}
    <nav ref={androidRailRef} tabIndex={-1} id="oc-primary-rail" className="icon-rail" aria-label={t('nav.main')} aria-hidden={isAndroidRuntime && !androidDrawerOpen ? true : undefined} inert={isAndroidRuntime && !androidDrawerOpen ? true : undefined} onClick={(event) => { if (isAndroidRuntime && (event.target as HTMLElement).closest('button')) setAndroidDrawerOpen(false); }}>
      <div className="rail-brand" role="img" aria-label="OpenCord"><img className="oc-logo-img" src="/opencord-icon.png" alt="" /></div>
      <div className="rail-group">
        <button type="button" className={`rail-item${activeView === 'chat' ? ' rail-item--active' : ''}`} aria-label={t('nav.messages')} title={t('nav.messages')} aria-current={activeView === 'chat' ? 'page' : undefined} onClick={() => { setActiveView('chat'); if (isAndroidRuntime) { if (activeCall) setCallMinimized(true); setInfoOpen(false); setAndroidScreen('list'); setAndroidDrawerOpen(false); } else if (inboxSheetModal) { setInfoOpen(false); setInboxOpen(true); } }}><MessageCircle size={19} /><i /></button>
        <button type="button" className={`rail-item${notificationsOpen ? ' rail-item--active' : ''}`} aria-label={t('nav.notifications')} title={t('nav.notifications')} aria-expanded={notificationsOpen} onClick={toggleNotifications}><Bell size={19} />{notifications.some((item) => !item.read) && <i className="notification-badge" />}</button>
      </div>
      <div className="rail-bottom">
        <button type="button" className={`rail-item${activeView === 'friends' ? ' rail-item--active' : ''}`} aria-label={t('friends.title')} title={t('friends.title')} onClick={() => void openFriends()}><Users size={18} /></button>
        <button type="button" className={`rail-item${activeView === 'community' ? ' rail-item--active' : ''}`} aria-label={t('nav.community')} title={t('nav.community')} onClick={openCommunity}><Radio size={18} /></button>
        <button type="button" className={`rail-item${activeView==="scheduled"?" rail-item--active":""}`} aria-label={locale==="ru"?"Запланированные сообщения":"Scheduled messages"} title={locale==="ru"?"Запланированные сообщения":"Scheduled messages"} aria-current={activeView==="scheduled"?"page":undefined} onClick={openScheduleView}><CalendarClock size={18}/></button>
        <button type="button" className={`rail-item${updatesOpen ? ' rail-item--active' : ''}`} aria-label={t('updates.title')} title={t('updates.title')} disabled={updateLoading} onClick={() => void checkUpdates()}><Download size={18} /></button>
        <button type="button" className={`rail-item${safetyOpen ? ' rail-item--active' : ''}`} aria-label={t('safety.title')} title={t('safety.title')} disabled={safetyLoading} onClick={() => void showSafetyNumber()}><ShieldCheck size={18} /></button>
        <button type="button" className={`rail-item${audioVideoSettingsOpen ? ' rail-item--active' : ''}`} aria-label={t('nav.settings')} title={t('nav.settings')} onClick={() => setAudioVideoSettingsOpen(true)}><Settings2 size={19} /></button>
        <div className="rail-statuses" role="group" aria-label={t('presence.myStatus')}>
          {[
            { id: 'online', label: t('presence.online'), hint: t('presence.available') },
            { id: 'busy', label: t('presence.busy'), hint: t('presence.muteNotifications') },
            { id: 'offline', label: t('presence.invisible'), hint: t('presence.showOffline') },
          ].map((item) => <button type="button" key={item.id} className={`rail-status rail-status--${item.id}${presence === item.id ? ' is-active' : ''}`} aria-label={item.label} aria-pressed={presence === item.id} title={`${item.label} — ${item.hint}`} onClick={() => void changePresence(item.id)}><StatusIndicator status={item.id === 'offline' ? 'invisible' : presenceTone(item.id === 'busy' ? 'dnd' : item.id)} label={item.label} /><span className="rail-status-label">{item.label}</span></button>)}
        </div>
        <span className="rail-divider" aria-hidden="true" />
        <button type="button" className={`rail-profile${preferencesOpen ? ' rail-profile--active' : ''}`} aria-label={t('nav.profile')} title={`${authUser.displayName} · ${presence}`} onClick={() => setPreferencesOpen((value) => !value)}><Avatar src={ownAvatarUrl ?? undefined} name={authUser.displayName} fallback={authUser.displayName.slice(0, 2).toUpperCase()} size="sm" /></button>
        <button type="button" className="rail-item" aria-label={t('nav.signOut')} title={t('nav.signOut')} disabled={authBusy} onClick={signOut}><LogOut size={17} /></button>
      </div>
    </nav>

    <aside ref={inboxPanelRef} id="oc-inbox-panel" tabIndex={-1} className={`inbox-panel oc-sheet${inboxSheetModal ? ' oc-sheet--overlay' : ''}${inboxOpen ? ' inbox-panel--open' : ''}`} aria-label={t('inbox.conversations')} aria-hidden={inboxSheetModal && !inboxOpen ? true : undefined} inert={inboxSheetModal && !inboxOpen ? true : undefined}>
      {inboxSheetModal && <button type="button" className="oc-sheet-close" aria-label={t('common.close')} title={t('common.close')} onClick={() => setInboxOpen(false)}><X size={16} /></button>}
      {inboxSheetModal && <div className="oc-sheet-grip oc-sheet-grip--inbox" aria-hidden="true" title={t('sheet.dragToClose')} {...inboxDrag} />}
      {!isAndroidRuntime && <div className="pc-sidebar-head">
        <div className="pc-sidebar-workspace">
          <img className="pc-sidebar-logo" src="/opencord-icon.png" alt="" />
          <div><strong>OpenCord</strong><small>{t('inbox.privateWorkspace')}</small></div>
          <ChevronDown size={15} aria-hidden="true" />
        </div>
        <div className="pc-channel-title"><span aria-hidden="true">#</span><strong>{t('inbox.directMessages')}</strong></div>
      </div>}
      {isAndroidRuntime && androidSurface==="list" && renderActiveCallBanner()}<label className="conversation-search"><Search size={15} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('inbox.search')} aria-label={t('inbox.search')} /></label>
      <div className="conversation-list-label"><span>{t('inbox.recent')}</span><span>{String(inboxList.length).padStart(2, '0')}</span></div>
      {inboxList.length ? <div className="conversation-list">
        {inboxList.map((item) => {
          const tone = presenceTone(item.peer.status);
          const itemName = item.peer.displayName || item.peer.username || t('peer.connecting');
          const opening=isAndroidRuntime&&chatOpening?.owner===authUser.id&&chatOpening.epoch===navigationEpochRef.current&&chatOpening.userId===item.peerId?chatOpening:null;
          const openItem = () => {
            if (performance.now() < conversationSuppressClickRef.current) return; if (!item.isActive) { void openFriendChat(item.peerId); return; } updateChatOpening(null);navigationEpochRef.current += 1; window.OpenCordPush?.clearPendingConversationId?.(); setMessagesLoading(false); setCallChatOpen(false); if (activeCall && item.peerId === voiceCall.call.peerId) setCallMinimized(false);
            setActiveView('chat'); nearBottomRef.current = true; scrollContextRef.current = '';
            if (inboxSheetModal) setInboxOpen(false);
            if (isAndroidRuntime) { setAndroidScreen('chat'); setAndroidDrawerOpen(false); setPreferencesOpen(false); }
          };
          return <button key={item.key} type="button" className={'conversation-card' + (item.isActive ? ' conversation-card--active' : '')} aria-current={item.isActive ? 'page' : undefined} aria-busy={Boolean(opening&&!opening.error)} onClick={openItem}
            onContextMenu={event => { event.preventDefault(); event.stopPropagation(); if (item.key !== 'current') { const pointer=(event.nativeEvent as PointerEvent).pointerType; if (pointer === 'touch' || pointer === 'pen' || performance.now() < conversationSuppressClickRef.current) conversationMenuArmedRef.current=false; else conversationMenuArmedRef.current=true; setConversationMenu({id:item.key,name:itemName}); } }}
            onPointerDown={event => { conversationSuppressClickRef.current=0; if (event.pointerType === 'mouse' || item.key === 'current') return; if (conversationPressRef.current) clearTimeout(conversationPressRef.current.timer); const element=event.currentTarget, pointerId=event.pointerId; const timer = window.setTimeout(() => { conversationSuppressClickRef.current = Number.POSITIVE_INFINITY; conversationMenuArmedRef.current=false; try { element.setPointerCapture(pointerId); } catch { /* fresh-action guard remains */ } setConversationMenu({id:item.key,name:itemName}); conversationPressRef.current = null; }, 500); conversationPressRef.current = {timer,x:event.clientX,y:event.clientY}; }}
            onPointerMove={event => { const press = conversationPressRef.current; if (press && Math.hypot(event.clientX-press.x,event.clientY-press.y) > 12) {clearTimeout(press.timer); conversationPressRef.current=null;} }}
            onPointerUp={() => {if(conversationSuppressClickRef.current === Number.POSITIVE_INFINITY) conversationSuppressClickRef.current=performance.now()+100; if (conversationPressRef.current) clearTimeout(conversationPressRef.current.timer); conversationPressRef.current=null;}}
            onPointerCancel={() => {if(conversationSuppressClickRef.current === Number.POSITIVE_INFINITY) conversationSuppressClickRef.current=performance.now()+100; if (conversationPressRef.current) clearTimeout(conversationPressRef.current.timer); conversationPressRef.current=null;}}>
            <div className="conversation-card-avatar"><Avatar src={avatarFor(item.peerId)} name={itemName} size="md" status={tone} showStatus={isAndroidRuntime} /></div>
            <div className="conversation-card-main"><div className="conversation-card-title"><strong>{conversationPreferences[item.key]?.pinned && <Pin size={12} aria-label={t('chat.pinned')} />} {itemName}</strong><DevBadge username={item.peer.username} /><time>{item.time}</time></div><p>{opening?<span role={opening.error?'alert':'status'} title={opening.error}>{opening.error?t('chat.openRetry'):t('chat.opening')}</span>:item.preview || t('inbox.noMessages')}</p><div className="conversation-card-status"><StatusIndicator status={tone} label={presenceLabel(tone)} />{presenceLabel(tone)}</div></div>
          </button>;
        })}
      </div> : <div className="inbox-empty"><Search size={18} /><span>{t('inbox.notFound')}</span></div>}
      {showNotifyPrompt && <section className="pc-notify-prompt" aria-label={t('onboarding.notifyTitle')}>
        <div className="pc-notify-icon"><Bell size={17} /></div>
        <div className="pc-notify-copy"><strong>{t('onboarding.notifyTitle')}</strong><p>{t('onboarding.notifyBody')}</p></div>
        <div className="pc-notify-actions">
          <button type="button" className="pc-notify-skip" onClick={dismissNotifyPrompt}>{t('onboarding.notifyLater')}</button>
          <button type="button" className="pc-notify-allow" onClick={() => { dismissNotifyPrompt(); openNotifications(); }}>{t('onboarding.notifySettings')}</button>
        </div>
        <Hand size={26} className="pc-notify-hand" aria-hidden="true" />
      </section>}
      <div className="inbox-footer"><div className="footer-plan"><ShieldCheck size={16} /><span>{wsConnected ? t('inbox.live') : t('inbox.reconnecting')}</span><span className={wsConnected ? "secure-dot" : "secure-dot secure-dot--offline"} /></div><button type="button" className="footer-user" title={t('account.open')} aria-label={t('account.open')} onClick={() => setPreferencesOpen(true)}><Avatar src={ownAvatarUrl ?? undefined} name={authUser.displayName} fallback={authUser.displayName.slice(0, 2).toUpperCase()} size="md" status={presence === 'offline' ? 'invisible' : presence === 'busy' ? 'do-not-disturb' : presenceTone(authUser.status)} /><div><strong>{authUser.displayName}</strong><DevBadge username={authUser.username} /><span>{t(presence === 'online' ? 'presence.online' : presence === 'busy' ? 'presence.busy' : 'presence.invisible')}</span></div><ChevronDown size={15} /></button></div>
    </aside>

    <section className={`conversation-stage${featureViewOpen ? ' conversation-stage--feature' : ''}`} aria-label={featureViewOpen ? undefined : t('chat.stageAria', { name: peerName })}>
      {communityMounted && <div className="oc-feature-host" hidden={!featureViewOpen || activeView !== 'community'}>{isAndroidRuntime && featureViewOpen && activeView==="community" && renderActiveCallBanner()}<P2PView directMediaActive={Boolean(activeCall)} playbackPreferences={sequencePreferences} visible={featureViewOpen && activeView==="community"} key={scheduleScope} account={{ id: authUser.id, username: authUser.username, displayName: authUser.displayName }} friends={friendsOverview?.friends??[]} controls={communityReceipts} selectedInviteId={selectedCommunityInvite} onSelectedInviteHandled={messageId=>setSelectedCommunityInvite(current=>current===messageId?null:current)} onControlsChanged={()=>{void reloadCommunityControls(); void loadConversationsRef.current();}} onForwardEndpoint={setForwardCommunity} onForwardRequest={requestForward} onScheduleEndpoint={setCommunityScheduleEndpoint} onScheduleRequest={(roomId,label,text,onSaved)=>setScheduleEditor({target:{kind:"community",roomId,channelId:null},label,initialText:text,scope:scheduleScope,onSaved})} onClose={() => setActiveView('chat')} /></div>}
      {featureViewOpen && activeView==='scheduled' && <div className="oc-feature-host">{isAndroidRuntime&&renderActiveCallBanner()}<ScheduledMessagesView items={scheduled.items} loading={scheduled.loading} loadError={scheduled.loadError} onRefresh={()=>void scheduled.refresh()} targetLabel={scheduleLabel} onBack={()=>{setActiveView('chat');if(isAndroidRuntime)setAndroidScreen('list');}} onEdit={item=>setScheduleEditor({target:item.target,label:item.targetLabel||scheduleLabel(item.target),initialText:item.text,editing:item,scope:scheduleScope})} onPause={item=>scheduled.setState(item,'paused')} onResume={item=>scheduled.setState(item,'active')} onCancel={item=>scheduled.setState(item,'cancelled')} onDelete={scheduled.remove}/></div>}
      {featureViewOpen && activeView === 'friends' && <div className="oc-feature-host">{isAndroidRuntime && renderActiveCallBanner()}<FriendsView username={authUser.username} onQr={value => void addFriendFromQr(value)} overview={friendsOverview} query={friendsQuery} results={friendsResults} error={friendsError} loading={friendsLoading} onQuery={setFriendsQuery} onSearch={() => void searchFriends()} onAction={(command, userId) => void friendAction(command, userId)} avatarFor={avatarFor} onClose={() => setActiveView('chat')} /></div>}
      {featureViewOpen && activeView === 'notifications' && <div className="oc-feature-host">{isAndroidRuntime && renderActiveCallBanner()}<NotificationsView notifications={notifications} notifyMessages={notifyMessages} notifyCalls={notifyCalls} notifySounds={notifySounds} soundPreferences={uiSoundPreferences} onUpdateNotification={updateNotification} onVolume={setUiSoundVolume} onCategory={setUiSoundCategory} onMarkRead={markNotificationsRead} onClose={() => setActiveView('chat')} /></div>}
      <header className="stage-header">
        {isAndroidRuntime && <button type="button" className="android-back" aria-label={t('android.backToChats')} onClick={() => { if (callChatVisible) { setCallChatOpen(false); return; } if (activeCall) setCallMinimized(true); setAndroidScreen('list'); setAndroidDrawerOpen(false); setInboxOpen(false); setInfoOpen(false); }}><ArrowLeft size={20} /></button>}
        {inboxSheetModal && <button ref={inboxTriggerRef} type="button" className={`stage-action stage-conversations${inboxOpen ? ' stage-action--selected' : ''}`} aria-label={t('inbox.conversations')} title={t('inbox.conversations')} aria-controls="oc-inbox-panel" aria-expanded={inboxOpen} onClick={() => { setInfoOpen(false); setInboxOpen((value) => !value); }}><PanelLeft size={18} /></button>}
        {!isAndroidRuntime && <span className="pc-dm-glyph" aria-hidden="true">@</span>}
        <button type="button" className="stage-identity stage-profile-trigger" aria-label={`${t('profile.viewPeer')}: ${peerName}`} aria-describedby="stage-peer-presence" aria-haspopup="dialog" disabled={!peer} onClick={() => void openPeerProfile()}><span className="stage-avatar"><Avatar src={peerAvatarUrl ?? undefined} name={peerName} size="md" status={peerStatus} showStatus={false} /></span><span className="stage-id-text"><span className="stage-name"><span className="stage-peer-name">{peerName}</span> <DevBadge username={peer?.username} />{showOfficialRole&&rolesForUsername(peer?.username).length>0&&<span className="verified-mark" title={t('peer.officialRole')} aria-label={t('peer.officialRole')} role="img"><Check size={10} /></span>}</span><span id="stage-peer-presence" className="stage-presence" title={[peerStatusLabel,peerLastSeenLabel&&t('peer.lastSeen',{time:peerLastSeenLabel}),peer?.username||t('peer.privateContact')].filter(Boolean).join(' · ')}>
          <StatusIndicator status={peerStatus} label={peerStatusLabel} />
          {isAndroidRuntime ? <>
            <span className="stage-presence-label">{peerStatus==='offline'&&peerLastSeenLabel?t('peer.lastSeen',{time:peerLastSeenLabel}):peerStatusLabel}</span>
            <span className="stage-presence-handle"><span aria-hidden="true">·</span><span>{peer?.username||t('peer.privateContact')}</span></span>
          </> : <>{peerStatusLabel}{peerLastSeenLabel ? <> <span className="presence-separator">·</span> {t('peer.lastSeen', { time: peerLastSeenLabel })}</> : null} <span className="presence-separator">·</span> {peer?.username||t('peer.privateContact')}</>}</span></span></button>
        <div className="stage-actions"><button className="stage-action" aria-label={t('chat.startCall')} title={t('chat.startCall')} disabled={voiceCall.call.status !== 'idle'} onClick={() => void voiceCall.start()}><Phone size={17} /></button><span className="stage-action-divider" /><button ref={detailsTriggerRef} className={infoOpen ? 'stage-action stage-action--selected' : 'stage-action'} aria-label={t('chat.toggleDetails')} title={t('chat.toggleDetails')} aria-controls="oc-details-panel" aria-expanded={infoOpen} onClick={() => { setInboxOpen(false); setInfoOpen((value) => !value); }}><Info size={18} /></button></div>
      </header>
      {voiceCall.call.status !== 'idle' && <div className={`call-stage${callChatVisible ? ' is-chat-open' : ''}${!displayCall ? ' call-stage--minimized' : ''}`}>
        <div className="call-stage-main">
          <CallPanel displayCall={displayCall} avatarUrl={avatarFor(voiceCall.call.peerId)} isAndroidRuntime={isAndroidRuntime} contactName={voiceCall.call.peerId === peer?.id ? peerName : conversations?.find(item => item.peer.id === voiceCall.call.peerId)?.peer.displayName || t('peer.connecting')} status={voiceCall.call.status} error={voiceCall.call.error} muted={voiceCall.muted} cameraEnabled={voiceCall.cameraEnabled} onSwitchCamera={() => void voiceCall.switchCamera()} androidAudioRoute={voiceCall.androidAudioRoute} androidActualAudioRoute={voiceCall.androidActualAudioRoute} androidRoutePending={voiceCall.androidRoutePending} androidRouteError={voiceCall.androidRouteError} onAudioRoute={voiceCall.selectAndroidAudioRoute} remoteVolume={voiceCall.remoteVolume} onRemoteVolume={voiceCall.changeRemoteVolume} remoteHasVideo={voiceCall.remoteHasVideo} cameraWarning={voiceCall.cameraError} screenSharing={voiceCall.screenSharing} screenAudioEnabled={voiceCall.screenAudioEnabled} screenAudioVolume={voiceCall.screenAudioVolume} screenAudioAvailable={voiceCall.screenAudioAvailable} screenAudioWarning={voiceCall.screenAudioWarning} screenQualityLabel={voiceCall.screenQualityLabel} pingMs={voiceCall.pingMs} remoteScreenActive={remoteScreenActive} remoteScreenAudioActive={voiceCall.remoteScreenAudioActive} remoteScreenVolume={voiceCall.remoteScreenVolume} onRemoteScreenVolumeChange={voiceCall.changeRemoteScreenVolume} remoteScreenAudioRef={voiceCall.remoteScreenAudioRef} chatOpen={callChatOpen} unreadChatCount={callChatUnread} onScreenAudioEnabledChange={voiceCall.setScreenAudioEnabled} onScreenAudioVolumeChange={voiceCall.changeScreenAudioVolume} remoteAudioRef={voiceCall.remoteAudioRef} remoteVideoRef={voiceCall.remoteVideoRef} localVideoRef={voiceCall.localVideoRef} onAccept={() => void voiceCall.accept()} onReject={() => void voiceCall.reject()} onToggleMute={voiceCall.toggleMute} onToggleCamera={() => void voiceCall.toggleCamera()} onToggleScreenShare={() => { if (voiceCall.screenSharing) void voiceCall.stopScreenShare(); else void voiceCall.startScreenShare().catch((error) => announce(error instanceof Error ? error.message : String(error))); }} onToggleChat={toggleCallChat} onOpenSettings={()=>setAudioVideoSettingsOpen(true)} onEndCall={() => void voiceCall.end()} remotePhase={remotePhase} remoteGranted={remoteGranted} remoteIncoming={remoteIncoming} remoteSelection={remoteSelection} remoteFileBusy={uploading} onRemoteRequest={() => void requestRemoteControl()} onRemoteStop={() => void stopRemoteControl()} onRemoteSelectionChange={(key, enabled) => setRemoteSelection((current) => ({ ...current, [key]: enabled }))} onRemoteAllow={() => void grantRemoteControl()} onRemoteDeny={() => void denyRemoteControl()} onRemoteSendFile={() => void uploadAttachment()} onRemoteInput={sendRemoteInput} />
        </div>
        {callChatVisible && <>
          <div className={`call-chat-resizer${callChatResizing ? ' is-dragging' : ''}`} role="separator" aria-label={t('chat.resizeChat')} aria-orientation="vertical" aria-valuemin={280} aria-valuemax={620} aria-valuenow={callChatWidth} tabIndex={0} onPointerDown={beginCallChatResize} onKeyDown={onCallChatResizeKeyDown} />
          <CallChatPanel avatarUrl={peerAvatarUrl} contactName={peerName} width={callChatWidth} messages={visibleMessages} messagesLoading={messagesLoading} messagesError={localizeError(messagesError)} currentUserId={authUser.id} attachmentsByMessage={attachmentsByMessage} attachmentPreviews={attachmentPreviews} bindPlayback={bindPlayback} scrollRef={callChatScrollRef} composer={renderChatComposer()} pinnedBar={renderPinnedBar()} pinnedIds={pinnedIds} renderMessageContent={m=>renderProtected(m)??renderCommunityMessage(m)} selectedIds={selectedIds} onSelect={selectMessage} canCopy={m=>Boolean(mayForward(m))} onMessageContextMenu={openMessageMenu} onMessageKeyDown={openMessageMenuFromKeyboard} onMessagePointerDown={startMessageLongPress} onMessagePointerMove={moveMessageLongPress} onMessagePointerUp={endMessageSwipe} onMessagePointerCancel={()=>endMessageSwipe()} onClose={() => setCallChatOpen(false)} onReply={beginReply} onReaction={(message, emoji) => void toggleReaction(message, emoji)} onDownloadAttachment={(attachment) => void downloadAttachment(attachment)} onPreviewAttachment={(url, name) => setSelectedPreview({ url, name })} />
        </>}
      </div>}
      {!displayCall && <>{isAndroidRuntime && androidSurface==="chat" && renderActiveCallBanner()}
        {renderPinnedBar()}
        <div className="stage-timeline"><div className="stage-scroll" ref={scrollRef} aria-live="polite" onScroll={event=>onTimelineScroll(event.currentTarget)} onPointerDownCapture={event=>settleJumpScroll(event.currentTarget,true)} onWheel={event=>settleJumpScroll(event.currentTarget,true)} onKeyDownCapture={event=>{if(["ArrowUp","ArrowDown","PageUp","PageDown","Home","End"," "].includes(event.key))settleJumpScroll(event.currentTarget,true);}}>
          <div className="day-marker"><span /> <b>{messages.length ? formatMessageDate(messages[0].createdAt) : t('chat.dayFallback')}</b> <span /></div>
          <div className="chat-intro"><div className="intro-kicker">{t('chat.introKicker')} <span>— {t('chat.introKickerSuffix')}</span></div><h2>{messages.length ? <>{t('chat.introTitleLine1')}<br /><em>{t('chat.introTitleLine2')}</em></> : <>{t('chat.introTitleEmptyLine1')}<br /><em>{t('chat.introTitleEmptyLine2')}</em></>}</h2><p>{messages.length ? t('chat.introText', { name: peerName }) : t('chat.introTextEmpty', { name: peerName })}</p></div>
          {hasMoreHistory && !messagesLoading && <button type="button" className="load-older-button" disabled={historyLoading} onClick={() => loadOlderHistoryRef.current()}>{historyLoading ? t('common.loading') : t('chat.loadOlder')}</button>}<div className="message-stream">{messagesLoading && <div className="message-state">{t('chat.loadingConversation')}</div>}{messagesError && <div className="message-state message-state--error">{localizeError(messagesError)}</div>}{!messagesLoading && !messagesError && !needsFriend && messages.length === 0 && <div className="message-state">{t('chat.noMessagesYet')}</div>}{needsFriend && !messages.length && <div className="message-state message-state--friend">{t('chat.needsFriend')} <button type="button" className="oc-btn" onClick={() => setActiveView('friends')}>{t('chat.openFriends')}</button></div>}{visibleMessages.map((message, index) => <article key={message.id} id={`message-${message.id}`} className={`stream-message${selectedIds?.includes(message.id)?" is-multi-selected":""}${message.mine ? ' stream-message--mine' : ''}${message.pending ? ' stream-message--pending' : ''}`} onMouseEnter={() => setDismissedHoverActionsFor(null)} onMouseLeave={() => setDismissedHoverActionsFor((current) => current === message.id ? null : current)} tabIndex={message.deletedAt||message.messageLifecycle?undefined:0} onKeyDown={event=>openMessageMenuFromKeyboard(event,message)} onContextMenu={(event) => openMessageMenu(event, message)} onPointerDown={(event) => startMessageLongPress(event, message)} onPointerMove={moveMessageLongPress} onPointerUp={endMessageSwipe} onPointerCancel={() => endMessageSwipe()} onPointerLeave={event => { if (!messageSwipeOriginRef.current?.locked && event.pointerType === "mouse") endMessageSwipe(); }}>
            {selectedIds!==null&&mayForward(message)&&<SelectionToggle checked={selectedIds.includes(message.id)} onChange={()=>selectMessage(message)}/>}<span className="reply-swipe-indicator" aria-hidden="true"><Reply size={18}/></span><Avatar src={message.mine ? ownAvatarUrl ?? undefined : peerAvatarUrl ?? undefined} name={message.mine ? authUser.displayName : peerName} size="sm" className="stream-avatar" />
            <div className={`stream-message-body${hasMessageArrivalMotion(message) ? ' stream-message-body--arrival' : ''}`}>{!message.messageLifecycle&&message.replyToMessageId && (() => { const original = messages.find((item) => item.id === message.replyToMessageId); const author = message.replyToAuthor || (original ? (original.mine ? authUser.displayName : peerName) : t('chat.originalMessage')); const preview = original?.messageLifecycle?t('chat.protectedMessage'):e2eeDisplayText(message.replyToContent ?? (original ? messagePreview(original) : t('chat.originalUnavailable'))); return <div className="message-reply-preview"><Reply size={12}/><span className="message-reply-content"><b>{author}</b><span>{preview}</span></span></div>; })()}{(index === 0 || messages[index - 1]?.mine !== message.mine) && <div className="stream-author">{message.mine ? authUser.displayName : peerName} <DevBadge username={message.mine ? authUser.username : peer?.username} /> <span>·</span> <time>{message.time}</time></div>}{!message.messageLifecycle&&(attachmentsByMessage[message.id]?.length ?? 0) > 0 ? <div className="attachment-list"><ForwardedLabel metadata={message.forwarded}/>{attachmentsByMessage[message.id]?.map((attachment) => {
              const isImage = attachment.mimeType.startsWith('image/');
              const isVideo = attachment.mimeType.startsWith('video/');
              const isAudio = attachment.mimeType.startsWith('audio/');
              const AttachmentIcon = isImage ? FileImage : isVideo ? Film : isAudio ? Mic : File;
              const preview = attachmentPreviews[attachment.id];
              return <div className={`attachment-card${(preview || isDeferredRecordedVideo(attachment)) ? ' attachment-card--preview' : ''}`} key={attachment.id}>
                {preview && isImage ? <button className="attachment-image-preview" onClick={() => setSelectedPreview({ url: preview, name: attachment.originalFilename })} title={t('chat.openImage')}>
                  <img src={preview} alt={attachment.originalFilename} loading="lazy" />
                </button> : preview && isVideo ? <MediaPlayer className="attachment-video-preview" src={preview} kind="video" label={attachment.originalFilename} playback={bindPlayback(attachment)}/> : preview && isAudio ? <MediaPlayer className="attachment-audio-preview" src={preview} kind="audio" label={attachment.originalFilename} playback={bindPlayback(attachment)}/> : isDeferredRecordedVideo(attachment) ? <DeferredRecordedVideo attachment={attachment} accountId={authUser.id} playback={bindPlayback(attachment)}/> : <span className="attachment-icon"><AttachmentIcon size={20} /></span>}
                <span className="attachment-info"><strong title={attachment.originalFilename}>{isAudio && attachment.originalFilename.startsWith('voice-') ? t('chat.voiceMessage') : isVideo && attachment.originalFilename.startsWith('video-message-') ? t('chat.videoMessage') : attachment.originalFilename}</strong><small>{formatBytes(attachment.sizeBytes)} · {isImage ? t('chat.kind.image') : isVideo ? t('chat.kind.video') : t('chat.kind.file')}{(isImage || isVideo) && !preview && !isDeferredRecordedVideo(attachment) && attachment.sizeBytes > 20 * 1024 * 1024 ? ` · ${t('chat.previewUnavailable')}` : ''}</small></span>
                <button className="attachment-download" title={t('chat.downloadFile')} aria-label={t('chat.downloadNamed', { name: attachment.originalFilename })} onClick={() => void downloadAttachment(attachment)}><Download size={16} /></button>
              </div>;
            })}</div> : editingMessageId === message.id ? <form className="message-edit-form" onSubmit={(event) => { event.preventDefault(); void saveEdit(); }}><textarea value={editingDraft} autoFocus onChange={(event) => setEditingDraft(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') { setEditingMessageId(null); setEditingDraft(''); } }} /><div><button type="button" onClick={() => { setEditingMessageId(null); setEditingDraft(''); }}>{t('common.cancel')}</button><button type="submit" disabled={!editingDraft.trim()}>{t('chat.save')}</button></div></form> : <div className={`stream-bubble${message.deletedAt ? ' stream-bubble--deleted' : ''}`} onContextMenu={(event) => openMessageMenu(event, message)}>{renderProtected(message)??renderCommunityMessage(message)??<><ForwardedLabel metadata={message.forwarded}/>{e2eeDisplayText(message.text)}</>}</div>}{message.reactions.length > 0 && <div className="message-reactions">{Object.entries(message.reactions.reduce<Record<string, { count: number; mine: boolean }>>((acc, reaction) => { const item = acc[reaction.emoji] || { count: 0, mine: false }; item.count += 1; item.mine = item.mine || reaction.userId === authUser.id; acc[reaction.emoji] = item; return acc; }, {})).map(([emoji, data]) => <button key={emoji} className={`message-reaction${data.mine ? ' message-reaction--mine' : ''}`} onClick={() => void toggleReaction(message, emoji)} title={t('chat.reactionToggle')}>{emoji}<span>{data.count}</span></button>)}</div>}
              <div hidden={Boolean(message.messageLifecycle)} className={`message-hover-actions${dismissedHoverActionsFor === message.id ? ' message-hover-actions--dismissed' : ''}`}><button title={t('chat.reply')} aria-label={t('chat.reply')} onClick={(event) => { event.currentTarget.blur(); setDismissedHoverActionsFor(message.id); beginReply(message); }}><Reply size={13}/></button>{['👍','❤️','😂'].map((emoji) => <button key={emoji} title={t('chat.reactionLabel', { emoji })} aria-label={t('chat.reactionLabel', { emoji })} onClick={(event) => { event.currentTarget.blur(); setDismissedHoverActionsFor(message.id); void toggleReaction(message, emoji); }}>{emoji}</button>)}</div>
              <div className="stream-meta">{conversationId && conversationPreferences[conversationId]?.pinnedMessageIds.includes(message.id) && <Pin size={13} aria-label={t('chat.pinned')}/>}<time>{message.time}</time>{message.editedAt && !message.deletedAt && <span className="message-edited-label">{t('chat.edited')}</span>}{message.mine && !message.deletedAt && (message.pending ? <span className="message-receipt-state">{t('chat.pending')}</span> : <span className="message-receipt-state">{message.receipts.some((receipt) => receipt.readAt) ? t('chat.read') : message.receipts.some((receipt) => receipt.deliveredAt) ? t('chat.delivered') : t('chat.sent')}</span>)}</div></div>
          </article>)}</div>
        </div>
        <button type="button" className="jump-to-bottom" data-visible={showJumpToBottom?"true":"false"} disabled={!showJumpToBottom} aria-hidden={!showJumpToBottom} tabIndex={showJumpToBottom?0:-1} onClick={jumpToLatest}>{t('chat.jumpToBottom')}</button>
        </div>{renderChatComposer()}
      </>}
    </section>

    {peerProfile && peerProfile.id===peer?.id && <PeerProfileModal profile={peerProfile} avatarUrl={peerAvatarUrl} bannerUrl={peerBannerUrl} error={peerProfileError} onClose={closePeerProfile} />}
    <aside ref={detailsPanelRef} id="oc-details-panel" tabIndex={-1} className={`context-panel oc-sheet${detailsModal ? ' oc-sheet--overlay' : ''}${infoOpen ? ' context-panel--open' : ''}`} role={detailsModal ? 'dialog' : undefined} aria-modal={detailsModal && infoOpen && !callChatVisible ? true : undefined} aria-label={t('chat.details')} aria-hidden={!infoOpen} inert={!infoOpen ? true : undefined}>
      {detailsModal && <div className="oc-sheet-grip oc-sheet-grip--details" aria-hidden="true" title={t('sheet.dragToClose')} {...detailsDrag} />}
      <div className="context-scroll">
      <div className="context-header"><span>{t('chat.details')}</span><button className="plain-icon" aria-label={t('common.close')} onClick={() => setInfoOpen(false)}><X size={16} /></button></div>
      <div className="context-profile"><div className="context-profile-orbit"><Avatar src={peerAvatarUrl ?? undefined} name={peerName} size="xl" status={peerStatus} showStatus={false} /></div><h2>{peerName} <DevBadge username={peer?.username} /></h2><p><StatusIndicator status={peerStatus} label={peerStatusLabel} />{peerStatusLabel}</p><div className="context-profile-note">{peer?.username || t('peer.privateContact')}</div></div>
      {conversationId && Boolean(conversationPreferences[conversationId]?.pinnedMessageIds.length) && <section className="context-section"><h3>{t('chat.pinnedMessages')}</h3>{conversationPreferences[conversationId].pinnedMessageIds.map(id => { const message = messages.find(item => item.id === id); const preview=pinnedPreviewById[id]; return <p key={id} className="context-pinned-preview">{message ? messagePreview(message) : preview ? e2eeDisplayText(preview.content) : preview===null ? t('chat.originalUnavailable') : t('chat.pinLoading')}</p>; })}</section>}
      {conversationId && <div className="conversation-pref-actions">
        <button type="button" className="oc-btn" onClick={() => void toggleConversationPin()} disabled={prefsBusy}>{conversationPreferences[conversationId]?.pinned ? <PinOff size={16}/> : <Pin size={16}/>} {t(conversationPreferences[conversationId]?.pinned ? 'chat.unpinConversation' : 'chat.pinConversation')}</button>
        <button type="button" className="oc-btn oc-btn--danger" disabled={prefsBusy || uploading || sending || outbox.some(item => item.conversationId === conversationId)} onClick={() => { setClearHistoryError(''); setClearHistoryConfirm({id:conversationId,scope:'mine'}); }}><Trash2 size={16}/> {t('chat.clearHistory')}</button>
        <button type="button" className="oc-btn oc-btn--danger" disabled={prefsBusy || uploading || sending || outbox.some(item => item.conversationId === conversationId)} onClick={() => { setClearHistoryError(''); setClearHistoryConfirm({id:conversationId,scope:'both'}); }}><Trash2 size={16}/> {t('chat.clearBoth')}</button>
      </div>}
      <div className="context-section context-gallery"><div className="context-section-heading"><span>{t('chat.sharedSpace')}</span></div>
        <button type="button" className="shared-stat shared-stat-action" disabled={!conversationId} onClick={()=>openGallery('all')}><span className="shared-stat-icon"><Paperclip size={17}/></span><span><strong>{t('gallery.open')}</strong><small>{t('gallery.openHint')}</small></span><ChevronRight size={17}/></button>
        <button type="button" className="shared-stat shared-stat-action" disabled={!conversationId} onClick={()=>openGallery('files')}><span className="shared-stat-icon"><FileText size={16}/></span><span><strong>{t('chat.files')}</strong><small>{t('gallery.openHint')}</small></span><ChevronRight size={17}/></button>
        <button type="button" className="shared-stat shared-stat-action" disabled={!conversationId} onClick={()=>openGallery('media')}><span className="shared-stat-icon"><ImageIcon size={16}/></span><span><strong>{t('chat.media')}</strong><small>{t('chat.mediaHint')}</small></span><ChevronRight size={17}/></button>
      </div>
      <div className="context-section context-security"><div className="context-section-heading"><span>{t('chat.connection')}</span></div><div className="security-card"><ShieldCheck size={17} /><div><strong>{t('chat.privateConnection')}</strong><small>{t('chat.privateConnectionHint')}</small></div></div><button type="button" className="context-safety-btn" disabled={safetyLoading} onClick={() => void showSafetyNumber()}><ShieldCheck size={14} /><span>{t('safety.title')}</span></button></div>
      <div className="context-bottom"><span>OPENCORD / 01</span><span>{locale==="ru"?"СОЗДАНО ДЛЯ ДВОИХ":"MADE FOR TWO"}</span></div>
      </div>
    </aside>
    {messageMenu && (() => {
      const selected = messages.find((item) => item.id === messageMenu.id);
      if (!selected || selected.deletedAt) return null;
      const closeMenuThenReact = (emoji: string) => { setMessageMenu(null); void toggleReaction(selected, emoji); };
      return <>
        {isAndroidRuntime && <div className="message-menu-scrim" aria-hidden="true" onPointerDown={() => {messageMenuArmedRef.current=true;suppressClickUntilRef.current=0;}} onClick={() => { if (messageMenuArmedRef.current && performance.now() >= suppressClickUntilRef.current) setMessageMenu(null); }} />}
        <div className={`message-context-menu${isAndroidRuntime ? ' message-context-menu--sheet' : ''}${messageMenu.emojiOpen ? ' is-emoji-open' : ''}`} style={isAndroidRuntime ? undefined : { left: messageMenu.x, top: messageMenu.y }} onPointerDownCapture={() => {messageMenuArmedRef.current=true;}} onKeyDownCapture={event=>{if(event.key==="Enter"||event.key===" ")messageMenuArmedRef.current=true;}} onClickCapture={event=>{if(!messageMenuArmedRef.current){event.preventDefault();event.stopPropagation();}}} onClick={(event) => event.stopPropagation()} role="menu" aria-label={t('chat.messageActions')}>
          {isAndroidRuntime && <span className="message-menu-grip" aria-hidden="true" />}
          <div className="message-menu-reactions" role="group" aria-label={t('chat.quickReactions')}>
            {['👍', '❤️', '🔥', '😂', '🎉', '👀'].map((emoji) => <button type="button" key={emoji} className="message-menu-reaction" aria-label={t('chat.reactionLabel', { emoji })} autoFocus={emoji === '👍'} onClick={() => closeMenuThenReact(emoji)}>{emoji}</button>)}
            <button type="button" className="message-menu-reaction message-menu-more" aria-label={t('chat.moreReactions')} aria-expanded={messageMenu.emojiOpen} onClick={() => setMessageMenu((current) => current ? { ...current, emojiOpen: !current.emojiOpen } : current)}><Smile size={16} /></button>
          </div>
          {messageMenu.emojiOpen && <div className="message-menu-emoji-grid" role="group" aria-label={t('chat.moreReactions')}>
            {EMOJI_CHOICES.map((emoji) => <button type="button" key={emoji} aria-label={t('chat.reactionLabel', { emoji })} onClick={() => closeMenuThenReact(emoji)}>{emoji}</button>)}
          </div>}
          <div className="message-menu-actions">
            {mayForward(selected)&&<button type="button" role="menuitem" data-testid="select-message-menu" onClick={()=>selectMessage(selected)}>{locale==="ru"?"Выбрать сообщения":"Select messages"}</button>}{copyTextForMessage(selected)!==null && <button type="button" role="menuitem" onClick={()=>{const text=copyTextForMessage(selected);setMessageMenu(null);if(text!==null)void copyUserMessage(text).then(()=>announce(t('toast.messageCopied')),()=>announce(t('toast.messageCopyFailed')));}}><Copy size={15}/> {t('chat.copyMessage')}</button>}
            {!selected.pending && !selected.deletedAt && <button type="button" role="menuitem" disabled={prefsBusy} onClick={() => void togglePinnedMessage(selected)}>{conversationId && conversationPreferences[conversationId]?.pinnedMessageIds.includes(selected.id) ? <PinOff size={15}/> : <Pin size={15}/>} {t(conversationId && conversationPreferences[conversationId]?.pinnedMessageIds.includes(selected.id) ? 'chat.unpinMessage' : 'chat.pinMessage')}</button>}
            <button type="button" role="menuitem" onClick={() => beginReply(selected)}><Reply size={15} /> {t('chat.reply')}</button>
            {selected.mine && (attachmentsByMessage[selected.id]?.length ?? 0) === 0 && <button type="button" role="menuitem" onClick={() => { setEditingMessageId(selected.id); setEditingDraft(selected.text); setMessageMenu(null); }}><Pencil size={15} /> {t('chat.edit')}</button>}
            {selected.mine && <button type="button" role="menuitem" className="message-context-delete" onClick={() => { setDeleteConfirmMessageId(selected.id); setMessageMenu(null); }}><Trash2 size={15} /> {t('chat.delete')}</button>}
            <button type="button" role="menuitem" className="message-menu-cancel" onClick={() => setMessageMenu(null)}>{t('common.cancel')}</button>
          </div>
        </div>
      </>;
    })()}
    {scheduleEditor&&scheduleEditor.scope===scheduleScope&&<ScheduleMessageDialog key={scheduleEditor.editing?.id??`${scheduleEditor.label}:${scheduleEditor.initialText}`} target={scheduleEditor.target} targetLabel={scheduleEditor.label} initialText={scheduleEditor.initialText} editing={Boolean(scheduleEditor.editing)} initialDraft={scheduleEditor.editing?{target:scheduleEditor.editing.target,text:scheduleEditor.editing.text,dueAt:Math.max(scheduleEditor.editing.nextDueAt??nextInitialDue(),nextInitialDue(Date.now()-4*60_000)),intervalMinutes:scheduleEditor.editing.intervalMinutes}:undefined} onClose={()=>setScheduleEditor(null)} onSave={saveSchedule}/>}
    {galleryTarget && galleryTarget.id===conversationId && authUser?.id===galleryTarget.owner && <AttachmentGallery key={galleryTarget.owner+'|'+galleryTarget.id+'|'+galleryTarget.epoch} conversationId={galleryTarget.id} accountId={galleryTarget.owner} contactName={peerName} initialTab={galleryTarget.tab} isCurrent={()=>sessionIsCurrent(galleryTarget.epoch,galleryTarget.owner)&&conversationIdRef.current===galleryTarget.id} onClose={()=>setGalleryTarget(null)}/>}
    {pinPreviewId && pinnedIds.includes(pinPreviewId) && <Modal title={t('chat.pinnedPreview')} closeLabel={t('common.close')} onClose={()=>setPinPreviewId(null)} footer={hasMoreHistory&&<button type="button" className="oc-btn oc-btn--primary" disabled={historyLoading} onClick={()=>{setPinPreviewId(null);loadOlderHistoryRef.current();}}>{t('chat.pinLoadEarlier')}</button>}><p className="pinned-preview-text">{pinnedPreviewById[pinPreviewId] ? e2eeDisplayText(pinnedPreviewById[pinPreviewId]!.content) : pinnedPreviewById[pinPreviewId]===null?t('chat.originalUnavailable'):t('chat.pinLoading')}</p></Modal>}
    {forwardJob&&<ForwardDialog items={forwardJob.items} targets={[...(conversations??[]).filter(row=>row.conversationId!==forwardJob.source&&!row.hiddenAt).map(row=>({id:row.conversationId,label:row.peer.displayName,send:async(item:ForwardItem,includeSender:boolean,clientId:string)=>{if(!forwardJob.valid()||!authUser)throw Error('Context changed');const owner=authUser.id;if(item.sourceAttachmentId){try{await invoke<AttachmentUploadResult>('attachments_forward',{conversationId:row.conversationId,sourceConversationId:item.sourceConversationId,sourceMessageId:item.id,sourceAttachmentId:item.sourceAttachmentId,sourceSenderDisplayName:includeSender&&item.senderDisplayName?item.senderDisplayName:null,clientId,ownerId:owner});}finally{void refreshPendingForward();}}else await invoke<ApiMessage>('messages_forward',{conversationId:row.conversationId,content:item.text,sourceSenderDisplayName:includeSender&&item.senderDisplayName?item.senderDisplayName:null,clientId,ownerId:owner,sourceConversationId:item.sourceConversationId??null,sourceMessageId:item.sourceConversationId?item.id:null});if(!forwardJob.valid())throw Error('Context changed');void loadConversationsRef.current();}})),...(forwardCommunity&&forwardCommunity.roomId!==forwardJob.source&&!forwardJob.items.some(item=>item.sourceAttachmentId)?[{id:forwardCommunity.roomId,label:forwardCommunity.label,send:async(item:ForwardItem,includeSender:boolean,clientId:string)=>{if(!forwardJob.valid())throw Error('Context changed');await forwardCommunity.send(encodeForwarded(item,includeSender),clientId);}}]:[])]} isCurrent={forwardJob.valid} onClose={()=>setForwardJob(null)} onComplete={()=>{setForwardJob(null);setSelectedIds(null);announce(locale==='ru'?'Сообщения пересланы':'Messages forwarded');}}/>}
    {discardPendingForward&&pendingAttachmentForward&&pendingForwardCurrent()&&<Modal title={locale==='ru'?'Удалить ожидающую пересылку?':'Discard pending forward?'} size="sm" closeLabel={t('common.close')} onClose={()=>setDiscardPendingForward(false)} footer={<><button type="button" className="oc-btn" onClick={()=>setDiscardPendingForward(false)}>{t('common.cancel')}</button><button type="button" className="oc-btn" disabled={pendingForwardBusy} onClick={()=>void resolvePendingForward(true)}>{locale==='ru'?'Удалить с устройства':'Discard locally'}</button></>}><p>{locale==='ru'?'Сообщение могло быть доставлено. Нажатие удалит только локальное ожидание, не сообщение получателя.':'The message may already have been delivered. Discard removes only the local pending operation, not the recipient’s message.'}</p></Modal>}
    {deliveryOptions&&<Modal title={locale==='ru'?'Способ отправки':'Delivery options'} closeLabel={t('common.close')} onClose={()=>setDeliveryOptions(false)} size="sm"><div className="oc-protected-form"><button className="oc-btn" onClick={()=>{setDeliveryOptions(false);openScheduleEditor();}} disabled={ttlSeconds!==null}>{locale==='ru'?'Запланировать сообщение':'Schedule a message'}</button><button className="oc-btn" onClick={()=>{setDeliveryOptions(false);setTtlDialog(true);}}>{locale==='ru'?'Исчезающее сообщение':'Disappearing message'}</button><button className="oc-btn" disabled={ttlSeconds!==null} onClick={()=>{setDeliveryOptions(false);const input=document.createElement('input');input.type='file';input.accept='image/png,image/jpeg,image/webp,image/gif,image/bmp';const owner=authUserIdRef.current,epoch=authSessionEpochRef.current,target=conversationIdRef.current;input.onchange=()=>{if(!sessionIsCurrent(epoch,owner)||target!==conversationIdRef.current)return;const blob=input.files?.[0];if(blob&&validOneViewBlob(blob,'photo'))setPhoto({blob,url:URL.createObjectURL(blob),clientId:crypto.randomUUID()});};input.click();}}>{locale==='ru'?'Одноразовое фото':'View-once photo'}</button></div></Modal>}
    {ttlDialog&&<TtlMessageDialog initial={ttlSeconds} onChoose={v=>{setTtlSeconds(v);setReplyTarget(null);clearClipboardImage();}} onClose={()=>setTtlDialog(false)}/>}
    {oneViewOpen&&!protectedState.viewer&&(()=>{const m=messages.find(x=>x.id===oneViewOpen);return m?.messageLifecycle?.mediaKind?<OneViewOpenDialog kind={m.messageLifecycle.mediaKind} busy={protectedState.busy===m.id} allowed={captureReady} error={!captureReady?(locale==="ru"?"Защита экрана недоступна":"Screen protection unavailable"):protectedState.claimError?(locale==='ru'?'Просмотр недоступен':'View unavailable'):undefined} onClose={()=>{setOneViewOpen(null);setDirectViewLease(false);protectedState.clearClaimError();}} onConfirm={()=>void protectedState.claim(m.id).then(()=>setOneViewOpen(null)).catch(()=>{})}/>:null;})()}
    {captureReady&&protectedState.viewer&&<OneViewViewer kind={protectedState.viewer.media.kind} blob={protectedState.viewer.media.blob} onClose={()=>{protectedState.closeViewer();setOneViewOpen(null);setDirectViewLease(false);}}/>}
    {photo&&<Modal title={locale==='ru'?'Одноразовое фото':'View-once photo'} closeLabel={t('common.close')} size="sm" onClose={()=>{if(!protectedSending)setPhoto(null);}} footer={<button className="oc-btn oc-btn--primary" disabled={protectedSending||!captureReady} onClick={()=>void sendProtectedMedia(photo.blob,'photo',photo.clientId).then(()=>setPhoto(null)).catch(()=>{})}>{t('common.send')}</button>}>{captureReady?<img src={photo.url} style={{width:'100%',maxHeight:320,objectFit:'contain'}} alt=""/>:<p>{locale==='ru'?'Защищённый предпросмотр недоступен':'Protected preview unavailable'}</p>}</Modal>}
    {recordingTarget && !activeCall && <MediaMessageRecorder kind={recordingTarget.kind} onClose={() => setRecordingTarget(null)} oneViewAvailable={protectedCapability&&!voiceCall.screenSharing} onSend={(file,options)=>options?.viewOnce?sendProtectedMedia(file,recordingTarget.kind,options.clientId,options.durationMs):sendRecordedMessage(file, recordingTarget.id)} />}
    {conversationMenu && <Modal title={conversationMenu.name} closeLabel={t('common.close')} onClose={() => setConversationMenu(null)} releaseGuard={conversationMenuArmedRef}>
      <div className="conversation-context-actions" onPointerDownCapture={()=>{conversationMenuArmedRef.current=true;}} onKeyDownCapture={event=>{if(event.key==="Enter"||event.key===" ")conversationMenuArmedRef.current=true;}} onClickCapture={event=>{if(!conversationMenuArmedRef.current){event.preventDefault();event.stopPropagation();}}}><button className="oc-btn oc-btn--danger" onClick={() => { setClearHistoryError(''); setClearHistoryConfirm({id:conversationMenu.id,scope:'mine',hideChat:true}); setConversationMenu(null); }}><Trash2 size={16}/> {t('chat.deleteConversation')}</button><button className="oc-btn oc-btn--danger" onClick={() => { setClearHistoryError(''); setClearHistoryConfirm({id:conversationMenu.id,scope:'both',hideChat:true}); setConversationMenu(null); }}><Trash2 size={16}/> {t('chat.deleteConversationBoth')}</button></div></Modal>}
    {clearHistoryConfirm && <Modal title={t(clearHistoryConfirm.hideChat ? (clearHistoryConfirm.scope === 'both' ? 'chat.deleteConversationBoth' : 'chat.deleteConversation') : (clearHistoryConfirm.scope === 'both' ? 'chat.clearBoth' : 'chat.clearHistory'))} closeLabel={t('common.close')} description={t(clearHistoryConfirm.hideChat ? (clearHistoryConfirm.scope === 'both' ? 'chat.deleteConversationBothConfirm' : 'chat.deleteConversationConfirm') : (clearHistoryConfirm.scope === 'both' ? 'chat.clearBothConfirm' : 'chat.clearHistoryConfirm'))} onClose={() => setClearHistoryConfirm(null)} footer={<><button className="oc-btn" onClick={() => setClearHistoryConfirm(null)} disabled={prefsBusy}>{t('common.cancel')}</button><button className="oc-btn oc-btn--danger" disabled={prefsBusy} onClick={() => void clearCurrentHistory()}>{t(clearHistoryConfirm.hideChat ? (clearHistoryConfirm.scope === 'both' ? 'chat.deleteConversationBoth' : 'chat.deleteConversation') : (clearHistoryConfirm.scope === 'both' ? 'chat.clearBoth' : 'chat.clearHistory'))}</button></>}>{clearHistoryError && <p role="alert">{clearHistoryError}</p>}</Modal>}
    {deleteConfirmMessageId && <ConfirmDeleteModal onCancel={() => setDeleteConfirmMessageId(null)} onConfirm={() => void deleteMessage(deleteConfirmMessageId)} />}
    {selectedPreview && <div className="attachment-lightbox" role="dialog" aria-modal="true" aria-label={selectedPreview.name} onClick={() => setSelectedPreview(null)}>
      <button className="attachment-lightbox-close" aria-label={t('chat.closePreview')} onClick={() => setSelectedPreview(null)}><X size={20} /></button>
      <img src={selectedPreview.url} alt={selectedPreview.name} onClick={(event) => event.stopPropagation()} />
      <span>{selectedPreview.name}</span>
    </div>}
    <div className="toast" role="status" aria-live="polite" data-visible={Boolean(notice)}>{notice}</div>
  </main>;
}
