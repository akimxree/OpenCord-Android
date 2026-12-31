import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const url=process.env.OPENCORD_URL||'http://127.0.0.1:1420/';
const executablePath=process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe';
const output=process.env.OPENCORD_053_SCREENSHOTS;
if(output)await mkdir(output,{recursive:true});
const browser=await chromium.launch({executablePath,headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']});
const ua='Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/145.0.0.0 Mobile Safari/537.36';
const closeCommunity=async page=>{if(await page.getByTestId('p2p-room-list').isVisible())await page.getByTestId('p2p-room-list').tap();await page.getByTestId('p2p-back-chat').tap();await page.locator('.p2p-overlay').waitFor({state:'hidden'});await page.locator('.conversation-card').first().waitFor();};
const openCommunity=async(page,locale)=>{await page.locator('.android-appbar-button').first().tap();await page.getByRole('button',{name:locale==='ru'?'Сообщества':'Communities',exact:true}).or(page.getByRole('button',{name:'Сообщества',exact:true})).first().tap();await page.getByTestId('p2p-overlay').waitFor();await page.waitForTimeout(300);};
let checks=0;
function pass(condition,label){assert.ok(condition,label);checks++;console.log('PASS '+label);}
async function shell(page,label,{community=false,banner=false}={}){
 const measurement=await page.evaluate(()=>{
  const rect=selector=>{const el=document.querySelector(selector);if(!el)return null;const r=el.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,width:r.width,height:r.height,scrollTop:el.scrollTop,scrollLeft:el.scrollLeft,scrollHeight:el.scrollHeight,overflowY:getComputedStyle(el).overflowY};};
  return {width:innerWidth,height:innerHeight,x:scrollX,y:scrollY,visualY:visualViewport?.offsetTop??0,visualX:visualViewport?.offsetLeft??0,outer:['html','body','#root','.oc-workspace','.conversation-stage'].map(selector=>({selector,...rect(selector)})),workspace:rect('.oc-workspace'),stage:rect('.conversation-stage'),panel:rect('.p2p-panel'),header:rect('.p2p-header'),banner:rect('.active-call-banner')};
 });
 const m=measurement;
 pass(m.x===0&&m.y===0&&Math.abs(m.visualX)<1&&Math.abs(m.visualY)<1&&m.outer.every(e=>e.scrollTop===0&&e.scrollLeft===0),label+' outer shell does not scroll');
 pass(Math.abs(m.workspace.top)<1&&Math.abs(m.workspace.left)<1&&Math.abs(m.workspace.width-m.width)<1&&Math.abs(m.workspace.height-m.height)<1,label+' workspace equals visible viewport');
 if(community){
  pass(m.stage?.top===0&&m.stage?.height===m.height&&m.panel?.top>=0&&m.panel?.bottom<=m.height+1&&m.panel?.right<=m.width+1,label+' community panel bounded by viewport');
  pass(m.header?.top>=m.panel.top&&m.header?.bottom<=m.panel.bottom,label+' community header visible');
  if(banner)pass(m.banner?.height>=44&&m.banner?.top>=0&&m.panel.top>=m.banner.bottom-1,label+' continuation banner stays in flow above panel');
 }
 if(output)await page.screenshot({path:output+'/'+label.replace(/[^a-zA-Z0-9_-]/g,'-')+'.png',animations:'disabled'});
 return m;
}
// Exert a deterministic scroll request against real shell nodes that have
// test-only overflowing content. overflow:hidden still permits programmatic
// scrolling; overflow:clip must prevent it even when scrollHeight is larger.
// The sentinel is removed immediately, without touching runtime files.
async function assertOuterClip(page,label){
 const records=await page.evaluate(()=>{
  const result=[];
  for(const name of ['.oc-workspace','.conversation-stage']){
   const el=document.querySelector(name);if(!el||!el.getBoundingClientRect().height)continue;
   const sentinel=document.createElement('span');sentinel.style.cssText='position:absolute;width:2px;height:2px;pointer-events:none;left:0;top:'+String(el.clientHeight+110)+'px';
   const host=el.matches('.conversation-stage--feature') ? el.querySelector('.oc-feature-host:not([hidden])') : el; (host||el).append(sentinel);
   const overflow=getComputedStyle(el).overflowY,client=el.clientHeight,height=el.scrollHeight,outside=sentinel.getBoundingClientRect().top>el.getBoundingClientRect().bottom;
   el.scrollTop=70;const after=el.scrollTop;
   el.scrollTop=0;sentinel.remove();
   result.push({name,overflow,client,height,outside,after});
  }
  return result;
 });
 pass(records.length===2&&records.every(r=>r.outside&&r.overflow==='clip'&&r.after===0),label+' outer overflow cannot be scrolled programmatically: '+JSON.stringify(records));
}
// Chromium mobile emulation normally only changes visualViewport.height.
// Model the native IME case separately: the visible rectangle pans while
// layout dimensions stay fixed. These properties are intentionally synthetic;
// real DOM layout, focus, drawer/dialog navigation and internal scroll are not.
async function assertPannedViewport(page,key,w,h,locale){
 const state={top:Math.round(h*.16),left:17,width:w-34,height:Math.round(h*.58)};
 await page.evaluate(v=>{
  const vv=window.visualViewport;
  for(const [name,value] of Object.entries({offsetTop:v.top,offsetLeft:v.left,width:v.width,height:v.height,scale:1})){
   Object.defineProperty(vv,name,{configurable:true,value});
  }
  window.testNativeInsets={top:31,left:9,right:11,bottom:22};
  window.OpenCordInsets={getInsets:()=>JSON.stringify(window.testNativeInsets)};
  window.dispatchEvent(new Event('opencord-native-insets'));
  vv.dispatchEvent(new Event('resize'));vv.dispatchEvent(new Event('scroll'));
 },state);
 await page.waitForTimeout(100);
 const check=async(label,selector,inset=false)=>{
  const m=await page.evaluate(({selector})=>{
   const rect=e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom};};
   return {work:rect(document.querySelector('.oc-workspace')),target:rect(document.querySelector(selector)),outer:scrollY,header:document.querySelector('.p2p-header')&&rect(document.querySelector('.p2p-header'))};
  },{selector});
  pass(Math.abs(m.work.x-state.left)<1&&Math.abs(m.work.y-state.top)<1&&Math.abs(m.work.w-state.width)<1&&Math.abs(m.work.h-state.height)<1&&m.outer===0,key+' '+label+' shell tracks panned rectangle '+JSON.stringify(m));
  pass(m.target.x>=state.left-1&&m.target.y>=state.top-1&&m.target.right<=state.left+state.width+1&&m.target.bottom<=state.top+state.height+1,key+' '+label+' surface contained in panned rectangle');
  if(inset)pass(m.header.y>=state.top+31&&m.header.x>=state.left+9&&m.header.right<=state.left+state.width-11,key+' Community header respects nonzero system/cutout insets');
  if(output)await page.screenshot({path:output+'/'+key+'-panned-'+label+'.png',animations:'disabled'});
 };
 await check('list','.android-appbar');
 await page.locator('.android-appbar-button').first().tap();await check('drawer','.icon-rail');
 await page.locator('.rail-profile').tap();await page.locator('.oc-dialog--account').waitFor();
 await check('account-modal','.oc-modal-backdrop');await page.locator('.oc-dialog__close').tap();
 await openCommunity(page,locale);await check('community','.p2p-panel',true);
 if(await page.getByTestId('p2p-room-list').isVisible())await page.getByTestId('p2p-room-list').tap();await page.locator('.p2p-home input').first().fill('Panned visible viewport test');
 await page.getByTestId('p2p-create').tap();await page.getByTestId('p2p-tab-members').waitFor();
 await check('community-room','.p2p-panel',true);
 const room=page.locator('.p2p-room');
 pass(await room.evaluate(e=>{e.scrollTop=100;return e.scrollTop>0;}),key+' panned Community has internal scrolling');
 await page.locator('.p2p-compose input:not([type=file])').first().focus();
 await check('community-focused','.p2p-panel',true);
 await closeCommunity(page);await page.locator('.conversation-card').first().tap();
 await check('chat','.conversation-stage');await page.locator('.android-back').tap();
 // Restore native property getters and browser-reported zero origin.
 await page.evaluate(()=>{
  const vv=window.visualViewport;
  for(const name of ['offsetTop','offsetLeft','width','height','scale'])delete vv[name];
  window.testNativeInsets={top:0,left:0,right:0,bottom:0};
  window.dispatchEvent(new Event('opencord-native-insets'));
  vv.dispatchEvent(new Event('resize'));vv.dispatchEvent(new Event('scroll'));
 });
 await page.waitForTimeout(100);await shell(page,key+'-restored-unpanned');
}
function mockTauri(locale){
  window.__OPEN_CORD_TEST_P2P__=true;
  localStorage.setItem('opencord.locale',locale);
  const self={id:'self-052',username:'tester',displayName:'Тестовый аккаунт',status:'online'};
  const peer={id:'peer-052',username:'contact',displayName:'Длинное имя тестового собеседника',status:'online'};
  const other={id:'other-052',username:'other',displayName:'Другой тестовый чат',status:'online'};
  const now='2026-01-02T10:00:00Z';
  const msg={id:'m-new',senderId:peer.id,content:'Закреплённое сообщение для проверки',createdAt:now};
  const old={id:'m-old',senderId:peer.id,content:'LongHistoricalPinWithoutSpaces'.repeat(250),createdAt:'2025-12-01T10:00:00Z'};
  const messages=Array.from({length:28},(_,i)=>({id:'m'+i,senderId:i%2?self.id:peer.id,content:'Тестовое сообщение '+i+' — длительное описание для прокручиваемой переписки',createdAt:new Date(Date.parse(now)+i*1000).toISOString()}));messages.push(msg);messages[0].content='LONGUNBROKENPIN'.repeat(100);const pins=['m0','m-new','m-old',...Array.from({length:14},(_,i)=>'m'+(i+1))];
  const callbacks=new Map(),events=new Map();let next=1;
  window.calls=[];window.delayGallery=false;window.galleryRelease=null;
  window.emit=(name,payload)=>{for(const id of events.get(name)||[])callbacks.get(id)?.({event:name,id,payload});};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(name,id){events.set(name,(events.get(name)||[]).filter(v=>v!==id));}};
  window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback(cb){const id=next++;callbacks.set(id,cb);return id;},unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},
    invoke:async(cmd,args={})=>{window.calls.push({cmd,args});
      const p=args.userId===other.id?other:peer; const id=p===other?'c-other':'c-052';
      switch(cmd){
        case 'auth_restore':return self;
        case 'conversations_list':return [{conversationId:'c-052',peer,lastMessage:msg,updatedAt:now,pinned:false,clearedAt:null,pinnedMessageIds:pins},{conversationId:'c-other',peer:other,lastMessage:null,updatedAt:now,pinned:false,clearedAt:null,pinnedMessageIds:[]}];
        case 'messages_direct':return {conversationId:id,peer:p,messages:p===other?[]:messages};
        case 'messages_history':return [];
        case 'conversation_preferences_get':return {pinned:false,clearedAt:null,pinnedMessageIds:args.conversationId==='c-052'?pins:[]};
        case 'message_get':return args.messageId==='m-old'?old:msg;
        case 'conversation_attachments_list':{
          if(window.delayGallery){await new Promise(resolve=>window.galleryRelease=resolve);}
          const make=(id,name,mimeType,available=true)=>({attachment:{id,messageId:'m-old',originalFilename:name,mimeType,sizeBytes:123456,createdAt:now},senderId:peer.id,messageCreatedAt:now,available});
          return args.cursor?{items:[make('file-3','старый документ.pdf','application/pdf')],nextCursor:null}:{items:[make('file-1','Очень длинное название фотографии.jpg','image/jpeg'),make('file-2','видео.webm','video/webm'),make('unavailable','', 'application/octet-stream',false)],nextCursor:'opaque-next'};
        }
        case 'attachments_preview':return 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMDAiIGhlaWdodD0iMTAwIj48cmVjdCB3aWR0aD0iMTAwIiBoZWlnaHQ9IjEwMCIgZmlsbD0ib3JhbmdlIi8+PC9zdmc+';
        case 'attachments_download':return true;
        case 'presence_list':case 'local_outbox_load':return [];
        case 'check_updates':return {available:false};
        case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
        case 'plugin:event|unlisten':return null;
        default:return null;
      }}};
}



