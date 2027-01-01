// Defensive lifecycle test: delayed fake microphone and consented synthetic projection. No real accounts or devices.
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
        case 'auth_restore': return window.__expireSession ? null : self;
        case 'messages_send': if(window.__expireSession) throw new Error('Сессия истекла'); return {id:'qa',content:args.content,createdAt:new Date().toISOString()};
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


function stubLifecycle() {
  const acquire=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  window.__deferMic=false;window.__denyMic=false;window.__micGrants=[];window.__capturedMedia=[];window.__pcCreated=[];
  let prepared=false,connected=false,audioOnly=false;
  window.__audioState={selected:'auto',actual:'earpiece',pending:false,error:false,proximity:false};
  const publish=()=>{window.__audioState.proximity=prepared&&connected&&audioOnly;window.dispatchEvent(new Event('opencord-audio-route'));};
  window.OpenCordAudio={
    prepare(){prepared=true;publish();return true;},
    configure(active,only){connected=active;audioOnly=only;publish();},
    select(){return true;},
    release(){prepared=false;connected=false;audioOnly=false;publish();},
    state(){return JSON.stringify(window.__audioState);},
  };
  window.__prepared=()=>prepared;
  navigator.mediaDevices.getUserMedia=async constraints=>{
    if(constraints.audio&&window.__denyMic)throw new DOMException('Denied','NotAllowedError');
    if(constraints.audio&&window.__deferMic)await new Promise(resolve=>window.__micGrants.push(resolve));
    const stream=await acquire(constraints);window.__capturedMedia.push(stream);return stream;
  };
  const PC=window.RTCPeerConnection;
  window.RTCPeerConnection=new Proxy(PC,{construct(target,args){const pc=Reflect.construct(target,args,target);window.__pcCreated.push(pc);return pc;}});
}

