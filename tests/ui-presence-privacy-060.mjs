// Normal client privacy regression: synthetic accounts, real UI and deferred
// authenticated IPC responses. No production service or private data involved.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const base=process.env.OPENCORD_URL||'http://127.0.0.1:1420/';
const url=new URL(base);url.searchParams.set('platform','android');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
function fixture(cacheOnly=false){
 localStorage.setItem('opencord.locale','en');localStorage.setItem('opencord.notifyPromptDismissed','1');
 window.OpenCordPush={getToken:()=> 'privacy-fixture-token',requestNotificationPermission:()=>{}};
 const old='2026-01-02T10:00:00Z';
 const own={id:'fixture-self',username:'self',displayName:'Self',status:'online'};
 const alice={id:'fixture-alice',username:'alice',displayName:'Alice',status:'offline',lastSeenAt:old};
 const bob={id:'fixture-bob',username:'bob',displayName:'Bob',status:'online',lastSeenAt:null};
 const callbacks=new Map(),events=new Map();let next=1;
 window.calls=[];window.hold={};window.release={};window.ready=()=>events.has('presence-updated')&&events.has('ws-status');
 window.restListSeen=old;window.restProfileSeen=old;window.restProfileStatus='offline';window.restPresence=[];
 window.emit=(name,payload)=>{for(const id of events.get(name)||[])callbacks.get(id)?.({event:name,id,payload});};
 window.presence=(status,lastSeenAt,userId=alice.id)=>window.emit('presence-updated',{event:'presence.updated',userId,status,lastSeenAt});
 const deferred=(key,value)=>{if(!window.hold[key])return value;window.hold[key]=false;return new Promise(resolve=>window.release[key]=()=>{delete window.release[key];resolve(value);});};
 window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(name,id){events.set(name,(events.get(name)||[]).filter(v=>v!==id));}};
 window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback(cb){const id=next++;callbacks.set(id,cb);return id;},unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},invoke:async(cmd,args={})=>{
  window.calls.push({cmd,args:structuredClone(args)});
  switch(cmd){
   case 'auth_restore':return own;
   case 'conversations_list':if(cacheOnly)throw new Error('Offline fixture');return deferred('list',[{conversationId:'c-alice',peer:{...alice,lastSeenAt:window.restListSeen},lastMessage:null,updatedAt:'2026-01-02T10:00:00Z',pinned:false,pinnedMessageIds:[]},{conversationId:'c-bob',peer:bob,lastMessage:null,updatedAt:'2026-01-01T10:00:00Z',pinned:false,pinnedMessageIds:[]}]);
   case 'messages_direct':case 'messages_conversation':{if(cacheOnly)throw new Error('Offline fixture');const isBob=args.userId===bob.id||args.conversationId==='c-bob';return {conversationId:isBob?'c-bob':'c-alice',peer:isBob?bob:{...alice},messages:[]};}
   case 'profile_get':return deferred('profile',{...(args.userId===bob.id?bob:{...alice,status:window.restProfileStatus,lastSeenAt:window.restProfileSeen}),bio:'Synthetic profile'});
   case 'presence_list':return deferred('presence',structuredClone(window.restPresence));
   case 'friends_overview':return {friends:[alice,bob],incoming:[],outgoing:[],blocked:[]};
   case 'local_history_load':return cacheOnly?{conversationId:'c-alice',peer:alice,messages:[{id:'cached-note',senderId:alice.id,content:'Cached synthetic history',createdAt:old}]}:null;
   case 'messages_history':case 'local_outbox_load':case 'p2p_controls_load':return [];
   case 'conversation_preferences_get':return {pinned:false,clearedAt:null,pinnedMessageIds:[]};
   case 'check_updates':return {available:false};
   case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
   case 'plugin:event|unlisten':return null;
   default:return null;
  }
 }};
}
let checks=0;
const check=(condition,label)=>{assert.ok(condition,label);console.log('PASS '+label);checks++;};
const old='2026-01-02T10:00:00Z',allowed='2026-01-04T10:00:00Z';
const options={viewport:{width:390,height:844},isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 15; Privacy QA) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36'};
try{
 const page=await browser.newPage(options);await page.addInitScript(fixture);await page.goto(url.href);await page.waitForFunction(()=>window.ready());
 const openChat=async name=>{if(await page.locator('.android-back').isVisible())await page.locator('.android-back').tap();await page.locator('.conversation-card').filter({hasText:name}).tap();await page.locator('.stage-peer-name').filter({hasText:name}).waitFor();};
 const status=()=>page.locator('.stage-presence-label').innerText();
 const modal=page.locator('.oc-dialog--peer');const seen=modal.locator('.peer-facts dt').filter({hasText:/last active/i});
 const showProfile=async()=>{await page.locator('.stage-id-text .plain-icon').tap();await modal.waitFor();};
 const closeProfile=async()=>{await modal.locator('.oc-dialog__close').tap();await modal.waitFor({state:'hidden'});};
 const waitHeader=async regex=>page.waitForFunction(pattern=>new RegExp(pattern,'i').test(document.querySelector('.stage-presence-label')?.textContent||''),regex);
 await openChat('Alice');await waitHeader('last seen');check(/last seen/i.test(await status()),'ordinary offline peer exposes allowed timestamp');
 await page.evaluate(()=>{window.hold.profile=true;window.hold.list=true;window.hold.presence=true;window.restPresence=[{userId:'fixture-alice',status:'offline',lastSeenAt:'2026-01-02T10:00:00Z'}];});
 await showProfile();await page.waitForFunction(()=>!!window.release.profile);await seen.waitFor();check(await seen.count()===1,'already open profile initially displays the allowed timestamp');
 await page.evaluate(()=>window.emit('ws-status','connected'));await page.waitForFunction(()=>!!window.release.list&&!!window.release.presence);
 await page.evaluate(()=>window.presence('offline',null));await waitHeader('^offline$');await seen.waitFor({state:'detached'});check((await status()).toLowerCase()==='offline','hidden event removes timestamp immediately from current header');check(await seen.count()===0,'hidden event also removes timestamp from already-open profile');
 await page.evaluate(()=>{window.release.list();window.release.presence();window.release.profile();});await modal.locator('.peer-about-card').filter({hasText:'Synthetic profile'}).waitFor();await page.waitForTimeout(100);
 check((await status()).toLowerCase()==='offline'&&await seen.count()===0,'all delayed pre-hide REST results remain unable to restore timestamp');
 await closeProfile();await openChat('Bob');check(/online/i.test(await status()),'other peer status is not overwritten by hidden event');await openChat('Alice');await waitHeader('^offline$');check((await status()).toLowerCase()==='offline','stale direct/list data cannot revive last seen after tab/back navigation');
 await showProfile();await modal.locator('.peer-about-card').filter({hasText:'Synthetic profile'}).waitFor();check(await seen.count()===0,'a newly opened profile also respects known hidden timestamp');
 await page.evaluate(stamp=>{window.restPresence=[];window.presence('offline',stamp);},allowed);await waitHeader('last seen');await seen.waitFor();check(/last seen/i.test(await status())&&await seen.count()===1,'new visible offline event restores allowed timestamp in header and open profile');
 await page.evaluate(stamp=>{window.presence('dnd',stamp);window.restProfileStatus='dnd';window.restProfileSeen=stamp;},allowed);await waitHeader('do not disturb');check(/do not disturb/i.test(await status())&&await seen.count()===1,'DND remains its own status and keeps permitted last seen');
 await closeProfile();await page.evaluate(()=>{window.restProfileSeen=null;});await showProfile();await modal.locator('.peer-about-card').filter({hasText:'Synthetic profile'}).waitFor();await seen.waitFor({state:'detached'});check(await seen.count()===0,'fresh authoritative REST null cannot be revived by older nonnull snapshot');
 await closeProfile();await page.evaluate(stamp=>{window.presence('offline',stamp);window.restListSeen=null;window.restPresence=[];},allowed);await waitHeader('last seen');await page.evaluate(()=>window.emit('ws-status','connected'));await waitHeader('^offline$');check((await status()).toLowerCase()==='offline','fresh list withholding timestamp propagates to header without waiting for WS');
 await page.evaluate(()=>{window.hold.profile=true;window.restProfileSeen='2026-01-02T10:00:00Z';window.restProfileStatus='offline';});await showProfile();await page.waitForFunction(()=>!!window.release.profile);await closeProfile();await openChat('Bob');await page.evaluate(()=>window.release.profile());await page.waitForTimeout(150);check(await modal.count()===0&&/online/i.test(await status()),'late profile from closed prior peer cannot reopen or mutate current peer');
 await page.waitForFunction(()=>window.calls.some(c=>c.cmd==='local_history_save'));check(await page.evaluate(()=>window.calls.filter(c=>c.cmd==='local_history_save').every(c=>c.args.cache.peer.lastSeenAt===null)),'local history writes never persist old last-seen timestamps');
 await page.close();
 const offline=await browser.newPage(options);await offline.addInitScript(fixture,true);await offline.goto(url.href);await offline.locator('.conversation-card').filter({hasText:'Alice'}).first().waitFor();await offline.locator('.conversation-card').filter({hasText:'Alice'}).first().tap();await offline.locator('.stream-message').filter({hasText:'Cached synthetic history'}).waitFor();check((await offline.locator('.stage-presence-label').innerText()).toLowerCase()==='offline','legacy offline cached conversation cannot redisplay stale last-seen timestamp');await offline.close();
 console.log('Presence privacy checks passed:',checks);
}finally{await browser.close();}
