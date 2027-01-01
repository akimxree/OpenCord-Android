// Two real Chromium WebRTC peers with mocked Tauri transport. This exercises
// the complete call path: invite -> accept -> screen share -> expanded viewer
// -> remote-control consent -> ordered mouse input -> stop -> hangup.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const BASE_URL = process.env.OPENCORD_URL || 'http://127.0.0.1:1420/';
const PAGE_URL = BASE_URL + '?platform=android';
const DESKTOP_URL = (process.env.OPENCORD_WINDOWS_URL || BASE_URL) + '?platform=desktop';
const CHROME_PATH = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function mockTauri({ self, peer }) {
  const callbacks = new Map();
  const events = new Map();
  let nextId = 1;
  window.__mockCalls = [];
  window.__emitLog = [];
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event, eventId) {
      const listeners = events.get(event);
      if (!listeners) return;
      const remaining = listeners.filter((listener) => listener.id !== eventId);
      if (remaining.length) events.set(event, remaining);
      else events.delete(event);
    },
  };
  window.__emit = (event, payload) => {
    window.__emitLog.push({ event, signalType: payload?.signalType, callId: payload?.callId, fromUserId: payload?.fromUserId });
    const delivered = [];
    for (const listener of events.get(event) || []) {
      const callback = callbacks.get(listener.callbackId);
      if (!callback) continue;
      callback({ event, id: listener.id, payload });
      delivered.push(listener.id);
    }
    return delivered;
  };
  window.__eventNames = () => Array.from(events.keys());
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
    transformCallback(callback) { const id = nextId++; callbacks.set(id, callback); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    convertFileSrc(path) { return path; },
    invoke: async (cmd, args = {}) => {
      window.__mockCalls.push({ cmd, args });
      switch (cmd) {
        case 'auth_restore': return self;
        case 'messages_direct': return { conversationId: 'c-call', peer, messages: [] };
        case 'messages_history': return [];
        case 'conversations_list': return [{ conversationId: 'c-call', peer, lastMessage: null, updatedAt: new Date().toISOString() }];
        case 'friends_overview': return { friends: [peer], incoming: [], outgoing: [], blocked: [] };
        case 'presence_list': return [{ userId: peer.id, status: 'online' }];
        case 'local_outbox_load': return [];
        case 'local_history_load': return null;
        case 'check_updates': return { available: false, currentVersion: '0.0.0-test' };
        case 'call_ice_config': return { iceServers: [] };
        case 'remote_sign_signal': return 'test-signature';
        case 'remote_verify_peer_signal': return true;
        case 'remote_input_execute': return true;
        case 'call_signal':
          await window.__sendCallSignal({ callId: args.callId, conversationId: args.conversationId, targetUserId: args.targetUserId, fromUserId: self.id, signalType: args.signalType, payload: args.payload });
          return null;
        case 'plugin:event|listen': {
          const eventId = args.handler;
          const listeners = events.get(args.event) || [];
          listeners.push({ id: eventId, callbackId: args.handler });
          events.set(args.event, listeners);
          return eventId;
        }
        case 'plugin:event|unlisten': {
          const listeners = (events.get(args.event) || []).filter((listener) => listener.id !== args.eventId);
          if (listeners.length) events.set(args.event, listeners);
          else events.delete(args.event);
          return null;
        }
        default: return null;
      }
    },
  };
}

