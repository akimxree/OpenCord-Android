import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const url = (process.env.OPENCORD_URL || 'http://127.0.0.1:1420/') + '?platform=android';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream'] });
let passed = 0;
const check = (label, condition) => { assert.ok(condition,label); console.log('PASS '+label); passed++; };
function mockTauri() {
  localStorage.setItem('opencord.locale','ru');
  const self = {id:'self', username:'alex', displayName:'Alex', status:'online'};
  const sam = {id:'sam', username:'sam', displayName:'Sam', status:'online'};
  const bob = {id:'bob',username:'bob',displayName:'Bob',status:'online'};
  const old = '2026-01-01T10:00:00Z';
  const recent = '2026-01-01T11:00:00Z';
  const messages = [{id:'m1',senderId:'sam',content:'Тестовое сообщение',createdAt:old}];
  const prefs = { 'c-sam':{pinned:false,clearedAt:null,pinnedMessageIds:[]}, 'c-bob':{pinned:true,clearedAt:null,pinnedMessageIds:[]} };
  const callbacks = new Map(), events = new Map(); let next = 1;
  window.calls = [];
  window.syncServerPrefs = (id, value) => {prefs[id] = value;};
  window.emit = (name,payload) => { for(const id of events.get(name)||[]) callbacks.get(id)?.({event:name,id,payload}); };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener(name,id){events.set(name,(events.get(name)||[]).filter(value=>value!==id));}};
  window.__TAURI_INTERNALS__ = {
    metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
    transformCallback(callback){const id=next++;callbacks.set(id,callback);return id;},
    unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},
    invoke:async(cmd,args={})=>{
      window.calls.push({cmd,args});
      switch(cmd){
        case 'auth_restore':return self;
        case 'conversations_list':return [{conversationId:'c-sam',peer:sam,lastMessage:prefs['c-sam'].clearedAt?null:messages[0],updatedAt:recent,...prefs['c-sam']},{conversationId:'c-bob',peer:bob,lastMessage:null,updatedAt:old,...prefs['c-bob']}];
        case 'messages_direct':return args.userId==='bob'?{conversationId:'c-bob',peer:bob,messages:[]}:{conversationId:'c-sam',peer:sam,messages:prefs['c-sam'].clearedAt?[]:messages};
        case 'messages_history':return prefs['c-sam'].clearedAt?[]:messages;
        case 'conversation_preferences_get':return prefs[args.conversationId];
        case 'conversation_preferences_pin':prefs[args.conversationId].pinned=args.pinned;return prefs[args.conversationId];
        case 'conversation_message_pin':prefs['c-sam'].pinnedMessageIds=args.pinned?[args.messageId]:[];return prefs['c-sam'];
        case 'conversation_preferences_clear':prefs[args.conversationId].clearedAt='2026-01-02T00:00:00Z';prefs[args.conversationId].pinnedMessageIds=[];return prefs[args.conversationId];
        case 'conversation_preferences_clear_both':if(args.confirmBoth!==true)throw new Error('confirmation required');prefs[args.conversationId].clearedAt='2026-01-03T00:00:00Z';prefs[args.conversationId].pinnedMessageIds=[];return prefs[args.conversationId];
        case 'friends_overview':return {friends:[sam,bob],incoming:[],outgoing:[],blocked:[]};
        case 'presence_list':case 'local_outbox_load':return [];
        case 'check_updates':return {available:false};
        case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
        case 'plugin:event|unlisten':events.set(args.event,(events.get(args.event)||[]).filter(id=>id!==args.eventId));return null;
        default:return null;
      }
    }
  };
}
try {
  const page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,permissions:['microphone','camera']});
  const errors=[];page.on('pageerror',err=>errors.push(err.message));
  await page.addInitScript(mockTauri);
  await page.goto(url);
  await page.locator('.conversation-card').first().waitFor();
  await page.waitForTimeout(300);
  check('pinned chat outranks recent unpinned chat',(await page.locator('.conversation-card').first().innerText()).includes('Bob'));
  await page.locator('.conversation-card').filter({hasText:'Sam'}).tap();
  await page.locator('.stream-message').first().waitFor();
  await page.locator('.stream-message').first().dispatchEvent('pointerdown',{pointerType:'touch',pointerId:5,clientX:70,clientY:180});
  await page.locator('.stream-message').first().dispatchEvent('pointermove',{pointerType:'touch',pointerId:5,clientX:150,clientY:183});
  await page.locator('.stream-message').first().dispatchEvent('pointerup',{pointerType:'touch',pointerId:5,clientX:155,clientY:183});
  await page.locator('.composer-reply-banner').waitFor();
  check('Android swipe right replies to the selected message',true);
  await page.locator('.composer-reply-banner button').tap();
  await page.locator('.stream-message').first().click({button:'right'});
  await page.getByRole('menuitem',{name:'Закрепить сообщение'}).tap();
  await page.waitForFunction(()=>window.calls.some(item=>item.cmd==='conversation_message_pin'&&item.args.messageId==='m1'&&item.args.pinned===true));
  check('message pin sends authenticated native command for exact message',true);
  await page.locator('.stage-actions button').last().tap();
  await page.getByRole('button',{name:'Закрепить чат',exact:true}).tap();
  check('chat pin invokes preference mutation',await page.evaluate(()=>window.calls.some(item=>item.cmd==='conversation_preferences_pin'&&item.args.conversationId==='c-sam')));
  await page.getByRole('button',{name:'Очистить историю',exact:true}).tap();
  check('no clear operation before explicit confirmation',await page.evaluate(()=>!window.calls.some(item=>item.cmd==='conversation_preferences_clear')));
  await page.getByRole('dialog',{name:'Очистить историю'}).getByRole('button',{name:'Очистить историю',exact:true}).tap();
  await page.waitForFunction(()=>window.calls.some(item=>item.cmd==='conversation_preferences_clear'));
  await page.locator('.stream-message').waitFor({state:'detached'});
  check('history clear removes old visible messages',true);
  check('personal clear did not issue two-party deletion', await page.evaluate(()=>!window.calls.some(item=>item.cmd==='conversation_preferences_clear_both')));
  const clearBothText = 'Очистить у обоих';
  await page.getByRole('button',{name:clearBothText,exact:true}).tap();
  check('two-party clear waits for explicit destructive confirmation', await page.evaluate(()=>!window.calls.some(item=>item.cmd==='conversation_preferences_clear_both')));
  await page.getByRole('dialog',{name:clearBothText}).getByRole('button',{name:'Отмена',exact:true}).tap();
  check('cancel does not delete the other participant history', await page.evaluate(()=>!window.calls.some(item=>item.cmd==='conversation_preferences_clear_both')));
  await page.getByRole('button',{name:clearBothText,exact:true}).tap();
  await page.getByRole('dialog',{name:clearBothText}).getByRole('button',{name:clearBothText,exact:true}).tap();
  await page.waitForFunction(()=>window.calls.some(item=>item.cmd==='conversation_preferences_clear_both'&&item.args.confirmBoth===true&&item.args.conversationId==='c-sam'));
  check('confirmed two-party clear uses exact endpoint and acknowledgement', true);
  await page.evaluate(()=>{
    window.emit('message-created',{event:'message.created',conversationId:'c-sam',message:{id:'prior',senderId:'sam',content:'Prior message',createdAt:'2026-01-04T10:00:00Z'}});
    window.emit('message-created',{event:'message.created',conversationId:'c-sam',message:{id:'recent',senderId:'sam',content:'Keep recent',createdAt:'2026-01-05T10:00:00Z'}});
  });
  await page.locator('.stream-bubble').filter({hasText:'Keep recent'}).waitFor();
  await page.locator('.stream-bubble').filter({hasText:'Prior message'}).waitFor();
  await page.evaluate(()=>{
    window.syncServerPrefs('c-sam',{pinned:true,clearedAt:'2026-01-04T12:00:00Z',pinnedMessageIds:[]});
    window.emit('conversation-preferences',{conversationId:'c-sam',recipientId:'self',preferences:{pinned:true,clearedAt:'2099-12-31T12:00:00Z',pinnedMessageIds:[]}});
  });
  await page.locator('.stream-bubble').filter({hasText:'Prior message'}).waitFor({state:'detached'});
  check('peer clear refreshes authoritative cutoff and preserves later messages despite forged event cutoff',
    await page.locator('.stream-bubble').filter({hasText:'Keep recent'}).isVisible());
  const closeDetails = page.locator('.context-header button'); if(await closeDetails.isVisible())await closeDetails.tap();
  await page.locator('.android-back').tap();
  await page.locator('.android-appbar-button').first().tap();
  await page.getByRole('button',{name:'Друзья',exact:true}).tap();
  await page.getByRole('button',{name:'QR-код профиля'}).tap();
  await page.locator('.profile-qr img').waitFor();
  check('profile QR generated locally',String(await page.locator('.profile-qr img').getAttribute('src')).startsWith('data:image/png;base64,'));
  check('showing QR did not issue a friendship request',await page.evaluate(()=>!window.calls.some(item=>item.cmd==='friends_request')));
  await page.getByRole('dialog').getByRole('button',{name:'Закрыть',exact:true}).tap();
  await page.locator('.feature-close').tap();
  if (await page.locator('.conversation-card').filter({hasText:'Sam'}).isVisible()) await page.locator('.conversation-card').filter({hasText:'Sam'}).tap();
  await page.evaluate(()=>window.emit('call-event',{event:'call.signal',callId:'c1',conversationId:'c-sam',fromUserId:'sam',signalType:'invite',payload:{media:'audio'}}));
  await page.locator('.call-control--incoming-accept').waitFor();
  await page.evaluate(()=>window.emit('call-event',{event:'call.signal',callId:'c2',conversationId:'c-bob',fromUserId:'bob',signalType:'invite',payload:{media:'audio'}}));
  await page.getByRole('alertdialog',{name:'Ещё один входящий звонок'}).waitFor();
  check('second incoming call shown without ending first',true);
  await page.locator('.waiting-call-banner button').first().tap();
  await page.waitForFunction(()=>window.calls.some(item=>item.cmd==='call_signal'&&item.args.callId==='c2'&&item.args.conversationId==='c-bob'&&item.args.signalType==='reject'));
  check('decline waiting call targets waiting conversation, not active call',true);
  await page.locator('.call-control--incoming-reject').tap();
  check('no browser page errors',errors.length===0);
  console.log('OpenCord Android 0.5.0 UI checks passed: '+passed);
} finally { await browser.close(); }
