// Real Android touch/keyboard regression, local browser WebRTC signal fixture.
// Clipboard API permission, fallback and failure are exercised independently.
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
const url=process.env.OPENCORD_URL||'http://127.0.0.1:1420/';
const executablePath=process.env.CHROME_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const browser=await chromium.launch({executablePath,headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required','--disable-features=WebRtcHideLocalIpsWithMdns']});
function mockTauri({ self, peer }) {
  window.__OPEN_CORD_TEST_P2P__=true;
  window.OpenCordNavigation={setCanGoBack(){}};
  const now='2026-01-02T10:00:00Z';
  const base=(id,content,extra={})=>({id,senderId:peer.id,content,createdAt:now,...extra});
  const messages=[
    base('deleted','deleted',{deletedAt:now}),
    base('placeholder','__E2EE_UNDECRYPTABLE__'),
    base('wire','OCP2P-CTRL1:opaque'),
    base('receipt','[Community invitation]'),
    base('typed','visible placeholder',{communityControl:{v:1}}),
    base('file','📎 secret.pdf'),
    base('own','Own visible text',{senderId:self.id}),
    base('text','  Exact text — Привет 🌙\nsecond line  '),
  ];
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
        case 'messages_direct': return { conversationId: 'c-call', peer, messages };
        case 'messages_history': return [];
        case 'conversation_preferences_get':return {pinned:false,clearedAt:null,pinnedMessageIds:[]};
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



const self={id:'copy-a',username:'alice',displayName:'Alice',status:'online'};
const peer={id:'copy-b',username:'boris',displayName:'Boris',status:'online'};
const expected='  Exact text — Привет 🌙\nsecond line  ';
const menuName='Copy message';
let passed=0;
function check(condition,label){assert.ok(condition,label);console.log('PASS',label);passed++;}
async function hold(page,row,{move=false}={}){
  await row.scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  const r=await row.boundingBox(),x=Math.round(r.x+r.width*.5),y=Math.round(r.y+r.height*.5);
  const cdp=await page.context().newCDPSession(page);
  try{
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y,id:1}]});
    if(move)await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y:y+30,id:1}]});
    await page.waitForTimeout(650);
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await page.waitForTimeout(120);
  }finally{await cdp.detach();}
}
async function setClipboardMode(page,mode){
 await page.evaluate(mode=>{
    window.__copies=[];
    if(!window.__copyNative){window.__copyNative=navigator.clipboard.writeText.bind(navigator.clipboard);window.__execNative=document.execCommand.bind(document);}
    Object.defineProperty(navigator.clipboard,'writeText',{configurable:true,value:mode==='missing'?undefined:async text=>{
      if(mode==='native'){await window.__copyNative(text);window.__copies.push({kind:'native',text});return;}
      throw new DOMException('Denied','NotAllowedError');
    }});
    document.execCommand=(command,...args)=>{
      if(command!=='copy')return window.__execNative(command,...args);
      const text=document.activeElement?.value;
      if(mode==='failure')return false;
      window.__copies.push({kind:'fallback',text});
      return window.__execNative(command,...args);
    };
  },mode);
}
async function assertCopy(page,row,mode,expected,community=false,keyboard=false){
 await setClipboardMode(page,mode);
 if(keyboard){await row.focus();await row.press('Shift+F10');}
 else await hold(page,row);
 const action=page.getByRole(community?'button':'menuitem',{name:menuName,exact:true});
 await action.waitFor({timeout:5000});
 check((await page.evaluate(()=>window.__copies.length))===0,mode+' no copy on opening hold/release');
 if(keyboard){await action.focus();await action.press('Enter');}else await action.tap();
 const notice=community?page.locator('.p2p-copy-notice'):page.locator('.toast');
 await notice.getByText(mode==='failure'?'Could not copy the message':'Message copied',{exact:true}).or(notice.filter({hasText:mode==='failure'?'Could not copy the message':'Message copied'})).first().waitFor({timeout:5000});
 const calls=await page.evaluate(()=>window.__copies);
 if(mode==='failure')check(calls.length===0,'failure reports error without false success');
 else {
   check(calls.length===1&&calls[0].kind===(mode==='native'?'native':'fallback')&&calls[0].text===expected,mode+' exact user text via explicit action');
   const read=await page.evaluate(()=>navigator.clipboard.readText());check(read.replace(/\r\n/g,'\n')===expected,mode+' actual clipboard exact text (platform newlines): '+JSON.stringify(read));
 }
}
try{
 const a=await browser.newPage({viewport:{width:363,height:792},isMobile:true,hasTouch:true,deviceScaleFactor:3.5,userAgent:'Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 Chrome/145.0.0.0 Mobile Safari/537.36',permissions:['microphone','clipboard-read','clipboard-write']});
 const b=await browser.newPage({viewport:{width:1100,height:800},permissions:['microphone']});
 const errors=[];
 await a.exposeFunction('__sendCallSignal',async msg=>{if(msg.targetUserId===peer.id)await b.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),msg);});
 await b.exposeFunction('__sendCallSignal',async msg=>{if(msg.targetUserId===self.id)await a.evaluate(payload=>window.__emit('call-event',{event:'call.signal',...payload}),msg);});
 for(const [page,user,other,platform] of [[a,self,peer,'android'],[b,peer,self,'desktop']]){
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{localStorage.setItem('opencord.locale','en');localStorage.setItem('opencord.notifyPromptDismissed','1');});
  await page.addInitScript(mockTauri,{self:user,peer:other});
  await page.goto(url+'?platform='+platform);await page.locator('.conversation-card').first().click();
 }
 const row=a.locator('#message-text');
 await assertCopy(a,row,'native',expected);
 await assertCopy(a,a.locator('#message-own'),'missing','Own visible text');
 await assertCopy(a,row,'denied',expected,false,true);
 await assertCopy(a,row,'failure',expected);
 for(const id of ['placeholder','wire','receipt','typed','file']){
  await hold(a,a.locator('#message-'+id));
  await a.getByRole('menu',{name:'Message actions'}).waitFor();
  check(await a.getByRole('menuitem',{name:menuName}).count()===0,id+' cannot be copied');
  await a.keyboard.press('Escape');
 }
 check(await a.locator('#message-deleted').count()===0&&await a.getByRole('menuitem',{name:menuName}).count()===0,'deleted row hidden and cannot be copied');
 await hold(a,row,{move:true});
 check(await a.locator('.message-context-menu').count()===0,'vertical travel does not open copy menu');
 await hold(a,row);
 await a.getByRole('menuitem',{name:menuName}).waitFor();
 await a.evaluate(()=>window.dispatchEvent(new Event('opencord-native-back',{cancelable:true})));
 await a.locator('.message-context-menu').waitFor({state:'hidden'});
 check(true,'native Back closes direct actions');
 await a.locator('.stage-actions button').first().tap();
 await b.locator('.call-control--incoming-accept').waitFor();await b.locator('.call-control--incoming-accept').click();
 await a.locator('.video-call-panel--connected').waitFor({timeout:25000});await b.locator('.video-call-panel--connected').waitFor({timeout:25000});
 await a.locator('.call-control--chat').tap();await a.locator('.call-chat-panel').waitFor();
 await assertCopy(a,a.locator('.call-chat-panel #message-text'),'native',expected);
 check(await a.locator('.video-call-panel--connected').isVisible(),'copy in call keeps real WebRTC call connected');
 await a.locator('.call-chat-close').tap();
 // A fresh account context for community avoids a direct call affecting room UI.
 const c=await browser.newPage({viewport:{width:363,height:792},isMobile:true,hasTouch:true,permissions:['clipboard-read','clipboard-write']});
 c.on('pageerror',e=>errors.push(e.message));
 await c.addInitScript(()=>{localStorage.setItem('opencord.locale','en');localStorage.setItem('opencord.notifyPromptDismissed','1');});
 await c.addInitScript(mockTauri,{self:{...self,id:'community-copy'},peer});
 await c.goto(url+'?platform=android');
 await c.locator('.android-appbar-button').first().tap();
 await c.getByRole('button',{name:'Communities',exact:true}).tap();
 await c.getByTestId('p2p-create').tap();
 await c.getByTestId('p2p-tab-members').waitFor();
 const input=c.locator('.p2p-compose input:not([type=file])');
 await input.fill('Room text Привет 🌙');
 await c.locator('.p2p-compose button[type=submit]').tap();
 const roomRow=c.getByTestId('p2p-message').filter({hasText:'Room text Привет 🌙'});
 await assertCopy(c,roomRow,'native','Room text Привет 🌙',true);
 await assertCopy(c,roomRow,'missing','Room text Привет 🌙',true,true);
 await assertCopy(c,roomRow,'failure','Room text Привет 🌙',true);
 await hold(c,roomRow);
 await c.getByRole('button',{name:menuName}).waitFor();
 await c.evaluate(()=>window.dispatchEvent(new Event('opencord-native-back',{cancelable:true})));
 await c.getByRole('button',{name:menuName}).waitFor({state:'hidden'});
 check(await c.getByTestId('p2p-overlay').isVisible(),'native Back closes copy only, not community');
 check(errors.length===0,'no page errors: '+errors.join('; '));
 console.log('COPY CHECKS',passed);
}finally{await browser.close();}