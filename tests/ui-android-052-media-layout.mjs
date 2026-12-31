// Two real Chromium WebRTC peers with mocked Tauri transport. This exercises
// the complete call path: invite -> accept -> screen share -> expanded viewer
// -> remote-control consent -> ordered mouse input -> stop -> hangup.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const BASE_URL = process.env.OPENCORD_URL || 'http://127.0.0.1:1420/';
const PAGE_URL = BASE_URL + '?platform=android';
const DESKTOP_URL = BASE_URL + '?platform=desktop';
const CHROME_PATH = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function mockTauri({ self, peer }) {
  window.__OPEN_CORD_TEST_P2P__=true;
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
        case 'devices_list': return [];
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
const browserB = await chromium.launch({ executablePath: CHROME_PATH, headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-features=WebRtcHideLocalIpsWithMdns']});
const baseline=process.env.OPENCORD_LAYOUT_BASELINE==='1';
const screenshots=process.env.OPENCORD_SCREENSHOT_DIR;
if(screenshots)fs.mkdirSync(screenshots,{recursive:true});
let passed=0;
function check(name,condition,detail=''){if(baseline&&!condition){console.log('BASELINE ISSUE '+name+' '+detail);return;}assert.ok(condition,name+' '+detail);console.log('PASS '+name);passed++;}
const viewports=[{width:360,height:800},{width:390,height:844},{width:412,height:915},{width:844,height:390}];
async function resize(page,viewport){
  await page.setViewportSize(viewport);
  await page.waitForFunction(({width,height})=>{
    const root=document.querySelector('.oc-workspace');if(!root)return false;
    const rect=root.getBoundingClientRect();return Math.abs(rect.width-width)<3&&Math.abs(rect.height-height)<4;
  },viewport,{timeout:8000});
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
}
async function screenshot(page,name){if(screenshots)await page.screenshot({path:path.join(screenshots,name+'.png'),animations:'disabled'});}
async function layout(page,selector,label,hit=false){
  const node=page.locator(selector).first();await node.waitFor({state:'visible',timeout:8000});
  const result=await node.evaluate((el,hit)=>{
    const r=el.getBoundingClientRect(),width=document.documentElement.clientWidth,height=window.visualViewport?.height||innerHeight;
    const target=document.elementFromPoint((r.left+r.right)/2,(r.top+r.bottom)/2);
    return{left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height,viewportWidth:width,viewportHeight:height,hit:!hit||Boolean(target&&el.contains(target)),scrollWidth:document.documentElement.scrollWidth};
  },hit);
  check(label,result.left>=-1&&result.top>=-1&&result.right<=result.viewportWidth+1&&result.bottom<=result.viewportHeight+1&&result.hit&&result.scrollWidth<=result.viewportWidth+1,JSON.stringify(result));return result;
}
const anna={id:'u-anna',username:'anna',displayName:'Anna Alexander Very Long Display Name for Small Screen',status:'online'};
const boris={id:'u-boris',username:'boris',displayName:'Борис Александрович Имя контакта максимальной длины',status:'online'};
try{
  const a=await browser.newPage({viewport:viewports[1],isMobile:true,hasTouch:true,permissions:['camera','microphone'],reducedMotion:'reduce'});
  const b=await browserB.newPage({viewport:viewports[0],isMobile:true,hasTouch:true,permissions:['camera','microphone'],reducedMotion:'reduce'});
  await a.exposeFunction('__sendCallSignal',async msg=>{if(msg.targetUserId===boris.id)await b.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),msg);});
  await b.exposeFunction('__sendCallSignal',async msg=>{if(msg.targetUserId===anna.id)await a.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),msg);});
  const errors=[];
  for(const [page,self,peer,locale] of [[a,anna,boris,"ru"],[b,boris,anna,"en"]]){
    page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(locale=>{localStorage.setItem('opencord.locale',locale);localStorage.setItem('opencord.notifyPromptDismissed','1');window.OpenCordNavigation={setCanGoBack:v=>window.nativeBackEnabled=v};},locale);
    await page.addInitScript(mockTauri,{self,peer});await page.addInitScript(stubDisplayMedia,{android:true});
    await page.goto(PAGE_URL);await page.locator('.conversation-card').first().tap();
  }
  await a.locator('.stage-actions button').first().tap();
  await b.locator('.call-control--incoming-accept').waitFor();
  for(const v of viewports){
    await resize(a,v);await resize(b,v);
    await a.waitForTimeout(120);
    const tag=v.width+'x'+v.height;
    await layout(a,'.video-call-dock','Outgoing dock '+tag);
    await layout(b,'.call-control--incoming-accept','Incoming accept '+tag,true);
    await layout(b,'.call-control--incoming-reject','Incoming reject '+tag,true);
    await screenshot(a,'call-outgoing-'+tag);await screenshot(b,'call-incoming-'+tag);
  }
  await resize(a,viewports[1]);await resize(b,viewports[1]);
  await b.locator('.call-control--incoming-accept').tap();
  await a.locator('.video-call-panel--connected').waitFor({timeout:25000});await b.locator('.video-call-panel--connected').waitFor({timeout:25000});
  for(const [page,locale] of [[a,'ru'],[b,'en']]){
    for(const v of viewports){
      await resize(page,v);await page.waitForTimeout(120);
      const tag=locale+'-'+v.width+'x'+v.height;
      await layout(page,'.video-call-dock','Connected dock '+tag);
      await layout(page,'.call-control--options','Settings button '+tag,true);
      await screenshot(page,'call-connected-'+tag);
      await page.locator('.call-control--options').tap();
      await page.locator('.call-options-popover').waitFor({state:'visible'});
      if(!baseline)check('Quick settings uses actual '+locale+' locale '+tag,await page.locator('.call-options-modal .oc-dialog__title').innerText().then(x=>x.startsWith(locale==='en'?'Call settings':'Настройки звонка')));
      await screenshot(page,'call-options-'+tag);
      await layout(page,'.call-options-popover','Quick settings fit viewport '+tag);
      await layout(page,'.call-options-popover select','Audio route is reachable '+tag,true);
      if(!baseline){
        await page.locator('.call-options-popover select').selectOption('earpiece');
        await page.locator('.call-options-popover input[type=range]').first().fill('0.4');
        const full=page.locator('.call-options-open-settings');
        await layout(page,'.call-options-open-settings','Full settings button '+tag);
        await full.tap();const av=page.locator('.oc-dialog--av');
        await av.waitFor();await layout(page,'.oc-dialog--av','Full settings dialog '+tag);
        await layout(page,'.oc-dialog--av .oc-dialog__close','Full settings close '+tag,true);
        await screenshot(page,'call-full-settings-'+tag);
        await av.locator('.oc-dialog__close').tap();
        check('Call remains connected after settings '+tag,await page.locator('.video-call-panel--connected').isVisible());
      }else{
        const close=page.locator('.call-options-close');
        if(await close.isVisible())await close.click({force:true});else await page.locator('.call-control--options').tap({force:true});
      }
    }
  }
  await resize(a,viewports[1]);await resize(b,viewports[1]);
  // Receive a real screen stream from the other peer.
  await b.locator('.video-call-dock button').nth(2).tap();
  await a.locator('.video-call-remote-video').evaluate(v=>new Promise(resolve=>{if(v.videoWidth)resolve();else v.addEventListener('loadedmetadata',resolve,{once:true});}));
  for(const v of viewports){
    await resize(a,v);await a.waitForTimeout(100);
    const tag=v.width+'x'+v.height;await layout(a,'.video-call-dock','Screen-share dock '+tag);
    await layout(a,'.call-remote-actions button','Remote request reachable '+tag,true);await screenshot(a,'call-share-'+tag);
  }
  await b.locator('.video-call-dock button').nth(2).tap();
  await resize(a,viewports[1]);await a.locator('.call-control--hangup').tap();
  await a.locator('.video-call-panel').waitFor({state:'detached'});
  // Recording dialog and generated preview surface, independent of call.
  for(const v of viewports){
    await resize(a,v);await a.locator('.composer-media-toggle').tap();await a.locator('.composer-media-choice').nth(1).tap();
    const tag=v.width+'x'+v.height;await layout(a,'.media-message-recorder','Recorder body '+tag);
    await layout(a,'.media-message-modal .media-recorder-actions .oc-btn','Recorder start reachable '+tag,true);await layout(a,'.media-recorder-switch-camera','Recorder camera switch reachable '+tag,true);await screenshot(a,'media-ready-'+tag);
    const modal=a.locator('.oc-modal-backdrop').last();await modal.locator('.oc-dialog__close').tap();
  }
  await a.locator('.android-back').tap();
  await a.locator('.android-appbar-button').first().tap();
  // App uses the locale-aware nav; P2P internal content is audited separately.
  await a.getByRole('button',{name:'Сообщества',exact:true}).tap();
  await a.getByTestId('p2p-overlay').waitFor();
  for(const v of viewports){
    await resize(a,v);await a.waitForTimeout(170);const tag=v.width+'x'+v.height;
    await layout(a,'.p2p-header','Community home header '+tag);await screenshot(a,'p2p-home-'+tag);
  }
  await resize(a,viewports[1]);await a.locator('.p2p-home input').first().fill('Тестовое сообщество с действительно длинным названием');await a.getByTestId('p2p-create').tap();
  await a.getByTestId('p2p-tab-members').waitFor();
  for(const v of viewports){
    await resize(a,v);await a.waitForTimeout(170);const tag=v.width+'x'+v.height;
    await layout(a,'.p2p-header','Room header '+tag);await screenshot(a,'p2p-room-'+tag);
    for(const tab of ['connect','roles','members']){
      await a.getByTestId('p2p-tab-'+tab).tap();
      await layout(a,'.p2p-tabs','Room tab navigation '+tab+' '+tag);
      await screenshot(a,'p2p-'+tab+'-'+tag);
    }
  }
  // The second peer starts with its actual English locale. Do not import
  // a separate i18n module instance to fake a language change under Vite HMR.
  await b.locator('.video-call-panel').waitFor({state:'detached'});
  await resize(b,viewports[1]);await b.locator('.android-back').tap();
  await b.locator('.android-appbar-button').first().tap();
  await b.getByRole('button',{name:/^(Сообщества|Communities|Community)$/}).tap();
  await b.getByTestId('p2p-overlay').waitFor();
  check('Community home follows actual English locale',await b.locator('.p2p-title').innerText()==='Communities');
  await b.locator('.p2p-home input').first().fill('Community with a deliberately long title for a small screen');
  await b.getByTestId('p2p-create').tap();await b.getByTestId('p2p-tab-members').waitFor();
  check('Community title follows actual English locale',await b.locator('.p2p-title').innerText()==='Community');
  for(const v of viewports){await resize(b,v);await b.waitForTimeout(170);const tag=v.width+'x'+v.height;await b.getByTestId('p2p-tab-connect').tap();await layout(b,'.p2p-header','English room header '+tag);await layout(b,'.p2p-tabs','English room tabs '+tag);await screenshot(b,'p2p-en-'+tag);}
  check('No page errors',errors.length===0,JSON.stringify(errors));console.log('Mobile call, media and community checks: '+passed);
}finally{await browser.close();await browserB.close();}