try{
 for(const [w,h,locale,dpr=2] of process.env.OPENCORD_NATIVE_INSETS_ONLY?[]:[[390,844,'ru'],[844,390,'en'],[363,792,'ru',3.5]]){
  const key=w+'x'+h+'-'+locale;
  const page=await browser.newPage({viewport:{width:w,height:h},isMobile:true,hasTouch:true,deviceScaleFactor:dpr,userAgent:ua,reducedMotion:'reduce',permissions:['microphone']});
  const errors=[];page.on('pageerror',err=>errors.push(err.message));
  await page.addInitScript(mockTauri,locale);await page.goto(url);await page.locator('.conversation-card').first().waitFor();
  await openCommunity(page,locale);await shell(page,key+'-community-from-list',{community:true});await assertOuterClip(page,key+'-community');
  await closeCommunity(page);await shell(page,key+'-back-list');
  await page.locator('.conversation-card').first().tap();await page.locator('.pinned-strip-item').first().waitFor();
  const chat=page.locator('.stage-scroll');await chat.evaluate(e=>e.scrollTop=500);
  pass(await chat.evaluate(e=>e.scrollTop>0),key+' chat scroll works');await shell(page,key+'-scrolled-chat');await assertOuterClip(page,key+'-chat');
  await page.locator('.android-back').tap();await openCommunity(page,locale);await shell(page,key+'-community-from-scrolled-chat',{community:true});
  await page.locator('.p2p-home input').first().fill('Community screen geometry');
  await page.getByTestId('p2p-create').tap();await page.getByTestId('p2p-tab-members').waitFor();await shell(page,key+'-community-room',{community:true});
  const input=page.locator('.p2p-compose input:not([type=file])').first();await input.focus();await page.setViewportSize({width:w,height:Math.round(h*.58)});await page.waitForTimeout(350);
  const old=await shell(page,key+'-community-keyboard',{community:true});
  const room=page.locator('.p2p-room');const scroll=await room.evaluate(e=>{e.scrollTop=0;const max=e.scrollHeight-e.clientHeight;e.scrollTop=Math.min(max,170);return {max,top:e.scrollTop};});
  pass(scroll.max>0&&scroll.top>0,key+' community room owns internal scrolling');
  const scrolled=await shell(page,key+'-community-room-scrolled',{community:true});pass(Math.abs(old.header.top-scrolled.header.top)<1,key+' room scroll leaves header fixed');
  await assertOuterClip(page,key+'-short-community');
  await closeCommunity(page);await shell(page,key+'-community-back-keyboard');
  await openCommunity(page,locale);await shell(page,key+'-community-reopened-short-list',{community:true});
  await closeCommunity(page);await page.setViewportSize({width:w,height:h});await page.waitForTimeout(200);
  await assertPannedViewport(page,key,w,h,locale);
  // Real browser microphone acquisition from the fake input device, with
  // mocked signaling only. Leave outgoing call alive to reveal continuation
  // banner while community home consumes the remaining viewport.
  await page.locator('.conversation-card').first().tap();await page.locator('.stage-actions button').first().tap();
  await page.waitForFunction(()=>window.calls.some(c=>c.cmd==='call_signal'&&c.args.signalType==='invite'));
  await page.locator('.android-back').tap();await openCommunity(page,locale);await page.locator('.active-call-banner').waitFor();
  await shell(page,key+'-community-active-call',{community:true,banner:true});
  if(await page.getByTestId('p2p-room-list').isVisible())await page.getByTestId('p2p-room-list').tap();await page.locator('.p2p-home input').first().focus();await page.setViewportSize({width:w,height:Math.round(h*.58)});await page.waitForTimeout(350);
  await shell(page,key+'-community-active-call-keyboard',{community:true,banner:true});
  await closeCommunity(page);await shell(page,key+'-community-active-call-back');
  pass(errors.length===0,key+' no page exceptions: '+errors.join('; '));await page.close();
 }
 // Physical OnePlus report: CSS env() was zero but the system bar overlaid
 // Community. Exercise the actual JS bridge contract from initial load at
 // this device's 363dp viewport, followed by changed native insets and reload.
 const physical=await browser.newPage({viewport:{width:363,height:792},isMobile:true,hasTouch:true,deviceScaleFactor:3.5,userAgent:ua,reducedMotion:'reduce'});
 await physical.addInitScript(mockTauri,'ru');
 await physical.addInitScript(()=>{
  window.testNativeInsets={top:31,right:0,bottom:24,left:0};
  window.OpenCordInsets={getInsets:()=>JSON.stringify(window.testNativeInsets)};
 });
 await physical.goto(url);await physical.locator('.conversation-card').first().waitFor();
 const nativeRect=selector=>physical.locator(selector).first().evaluate(el=>{const r=el.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,paddingTop:getComputedStyle(el).paddingTop,paddingBottom:getComputedStyle(el).paddingBottom};});
 pass((await nativeRect('.android-appbar-button')).top>=31,'363dp app bar below native status bar on initial load');
 pass((await nativeRect('.inbox-panel')).top>=95,'363dp inbox below native status bar and app bar');
 await physical.locator('.android-appbar-button').first().tap();
 pass((await nativeRect('.rail-brand')).top>=31,'363dp drawer brand below native status bar');
 await physical.locator('.rail-profile').tap();await physical.locator('.oc-dialog--account').waitFor();
 const modal=await nativeRect('.oc-modal-backdrop');
 pass(modal.paddingTop==='31px'&&modal.paddingBottom==='24px','363dp account portal respects exact native bar insets');
 await physical.locator('.oc-dialog__close').tap();
 await physical.locator('.conversation-card').first().tap();
 pass((await nativeRect('.android-back')).top>=31,'363dp chat back control below native status bar');
 pass((await nativeRect('.composer-zone')).paddingBottom==='33px','363dp chat composer accounts for native navigation bar once');
 await physical.locator('.android-back').tap();await openCommunity(physical,'ru');
 pass((await nativeRect('.p2p-header')).top>=31,'363dp Community header below native status bar with CSS env=0');
 pass((await nativeRect('.oc-feature-host:not([hidden])')).paddingTop==='31px','363dp Community top inset applied exactly once');
 if(output)await physical.screenshot({path:output+'/363dp-native-insets-community.png',animations:'disabled'});
 await physical.evaluate(()=>{window.testNativeInsets={top:43,right:12,bottom:27,left:9};window.dispatchEvent(new Event('opencord-native-insets'));});
 await physical.waitForTimeout(100);
 const panel=await nativeRect('.p2p-panel');
 pass((await nativeRect('.p2p-header')).top>=43&&panel.paddingBottom==='27px'&&(await nativeRect('.oc-feature-host:not([hidden])')).paddingTop==='43px','363dp live native inset event updates header and bottom exactly once');
 await closeCommunity(physical);await physical.reload();await physical.locator('.conversation-card').first().waitFor();
 pass((await nativeRect('.android-appbar-button')).top>=31,'363dp bridge re-read after web page reload');
 await physical.close();
 console.log('Android 0.5.4 community/native inset regression checks passed: '+checks);
}finally{await browser.close();}