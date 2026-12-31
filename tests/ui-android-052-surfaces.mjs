import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const url=process.env.OPENCORD_URL||'http://127.0.0.1:1420/';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']});
const ua='Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/145.0.0.0 Mobile Safari/537.36';
const output=process.env.OPENCORD_LAYOUT_SCREENSHOTS;
if(output)await mkdir(output,{recursive:true});
const issues=[];
function check(condition,label){if(!condition){issues.push(label);console.log('FAIL',label);}}
const dimensions=process.env.OPENCORD_AUDIT_QUICK==='1'?[[360,800,'ru'],[800,360,'en']]:[[360,800,'ru'],[390,844,'en'],[412,915,'ru'],[915,412,'en']];
async function inspect(page, label, selector, targetSelectors=''){
  await page.waitForTimeout(235);
  const metrics=await page.evaluate(({selector,targetSelectors})=>{
    const root=document.querySelector(selector); if(!root)throw Error('Missing '+selector);
    const box=e=>{const r=e.getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height),right:Math.round(r.right),bottom:Math.round(r.bottom),clientW:e.clientWidth,scrollW:e.scrollWidth,clientH:e.clientHeight,scrollH:e.scrollHeight,overflowY:getComputedStyle(e).overflowY,animation:getComputedStyle(e).animationName,display:getComputedStyle(e).display};};
    const controls=[...root.querySelectorAll(targetSelectors||'button,input,textarea')].filter(e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0&&getComputedStyle(e).visibility!=='hidden').map(e=>({label:(e.getAttribute('aria-label')||e.textContent||e.className).trim().slice(0,55),...box(e)}));
    return {width:innerWidth,height:innerHeight,documentWidth:document.documentElement.scrollWidth,platform:document.documentElement.dataset.ocPlatform||'',root:box(root),controls,active:document.activeElement?.className};
  },{selector,targetSelectors});
  const base=metrics.root;
  check(metrics.platform==='android',label+' Android runtime marker'); check(metrics.documentWidth<=metrics.width+1,label+' document horizontally bounded');
  check(base.x>=-1&&base.right<=metrics.width+1,label+' root horizontally bounded');
  check(base.y>=-1&&base.bottom<=metrics.height+1,label+' root vertically bounded');
  for(const c of metrics.controls){
    // Controls in vertical scrollers can be below viewport; horizontal clipping is never acceptable.
    check(c.x>=-1&&c.right<=metrics.width+1,label+' horizontal control '+c.label+' '+c.x+'..'+c.right);
  }
  console.log(label,JSON.stringify({platform:metrics.platform,viewport:[metrics.width,metrics.height],root:metrics.root,controls:metrics.controls.map(c=>[c.label,c.w,c.h,c.x,c.y])}));
  if(output)await page.screenshot({path:output+'/'+label+'.png',animations:'disabled'});
  return metrics;
}
async function openDrawer(page){if(!(await page.locator('.android-appbar-button').first().isVisible())){if(await page.locator('.feature-close').isVisible())await page.locator('.feature-close').tap();if(await page.locator('.android-back').isVisible())await page.locator('.android-back').tap();}await page.locator('.android-appbar-button').first().tap();await page.locator('.android-drawer-open').waitFor();}
async function closeDialog(page){await page.locator('.oc-dialog__close').last().tap();await page.locator('.oc-dialog').waitFor({state:'hidden'});}
function mockTauri({locale, signedIn}) {
  localStorage.setItem('opencord.locale',locale); window.OpenCordPush={getToken:()=> 'layout-fixture-token',requestNotificationPermission:()=>{}};
  const self = {id:'self', username:'alex_long_profile_username', displayName:'Alexander with an exceptionally long display name', status:'online'};
  const sam = {id:'sam', username:'sam_extremely_long_username', displayName:'Sam with a very long display name which must fit', status:'online'};
  const bob = {id:'bob',username:'bob',displayName:'Bob',status:'online'};
  const old = '2026-01-01T10:00:00Z';
  const recent = '2026-01-01T11:00:00Z';
  const messages = Array.from({length:28},(_,index)=>({id:'m'+index,senderId:'sam',content:'Layout QA message '+index+' - normal conversation text',createdAt:'2026-01-01T10:'+String(index).padStart(2,'0')+':00Z'}));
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
        case 'auth_restore':return signedIn?self:null; case 'auth_login':return self;
        case 'conversations_list':return [{conversationId:'c-sam',peer:sam,lastMessage:prefs['c-sam'].clearedAt?null:messages[0],updatedAt:recent,...prefs['c-sam']},{conversationId:'c-bob',peer:bob,lastMessage:null,updatedAt:old,...prefs['c-bob']}];
        case 'messages_direct':return args.userId==='bob'?{conversationId:'c-bob',peer:bob,messages:[]}:{conversationId:'c-sam',peer:sam,messages:prefs['c-sam'].clearedAt?[]:messages};
        case 'messages_history':return prefs['c-sam'].clearedAt?[]:messages;
        case 'conversation_preferences_get':return prefs[args.conversationId];
        case 'conversation_preferences_pin':prefs[args.conversationId].pinned=args.pinned;return prefs[args.conversationId];
        case 'conversation_message_pin':prefs['c-sam'].pinnedMessageIds=args.pinned?[args.messageId]:[];return prefs['c-sam'];
        case 'conversation_preferences_clear':prefs[args.conversationId].clearedAt='2026-01-02T00:00:00Z';prefs[args.conversationId].pinnedMessageIds=[];return prefs[args.conversationId];
        case 'conversation_preferences_clear_both':if(args.confirmBoth!==true)throw new Error('confirmation required');prefs[args.conversationId].clearedAt='2026-01-03T00:00:00Z';prefs[args.conversationId].pinnedMessageIds=[];return prefs[args.conversationId];
        case 'friends_overview':return {friends:[sam,bob],incoming:[{id:'request',username:'request_with_long_username',displayName:'Incoming friend request long full name',status:'online'}],outgoing:[{id:'sent',username:'sent_long_username',displayName:'Outgoing friend request with an extremely long display name',status:'offline'}],blocked:[{id:'block',username:'blocked_long_username',displayName:'Blocked user long display name',status:'offline'}]};
        case 'profile_get':return {...sam,bio:'A very long profile description which can wrap naturally. '+ 'LongWordWithoutSpaces'.repeat(12),lastSeenAt:'2026-01-01T10:00:00Z'}; case 'presence_list':case 'local_outbox_load':return [];
        case 'check_updates':return {available:false};
        case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
        case 'plugin:event|unlisten':events.set(args.event,(events.get(args.event)||[]).filter(id=>id!==args.eventId));return null;
        default:return null;
      }
    }
  };
}