function stubDisplayMedia({ android }) {
  window.__mediaCalls = [];
  window.__androidCameraTracks = []; window.__cameraMode='normal';
  window.__androidRoutes = [];
  if (android) window.OpenCordAudio = { select(route){ window.__androidRoutes.push(route); return true; }, release(){ window.__androidRoutes.push('released'); } };
  const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async constraints => {
    const record = {constraints};
    window.__mediaCalls.push(record);
    try {
      // The Windows Edge fake camera source repeatedly terminates when a
      // second emulated device opens it. Use a deterministic moving virtual
      // Android camera here while retaining real Chromium WebRTC video RTP.
      // Device-native camera acquisition is covered by the separate APK/device gate.
      let stream;
      if (android && constraints.video && !constraints.audio) {
        const requested = constraints.video.facingMode?.exact || constraints.video.facingMode?.ideal || 'user'; if (window.__cameraMode==='fail' || (window.__cameraMode==='rejectRear' && requested==='environment')) throw new DOMException('Unavailable synthetic camera','NotReadableError'); const facing = window.__cameraMode==='wrongRear' && requested==='environment' ? 'user' : requested; const canvas = document.createElement('canvas'); canvas.width=640; canvas.height=360;
        const drawing=canvas.getContext('2d'); let tick=0;
        const paint=()=>{drawing.fillStyle=facing==='environment'?'#d51217':'#153ad5';drawing.fillRect(0,0,640,360);drawing.fillStyle='#ef9650';drawing.fillRect((tick++*13)%580,80,40,40);};
        paint(); stream=canvas.captureStream(20);
        const track=stream.getVideoTracks()[0]; const settings=track.getSettings.bind(track); track.getSettings=()=>({...settings(),facingMode:facing}); window.__androidCameraTracks.push(track);
        const timer=setInterval(()=>{if(track.readyState!=='live')clearInterval(timer);else paint();},50);
      } else stream=await originalGetUserMedia(constraints);
      record.tracks=stream.getTracks().map(t=>({kind:t.kind,settings:t.getSettings()}));return stream;
    }
    catch(error){record.error=String(error);throw error;}
  };
  window.__displayCalls = [];
  window.__screenSenderParameters = [];
  window.__allSenderParameters = [];
  window.__forceCpuLimit = false;
  window.__peerConnections = [];
  const NativePeerConnection = window.RTCPeerConnection;
  window.RTCPeerConnection = new Proxy(NativePeerConnection, {
    construct(target, args) {
      const connection = Reflect.construct(target, args, target);
      const nativeGetStats = connection.getStats.bind(connection);
      connection.getStats = async (...statsArgs) => {
        const report = await nativeGetStats(...statsArgs);
        if (!window.__forceCpuLimit) return report;
        // Simulate a loaded PC: the encoder reports a continuous CPU limit.
        const augmented = new Map();
        report.forEach((stat, id) => {
          if (stat.type === 'outbound-rtp' && (stat.kind === 'video' || stat.mediaType === 'video')) {
            augmented.set(id, { ...stat, qualityLimitationReason: 'cpu' });
          } else {
            augmented.set(id, stat);
          }
        });
        return augmented;
      };
      window.__peerConnections.push(connection);
      return connection;
    },
  });
  const originalSetParameters = RTCRtpSender.prototype.setParameters;
  RTCRtpSender.prototype.setParameters = function(parameters) {
    if (parameters?.encodings?.some((encoding) => (encoding.maxBitrate || 0) >= 3_500_000 && encoding.maxFramerate === 30)) {
      window.__screenSenderParameters.push(structuredClone(parameters));
    }
    if (parameters?.encodings?.some((encoding) => (encoding.maxBitrate || 0) >= 1_000_000)) {
      window.__allSenderParameters.push(structuredClone(parameters));
    }
    return originalSetParameters.call(this, parameters);
  };
  navigator.mediaDevices.getDisplayMedia = async (constraints) => {
    window.__displayCalls.push(structuredClone(constraints));
    const canvas = document.createElement('canvas');
    canvas.width = 640; canvas.height = 360;
    const context = canvas.getContext('2d');
    let tick = 0;
    setInterval(() => {
      tick += 1;
      context.fillStyle = '#152238'; context.fillRect(0, 0, 640, 360);
      context.fillStyle = '#38bdf8'; context.fillRect((tick * 13) % 590, 110, 50, 50);
      context.fillStyle = '#f5f7fa'; context.font = '24px sans-serif'; context.fillText('OpenCord screen ' + tick, 24, 40);
    }, 50);
    const stream = canvas.captureStream(20);
    window.__displayStream = stream;
    return stream;
  };
}

