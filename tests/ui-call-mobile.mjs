// Two real Chromium WebRTC peers with mocked Tauri transport. This exercises
// the complete call path: invite -> accept -> screen share -> expanded viewer
// -> remote-control consent -> ordered mouse input -> stop -> hangup.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const BASE_URL = process.env.OPENCORD_URL || 'http://127.0.0.1:1420/';
const PAGE_URL = BASE_URL + '?platform=android';
const DESKTOP_URL = BASE_URL + '?platform=desktop';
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
  window.__androidCameraTracks = [];
  window.__androidRoutes = [];
  if (android) {
    let prepared=false, connected=false, audioOnly=false, transition=0;
    window.__audioState={selected:'auto',actual:'unknown',pending:false,error:false,proximity:false};
    window.__headsetAvailable=false;
    const publish=()=>{
      const state=window.__audioState;
      state.proximity=prepared&&connected&&audioOnly&&!state.pending&&state.actual==='earpiece'&&['auto','earpiece'].includes(state.selected);
      window.dispatchEvent(new Event('opencord-audio-route'));
    };
    window.OpenCordAudio={
      prepare(){prepared=true;window.__androidRoutes.push('prepared');window.__audioState.actual='earpiece';publish();return true;},
      configure(active,only){connected=active;audioOnly=only;publish();},
      select(route){
        window.__androidRoutes.push(route);
        const state=window.__audioState;
        if(route==='headset'&&!window.__headsetAvailable){state.error=true;publish();return false;}
        state.selected=route;state.pending=true;state.error=false;publish();
        const epoch=++transition;
        setTimeout(()=>{if(prepared&&epoch===transition){state.actual=route==='auto'?'earpiece':route;state.pending=false;publish();}},200);
        return true;
      },
      state(){return JSON.stringify(window.__audioState);},
      release(){prepared=false;connected=false;audioOnly=false;transition++;window.__androidRoutes.push('released');Object.assign(window.__audioState,{selected:'auto',actual:'unknown',pending:false,error:false});publish();},
    };
    window.__audioPrepared=()=>prepared;
  }

  const originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async constraints => {
    const record = {constraints,preparedBeforeAudio:android&&constraints.audio?window.__audioPrepared():undefined};
    window.__mediaCalls.push(record);
    try {
      // The Windows Edge fake camera source repeatedly terminates when a
      // second emulated device opens it. Use a deterministic moving virtual
      // Android camera here while retaining real Chromium WebRTC video RTP.
      // Device-native camera acquisition is covered by the separate APK/device gate.
      let stream;
      if (android && constraints.video && !constraints.audio) {
        const canvas = document.createElement('canvas'); canvas.width=640; canvas.height=360;
        const drawing=canvas.getContext('2d'); let tick=0;
        const paint=()=>{drawing.fillStyle='#182a46';drawing.fillRect(0,0,640,360);drawing.fillStyle='#ef9650';drawing.fillRect((tick++*13)%580,80,40,40);};
        paint(); stream=canvas.captureStream(20);
        const track=stream.getVideoTracks()[0]; window.__androidCameraTracks.push(track);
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
  const relayed = [];let heldInitialOffer=null;let holdInitialOffer=true;
  for (const page of [a, b]) {
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  }
  await a.exposeFunction('__sendCallSignal', async (message) => {
    relayed.push(message);
    if (message.targetUserId === boris.id) {if(holdInitialOffer&&message.signalType==='offer'){heldInitialOffer=message;return;}await b.evaluate((payload) => window.__emit('call-event', { event: 'call.signal', ...payload }), message);}
  });
  await b.exposeFunction('__sendCallSignal', async (message) => {
    relayed.push(message);
    if (message.targetUserId === anna.id) await a.evaluate((payload) => window.__emit('call-event', { event: 'call.signal', ...payload }), message);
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
  const until=Date.now()+15000;while(!heldInitialOffer&&Date.now()<until)await new Promise(r=>setTimeout(r,50));assert.ok(heldInitialOffer,'initial offer held');await a.waitForFunction(()=>document.querySelector('.call-live-indicator')?.textContent?.trim().startsWith('СОЕДИНЯЕМ'));check('Android connecting has one outer status and no duplicate inner badge',await a.locator('.call-live-indicator').count()===1&&await a.locator('.video-call-scene-status').count()===0);holdInitialOffer=false;await b.evaluate((payload)=>window.__emit('call-event',{event:'call.signal',...payload}),heldInitialOffer);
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
  check('WebRTC call connects on both peers', true);check('Android connected retains distinct scene status',await a.locator('.video-call-scene-status').count()===1);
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
  check('Android communication mode is prepared before WebRTC microphone acquisition',await a.evaluate(()=>window.__mediaCalls.find(x=>x.constraints.audio)?.preparedBeforeAudio===true));
  await a.waitForFunction(()=>window.__audioState.proximity);
  check('connected audio-only auto earpiece activates proximity policy',true);
  await audioRoute.selectOption('speaker');
  await a.waitForFunction(()=>window.__audioState.pending&&!window.__audioState.proximity);
  check('speaker selection releases proximity while Android routing is pending',true);
  await a.waitForFunction(()=>window.__audioState.actual==='speaker'&&!window.__audioState.pending);
  check('speaker is confirmed separately from the accepted route request',await a.locator('[data-testid="android-actual-route"]').isVisible());
  await audioRoute.selectOption('earpiece');
  await a.waitForFunction(()=>window.__audioState.actual==='earpiece'&&window.__audioState.proximity);
  check('earpiece route confirms and reacquires proximity only for voice call',await a.evaluate(()=>window.__androidRoutes.includes('earpiece')));
  await audioRoute.selectOption('headset');
  await a.locator('.call-option-warning').waitFor();
  check('unavailable headset retains the confirmed earpiece and shows failure',await audioRoute.inputValue()==='earpiece');
  await a.evaluate(()=>window.__headsetAvailable=true);
  await audioRoute.selectOption('headset');
  await a.waitForFunction(()=>window.__audioState.actual==='headset'&&!window.__audioState.pending);
  check('available headset confirms output without proximity',await a.evaluate(()=>!window.__audioState.proximity));
  await audioRoute.selectOption('auto');
  await a.waitForFunction(()=>window.__audioState.actual==='earpiece'&&window.__audioState.proximity);
  check('automatic route follows confirmed Android earpiece',await audioRoute.inputValue()==='auto');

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

  // The Windows desktop shares its screen; the Android phone is the viewer and
  // controller, which exercises the supported remote-control direction.
  await b.locator('.call-control[title="Демонстрация экрана"]').click();
  await a.locator('.video-call-expand').waitFor({ timeout: 25000 }).catch(async (error) => {
    console.error('expand diagnostics', JSON.stringify({
      aEvents: await a.evaluate(() => window.__emitLog.slice(-10)),
      bEvents: await b.evaluate(() => window.__emitLog.slice(-10)),
      aSignals: await a.evaluate(() => window.__mockCalls.filter((call) => call.cmd === 'call_signal').map((call) => ({ type: call.args.signalType, sharing: call.args.payload?.sharing, callId: call.args.callId }))),
      bSignals: await b.evaluate(() => window.__mockCalls.filter((call) => call.cmd === 'call_signal').map((call) => ({ type: call.args.signalType, sharing: call.args.payload?.sharing, callId: call.args.callId }))),
      aText: (await a.locator('body').innerText()).slice(-700),
      bText: (await b.locator('body').innerText()).slice(-700),
      errors,
    }));
    throw error;
  });
  await a.waitForFunction(() => {
    const video = document.querySelector('.video-call-remote-video');
    return video && video.srcObject && video.srcObject.getVideoTracks().some((track) => track.readyState === 'live') && video.readyState >= 2 && video.videoWidth > 0;
  }, null, { timeout: 25000 }).catch(async (error) => {
    console.error('android screen-share diagnostics', JSON.stringify({
      bConnections: await b.evaluate(() => (window.__peerConnections ?? []).map((connection) => ({
        state: connection.connectionState,
        senders: connection.getSenders().map((sender) => ({ kind: sender.track?.kind, enabled: sender.track?.enabled, muted: sender.track?.muted })),
        transceivers: connection.getTransceivers().map((transceiver) => ({ mid: transceiver.mid, direction: transceiver.direction, currentDirection: transceiver.currentDirection, kind: transceiver.receiver.track.kind, senderTrack: transceiver.sender.track?.kind })),
      }))),
      receiver: await a.evaluate(() => { const v = document.querySelector('.video-call-remote-video'); const tracks = v?.srcObject?.getVideoTracks?.().map((t) => ({ readyState: t.readyState, muted: t.muted, settings: t.getSettings() })); return { video: v ? { readyState: v.readyState, width: v.videoWidth, height: v.videoHeight, paused: v.paused, src: !!v.srcObject } : null, tracks, body: document.body.innerText.slice(-500) }; }),
      sender: await b.evaluate(() => ({ displayCalls: window.__displayCalls, stream: window.__displayStream?.getVideoTracks?.().map((t) => ({ readyState: t.readyState, enabled: t.enabled, muted: t.muted, settings: t.getSettings() })), calls: window.__mockCalls.filter((call) => call.cmd === 'call_signal').map((call) => call.args.signalType) }))
    }));
    throw error;
  });
  check('Android sees decoded desktop screen-share frames', true);
  await a.waitForFunction(()=>!window.__audioState.proximity);
  check('remote presentation suppresses proximity lock',true);
  await a.locator('.call-remote-strip.is-idle .remote-control-btn--primary').waitFor();
  check('Remote-assistance request is available only while desktop shares; local share remains available',
    (await a.locator('.call-remote-strip.is-idle .remote-control-btn--primary').count()) === 1
    && (await a.locator('.video-call-dock button').count()) >= 5
    && (await a.locator('.mobile-remote-controls, .remote-input-surface').count()) === 0);
  const activeCallId = relayed.find(item => item.signalType === 'invite').callId;
  const injectInput = () => b.evaluate(({callId, fromUserId}) => window.__emit('call-event', {
    event: 'call.signal', callId, conversationId: 'c-call', fromUserId, signalType: 'remote_input',
    payload: {body: JSON.stringify({seq: 0, action: {kind:'mouseMove', x:100, y:100}}), signature:'test-signature'}
  }), {callId:activeCallId,fromUserId:anna.id});
  const ownerInputCount = () => b.evaluate(() => window.__mockCalls.filter(item => item.cmd === 'remote_input_execute').length);
  await injectInput();
  await b.waitForTimeout(300);
  check('Owner rejects unsolicited input before consent', await ownerInputCount() === 0);
  await a.locator('.call-remote-strip.is-idle .remote-control-btn--primary').tap();
  await b.locator('.remote-consent').waitFor();
  check('Remote assistance requires a visible explicit grant on the desktop',
    (await a.locator('.mobile-remote-controls').count()) === 0 && (await b.locator('.remote-consent').count()) === 1);
  await injectInput();
  await b.waitForTimeout(300);
  check('Owner rejects input while the explicit grant is still pending', await ownerInputCount() === 0);
  await b.locator('.remote-consent-actions .remote-control-btn--primary').click();
  await a.locator('.mobile-trackpad').waitFor();
  check('Consenting owner enables Android trackpad and keyboard controls',
    (await a.locator('.mobile-remote-controls [aria-expanded]').count()) === 1);
  await a.locator('.mobile-trackpad-buttons button').first().tap();
  await b.waitForFunction(() => window.__mockCalls.filter(item => item.cmd === 'remote_input_execute').length >= 2);
  check('Granted Android click sends ordered button down/up through consent-gated native receiver',
    await b.evaluate(() => {const calls=window.__mockCalls.filter(item=>item.cmd==='remote_input_execute');return calls[0].args.seq===0 && calls[1].args.seq===1 && calls[0].args.action.down===true && calls[1].args.action.down===false;}));
  await a.locator('.mobile-remote-controls [aria-expanded]').tap();
  check('legacy host offers no unsupported Russian keyboard', await a.locator('.mobile-remote-keyboard').getByRole('button',{name:'RU',exact:true}).isDisabled());
  await a.locator('.mobile-remote-keyboard button').filter({hasText:'Q'}).first().tap();
  await b.waitForFunction(() => window.__mockCalls.filter(item=>item.cmd==='remote_input_execute').length >= 4);
  check('Virtual keyboard sends a paired key press/release after consent',
    await b.evaluate(() => {const calls=window.__mockCalls.filter(item=>item.cmd==='remote_input_execute');return calls[2].args.action.kind==='key' && calls[2].args.action.up===false && calls[3].args.action.up===true;}));
  await a.locator('.mobile-remote-controls [aria-expanded]').tap();
  await a.waitForFunction(() => {
    const badge = document.querySelector('[data-testid="call-ping"]');
    return badge && /Пинг: \d+ мс/.test(badge.textContent || '');
  }, null, { timeout: 12000 });
  check('ping statistic is shown on the Android call screen', true);
  const quality = await b.evaluate(() => {
    const constraints = window.__displayCalls.at(-1);
    const parameters = window.__screenSenderParameters[0];
    return {
      width: constraints?.video?.width?.ideal,
      height: constraints?.video?.height?.ideal,
      frameRate: constraints?.video?.frameRate?.ideal,
      contentHint: window.__displayStream?.getVideoTracks()[0]?.contentHint,
      degradationPreference: parameters?.degradationPreference,
      maxBitrate: parameters?.encodings?.[0]?.maxBitrate,
      maxFramerate: parameters?.encodings?.[0]?.maxFramerate,
    };
  });
  check('desktop capture uses the high-detail 30 FPS profile',
    quality.width >= 2560 && quality.height >= 1440 && quality.frameRate === 30
    && quality.contentHint === 'detail' && quality.degradationPreference === 'maintain-resolution'
    && quality.maxBitrate >= 8_000_000 && quality.maxFramerate === 30,
    JSON.stringify(quality));

  // A loaded PC must not keep a stuttering full-resolution share: once the
  // encoder reports a CPU limitation the sender drops to the next tier
  // (lower resolution AND frame rate) within a few seconds.
  await b.evaluate(() => { window.__forceCpuLimit = true; });
  await b.waitForFunction(() => window.__allSenderParameters.some((parameters) => parameters.encodings?.some((encoding) => encoding.maxFramerate === 24 && encoding.maxBitrate === 8_000_000)), null, { timeout: 12000 });
  await b.evaluate(() => { window.__forceCpuLimit = false; });
  const adapted = await b.evaluate(() => window.__allSenderParameters.at(-1)?.encodings?.[0]?.maxFramerate);
  check('a CPU-limited encoder steps the desktop share down within seconds', adapted === 24, String(adapted));

  await a.locator('.video-call-expand').tap();
  await a.locator('body.oc-call-expanded').waitFor({ timeout: 5000 });
  const expanded = await a.evaluate(() => {
    const panel = document.querySelector('.video-call-panel--expanded');
    const stage = document.querySelector('.call-stage');
    const video = document.querySelector('.video-call-remote-video');
    const dock = document.querySelector('.video-call-dock');
    if (!panel || !stage || !video || !dock) return null;
    const p = panel.getBoundingClientRect(); const s = stage.getBoundingClientRect(); const d = dock.getBoundingClientRect();
    return { width: p.width, height: p.height, stage: [s.x, s.y, s.width, s.height], dockVisible: d.width > 0 && d.bottom <= innerHeight && d.top >= 0, videoWidth: video.videoWidth, viewport: [innerWidth, innerHeight] };
  });
  check('expanded share fills the viewport', expanded && Math.abs(expanded.width - expanded.viewport[0]) < 2 && Math.abs(expanded.height - expanded.viewport[1]) < 2, JSON.stringify(expanded));
  check('expanded share keeps the call dock reachable', expanded?.dockVisible && expanded.videoWidth > 0, JSON.stringify(expanded));
  await a.locator('.video-call-expand').tap();
  await a.waitForFunction(() => !document.body.classList.contains('oc-call-expanded'));
  check('expanded share restores the normal call layout', (await a.locator('.video-call-panel--expanded').count()) === 0);

  await b.locator('.call-control[title="Остановить демонстрацию"]').click();
  await a.locator('.video-call-expand').waitFor({ state: 'detached', timeout: 15000 }).catch(async (error) => {
    console.error('stop-share diagnostics', JSON.stringify({
      aSignals: await a.evaluate(() => window.__mockCalls.filter((call) => call.cmd === 'call_signal').map((call) => ({ type: call.args.signalType, payload: call.args.payload, callId: call.args.callId }))),
      bSignals: await b.evaluate(() => window.__mockCalls.filter((call) => call.cmd === 'call_signal').map((call) => ({ type: call.args.signalType, payload: call.args.payload, callId: call.args.callId }))),
      aVideo: await a.evaluate(() => {
        const video = document.querySelector('.video-call-remote-video');
        return {
          expanded: document.body.classList.contains('oc-call-expanded'),
          tracks: video?.srcObject?.getVideoTracks?.().map((track) => ({ readyState: track.readyState, muted: track.muted, enabled: track.enabled })) ?? [],
          video: video ? { paused: video.paused, readyState: video.readyState, width: video.videoWidth, height: video.videoHeight } : null,
          connections: (window.__peerConnections ?? []).map((connection) => ({ state: connection.connectionState, ice: connection.iceConnectionState, receivers: connection.getReceivers().map((receiver) => ({ kind: receiver.track.kind, readyState: receiver.track.readyState, muted: receiver.track.muted })) })),
        };
      }),
      errors,
    }));
    throw error;
  });
  await a.locator('.mobile-remote-controls').waitFor({state:'detached'});
  check('Android clears remote access when desktop ends its share',
    (await a.locator('.call-remote-strip, .remote-control-btn').count()) === 0);
  const countAfterStop = await ownerInputCount();
  await injectInput();
  await b.waitForTimeout(300);
  check('Owner rejects previously granted controller input after sharing stops', await ownerInputCount() === countAfterStop);
  await b.locator('.call-control[title="Включить камеру"]').click();
  await a.locator('.video-call-expand').waitFor({ timeout: 15000 });
  check('a remote camera becomes visible after an earlier screen share stopped', true);
  await a.waitForFunction(()=>!window.__audioState.proximity);
  check('remote camera suppresses proximity lock',true);
  await b.locator('.call-control[title="Выключить камеру"]').click();
  await a.locator('.video-call-expand').waitFor({ state: 'detached', timeout: 15000 });
  check('turning the remote camera off removes the stale video control', true);
  await a.waitForFunction(()=>window.__audioState.proximity);
  check('voice-only call reacquires proximity when remote camera stops',true);
  await a.locator('.call-control').filter({ has: a.locator('svg.lucide-screen-share') }).tap();
  await b.waitForFunction(()=>{const video=document.querySelector('.video-call-remote-video');return video?.videoWidth>0&&video.readyState>=2;},null,{timeout:15000});
  check('Desktop decodes Android-originated synthetic screen frames over WebRTC',true);
  await a.waitForFunction(()=>!window.__audioState.proximity);
  check('local screen sharing suppresses proximity lock',true);
  await a.locator('.call-control').filter({has:a.locator('svg.lucide-screen-share-off')}).tap();
  await b.locator('.video-call-expand').waitFor({state:'detached'});
  await a.locator('.call-control[title="Включить камеру"]').tap();
  await a.waitForFunction(() => {
    const video = document.querySelector('.video-call-self-tile video');
    return video && video.srcObject && video.srcObject.getVideoTracks().some((track) => track.readyState === 'live') && video.readyState >= 2 && video.videoWidth > 0;
  }, null, { timeout: 35000 }).catch(async (error) => {
    console.error('android self preview diagnostics', JSON.stringify(await a.evaluate(() => {
      const tile = document.querySelector('.video-call-self-tile');
      const video = tile?.querySelector('video');
      const rect = tile?.getBoundingClientRect();
      return { tile: rect && [rect.x, rect.y, rect.width, rect.height], html: tile?.outerHTML.slice(0, 500) ?? null, src: !!video?.srcObject, tracks: video?.srcObject?.getVideoTracks?.().map((track) => ({ readyState: track.readyState, muted: track.muted, enabled: track.enabled })), readyState: video?.readyState, videoWidth: video?.videoWidth, panel: document.querySelector('.video-call-panel')?.className, warning: document.querySelector('.call-panel-camera-warning')?.textContent, mediaCalls: window.__mediaCalls, text: document.body.innerText.slice(-600) };
    })));
    throw error;
  });
  const selfPreview = await a.evaluate(() => {
    const tile = document.querySelector('.video-call-self-tile');
    const video = tile?.querySelector('video');
    const tileRect = tile?.getBoundingClientRect();
    const videoRect = video?.getBoundingClientRect();
    return { tile: tileRect ? [tileRect.width, tileRect.height] : null, video: videoRect ? [videoRect.width, videoRect.height] : null, width: video?.videoWidth ?? 0, paused: video?.paused, overflow: document.documentElement.scrollWidth > innerWidth + 1 };
  });
  check('Android shows its own synthetic live camera preview in the self tile',
    selfPreview.tile && selfPreview.tile[0] > 50 && selfPreview.tile[1] > 35
    && selfPreview.video && selfPreview.video[0] > 50 && selfPreview.video[1] > 35
    && selfPreview.width > 0 && selfPreview.paused === false && !selfPreview.overflow, JSON.stringify(selfPreview));
  await a.waitForFunction(()=>!window.__audioState.proximity);
  check('local camera suppresses proximity lock',true);
  await a.locator('.call-control[title="Выключить камеру"]').tap();
  await a.locator('.video-call-self-tile').waitFor({ state: 'detached', timeout: 10000 });
  // Enable again, request rear camera, and trigger a native-source termination.
  await a.locator('.call-control').filter({has:a.locator('svg.lucide-video-off')}).tap();
  await a.locator('.video-call-self-tile').waitFor();
  await a.locator('.call-control--options').tap();
  await a.locator('.call-options-popover button').filter({has:a.locator('svg.lucide-switch-camera')}).tap();
  await a.waitForFunction(()=>window.__mediaCalls.some(item=>item.constraints.video?.facingMode?.exact==='environment') && document.querySelector('.video-call-local-video')?.srcObject?.getVideoTracks()?.[0]===window.__androidCameraTracks.at(-1));
  check('Switch camera requests the rear-facing source and preserves call',true);
  await a.locator('.call-options-modal .oc-dialog__close, .call-options-close').tap();
  await a.evaluate(()=>{const track=window.__androidCameraTracks.at(-1);track.stop();track.dispatchEvent(new Event('ended'));});
  await a.locator('.video-call-self-tile').waitFor({state:'detached'});
  check('Unexpected camera termination removes stale preview, leaving voice connected',await a.locator('.video-call-panel--connected').isVisible());
  await a.locator('.call-control--hangup').tap();
  await b.locator('.video-call-panel').waitFor({ state: 'detached', timeout: 15000 });
  check('remote control and call can be stopped cleanly', true);
  check('hangup releases native route and proximity lock',await a.evaluate(()=>!window.__audioPrepared()&&!window.__audioState.proximity&&window.__audioState.actual==='unknown'));
  check('no browser errors during the call flow', errors.length === 0, JSON.stringify(errors));
  console.log('Call/share checks passed: ' + passed);
} finally {
  await Promise.all([browser.close(), browserB.close()]);
}
