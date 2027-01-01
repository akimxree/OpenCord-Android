// Real Android Chromium viewport geometry. Actual call is established with
// a second real WebRTC peer; only the transport/signalling IPC is synthetic.
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
const url=process.env.OPENCORD_URL||'http://127.0.0.1:1420/';
const executablePath=process.env.CHROME_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const baseline=process.env.OPENCORD_COMPOSER_BASELINE==='1';
const screenshots=process.env.OPENCORD_COMPOSER_SCREENSHOTS;
if(screenshots)await mkdir(screenshots,{recursive:true});
const browser=await chromium.launch({executablePath,headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-features=WebRtcHideLocalIpsWithMdns']});
const peerBrowser=await chromium.launch({executablePath,headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-features=WebRtcHideLocalIpsWithMdns']});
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


const sizes=[{width:363,height:792},{width:360,height:800},{width:390,height:844},{width:412,height:915},{width:844,height:390}];
const handsetUA='Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/145.0.0.0 Mobile Safari/537.36';
const self={id:'u-composer-a',username:'alice',displayName:'Alice',status:'online'};
const peer={id:'u-composer-b',username:'boris',displayName:'Boris',status:'online'};
let passed=0;let failures=0;
function check(condition,label,diagnostic={}){
 if(!condition){failures++;console.log('FAIL '+label+' '+JSON.stringify(diagnostic));if(!baseline)assert.ok(condition,label+' '+JSON.stringify(diagnostic));}
 else{passed++;console.log('PASS '+label);}
}
async function resize(page,v){
 await page.setViewportSize(v);await page.waitForFunction(({width,height})=>{const r=document.querySelector('.oc-workspace')?.getBoundingClientRect();return r&&Math.abs(r.width-width)<1&&Math.abs(r.height-height)<1;},v);
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
}
async function geometry(page,mode,tag,count){
 const selector=mode==='call'?'.call-chat-panel .composer-shell':'.conversation-stage > .composer-zone .composer-shell';
 const shell=page.locator(selector);await shell.waitFor();
 const data=await shell.evaluate(el=>{
  const rect=e=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,w:r.width,h:r.height,cx:r.x+r.width/2,cy:r.y+r.height/2,right:r.right,bottom:r.bottom};};
  const items=[...el.querySelectorAll('.composer-tool,.composer-send')].map(button=>{
   const icon=button.querySelector('svg'),r=rect(button),g=icon?rect(icon):null;
   const hit=document.elementFromPoint(r.cx,r.cy);
   return{...r,icon:g,hit:!!hit&&button.contains(hit),label:button.getAttribute('aria-label')};
  });
  return {shell:rect(el),textarea:rect(el.querySelector('textarea')),items,toolsPadding:getComputedStyle(el.querySelector('.composer-tools')).paddingBottom,
    viewport:{width:innerWidth,height:visualViewport?.height??innerHeight},windowY:scrollY,documentWidth:document.documentElement.scrollWidth};
 });
 console.log('GEOMETRY '+tag+' '+mode+' '+JSON.stringify(data));
 const items=data.items, first=items[0],last=items.at(-1), centers=items.map(x=>x.cy);
 check(items.length===count&&items.every(x=>x.w===44&&x.h===44&&x.hit&&x.label),tag+' '+mode+' every visible icon has a 44px accessible hit target',data);
 check(Math.max(...centers)-Math.min(...centers)<=.5,tag+' '+mode+' all buttons share one centerline',data);
 check(items.every(x=>x.icon&&Math.abs(x.icon.cx-x.cx)<=.5&&Math.abs(x.icon.cy-x.cy)<=.5&&x.icon.w===20&&x.icon.h===20),tag+' '+mode+' identical centered 20px icons',data);
 check(items.slice(1,-1).every((x,i)=>Math.abs(x.cx-items[i].cx-44)<=.5),tag+' '+mode+' consecutive tool targets equally spaced',data);
 check(Math.abs(first.x-data.shell.x-(data.shell.right-last.right))<=.5&&Math.abs(first.y-data.shell.y-(data.shell.bottom-first.bottom))<=.5,tag+' '+mode+' shell edge insets symmetrical',data);
 check(data.textarea.w>=80&&data.shell.bottom<=data.viewport.height+1&&data.shell.x>=0&&data.shell.right<=data.viewport.width+1&&data.documentWidth<=data.viewport.width&&data.windowY===0,tag+' '+mode+' editable input and shell stay in viewport',data);
 check(Math.abs(data.textarea.cy-first.cy)<=.5,tag+' '+mode+' text field center aligned',data);
 if(screenshots)await shell.screenshot({path:screenshots+'/'+tag+'-'+mode+'.png',animations:'disabled'});
}
try{
 const a=await browser.newPage({viewport:sizes[0],isMobile:true,hasTouch:true,deviceScaleFactor:3.5,userAgent:handsetUA,reducedMotion:'reduce',permissions:['microphone']});
 const b=await peerBrowser.newPage({viewport:{width:1000,height:800},permissions:['microphone']});
 const errors=[];
 await a.exposeFunction('__sendCallSignal',async msg=>{if(msg.targetUserId===peer.id)await b.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),msg);});
 await b.exposeFunction('__sendCallSignal',async msg=>{if(msg.targetUserId===self.id)await a.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),msg);});
 for(const [page,user,other,platform] of [[a,self,peer,'android'],[b,peer,self,'desktop']]){
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{localStorage.setItem('opencord.locale','ru');localStorage.setItem('opencord.notifyPromptDismissed','1');});
  await page.addInitScript(mockTauri,{self:user,peer:other});
  await page.goto(url+'?platform='+platform);await page.locator('.conversation-card').first().click();
 }
 const normal=a.locator('.conversation-stage > .composer-zone textarea');
 for(const v of sizes){
  await resize(a,v);await normal.fill('');await geometry(a,'chat',v.width+'x'+v.height+'-empty',v.width<=404?4:5);
  await normal.fill('A short message');await geometry(a,'chat',v.width+'x'+v.height+'-draft',4);
  await normal.fill('');await normal.blur();
 }
 await resize(a,sizes[0]);await normal.focus();await normal.fill('Keyboard draft');
 await resize(a,{width:363,height:430});await geometry(a,'chat','363-keyboard',4);await normal.fill('');await normal.blur();
 await resize(a,sizes[0]);
 // Media picker stays anchored and opens via an actual touch.
 await a.locator('.composer-media-toggle').tap();await a.locator('.composer-media-choice').first().waitFor();
 check(await a.locator('.composer-media-choice').count()===2,'phone media choices remain available');
  const delivery=a.locator('.composer-media-picker .composer-delivery-choice');
  const deliveryRect=await delivery.evaluate(el=>{const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return{height:r.height,hit:!!hit&&el.contains(hit),label:el.getAttribute('aria-label')};});
  check(await delivery.count()===1&&deliveryRect.height>=44&&deliveryRect.hit&&Boolean(deliveryRect.label),'compact menu adds a separately labeled 44px delivery action',deliveryRect);
 await a.locator('.composer-media-toggle').tap();
 await a.locator('.stage-actions button').first().tap();await b.locator('.call-control--incoming-accept').waitFor();
 await b.locator('.call-control--incoming-accept').click();
 await a.locator('.video-call-panel--connected').waitFor({timeout:25000});await b.locator('.video-call-panel--connected').waitFor({timeout:25000});
 check(true,'real WebRTC call connects on both peers');
 await a.locator('.call-control--chat').tap();await a.locator('.call-chat-panel').waitFor();
 const inCall=a.locator('.call-chat-panel textarea');
 for(const v of sizes){
  await resize(a,v);await inCall.fill('');await geometry(a,'call',v.width+'x'+v.height+'-empty',4);
  await inCall.fill('A short message');await geometry(a,'call',v.width+'x'+v.height+'-draft',4);
  await inCall.fill('');await inCall.blur();
 }
 await resize(a,{width:844,height:390});await inCall.focus();await inCall.fill('Keyboard draft');
 await resize(a,{width:844,height:226});await geometry(a,'call','844-landscape-keyboard',4);
 await inCall.blur();await resize(a,sizes[0]);
 await a.locator('.call-chat-close').tap();
 check(await a.locator('.video-call-panel--connected').isVisible(),'closing chat keeps voice call connected');
 check(errors.length===0,'no page errors',errors);
 console.log('COMPOSER CHECKS',passed,'passed, failures',failures);
 if(!baseline)assert.equal(failures,0);
}finally{await browser.close();await peerBrowser.close();}