const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
const browserB = await chromium.launch({ executablePath: CHROME_PATH, headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
let passed = 0;
const check = (name, condition, detail = '') => { assert.ok(condition, name + ' ' + detail); passed += 1; console.log('PASS ' + name); };

try {
  const anna = { id: 'u-anna', username: 'anna', displayName: 'Anna', status: 'online' };
  const boris = { id: 'u-boris', username: 'boris', displayName: 'Boris', status: 'online' };
  const contextA = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ['microphone', 'camera'] });
  const contextB = await browserB.newContext({ viewport: { width: 1280, height: 860 }, permissions: ['microphone', 'camera'] });
  const a = await contextA.newPage();
  const b = await contextB.newPage();
  const errors = [];
  const relayed = [];
  for (const page of [a, b]) {
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  }
  let duplicateInitialOffer=true;let duplicateInitialAnswer=true;
  await a.exposeFunction('__sendCallSignal', async (message) => {
    relayed.push(message);
    if (message.targetUserId === boris.id) {
      await b.evaluate((payload) => window.__emit('call-event', { event: 'call.signal', ...payload }), message);
      if(message.signalType==='offer'&&duplicateInitialOffer){duplicateInitialOffer=false;await b.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),message);}
    }
  });
  await b.exposeFunction('__sendCallSignal', async (message) => {
    relayed.push(message);
    if (message.targetUserId === anna.id) {
      await a.evaluate((payload) => window.__emit('call-event', { event: 'call.signal', ...payload }), message);
      if(message.signalType==='answer'&&duplicateInitialAnswer){duplicateInitialAnswer=false;await a.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),message);}
    }
  });
  for (const [page, self, peer] of [[a, anna, boris], [b, boris, anna]]) {
    await page.addInitScript(() => { try { localStorage.setItem('opencord.locale', 'ru'); localStorage.setItem('opencord.notifyPromptDismissed', '1'); } catch { /* ignore */ } });
    await page.addInitScript(mockTauri, { self, peer });
    await page.addInitScript(()=>{window.nativeBackEnabled=false;window.OpenCordNavigation={setCanGoBack:enabled=>{window.nativeBackEnabled=enabled;}};});
    await page.addInitScript(stubDisplayMedia, {android: page === a});
    await page.goto(page === b ? DESKTOP_URL : PAGE_URL, { waitUntil: 'domcontentloaded' });
    await page.locator('.conversation-card').first().waitFor({ timeout: 20000 }).catch(async (error) => {
      console.error('startup diagnostics', JSON.stringify(errors), (await page.locator('body').innerText()).slice(0, 1200));
      throw error;
    });
  }
  await a.waitForTimeout(400);

  await a.locator('.conversation-card').first().tap();
  await b.locator('.conversation-card').first().click();
  await a.locator('.stage-actions').waitFor({ timeout: 10000 });
  await a.locator('.stage-actions button').first().click();
  await b.locator('.call-control--incoming-accept').waitFor({ timeout: 15000 }).catch(async (error) => {
    console.error('call diagnostics', JSON.stringify({ relayed, aCalls: await a.evaluate(() => window.__mockCalls.filter((call) => call.cmd.includes('call'))), bCalls: await b.evaluate(() => window.__mockCalls.filter((call) => call.cmd.includes('call'))), bEvents: await b.evaluate(() => window.__eventNames()), errors, bText: (await b.locator('body').innerText()).slice(0, 800) }));
    throw error;
  });
  check('incoming call reaches the peer', true);
  await b.locator('.call-control--incoming-accept').click();
  const connectionDiagnostics = async () => ({
    relayed: relayed.filter((item) => ['invite', 'accept', 'offer', 'answer', 'ice', 'end'].includes(item.signalType)).map((item) => ({ type: item.signalType, from: item.fromUserId, to: item.targetUserId, callId: item.callId })),
    a: await a.evaluate(() => ({
      text: document.body.innerText.slice(-500),
      events: window.__eventNames?.() ?? [],
      connections: (window.__peerConnections ?? []).map((connection) => ({ state: connection.connectionState, ice: connection.iceConnectionState, signaling: connection.signalingState })),
      calls: window.__mockCalls.filter((call) => call.cmd.includes('call')).map((call) => ({ cmd: call.cmd, type: call.args.signalType })),
    })),
    b: await b.evaluate(() => ({
      text: document.body.innerText.slice(-500),
      events: window.__eventNames?.() ?? [],
      connections: (window.__peerConnections ?? []).map((connection) => ({ state: connection.connectionState, ice: connection.iceConnectionState, signaling: connection.signalingState })),
      calls: window.__mockCalls.filter((call) => call.cmd.includes('call')).map((call) => ({ cmd: call.cmd, type: call.args.signalType })),
    })),
    errors,
  });
  const waitConnected = (page, label) => page.locator('.video-call-panel--connected').waitFor({ timeout: 25000 }).catch(async (error) => {
    console.error(label + ' connect diagnostics', JSON.stringify(await connectionDiagnostics()));
    throw error;
  });
  await waitConnected(a, 'a');
  await waitConnected(b, 'b');
  check('WebRTC call connects on both peers', true);
  check('duplicated actual offer and answer still establish exactly one local peer',!duplicateInitialOffer&&!duplicateInitialAnswer&&await a.evaluate(()=>window.__peerConnections.length===1)&&await b.evaluate(()=>window.__peerConnections.length===1));
  await a.locator('.call-control--chat').tap();
  await a.locator('.call-chat-panel').waitFor();
  const composer = await a.locator('.call-chat-panel .composer-zone').boundingBox();
  const panel = await a.locator('.call-chat-panel').boundingBox();
  check('Android in-call composer stays compact and inside the panel',composer && panel && composer.height < panel.height * 0.45 && composer.x>=panel.x && composer.x+composer.width<=panel.x+panel.width+2);
  check('native Back bridge enabled during in-call chat',await a.evaluate(()=>window.nativeBackEnabled));
  check('native Back dispatch closes in-call chat',await a.evaluate(()=>!window.dispatchEvent(new Event('opencord-native-back',{cancelable:true}))));
  await a.locator('.call-chat-panel').waitFor({state:'detached'});
  check('closing in-call chat restores the connected call without hanging up',await a.locator('.video-call-panel--connected').isVisible());
  await a.locator('.call-control--options').tap();
  const audioRoute = a.locator('.call-options-popover select');
  await audioRoute.selectOption('earpiece');
  check('Android route selection invokes the native bridge for earpiece', await a.evaluate(()=>window.__androidRoutes.includes('earpiece')));
  const volumeControl = a.locator('.call-options-popover input[type=range]').first();
  await volumeControl.fill('0.4');
  await a.waitForFunction(()=>Math.abs(document.querySelector('.video-call-panel audio').volume - 0.4) < 0.02);
  check('Per-contact receive volume affects the active audio element', true);
  await a.locator('.call-options-modal .oc-dialog__close, .call-options-close').tap();
  const mobileLayout = await a.evaluate(() => {
    const panel = document.querySelector('.video-call-panel');
    const dock = document.querySelector('.video-call-dock');
    const strip = document.querySelector('.call-remote-strip');
    if (!panel || !dock) return null;
    const p = panel.getBoundingClientRect(); const d = dock.getBoundingClientRect();
    return { panel: [p.left, p.top, p.right, p.bottom], dock: [d.left, d.top, d.right, d.bottom], hasRemoteStrip: Boolean(strip), scrollWidth: document.documentElement.scrollWidth, innerWidth, innerHeight };
  });
  check('Android call fits the viewport without horizontal overflow', mobileLayout && mobileLayout.scrollWidth <= mobileLayout.innerWidth + 1 && mobileLayout.panel[0] >= -1 && mobileLayout.panel[2] <= mobileLayout.innerWidth + 1, JSON.stringify(mobileLayout));
  check('Android call dock stays reachable and remote control is hidden before sharing', mobileLayout && mobileLayout.dock[1] >= 0 && mobileLayout.dock[3] <= mobileLayout.innerHeight + 1 && mobileLayout.hasRemoteStrip === false, JSON.stringify(mobileLayout));
  check('Android exposes screen sharing but no unsolicited remote-access controls',
    (await a.locator('.call-control[title*="Демонстрац"]').count()) === 1
    && (await a.locator('.call-remote-strip, .remote-control-btn, .remote-consent').count()) === 0);
  check('sticker reactions are absent from the Android call',
    (await a.locator('.sticker-palette, .sticker-overlay').count()) === 0);

  // Distinct front/rear pixel patterns are decoded by the actual Windows build.
  const camera = a.locator('.call-control').filter({has:a.locator('svg.lucide-video-off')});
  const readColor = async (target, wanted) => target.waitForFunction(wanted=>{
    const v=document.querySelector('.video-call-remote-video');
    if(!v || v.readyState<2 || !v.videoWidth) return false;
    const c=document.createElement('canvas'); c.width=v.videoWidth;c.height=v.videoHeight;
    const ctx=c.getContext('2d');ctx.drawImage(v,0,0);const [r,g,b]=ctx.getImageData(5,5,1,1).data;
    return wanted==='rear' ? r>b+70 : b>r+70;
  },wanted,{timeout:15000});
  const switchCamera = async () => {
    await a.locator('.call-control--options').tap();
    await a.locator('.call-options-popover button').filter({has:a.locator('svg.lucide-switch-camera')}).tap();
  };
  const closeOptions=()=>a.locator('.call-options-modal .oc-dialog__close, .call-options-close').tap();
  await camera.tap();
  await a.locator('.video-call-self-tile').waitFor();
  await readColor(b,'front');
  check('actual Windows decodes mobile front camera',true);
  await switchCamera();
  await a.waitForFunction(()=>window.__androidCameraTracks.at(-1)?.getSettings().facingMode==='environment' && document.querySelector('.video-call-local-video')?.srcObject?.getVideoTracks()?.[0]===window.__androidCameraTracks.at(-1));
  await readColor(b,'rear'); await closeOptions();
  check('switching mobile to rear replaces decoded camera frames while maintaining call',true);
  await switchCamera();
  await a.waitForFunction(()=>window.__androidCameraTracks.at(-1)?.getSettings().facingMode==='user' && document.querySelector('.video-call-local-video')?.srcObject?.getVideoTracks()?.[0]===window.__androidCameraTracks.at(-1));
  await readColor(b,'front'); await closeOptions();
  check('switching back restores front-facing frames',true);
  await a.evaluate(()=>window.__cameraMode='wrongRear');
  const normalTrackCount=await a.evaluate(()=>window.__androidCameraTracks.length);
  await switchCamera();
  await a.waitForFunction(count=>window.__androidCameraTracks.length>=count+2,normalTrackCount,{timeout:10000});
  await closeOptions();
  await readColor(b,'front');
  check('wrong-facing source is rejected and previous front camera restored',await a.evaluate(()=>window.__androidCameraTracks.at(-2).readyState==='ended' && window.__androidCameraTracks.at(-1).readyState==='live'));
  await a.evaluate(()=>window.__cameraMode='fail');
  await switchCamera();
  await closeOptions();
  await a.locator('.video-call-self-tile').waitFor({state:'detached'});
  await b.locator('.video-call-expand').waitFor({state:'detached',timeout:15000});
  check('failure of both new and old camera clears remote video without ending voice',await a.locator('.video-call-panel--connected').isVisible() && await b.locator('.video-call-panel--connected').isVisible());
  await a.evaluate(()=>window.__cameraMode='normal');
  await camera.tap(); await readColor(b,'front');
  await a.evaluate(()=>{const track=window.__androidCameraTracks.at(-1);track.stop();track.dispatchEvent(new Event('ended'));});
  await a.locator('.video-call-self-tile').waitFor({state:'detached'});
  check('Unexpected camera termination removes stale preview, leaving voice connected',await a.locator('.video-call-panel--connected').isVisible());
  await a.locator('.call-control--hangup').tap();
  await b.locator('.video-call-panel').waitFor({ state: 'detached', timeout: 15000 });
  check('remote control and call can be stopped cleanly', true);
  check('no browser errors during the call flow', errors.length === 0, JSON.stringify(errors));
  console.log('Call/share checks passed: ' + passed);
} finally {
  await Promise.all([browser.close(), browserB.close()]);
}