const opts={executablePath:CHROME_PATH,headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-features=WebRtcHideLocalIpsWithMdns']};
const browserA=await chromium.launch(opts),browserB=await chromium.launch(opts);
let passed=0;
const check=(name,value)=>{assert.ok(value,name);passed++;console.log('PASS '+name);};
const self={id:'u-a',username:'anna',displayName:'Anna',status:'online'}, peer={id:'u-b',username:'boris',displayName:'Boris',status:'online'};
async function setup(browser,owner,contact,android){
  const page=await browser.newPage({viewport:android?{width:390,height:844}:{width:1280,height:860},isMobile:android,hasTouch:android,permissions:['microphone','camera']});
  await page.addInitScript(()=>{localStorage.setItem('opencord.locale','ru');localStorage.setItem('opencord.notifyPromptDismissed','1');});
  await page.addInitScript(mockTauri,{self:owner,peer:contact});
  if(android){await page.addInitScript(stubNativeProjection);await page.addInitScript(stubLifecycle);}
  return page;
}
const callButton=page=>page.locator('.stage-actions button').first();
const hangup=page=>page.locator('.call-control--hangup');
const panel=page=>page.locator('.video-call-panel');
try {
  const early=await setup(browserA,self,peer,true);
  await early.exposeFunction('__sendCallSignal',async()=>{});
  await early.goto(PAGE_URL);
  await early.locator('.conversation-card').first().tap();
  await early.evaluate(({peer})=>{
    window.__deferMic=true;
    const common={event:'call.signal',callId:'early-test',conversationId:'c-call',fromUserId:peer.id};
    window.__emit('call-event',{...common,signalType:'invite',payload:{media:'audio'}});
  },{peer});
  await early.locator('.call-control--incoming-accept').waitFor();
  await early.evaluate(async({peer})=>{const pc=new RTCPeerConnection({iceServers:[]});pc.createDataChannel('consent-fixture');const offer=await pc.createOffer();pc.close();window.__pcCreated.pop();window.__emit('call-event',{event:'call.signal',callId:'early-test',conversationId:'c-call',fromUserId:peer.id,signalType:'offer',payload:{type:offer.type,sdp:offer.sdp,offerId:crypto.randomUUID(),offerSequence:1}});},{peer});
  await early.waitForTimeout(300);
  check('early offer does not open microphone before explicit local acceptance',await early.evaluate(()=>window.__micGrants.length===0&&!window.__prepared()));
  await early.locator('.call-control--incoming-reject').tap();
  await panel(early).waitFor({state:'detached'});

  await callButton(early).tap();
  await early.waitForFunction(()=>window.__micGrants.length===1);
  await hangup(early).tap();
  await panel(early).waitFor({state:'detached'});
  await callButton(early).tap(); // second call starts while first permission result is outstanding
  await early.waitForFunction(()=>window.__micGrants.length===2);
  await early.evaluate(()=>window.__micGrants[0]());
  await early.waitForFunction(()=>window.__capturedMedia.length===1&&window.__capturedMedia[0].getAudioTracks()[0].readyState==='ended');
  check('late first permission track is stopped, not attached to second call',await early.evaluate(()=>window.__mockCalls.filter(x=>x.cmd==='call_signal'&&x.args.signalType==='invite').length===0));
  await early.evaluate(()=>window.__micGrants[1]());
  await early.waitForFunction(()=>window.__mockCalls.filter(x=>x.cmd==='call_signal'&&x.args.signalType==='invite').length===1);
  check('second distinct attempt sends exactly one invite and has a live mic',await early.evaluate(()=>window.__capturedMedia[1].getAudioTracks()[0].readyState==='live'));
  await hangup(early).tap();
  await panel(early).waitFor({state:'detached'});
  check('hangup stops both microphone attempts and releases native route',await early.evaluate(()=>!window.__prepared()&&window.__capturedMedia.every(s=>s.getTracks().every(t=>t.readyState==='ended'))));
  await early.evaluate(()=>{window.__deferMic=false;window.__denyMic=true;});
  await early.evaluate(({peer})=>window.__emit('call-event',{event:'call.signal',callId:'deny-test',conversationId:'c-call',fromUserId:peer.id,signalType:'invite',payload:{media:'audio'}}),{peer});
  await early.locator('.call-control--incoming-accept').tap();
  await early.locator('.video-call-panel--error').waitFor();
  check('answerer microphone denial terminates preparation rather than leaving route active',await early.evaluate(()=>!window.__prepared()&&window.__pcCreated.length===0));
  await early.close();

  const a=await setup(browserA,self,peer,true);
  const b=await setup(browserB,peer,self,false);
  await a.exposeFunction('__sendCallSignal',async msg=>{if(msg.targetUserId===peer.id)await b.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),msg);});
  await b.exposeFunction('__sendCallSignal',async msg=>{if(msg.targetUserId===self.id)await a.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),msg);});
  await a.goto(PAGE_URL);await b.goto(DESKTOP_URL);
  await a.locator('.conversation-card').first().tap();await b.locator('.conversation-card').first().click();
  await callButton(a).tap();
  await b.locator('.call-control--incoming-accept').click({timeout:15000});
  for(const page of [a,b])await page.locator('.video-call-panel--connected').waitFor({timeout:30000});
  await a.waitForFunction(()=>window.__audioState.proximity);
  check('caller and answerer still establish genuine WebRTC and voice-only proximity',true);
  // Some OEM WebViews expose pre-negotiated video as live/unmuted and
  // retain the previous element's dimensions while decoding zero new frames.
  const reserved=await a.evaluate(()=>{
    const pc=window.__pcCreated[0];
    const receivers=pc.getReceivers();
    const videoTrack=receivers.find(r=>r.track.kind==='video')?.track;
    const screenAudio=receivers.filter(r=>r.track.kind==='audio')[1]?.track;
    const video=document.querySelector('.video-call-remote-video');
    if(!videoTrack||!video)return false;
    window.__reservedFixture={videoTrack,screenAudio,video};
    Object.defineProperty(videoTrack,'muted',{configurable:true,get:()=>false});
    if(screenAudio)Object.defineProperty(screenAudio,'muted',{configurable:true,get:()=>false});
    for(const [name,value] of [['videoWidth',640],['videoHeight',360],['readyState',2]])Object.defineProperty(video,name,{configurable:true,get:()=>value});
    videoTrack.dispatchEvent(new Event('unmute'));
    screenAudio?.dispatchEvent(new Event('unmute'));
    for(const name of ['loadedmetadata','loadeddata','canplay','playing','resize'])video.dispatchEvent(new Event(name));
    return videoTrack.readyState==='live';
  });
  check('fixture provides a live/unmuted reserved receiver and stale video dimensions',reserved);
  await a.waitForTimeout(1400);
  check('reserved unmuted audio/video and stale metadata do not suppress voice-only proximity',await a.evaluate(()=>window.__audioState.proximity&&!!document.querySelector('.video-call-panel.call-panel--audio')&&!document.querySelector('.video-call-expand')));
  await a.evaluate(()=>{
    const {videoTrack,screenAudio,video}=window.__reservedFixture;
    delete videoTrack.muted;if(screenAudio)delete screenAudio.muted;
    for(const name of ['videoWidth','videoHeight','readyState'])delete video[name];
  });

  const sessionId=await a.evaluate(()=>window.__mockCalls.find(x=>x.cmd==='call_signal'&&x.args.signalType==='invite').args.callId);
  await a.evaluate(({sessionId,peer})=>window.__emit('call-event',{event:'call.signal',callId:sessionId,conversationId:'c-call',fromUserId:peer.id,signalType:'screen_state',payload:{sharing:true}}),{sessionId,peer});
  await a.waitForTimeout(1000);
  check('explicit remote presentation intent suppresses proximity even before any decoded video',await a.evaluate(()=>!window.__audioState.proximity));
  await a.evaluate(({sessionId,peer})=>window.__emit('call-event',{event:'call.signal',callId:sessionId,conversationId:'c-call',fromUserId:peer.id,signalType:'screen_state',payload:{sharing:false,camera:false}}),{sessionId,peer});
  await a.waitForFunction(()=>window.__audioState.proximity);
  check('remote presentation stop restores voice-only proximity',true);

  await a.evaluate(()=>window.__nativeMode='active');
  await a.locator('.call-control').filter({has:a.locator('svg.lucide-screen-share')}).tap();
  await b.waitForFunction(()=>document.querySelector('.video-call-remote-video')?.videoWidth>0,null,{timeout:15000});
  await a.locator('.call-control--chat').tap();
  await a.locator('.call-chat-panel textarea').fill('session expiry regression');
  await a.evaluate(()=>window.__expireSession=true);
  await a.locator('.call-chat-panel .composer-send').tap();
  await a.locator('.auth-screen').waitFor({timeout:10000});
  await a.waitForFunction(()=>!window.__prepared()&&window.__capturedMedia.every(s=>s.getTracks().every(t=>t.readyState==='ended'))&&window.__pcCreated.every(p=>p.connectionState==='closed')&&window.__nativeStops.length>=1);
  check('session expiry closes local microphone, RTP, projection and native route with no UI remaining',await a.evaluate(()=>!document.querySelector('.video-call-panel')));
  console.log('Call lifecycle checks passed: '+passed);
} finally {await Promise.all([browserA.close(),browserB.close()]);}
