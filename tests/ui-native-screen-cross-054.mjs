// Android real native bridge path with synthetic MediaProjection frames and real RTP.
// OPENCORD_DESKTOP_URL can point to the separately checked out Windows source client.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const BASE_URL = process.env.OPENCORD_URL || 'http://127.0.0.1:1420/';
const PAGE_URL = BASE_URL + '?platform=android';
const DESKTOP_URL = (process.env.OPENCORD_DESKTOP_URL || BASE_URL) + '?platform=desktop';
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
  if (android) {
    // The test must use the native bridge, not silently take a desktop path.
    navigator.mediaDevices.getDisplayMedia = async () => { throw new Error('unexpected getDisplayMedia on Android'); };
    window.OpenCordAudio = { select: () => true, release: () => {} };
    return;
  }
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas=document.createElement('canvas');
    canvas.width=640;canvas.height=360;
    const ctx=canvas.getContext('2d');
    let tick=0;
    const draw=()=>{
      ctx.fillStyle='#15325a';ctx.fillRect(0,0,640,360);
      ctx.fillStyle='#38bdf8';ctx.fillRect((++tick*13)%590,110,50,50);
      ctx.fillStyle='#fff';ctx.font='24px sans-serif';ctx.fillText('Windows slide '+tick,24,40);
    };
    draw();
    const stream=canvas.captureStream(20);
    const track=stream.getVideoTracks()[0];
    const timer=setInterval(()=>{if(track.readyState!=='live')clearInterval(timer);else draw();},50);
    return stream;
  };
}


function stubNativeProjection() {
  let session=null;
  const canvas=document.createElement('canvas');
  const ctx=canvas.getContext('2d');
  let timer=0,tick=0;
  window.__nativeMode='denied';
  window.__nativeStatic=true;
  window.__nativeShape=[180,320];
  window.__nativeRequests=[];
  window.__nativeStops=[];
  const wake=()=>window.dispatchEvent(new Event('opencord-screen-frame'));
  const render=()=>{
    if(!session||session.state!=='active')return;
    [canvas.width,canvas.height]=window.__nativeShape;
    ctx.fillStyle='#cc3311';ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle='#fff';ctx.font='bold 22px sans-serif';ctx.fillText('SLIDE '+(++tick),8,30);
    ctx.fillStyle='#001aff';ctx.fillRect(0,canvas.height-20,canvas.width,20);
    session.frame=canvas.toDataURL('image/jpeg',.9).split(',')[1];wake();
  };
  window.OpenCordScreen={
    request(id){
      clearInterval(timer);window.__nativeRequests.push(id);
      session={id,state:window.__nativeMode,frame:''};
      if(session.state==='active'){render();timer=setInterval(()=>{if(!window.__nativeStatic||canvas.width!==window.__nativeShape[0]||canvas.height!==window.__nativeShape[1])render();else wake();},window.__nativeStatic?1000:120);}
      else queueMicrotask(wake);
      return true;
    },
    status(id){return session?.id===id?session.state:'idle';},
    takeFrame(id){if(session?.id!==id)return '';const frame=session.frame;session.frame='';return frame;},
    stop(id){if(session?.id!==id)return;window.__nativeStops.push(id);session.state='idle';session.frame='';clearInterval(timer);wake();},
  };
  window.__revokeProjection=()=>{session.state='idle';session.frame='';clearInterval(timer);wake();};
}

