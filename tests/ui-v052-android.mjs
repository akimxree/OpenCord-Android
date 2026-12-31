import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const url=(process.env.OPENCORD_URL||'http://127.0.0.1:1420/')+'?platform=android';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']});
const output=process.env.OPENCORD_052_SCREENSHOTS; if(output)await mkdir(output,{recursive:true});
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
let passed=0; const check=(name,value)=>{assert.ok(value,name);console.log('PASS '+name);passed++;};
try{
 const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:2.75,isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/145.0.0.0 Mobile Safari/537.36'});
 await page.addInitScript(mockTauri);await page.goto(url);
 await page.locator('.conversation-card').first().waitFor();await page.locator('.conversation-card').first().tap();await page.locator('.stage-header').waitFor();
 await page.locator('.pinned-message-strip').waitFor();
 if(output)await page.screenshot({path:output+'/chat-pinned-'+(process.env.OPENCORD_052_BASELINE?'before':'after')+'.png'});
 await page.locator('.stage-actions button').last().tap();await page.locator('.context-panel').waitFor();
 if(output)await page.screenshot({path:output+'/details-'+(process.env.OPENCORD_052_BASELINE?'before':'after')+'.png'});
 if(process.env.OPENCORD_052_BASELINE){
    console.log('Baseline styles',await page.locator('.conversation-pref-actions button').first().evaluate(e=>({background:getComputedStyle(e).backgroundColor,border:getComputedStyle(e).borderRadius})));
 } else {
        await page.locator('.context-pinned-preview').last().filter({hasText:await page.locator('.pinned-strip-item').last().innerText()}).waitFor();check('chat details uses same authorized historical pin preview',true);
    const pref=await page.locator('.conversation-pref-actions button').first().evaluate(e=>({radius:parseFloat(getComputedStyle(e).borderRadius),height:e.getBoundingClientRect().height}));
    check('chat detail actions themed and touch sized',pref.radius>=8&&pref.height>=44);
    await page.locator('.shared-stat-action').first().tap();
    await page.locator('.gallery-row').first().waitFor();
    check('gallery displays authorized first page',(await page.locator('.gallery-row').count())===3);
    check('no eager preview access',(await page.evaluate(()=>window.calls.filter(c=>c.cmd==='attachments_preview').length))===0);
    check('unavailable encrypted item has no actions',(await page.locator('[data-attachment-id="unavailable"] button').count())===0);
    await page.locator('[data-attachment-id="file-1"] button').first().tap();
    await page.locator('.gallery-preview img').waitFor();
    check('explicit preview scoped to owner and attachment',await page.evaluate(()=>window.calls.some(c=>c.cmd==='attachments_preview'&&c.args.attachmentId==='file-1'&&c.args.accountId==='self-052')));
    if(output)await page.screenshot({path:output+'/gallery-after.png'});
    await page.locator('.gallery-tab').last().tap();
    check('files filter excludes media',(await page.locator('.gallery-row').count())===0);
    await page.locator('.gallery-more').tap();await page.locator('[data-attachment-id="file-3"]').waitFor();
    check('pagination obtains older document with scoped opaque cursor',await page.evaluate(()=>window.calls.some(c=>c.cmd==='conversation_attachments_list'&&c.args.conversationId==='c-052'&&c.args.accountId==='self-052'&&c.args.cursor==='opaque-next')));
    await page.locator('[data-attachment-id="file-3"] button').tap();
    check('explicit document download scoped to account',await page.evaluate(()=>window.calls.some(c=>c.cmd==='attachments_download'&&c.args.accountId==='self-052'&&c.args.attachmentId==='file-3')));
    await page.keyboard.press('Escape');
    await page.locator('.attachment-gallery-dialog').waitFor({state:'hidden'});
    const pins=page.locator('.pinned-message-strip');
    const before=(await pins.boundingBox()).y;
    await page.locator('.stage-scroll').evaluate(e=>e.scrollTop=0);await page.waitForTimeout(300);
    check('pinned bar remains at top during history scroll',Math.abs((await pins.boundingBox()).y-before)<2);
    await page.locator('.pinned-strip-item').last().tap();await page.locator('.pinned-preview-text').waitFor();
    check('historical pin has scoped preview',await page.evaluate(()=>window.calls.some(c=>c.cmd==='message_get'&&c.args.messageId==='m-old'&&c.args.accountId==='self-052'&&c.args.conversationId==='c-052')));
    await page.keyboard.press('Escape');await page.locator('.pinned-preview-text').waitFor({state:'hidden'});
    await page.locator('.stage-scroll').evaluate(e=>e.scrollTop=e.scrollHeight);await page.waitForTimeout(250);
    const body=page.locator('#message-m-new .stream-message-body');await body.waitFor();
    const box=await body.boundingBox();const x=Math.max(35,box.x+25),y=box.y+box.height/2;
    const cdp=await page.context().newCDPSession(page);
    const point=(delta)=>[{x:x+delta,y,id:1}];
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:point(0)});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:point(29)});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:point(65)});
    await page.waitForTimeout(100);
    check('real swipe moves bubble visibly while still held',(await body.boundingBox()).x-box.x>=35);
    check('reply threshold affords visible feedback',await page.locator('#message-m-new').evaluate(e=>e.classList.contains('reply-swipe-ready')));
    if(output)await page.screenshot({path:output+'/swipe-after.png'});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await page.locator('.composer-reply-banner').waitFor();await page.waitForTimeout(300);
    check('reply snap-back restores exact horizontal position',Math.abs((await body.boundingBox()).x-box.x)<3);
    console.log('Android 0.5.2 gallery/pin/swipe checks passed: '+passed);
 }
}finally{await browser.close();}