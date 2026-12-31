// Real rendered Android design preview, using synthetic accounts and local IPC.
// This does not access the server, real accounts, phone or user files.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
const url=process.env.OPENCORD_URL||'http://127.0.0.1:1420/';
const output=process.env.OPENCORD_060_SCREENSHOTS||path.resolve('docs/screenshots/redesign-060');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']});
const options={viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 15; OpenCord QA) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36',permissions:['microphone','camera']};
function fixture(signedIn){
 localStorage.setItem('opencord.locale','en');localStorage.setItem('opencord.notifyPromptDismissed','1');window.__OPEN_CORD_TEST_P2P__=true;window.OpenCordPush={getToken:()=> 'preview-fixture-token',requestNotificationPermission:()=>{}};
 const self={id:'preview-self',username:'alex',displayName:'Alex',status:'online'},sam={id:'sam',username:'sam',displayName:'Sam',status:'online'},mira={id:'mira',username:'mira',displayName:'Mira Chen',status:'online'},noor={id:'noor',username:'noor',displayName:'Noor Haddad',status:'offline'};
 const iso=i=>new Date(Date.now()-(35-i*3)*60000).toISOString();
 const messages=[['sam','Hey! The new layout is looking sharp. Are we still on for the walkthrough at six?'],['preview-self','Yes — I will send the link in a few minutes.'],['sam','Perfect. Does the conversation list still work when the screen gets small?'],['preview-self','It does. The chat stays anchored, even when the keyboard opens.'],['sam','That sounds much better. Let us test it together.'],['preview-self','Deal. The controls stay exactly where they should.']].map(([senderId,content],i)=>({id:'m'+i,senderId,content,createdAt:iso(i)}));
 const prefs={pinned:false,clearedAt:null,pinnedMessageIds:[]};let next=1;const callbacks=new Map(),events=new Map();window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(name,id){events.set(name,(events.get(name)||[]).filter(v=>v!==id));}};
 window.emit=(name,payload)=>{for(const id of events.get(name)||[])callbacks.get(id)?.({event:name,id,payload});};
 window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback(cb){const id=next++;callbacks.set(id,cb);return id;},unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},invoke:async(cmd,args={})=>{switch(cmd){
 case 'auth_restore':return signedIn?self:null;case 'auth_login':return self;
 case 'conversations_list':return [{conversationId:'c-sam',peer:sam,lastMessage:messages.at(-1),updatedAt:iso(7),...prefs},{conversationId:'c-mira',peer:mira,lastMessage:{id:'mi',content:'Sent you the export. Check the glow.',senderId:'mira',createdAt:iso(5)},updatedAt:iso(5),...prefs},{conversationId:'c-noor',peer:noor,lastMessage:{id:'no',content:'Call tomorrow at ten?',senderId:'noor',createdAt:iso(2)},updatedAt:iso(2),...prefs}];
 case 'messages_direct':return {conversationId:'c-sam',peer:sam,messages};case 'messages_history':return [];case 'conversation_preferences_get':return prefs;case 'friends_overview':return {friends:[sam,mira,noor],incoming:[{id:'lev',username:'lev',displayName:'Lev Antonov',status:'online'}],outgoing:[{id:'tomas',username:'tomas',displayName:'Tomás Rivera',status:'offline'}],blocked:[]};
 case 'profile_get':return {...sam,bio:'Designing calm tools.'};case 'presence_list':case 'local_outbox_load':case 'devices_list':case 'p2p_controls_load':return [];case 'check_updates':return {available:false};case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;case 'plugin:event|unlisten':return null;default:return null;
 }}};
}
async function shot(page,name){await page.waitForTimeout(330);await page.screenshot({path:path.join(output,name+'.png'),animations:'disabled'}); console.log('PREVIEW',name);}
async function drawer(page){await page.locator('.android-appbar-button').first().tap();await page.locator('.android-drawer-open').waitFor();}
try{
 const auth=await browser.newPage(options);await auth.addInitScript(fixture,false);await auth.goto(url);await auth.locator('form.auth-card').waitFor();await shot(auth,'android-login');
 const active=await auth.locator('.auth-submit').evaluate(e=>{const s=getComputedStyle(e);return {background:s.backgroundColor,color:s.color};});assert.ok(active.background!=='rgba(0, 0, 0, 0)');await auth.close();
 const page=await browser.newPage(options);await page.addInitScript(fixture,true);await page.goto(url);await page.locator('.conversation-card').first().waitFor();await page.evaluate(()=>window.emit('ws-status','connected'));await shot(page,'android-list');
 await page.locator('.conversation-card').filter({hasText:'Sam'}).tap();await page.locator('.stream-message--mine').first().waitFor();await shot(page,'android-chat');
 const bg=await page.locator('.stream-message--mine .stream-bubble').first().evaluate(e=>getComputedStyle(e).backgroundColor);assert.equal(bg,'rgb(38, 59, 99)');
 await page.locator('.composer-media-toggle').tap();await page.locator('.composer-media-picker').waitFor();assert.equal(await page.locator('.composer-media-choice').count(),2);await shot(page,'android-recording-menu');await page.locator('.composer-media-choice').nth(1).tap();await page.locator('.media-message-modal .media-recorder-switch-camera').waitFor();await shot(page,'android-video-message');await page.locator('.media-message-modal .oc-dialog__close').tap();
 await page.locator('.android-back').tap();await drawer(page);assert.equal(await page.getByRole('button',{name:'Communities',exact:true}).count(),1);await shot(page,'android-drawer');await page.locator('.rail-item').filter({has:page.locator('svg.lucide-users')}).first().tap();await page.locator('.friends-view').waitFor();await shot(page,'android-friends');await page.locator('.friend-qr-button').tap();await page.locator('.profile-qr img').waitFor();await shot(page,'android-qr');await page.locator('.profile-qr-tabs button').last().tap();await page.locator('.profile-qr video').waitFor();await shot(page,'android-qr-scan');await page.locator('.oc-dialog__close').tap();
 await page.locator('.feature-close').tap();if(await page.locator('.android-back').isVisible())await page.locator('.android-back').tap();await drawer(page);await page.locator('.rail-item').filter({has:page.locator('svg.lucide-settings-2')}).tap();await page.locator('.av-dialog__body').waitFor();await shot(page,'android-av-settings');const video=page.locator('.av-settings__preview');await video.scrollIntoViewIfNeeded();assert.ok(await video.evaluate(e=>{const r=e.getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight+1}));await shot(page,'android-av-video');await page.locator('.oc-dialog__close').tap();
 await drawer(page);await page.locator('.rail-item').filter({has:page.locator('svg.lucide-radio')}).tap();await page.getByTestId('p2p-overlay').waitFor();await shot(page,'android-community');await page.getByTestId('p2p-create').tap();await page.getByTestId('p2p-tab-members').waitFor();await shot(page,'android-community-room');
 await page.close();console.log('Midnight render preview completed; EN community, two media modes, QR scan and AV video scroll verified');
} finally {await browser.close();}