const browserA=await chromium.launch({executablePath:CHROME_PATH,headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-features=WebRtcHideLocalIpsWithMdns']});
const browserB=await chromium.launch({executablePath:CHROME_PATH,headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-features=WebRtcHideLocalIpsWithMdns']});
let passed=0;
const check=(name,value)=>{assert.ok(value,name);passed++;console.log('PASS '+name);};
try {
  const anna={id:'u-anna',username:'anna',displayName:'Anna',status:'online'};
  const boris={id:'u-boris',username:'boris',displayName:'Boris',status:'online'};
  const a=await browserA.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,permissions:['microphone','camera']});
  const b=await browserB.newPage({viewport:{width:1280,height:860},permissions:['microphone','camera']});
  const errors=[];
  for(const [page,self,peer] of [[a,anna,boris],[b,boris,anna]]){
    page.on('pageerror',error=>errors.push(String(error)));
    await page.addInitScript(()=>{localStorage.setItem('opencord.locale','ru');localStorage.setItem('opencord.notifyPromptDismissed','1');});
    await page.addInitScript(mockTauri,{self,peer});
    await page.addInitScript(stubDisplayMedia,{android:page===a});
  }
  await a.addInitScript(stubNativeProjection);
  await a.exposeFunction('__sendCallSignal',async msg=>{if(msg.targetUserId===boris.id)await b.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),msg);});
  await b.exposeFunction('__sendCallSignal',async msg=>{if(msg.targetUserId===anna.id)await a.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),msg);});
  await a.goto(PAGE_URL);
  await b.goto(DESKTOP_URL);
  await a.locator('.conversation-card').first().tap();
  await b.locator('.conversation-card').first().click();
  await a.locator('.stage-actions button').first().tap();
  await b.locator('.call-control--incoming-accept').click({timeout:15000});
  for(const page of [a,b])await page.locator('.video-call-panel--connected').waitFor({timeout:30000});
  check('Android and desktop source clients establish a real WebRTC call',true);
  const remoteVideo=page=>page.locator('.video-call-remote-video');
  async function waitVideo(page,width=null,height=null){
    await page.waitForFunction(({width,height})=>{
      const v=document.querySelector('.video-call-remote-video');
      return Boolean(v&&v.readyState>=2&&v.videoWidth>0&&(!width||v.videoWidth===width)&&(!height||v.videoHeight===height));
    },{width,height},{timeout:20000});
  }
  async function checkExpanded(page, label){
    const geometry=await page.evaluate(()=>{
      const panel=document.querySelector('.video-call-panel--expanded').getBoundingClientRect();
      const dock=document.querySelector('.video-call-dock').getBoundingClientRect();
      const video=document.querySelector('.video-call-remote-video');
      const v=video.getBoundingClientRect();
      return {panel:[panel.left,panel.top,panel.right,panel.bottom],dock:[dock.left,dock.top,dock.right,dock.bottom],video:[v.width,v.height],fit:getComputedStyle(video).objectFit,viewport:[innerWidth,innerHeight],scrollWidth:document.documentElement.scrollWidth};
    });
    const good=geometry.panel[0]>=-1&&geometry.panel[1]>=-1&&geometry.panel[2]<=geometry.viewport[0]+1&&geometry.panel[3]<=geometry.viewport[1]+1&&geometry.dock[3]<=geometry.viewport[1]+1&&geometry.dock[1]>=0&&geometry.video[0]>50&&geometry.video[1]>50&&geometry.scrollWidth<=geometry.viewport[0]+1&&geometry.fit==='contain';
    if(!good)console.error('Viewer geometry:',geometry);
    check(label,good);
  }
  const androidShare=a.locator('.call-control').filter({has:a.locator('svg.lucide-screen-share')});
  const androidStop=a.locator('.call-control').filter({has:a.locator('svg.lucide-screen-share-off')});
  const desktopShare=b.locator('.call-control').filter({has:b.locator('svg.lucide-screen-share')});
  const desktopStop=b.locator('.call-control').filter({has:b.locator('svg.lucide-screen-share-off')});

  await androidShare.tap();
  await a.waitForFunction(()=>window.__nativeStops.length===1,null,{timeout:10000});
  check('denied Android system capture leaves call connected and no remote video',await a.locator('.video-call-panel--connected').isVisible() && await b.locator('.video-call-expand').count()===0);

  await a.evaluate(()=>window.__nativeMode='active');
  await androidShare.tap();
  await waitVideo(b,180,320);
  check('Windows decodes a static portrait presentation from Android native bridge',true);
  const sample=await b.evaluate(()=>{
    const v=document.querySelector('.video-call-remote-video');
    const canvas=document.createElement('canvas');canvas.width=1;canvas.height=1;
    const c=canvas.getContext('2d');c.drawImage(v,v.videoWidth/2,v.videoHeight/2,1,1,0,0,1,1);
    return [...c.getImageData(0,0,1,1).data];
  });
  check('Windows viewer receives actual red presentation pixels',sample[0]>125&&sample[1]<100&&sample[2]<100);
  await a.evaluate(()=>window.__nativeShape=[320,180]);
  await waitVideo(b,320,180);
  check('rotated Android presentation changes Windows video aspect without reconnecting',true);
  await b.locator('.video-call-expand').click();
  await b.locator('body.oc-call-expanded').waitFor();
  await checkExpanded(b,'expanded Windows presentation viewer and dock fit the screen');
  await b.locator('.video-call-expand').click();

  await a.evaluate(()=>window.__revokeProjection());
  await b.locator('.video-call-expand').waitFor({state:'detached',timeout:15000});
  await androidShare.waitFor({timeout:10000});
  check('OS revocation removes the screen viewer and restores Android share button',await a.locator('.video-call-panel--connected').isVisible());
  await a.evaluate(()=>window.__nativeStatic=false);
  await androidShare.tap();
  await waitVideo(b,320,180);
  check('Android shares a second time after revocation without ending the call',await a.evaluate(()=>new Set(window.__nativeRequests).size===3));
  await androidStop.tap();
  await b.locator('.video-call-expand').waitFor({state:'detached',timeout:15000});
  check('explicit Android stop removes the remote viewer',true);

  await desktopShare.click();
  await waitVideo(a,640,360);
  check('Android viewer decodes a presentation streamed from Windows source client',true);
  await a.locator('.video-call-expand').tap();
  await a.locator('body.oc-call-expanded').waitFor();
  await checkExpanded(a,'expanded mobile presentation viewer and dock fit portrait screen');
  await a.setViewportSize({width:844,height:390});
  await a.waitForTimeout(300);
  await checkExpanded(a,'expanded mobile presentation viewer and dock fit landscape screen');
  await a.locator('.video-call-expand').tap();
  await desktopStop.click();
  await a.locator('.video-call-expand').waitFor({state:'detached',timeout:15000});
  check('Windows presenter stop closes Android viewer without dropping call',await a.locator('.video-call-panel--connected').isVisible());
  await a.locator('.call-control--hangup').tap();
  await b.locator('.video-call-panel').waitFor({state:'detached',timeout:15000});
  check('call hangs up after two-way presentations',true);
  check('no unhandled app errors',errors.length===0);
  console.log('Cross-source native screen tests: '+passed);
} finally {await Promise.all([browserA.close(),browserB.close()]);}
