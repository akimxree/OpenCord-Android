import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
const url = (process.env.OPENCORD_URL || 'http://127.0.0.1:1420/') + '?platform=android';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream'] });
let passed = 0;
const check = (label, condition) => { assert.ok(condition,label); console.log('PASS '+label); passed++; };
function mockTauri() {
  localStorage.setItem('opencord.locale','en');
  const self = {id:'self', username:'alex', displayName:'Alex', status:'online'};
  const sam = {id:'sam', username:'sam', displayName:'Sam', status:'online'};
  const bob = {id:'bob',username:'bob',displayName:'Bob',status:'online'};
  const charlie = {id:'charlie',username:'charlie',displayName:'Charlie',status:'online'};
  let requests=[];
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const old = '2026-01-01T10:00:00Z';
  const recent = '2026-01-01T11:00:00Z';
  const messages = [{id:'m1',senderId:'sam',content:'Тестовое сообщение',createdAt:old}];
  const bobMessages=[{id:'bob-secret',senderId:'bob',content:'BOB PRIVATE TEXT',createdAt:old}];
  const prefs = { 'c-sam':{pinned:false,clearedAt:null,pinnedMessageIds:[]}, 'c-bob':{pinned:true,clearedAt:null,pinnedMessageIds:[]} };
  const callbacks = new Map(), events = new Map(); let next = 1;
  window.calls = []; window.nativeBackEnabled=false; window.OpenCordNavigation={setCanGoBack:enabled=>{window.nativeBackEnabled=enabled;}};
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
        case 'conversations_list':return [{conversationId:'c-sam',peer:sam,lastMessage:prefs['c-sam'].clearedAt?null:messages[0],updatedAt:recent,...prefs['c-sam']},{conversationId:'c-bob',peer:bob,lastMessage:null,updatedAt:old,...prefs['c-bob']}].filter(item=>!item.hiddenAt);
        case 'messages_direct':if(!args.userId)await wait(1400);if(args.userId==='bob' && window.slowBob)await wait(1200);return args.userId==='bob'?{conversationId:'c-bob',peer:bob,messages:prefs['c-bob'].clearedAt?[]:bobMessages}:{conversationId:'c-sam',peer:sam,messages:prefs['c-sam'].clearedAt?[]:messages};
        case 'messages_history':{const copy=args.conversationId==='c-bob'?bobMessages:messages;if(window.slowHistory&&args.conversationId==='c-bob')await wait(1400);return copy;}
        case 'conversation_preferences_get':{const copy=structuredClone(prefs[args.conversationId]);if(window.slowPrefs){await wait(1200);}return copy;}
        case 'conversation_preferences_pin':prefs[args.conversationId].pinned=args.pinned;return prefs[args.conversationId];
        case 'conversation_message_pin':prefs['c-sam'].pinnedMessageIds=args.pinned?[args.messageId]:[];return prefs['c-sam'];
        case 'conversation_preferences_clear':prefs[args.conversationId].clearedAt='2026-01-02T00:00:00Z';prefs[args.conversationId].pinnedMessageIds=[];if(args.hideChat)prefs[args.conversationId].hiddenAt=prefs[args.conversationId].clearedAt;return prefs[args.conversationId];
        case 'conversation_preferences_unhide':prefs[args.conversationId].hiddenAt=null;return prefs[args.conversationId];
        case 'conversation_preferences_clear_both':if(args.confirmBoth!==true)throw new Error('confirmation required');prefs[args.conversationId].clearedAt='2026-01-03T00:00:00Z';prefs[args.conversationId].pinnedMessageIds=[];if(args.hideChat)prefs[args.conversationId].hiddenAt=prefs[args.conversationId].clearedAt;return prefs[args.conversationId];
        case 'friends_overview':return {friends:[sam,bob],incoming:[],outgoing:requests,blocked:[]};
        case 'friends_search':return [sam,charlie];
        case 'friends_request':if(args.userId==='charlie')requests=[charlie];return null;
        case 'presence_list':return [];
        case 'local_outbox_load':return [{clientId:'bob-pending',conversationId:'c-bob',content:'BOB PRIVATE OUTBOX',createdAt:old}];
        case 'messages_send':if(args.conversationId==='c-bob')await wait(1500);return {id:'bob-sent',senderId:'self',content:args.content,createdAt:recent};
        case 'check_updates':return {available:false};
        case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
        case 'plugin:event|unlisten':events.set(args.event,(events.get(args.event)||[]).filter(id=>id!==args.eventId));return null;
        default:return null;
      }
    }
  };
}
try {
  const page=await browser.newPage({viewport:{width:412,height:915},deviceScaleFactor:3,isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 15; OnePlus 13R) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36',permissions:['camera','microphone']});
  const cdp=await page.context().newCDPSession(page);
  const touch=async (type,x,y)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'||type==='touchCancel'?[]:[{x,y,id:1}]});
  const swipe=async (x,y,dx,dy)=>{ await touch('touchStart',x,y);for(let n=1;n<=6;n++){await touch('touchMove',x+dx*n/6,y+dy*n/6);await page.waitForTimeout(20);}await touch('touchEnd',x+dx,y+dy); };
  const errors=[];page.on('pageerror',err=>errors.push(err.message));
  await page.addInitScript(mockTauri);
  await page.goto(url);
  const bob=page.locator('.conversation-card').filter({hasText:'Bob'});
  const sam=page.locator('.conversation-card').filter({hasText:'Sam'});
  await bob.waitFor(); check("system Back is not intercepted on Android root list",await page.evaluate(()=>!window.nativeBackEnabled)); await bob.tap();
  await page.locator('.stage-name').filter({hasText:'Bob'}).waitFor();
  await page.waitForTimeout(1700);
  check('delayed default direct load does not redirect the selected conversation',await page.locator('.stage-name').filter({hasText:'Bob'}).isVisible());
  check('native bridge enables Back in a selected chat',await page.evaluate(()=>window.nativeBackEnabled));
  await page.evaluate(()=>{window.slowHistory=true;window.emit('ws-status','connected');});
  await page.waitForTimeout(100);
  check('native Back event handled in chat',await page.evaluate(()=>!window.dispatchEvent(new Event('opencord-native-back',{cancelable:true}))));
  await sam.waitFor();
  check('native Back disabled again at root',await page.evaluate(()=>!window.nativeBackEnabled));
  await sam.tap();
  await page.locator('.stage-name').filter({hasText:'Sam'}).waitFor();
  await page.locator('.stream-message').first().waitFor();
  await page.waitForTimeout(1800);
  check('delayed Bob history and outbox send cannot leak into Sam',!(await page.locator('.message-stream').innerText()).includes('BOB PRIVATE'));
  // Real trusted touch events exercise the WebView pointer recognizer.
  const bubble=page.locator('.stream-bubble').first();await bubble.scrollIntoViewIfNeeded();
  const box=await bubble.boundingBox();const px=Math.max(36,box.x+12),py=box.y+box.height/2;
  await swipe(px,py,90,4);
  await page.locator('.composer-reply-banner').waitFor();
  check('trusted horizontal swipe triggers reply',true);
  await page.locator('.composer-reply-banner button').tap();
  await swipe(px,py,-60,2);
  check('left swipe does not trigger reply',await page.locator('.composer-reply-banner').count()===0);
  await swipe(px,py,5,-70);
  check('vertical scroll does not trigger reply',await page.locator('.composer-reply-banner').count()===0);
  // A prolonged real touch release and a click without fresh pointer-down
  // must never reach reaction/reply/pin/delete actions under the opening sheet.
  await bubble.scrollIntoViewIfNeeded();const holdBox=await bubble.boundingBox();const hx=Math.max(36,holdBox.x+12),hy=holdBox.y+holdBox.height/2;
  const pinAction=page.getByRole('menuitem',{name:'Pin message',exact:true});
  await touch('touchStart',hx,hy);await pinAction.waitFor({timeout:3000});await page.waitForTimeout(1100);await touch('touchEnd',hx,hy);
  await pinAction.waitFor({timeout:3000});
  await pinAction.evaluate(element=>element.click());
  check('long message hold release or click-through cannot pin',await pinAction.isVisible()&&await page.evaluate(()=>!window.calls.some(c=>c.cmd==='conversation_message_pin')));
  // Delay a preferences GET that took its snapshot before the mutation.
  await page.evaluate(()=>{window.slowPrefs=true;window.emit('conversation-preferences',{conversationId:'c-sam',recipientId:'self',preferences:null});});
  await page.waitForTimeout(100);
  await pinAction.tap();
  await page.locator('.pinned-message-strip button').waitFor();
  await page.waitForTimeout(1500);
  check('late stale GET cannot remove visible pinned-message strip',await page.locator('.pinned-message-strip button').isVisible());
  check('message pin has visible per-message marker',await page.locator('.stream-meta [aria-label="Pinned"]').isVisible());
  await swipe(8,400,95,2);
  await bob.waitFor();
  check('trusted left-edge swipe returns to chats',true);
  // Real pointer sequence then explicit confirmation targeted to inactive Bob.
  const holdBob=async(duration)=>{
    await bob.scrollIntoViewIfNeeded();
    await page.waitForTimeout(260);
    const box=await bob.boundingBox();
    assert.ok(box);
    const x=box.x+box.width/2,y=box.y+box.height/2;
    assert.ok(await bob.evaluate((element,{x,y})=>element.contains(document.elementFromPoint(x,y)),{x,y}),'real touch point belongs to Bob card');
    await touch('touchStart',x,y);await page.waitForTimeout(duration); assert.ok(await page.getByRole('dialog',{name:'Bob'}).isVisible(),'hold opens the context menu before release');await touch('touchEnd',0,0);await page.waitForTimeout(100);
  };
  await holdBob(620);
  const menu=page.getByRole('dialog',{name:'Bob'});
  await menu.waitFor();
  const deleteBoth=menu.getByRole('button',{name:'Delete chat for both',exact:true});
  await deleteBoth.evaluate(element=>element.click());
  check('650ms hold release and click-through do not choose two-party delete',await menu.isVisible()&&await page.getByRole('dialog',{name:'Delete chat for both'}).count()===0);
  check('native Back enabled for row modal',await page.evaluate(()=>window.nativeBackEnabled));
  check('native Back closes modal instead of deleting chat',await page.evaluate(()=>!window.dispatchEvent(new Event('opencord-native-back',{cancelable:true}))));
  await menu.waitFor({state:'detached'});
  check('back at root is no longer intercepted',await page.evaluate(()=>!window.nativeBackEnabled));
  // Hold longer than an arbitrary suppression timer, then release.
  await holdBob(1500);
  await menu.waitFor();await deleteBoth.evaluate(element=>element.click());
  check('1.5-second hold still requires a fresh deliberate tap',await menu.isVisible());
  await deleteBoth.tap();
  const bothConfirm=page.getByRole('dialog',{name:'Delete chat for both'});await bothConfirm.waitFor();
  await bothConfirm.getByRole('button',{name:'Cancel',exact:true}).tap();
  check('deliberately opening and cancelling two-party confirmation never invokes deletion',await page.evaluate(()=>!window.calls.some(c=>c.cmd==='conversation_preferences_clear_both')));
  await bob.click({button:'right'});await menu.waitFor();
  check('Android chat row long press opens destructive choices',await menu.getByRole('button',{name:'Delete chat',exact:true}).isVisible());
  await menu.getByRole('button',{name:'Delete chat',exact:true}).tap();
  check('no personal clear before confirmation',await page.evaluate(()=>!window.calls.some(c=>c.cmd==='conversation_preferences_clear')));
  await page.getByRole('dialog',{name:'Delete chat'}).getByRole('button',{name:'Delete chat',exact:true}).tap();
  await page.waitForFunction(()=>window.calls.some(c=>c.cmd==='conversation_preferences_clear'&&c.args.conversationId==='c-bob'&&c.args.hideChat===true));
  check('delete targets row Bob rather than current Sam with hideChat true',true); await bob.waitFor({state:'detached'}); check('deleted row is hidden',true);
  await page.locator('.android-appbar-button').first().tap();
  await page.getByRole('button',{name:'Friends',exact:true}).tap();
  await page.getByRole('button',{name:'Profile QR'}).tap();
  await page.locator('.profile-qr img').waitFor();
  const data=await QRCode.toDataURL('opencord://friend/charlie',{width:400,margin:4});
  await page.evaluate(async data=>{
    const canvas=document.createElement('canvas');canvas.width=400;canvas.height=400;
    const image=new Image();image.src=data;await image.decode();
    canvas.getContext('2d').drawImage(image,0,0);
    const stream=canvas.captureStream(10);
    setInterval(()=>canvas.getContext('2d').drawImage(image,0,0),100);
    navigator.mediaDevices.getUserMedia=async()=>stream;
  },data);
  await page.locator('.profile-qr-tabs button').nth(1).tap();
  await page.waitForFunction(()=>window.calls.some(c=>c.cmd==='friends_request'&&c.args.userId==='charlie'),{},{timeout:10000});
  check('actual QR camera decoding issues one exact-user request rather than populating search',await page.evaluate(()=>window.calls.filter(c=>c.cmd==='friends_request').length===1));
  check('no unrelated friend request or automatic peer acceptance',await page.evaluate(()=>!window.calls.some(c=>c.cmd==='friends_accept')));
  check('no page exceptions',errors.length===0);
  console.log('OpenCord Android 0.5.1 regression checks passed: '+passed);
} finally { await browser.close(); }