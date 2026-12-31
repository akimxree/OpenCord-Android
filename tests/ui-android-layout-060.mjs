// Real Android browser layout regression, native insets and IME emulated.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const url=process.env.OPENCORD_URL||'http://127.0.0.1:1420/';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
function fixture({signedIn,locale,landscape}){
 localStorage.setItem('opencord.locale',locale);window.OpenCordInsets={getInsets:()=>JSON.stringify(landscape?{top:12,bottom:16,left:41,right:12}:{top:41,bottom:16,left:0,right:0})};localStorage.setItem('opencord.notifyPromptDismissed','1');window.__OPEN_CORD_TEST_P2P__=true;window.OpenCordPush={getToken:()=> 'preview-fixture-token',requestNotificationPermission:()=>{}};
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

let checks=0;
function pass(condition,label){assert.ok(condition,label);checks++;}
async function geometry(page,mode){
 const m=await page.evaluate(()=>{
  const s=document.querySelector('.auth-screen'),c=document.querySelector('.auth-card');
  // Reproduce WebView's focus/scroll-to-control lateral scroll, not just wheel input.
  s.scrollLeft=50;
  const r=c.getBoundingClientRect();return {w:s.clientWidth,sw:s.scrollWidth,sl:s.scrollLeft,x:r.x,right:r.right,view:visualViewport.width,doc:scrollX,visualX:visualViewport.offsetLeft,body:document.body.scrollLeft,root:document.querySelector('#root').scrollLeft};
 });
 pass(m.sw===m.w&&Math.abs(m.sl)<.5&&m.x>=-.5&&m.right<=m.view+.5&&m.doc===0&&m.visualX===0&&m.body===0&&m.root===0,mode+' no lateral overflow '+JSON.stringify(m));
}
async function resize(page,width,height){await page.setViewportSize({width,height});await page.waitForFunction(h=>Math.abs(visualViewport.height-h)<1,height);await page.evaluate(()=>visualViewport.dispatchEvent(new Event('resize')));await page.waitForFunction(h=>Math.abs(parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--oc-viewport-height'))-h)<1,height);}
async function signedGeometry(page,label,chat){
 const m=await page.evaluate(chat=>{
  const targets=['html','body','#root','.oc-workspace',chat?'.conversation-stage':'.inbox-panel',chat?'.stage-header':'.android-appbar'];if(chat)targets.push('.composer-zone');
  return {w:visualViewport.width,h:visualViewport.height,scrollX,visualX:visualViewport.offsetLeft,topInset:parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--oc-native-inset-top')),nodes:targets.map(name=>{const e=document.querySelector(name);e.scrollLeft=50;const r=e.getBoundingClientRect();return {name,sl:e.scrollLeft,sw:e.scrollWidth,cw:e.clientWidth,overflow:getComputedStyle(e).overflowX,x:r.x,right:r.right,y:r.y,bottom:r.bottom};})};
 },chat);
 pass(m.scrollX===0&&m.visualX===0&&m.nodes.every(n=>n.sl===0&&n.x>=-.5&&n.right<=m.w+.5&&(n.sw<=n.cw+1||n.overflow==='clip')),label+' signed shell no lateral overflow '+JSON.stringify(m));
 const header=m.nodes.at(chat?-2:-1);pass(header.y>=-.5&&header.bottom<=m.h+.5&&header.bottom>=m.topInset,label+' header anchored');
 if(chat){const composer=m.nodes.at(-1);pass(composer.y>=header.bottom-1&&composer.bottom<=m.h+1&&composer.bottom>=m.h-18,label+' composer anchored '+JSON.stringify(composer));}
}
try{
 for(const [w,h] of [[363,792],[320,640],[360,800],[390,844],[412,892],[792,363]])for(const locale of ['ru','en']){
  const page=await browser.newPage({viewport:{width:w,height:h},deviceScaleFactor:3.5,isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 17; CPH2747) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/159.0.0.0 Mobile Safari/537.36'});
  await page.addInitScript(fixture,{signedIn:false,locale,landscape:w>h});await page.goto(url);await page.locator('form.auth-card').waitFor();
  for(const mode of ['login','register','recover']){
   if(mode==='register')await page.locator('.auth-switch').last().tap();if(mode==='recover'){await page.locator('.auth-switch').last().tap();await page.locator('.auth-switch').first().tap();}
   const label=`${w}x${h} ${locale} ${mode}`;
   await geometry(page,label+' initial');
   for(const input of await page.locator('.auth-field input').all())await input.fill('syntheticQA123456');
   const pw=page.locator('input[type=password]');await pw.focus();await pw.evaluate(e=>e.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}));await page.waitForTimeout(100);await geometry(page,label+' password focus');
   const small=Math.max(180,Math.floor(h*.55));await resize(page,w,small);await pw.evaluate(e=>e.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'}));await page.waitForTimeout(100);await geometry(page,label+' IME open');
   const visible=await pw.evaluate(e=>{const r=e.getBoundingClientRect();return {top:r.top,bottom:r.bottom,height:visualViewport.height,scroll:document.querySelector('.auth-screen').scrollTop,sh:document.querySelector('.auth-screen').scrollHeight,ch:document.querySelector('.auth-screen').clientHeight,css:getComputedStyle(document.documentElement).getPropertyValue('--oc-viewport-height'),active:document.activeElement?.type};});pass(visible.top>=0&&visible.bottom<=visible.height+1,label+' focused password reachable '+JSON.stringify(visible));
   await pw.blur();await resize(page,w,h);await geometry(page,label+' IME closed');
   await page.locator('.auth-submit').scrollIntoViewIfNeeded();await geometry(page,label+' submit reachable');
  }
  await page.close();console.log('PASS auth',w,h,locale);
  const chat=await browser.newPage({viewport:{width:w,height:h},deviceScaleFactor:3.5,isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 17; CPH2747) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/159.0.0.0 Mobile Safari/537.36'});
  await chat.addInitScript(fixture,{signedIn:true,locale,landscape:w>h});await chat.goto(url);await chat.locator('.conversation-card').first().waitFor();
  await signedGeometry(chat,`${w}x${h} ${locale} list`,false);
  await chat.locator('.conversation-card').first().tap();await chat.locator('.stream-message').first().waitFor();await signedGeometry(chat,`${w}x${h} ${locale} chat`,true);
  const composer=chat.locator('.composer-shell textarea');await composer.fill('Synthetic focus and keyboard check');await composer.focus();await resize(chat,w,Math.max(180,Math.floor(h*.55)));await composer.evaluate(e=>e.scrollIntoView({block:'nearest',inline:'nearest'}));await signedGeometry(chat,`${w}x${h} ${locale} chat IME`,true);await composer.blur();await resize(chat,w,h);await signedGeometry(chat,`${w}x${h} ${locale} chat restored`,true);
  await chat.close();console.log('PASS signed in',w,h,locale);
 }
 console.log('Android auth layout checks',checks);
}finally{await browser.close();}