try {
 for(const [width,height,locale] of dimensions){
  const key=width+'x'+height+'-'+locale;
  const settings={viewport:{width,height},deviceScaleFactor:2,userAgent:ua,isMobile:true,hasTouch:true,reducedMotion:'no-preference',permissions:['camera']};
  const auth=await browser.newPage(settings);
  await auth.addInitScript(mockTauri,{locale,signedIn:false});await auth.goto(url);await auth.locator('form.auth-card').waitFor();
  const login=await inspect(auth,key+'-login','.auth-screen'); check(login.controls.every(c=>c.h>=44),key+' sign-in controls 44px'); await auth.locator('.auth-switch').first().tap(); await auth.locator('.auth-field').nth(1).waitFor(); await inspect(auth,key+'-recovery','.auth-screen'); await auth.locator('.auth-switch').last().tap();
  await auth.locator('.auth-switch').last().tap();await auth.locator('.auth-requirements').waitFor();
  const reg=await inspect(auth,key+'-register','.auth-screen');
  check(reg.controls.every(c=>c.h>=44),key+' register controls 44px');
  await auth.locator('input[type=password]').focus();
  await auth.setViewportSize({width,height:Math.round(height*.58)});
  await auth.locator('input[type=password]').evaluate(e=>e.scrollIntoView({block:'center'}));
  await inspect(auth,key+'-register-keyboard','.auth-screen');
  check(await auth.locator('input[type=password]').evaluate(e=>{const r=e.getBoundingClientRect();return r.top>=-1&&r.bottom<=innerHeight+1}),key+' register password visible over keyboard');
  await auth.close();
  const page=await browser.newPage(settings);await page.addInitScript(mockTauri,{locale,signedIn:true});await page.goto(url);await page.locator('.conversation-card').first().waitFor();
  await inspect(page,key+'-list','.inbox-panel');
  await openDrawer(page);await inspect(page,key+'-drawer','.icon-rail');
  await page.locator('.rail-profile').tap();await page.locator('.oc-dialog--account').waitFor();
  const account=await inspect(page,key+'-account','.oc-dialog--account','.oc-dialog__close,.account-media-actions button,.account-link,.account-card .oc-btn');
  check(account.controls.every(c=>c.h>=44),key+' account controls 44px'); await page.locator('.account-language-row').scrollIntoViewIfNeeded(); check(await page.locator('.account-language-row').evaluate(e=>e.getBoundingClientRect().top<innerHeight&&e.getBoundingClientRect().bottom>=0),key+' account footer settings reachable by scroll');
  await closeDialog(page);
  await openDrawer(page);
  await page.locator('.rail-item').filter({has:page.locator('svg.lucide-users')}).first().tap();await page.locator('.friends-view').waitFor();
  const friends=await inspect(page,key+'-friends','.friends-view','.feature-close,.friend-qr-button,.friend-action,.friends-search-panel button,.friends-tab');
  check(friends.controls.every(c=>c.h>=44),key+' friend tabs/action/search/close 44px'); await page.locator('.friend-card-actions .friend-action').last().scrollIntoViewIfNeeded(); check(await page.locator('.friend-card-actions .friend-action').last().evaluate(e=>e.getBoundingClientRect().top<innerHeight&&e.getBoundingClientRect().bottom>=0),key+' last friend action reachable by scroll');
  await page.locator('.friend-qr-button').scrollIntoViewIfNeeded();await page.locator('.friend-qr-button').tap();await page.locator('.profile-qr img').waitFor();
  const qr=await inspect(page,key+'-qr','.oc-dialog','.oc-dialog__close,.profile-qr-tabs button');
  check(qr.controls.every(c=>c.h>=44),key+' QR/close touch targets');
  const qrBody=await page.locator('.profile-qr').evaluate(e=>({w:e.clientWidth,sw:e.scrollWidth,img:e.querySelector('img')?.getBoundingClientRect().width}));
  check(qrBody.sw<=qrBody.w+1&&qrBody.img<=qrBody.w+1,key+' QR image fits dialog'); check(await page.locator('.profile-qr img').evaluate(e=>{const r=e.getBoundingClientRect(),body=e.closest('.oc-dialog__body').getBoundingClientRect();return r.top>=body.top-1&&r.bottom<=body.bottom+1}),key+' whole QR square visible without scrolling'); await page.locator('.profile-qr-tabs button').last().tap(); await page.locator('.profile-qr video').waitFor(); await inspect(page,key+'-qr-scan','.oc-dialog','.oc-dialog__close,.profile-qr-tabs button');
  await closeDialog(page);await page.locator('.feature-close').tap();
  if(await page.locator('.android-back').isVisible())await page.locator('.android-back').tap();
  await page.evaluate(()=>window.emit('message-created',{event:'message.created',conversationId:'c-sam',message:{id:'notification-long',senderId:'sam',content:'Long notification preview content '.repeat(5),createdAt:new Date().toISOString()}}));await page.locator('.android-appbar-bell').tap();await page.locator('.notifications-layout').waitFor();
  const notifications=await inspect(page,key+'-notifications','.feature-view','.feature-close,.notif-mark-read,.notif-switch,.notif-category');check(notifications.controls.every(c=>c.h>=44),key+' notifications control targets 44px');const sw=page.locator('.notif-switch').first();const checked=await sw.getAttribute('aria-checked');if(checked==='true'){const gap=await sw.evaluate(e=>e.getBoundingClientRect().right-e.querySelector('span').getBoundingClientRect().right);check(gap>=2.5&&gap<=5.5,key+' notification thumb inset');}await sw.tap();check(await sw.getAttribute('aria-checked')!==checked,key+' notification switch interactive');await sw.tap();await page.locator('.notif-category').last().scrollIntoViewIfNeeded();check(await page.locator('.notif-category').last().evaluate(e=>e.getBoundingClientRect().top<innerHeight&&e.getBoundingClientRect().bottom>=0),key+' last notification control reachable');
  await page.locator('.feature-close').tap();if(await page.locator('.android-back').isVisible())await page.locator('.android-back').tap();
  await page.locator('.conversation-card').filter({hasText:'Sam'}).tap();await page.locator('.stage-header').waitFor();
  const chat=await inspect(page,key+'-chat','.conversation-stage','.android-back,.stage-actions button,.composer-tool,.composer-send,.composer-shell textarea');
  check(chat.controls.every(c=>c.h>=40),key+' chat control touch targets');
  await page.locator('.stage-actions button').last().tap();await page.locator('.context-panel').waitFor();const details=await inspect(page,key+'-details','.context-panel','.context-header button,.conversation-pref-actions button');check(details.controls.every(c=>c.h>=44),key+' details targets 44px');const buttonStyles=await page.locator('.conversation-pref-actions button').evaluateAll(elements=>elements.map(e=>{const s=getComputedStyle(e);return {background:s.backgroundColor,radius:parseFloat(s.borderRadius),appearance:s.appearance};}));check(buttonStyles.every(s=>s.radius>=7&&s.appearance==='none'&&s.background!=='rgb(118, 118, 118)'),key+' details use styled OpenCord buttons (not UA gray)');
  await page.locator('.context-header button').tap();
  await page.locator('.stage-id-text .plain-icon').tap();await page.locator('.oc-dialog--peer').waitFor();const peer=await inspect(page,key+'-peer','.oc-dialog--peer','.oc-dialog__close');check(peer.controls.every(c=>c.h>=44),key+' peer dialog close target');
  await closeDialog(page);
  await page.emulateMedia({reducedMotion:'reduce'});await page.locator('.android-back').tap();
  check(await page.locator('.inbox-panel').evaluate(e=>getComputedStyle(e).animationName==='none'),key+' reduced motion on list');
  await page.close();
 }
 console.log('AUDIT ISSUES',issues.length,JSON.stringify(issues));
 if(!process.env.OPENCORD_AUDIT_BASELINE)assert.equal(issues.length,0,issues.join('\n'));
} finally{await browser.close();}