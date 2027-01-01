// Real Android touch regression for reply swipe and the peer avatar.
// No synthetic pointer events: Chrome DevTools dispatches actual touches.
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
const url=(process.env.OPENCORD_URL||'http://127.0.0.1:1420/')+'?platform=android';
const baseline=process.env.OPENCORD_SWIPE_BASELINE==='1';
const screenshots=process.env.OPENCORD_SWIPE_SCREENSHOTS;
if(screenshots)await mkdir(screenshots,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']});
function mockTauri(){
  localStorage.setItem('opencord.locale','ru');
  const self={id:'self-052',username:'tester',displayName:'Тестовый аккаунт',status:'online'};
  const peer={id:'peer-052',username:'contact',displayName:'Длинное имя тестового собеседника',status:'online'};
  const other={id:'other-052',username:'other',displayName:'Другой тестовый чат',status:'online'};
  const now='2026-01-02T10:00:00Z';
  const msg={id:'m-new',senderId:peer.id,content:'Закреплённое сообщение для проверки',createdAt:now};
  const old={id:'m-old',senderId:peer.id,content:'Старое закреплённое сообщение из архива',createdAt:'2025-12-01T10:00:00Z'};
  const messages=Array.from({length:28},(_,i)=>({id:'m'+i,senderId:i%2?self.id:peer.id,content:'Тестовое сообщение '+i+' — длительное описание для прокручиваемой переписки',createdAt:new Date(Date.parse(now)+i*1000).toISOString()}));messages.push(msg);
  const callbacks=new Map(),events=new Map();let next=1;
  window.calls=[];window.delayGallery=false;window.galleryRelease=null;
  window.emit=(name,payload)=>{for(const id of events.get(name)||[])callbacks.get(id)?.({event:name,id,payload});};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(name,id){events.set(name,(events.get(name)||[]).filter(v=>v!==id));}};
  window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback(cb){const id=next++;callbacks.set(id,cb);return id;},unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},
    invoke:async(cmd,args={})=>{window.calls.push({cmd,args});
      const p=args.userId===other.id?other:peer; const id=p===other?'c-other':'c-052';
      switch(cmd){
        case 'auth_restore':return self;
        case 'conversations_list':return [{conversationId:'c-052',peer,lastMessage:msg,updatedAt:now,pinned:false,clearedAt:null,pinnedMessageIds:['m-new','m-old']},{conversationId:'c-other',peer:other,lastMessage:null,updatedAt:now,pinned:false,clearedAt:null,pinnedMessageIds:[]}];
        case 'messages_direct':return {conversationId:id,peer:p,messages:p===other?[]:messages};
        case 'messages_history':return [];
        case 'conversation_preferences_get':return {pinned:false,clearedAt:null,pinnedMessageIds:args.conversationId==='c-052'?['m-new','m-old']:[]};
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

const sizes=process.env.OPENCORD_SWIPE_QUICK==='1'?[[363,792],[390,844]]:[[360,800],[363,792],[390,844],[412,915],[844,390]];
let pass=0,fail=0;
function check(ok,label,d={}){if(!ok){fail++;console.log('FAIL '+label+' '+JSON.stringify(d));if(!baseline)assert.ok(ok,label+' '+JSON.stringify(d));}else{pass++;console.log('PASS '+label);}}
const overlap=(a,b)=>a&&b&&Math.min(a.right,b.right)>Math.max(a.x,b.x)+.25&&Math.min(a.bottom,b.bottom)>Math.max(a.y,b.y)+.25;
async function measure(row){
 return row.evaluate(el=>{
  const rect=e=>{if(!e||getComputedStyle(e).display==='none')return null;const r=e.getBoundingClientRect();return{x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom};};
  const badge=el.querySelector('.reply-swipe-indicator');
  return {row:rect(el),body:rect(el.querySelector('.stream-message-body')),avatar:rect(el.querySelector('.stream-avatar')),badge:rect(badge),opacity:Number(getComputedStyle(badge).opacity),progress:el.style.getPropertyValue('--reply-progress'),drag:el.classList.contains('reply-swipe-dragging'),ready:el.classList.contains('reply-swipe-ready'),scroll:el.closest('.stage-scroll,.call-chat-scroll')?.scrollTop};
 });
}
async function drag(page,cdp,row,tag,kind){
 await row.scrollIntoViewIfNeeded();await page.waitForTimeout(180);
 const before=await measure(row);
 const x=Math.max(35,before.body.x+10),y=before.body.y+Math.min(16,before.body.h/2);
 check(x+70<page.viewportSize().width,tag+' gesture start has room',before);
 const send=(type,dx=0,dy=0)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'||type==='touchCancel'?[]:[{x:x+dx,y:y+dy,id:1}]});
 await send('touchStart');
 for(const dx of [18,29,39,47,65]){
  await send('touchMove',dx);await page.waitForTimeout(24);
  const m=await measure(row);console.log('SWIPE '+tag+' dx='+dx+' '+JSON.stringify(m));
  check(m.drag&&Math.abs(m.body.x-before.body.x-Math.min(dx,72))<=3&&(!before.avatar||Math.abs(m.avatar.x-before.avatar.x)<.5),tag+' natural horizontal drag '+dx,m);
  const visible=m.opacity>.02;
  check(!visible||!overlap(m.avatar,m.badge),tag+' avatar and visible indicator never overlap '+dx,m);
  check(!visible||!overlap(m.body,m.badge),tag+' bubble and visible indicator never overlap '+dx,m);
  if(dx===65){
   check(m.ready&&m.opacity>.9,tag+' full swipe displays ready icon',m);
   if(screenshots)await row.screenshot({path:screenshots+'/'+tag+'.png',animations:'disabled'});
  }else if(dx<52)check(!m.ready,tag+' below threshold '+dx,m);
 }
 await send(kind==='cancel'?'touchCancel':'touchEnd');
 let after=await measure(row);const settleDeadline=Date.now()+1000;
 while((after.drag||after.ready||after.opacity>=.01||Math.abs(after.body.x-before.body.x)>=2)&&Date.now()<settleDeadline){await page.waitForTimeout(32);after=await measure(row);}
 check(!after.drag&&!after.ready&&after.opacity<.01&&Math.abs(after.body.x-before.body.x)<2,tag+' release/cancel restores exact geometry',after);
 const banner=page.locator('.composer-reply-banner');
 if(kind==='cancel')check(await banner.count()===0,tag+' cancelled gesture does not reply');
 else{await banner.waitFor();check(true,tag+' completed gesture replies');await banner.locator('button').tap();}
}
async function rejectGesture(page,cdp,row,tag,direction){
 await row.scrollIntoViewIfNeeded();await page.waitForTimeout(100);
 const before=await measure(row);
 const x=before.body.x+Math.min(100,before.body.w/2),y=before.body.y+Math.min(16,before.body.h/2);
 await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y,id:3}]});
 for(const dx of direction==='left'?[-18,-40,-60]:[18,29,47]){
  await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+dx,y,id:3}]});await page.waitForTimeout(15);
 }
 await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await page.waitForTimeout(260);
 const after=await measure(row);
 check(!after.drag&&!after.ready&&after.opacity<.01&&Math.abs(after.body.x-before.body.x)<2&&await page.locator('.composer-reply-banner').count()===0,tag+' '+direction+' gesture does not commit reply',after);
}
try{
 const page=await browser.newPage({viewport:{width:363,height:792},deviceScaleFactor:3.5,isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/145.0.0.0 Mobile Safari/537.36',permissions:['microphone']});
 const errors=[];page.on('pageerror',err=>errors.push(err.message));
 await page.addInitScript(mockTauri);await page.goto(url);await page.locator('.conversation-card').first().tap();
 await page.locator('#message-m26').waitFor();
 const cdp=await page.context().newCDPSession(page);
 for(const [w,h] of sizes){
  await page.setViewportSize({width:w,height:h});await page.waitForTimeout(180);
  for(const [id,kind] of [['m-new','peer'],['m27','mine']]){
   const row=page.locator('#message-'+id);await drag(page,cdp,row,w+'x'+h+'-'+kind,'release'); await rejectGesture(page,cdp,row,w+'x'+h+'-'+kind,'left'); await rejectGesture(page,cdp,row,w+'x'+h+'-'+kind,'under-threshold');
  }
  await drag(page,cdp,page.locator('#message-m-new'),w+'x'+h+'-cancel','cancel');
  const scroller=page.locator('.stage-scroll');await scroller.evaluate(el=>el.scrollTop=el.scrollHeight/3);
  const row=page.locator('#message-m10');await row.scrollIntoViewIfNeeded();await page.waitForTimeout(100);
  const before=await measure(row), x=Math.max(35,before.body.x+12),y=before.body.y+12;
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y,id:2}]});
  for(let n=1;n<=5;n++){await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+1,y:y-n*20,id:2}]});await page.waitForTimeout(15);}
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await page.waitForTimeout(220);
  const after=await measure(row);check(!after.drag&&after.opacity<.01&&after.scroll!==before.scroll,w+'x'+h+' vertical touch scrolls without reply',after);
  check(await page.locator('.composer-reply-banner').count()===0,w+'x'+h+' vertical gesture does not reply');
 }
 await page.emulateMedia({reducedMotion:'reduce'});await page.setViewportSize({width:363,height:792});await drag(page,cdp,page.locator('#message-m-new'),'363-reduced-motion','release');
 // The actual in-call chat uses the same composer and gesture handlers but
 // renders a different avatar markup. Start a real outgoing voice call over
 // mocked signalling, then open its genuine CallChatPanel.
 await page.locator('.stage-actions button').first().tap();
 await page.locator('.call-control--chat').waitFor();
 await page.locator('.call-control--chat').tap();
 await page.locator('.call-chat-panel').waitFor();
 for(const [w,h] of sizes){
  await page.setViewportSize({width:w,height:h});await page.waitForTimeout(140);
  await drag(page,cdp,page.locator('.call-chat-panel #message-m-new'),w+'x'+h+'-call-peer','release');
  await drag(page,cdp,page.locator('.call-chat-panel #message-m27'),w+'x'+h+'-call-mine','release');
 }
 check(errors.length===0,'no page errors',errors);
 console.log('SWIPE AVATAR',pass,'passed',fail,'failures');
 if(!baseline)assert.equal(fail,0);
}finally{await browser.close();}