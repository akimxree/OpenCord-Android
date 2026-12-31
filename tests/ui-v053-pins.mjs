import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const url=(process.env.OPENCORD_URL||'http://127.0.0.1:1420/')+'?platform=android';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']});
const output=process.env.OPENCORD_053_SCREENSHOTS; if(output)await mkdir(output,{recursive:true});
function mockTauri(locale) {
  localStorage.setItem('opencord.locale',locale);
  const self={id:'self-052',username:'tester',displayName:'Тестовый аккаунт',status:'online'};
  const peer={id:'peer-052',username:'contact',displayName:'Длинное имя тестового собеседника',status:'online'};
  const other={id:'other-052',username:'other',displayName:'Другой тестовый чат',status:'online'};
  const now='2026-01-02T10:00:00Z';
  const msg={id:'m-new',senderId:peer.id,content:'Закреплённое сообщение для проверки',createdAt:now};
  const old={id:'m-old',senderId:peer.id,content:'Старое закреплённое сообщение из архива',createdAt:'2025-12-01T10:00:00Z'};
  const messages=Array.from({length:28},(_,i)=>({id:'m'+i,senderId:i%2?self.id:peer.id,content:'Тестовое сообщение '+i+' — длительное описание для прокручиваемой переписки',createdAt:new Date(Date.parse(now)+i*1000).toISOString()}));messages.push(msg);
  const oldPins=Array.from({length:18},(_,i)=>({id:'m-old-'+i,senderId:peer.id,content:('UnbrokenTextАБВГД'+i).repeat(100)+'\n'+('Multiline pinned content. '.repeat(15)+'\n').repeat(12),createdAt:'2025-11-01T10:00:00Z'}));
  const pinIds=['m0','m-new','m-old',...oldPins.map(v=>v.id)];
  const callbacks=new Map(),events=new Map();let next=1;
  window.calls=[];
  window.emit=(name,payload)=>{for(const id of events.get(name)||[])callbacks.get(id)?.({event:name,id,payload});};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(name,id){events.set(name,(events.get(name)||[]).filter(v=>v!==id));}};
  window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback(cb){const id=next++;callbacks.set(id,cb);return id;},unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},
    invoke:async(cmd,args={})=>{window.calls.push({cmd,args});
      const p=args.userId===other.id?other:peer; const id=p===other?'c-other':'c-052';
      switch(cmd){
        case 'auth_restore':return self;
        case 'conversations_list':return [{conversationId:'c-052',peer,lastMessage:msg,updatedAt:now,pinned:false,clearedAt:null,pinnedMessageIds:pinIds},{conversationId:'c-other',peer:other,lastMessage:null,updatedAt:now,pinned:false,clearedAt:null,pinnedMessageIds:[]}];
        case 'messages_direct':return {conversationId:id,peer:p,messages:p===other?[]:messages};
        case 'messages_history':return [];
        case 'conversation_preferences_get':return {pinned:false,clearedAt:null,pinnedMessageIds:args.conversationId==='c-052'?pinIds:[]};
        case 'message_get':return args.messageId==='m-old'?old:oldPins.find(m=>m.id===args.messageId)||msg;
        case 'presence_list':case 'local_outbox_load':return [];
        case 'check_updates':return {available:false};
        case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
        case 'plugin:event|unlisten':return null;
        default:return null;
      }}};
}
let passed=0;const failures=[];const check=(name,value,detail)=>{if(!value){failures.push({name,detail});console.log('FAIL',name,JSON.stringify(detail));}else{passed++;console.log('PASS',name);}};
const cases=[{width:360,height:800,locale:'ru'},{width:390,height:844,locale:'en'},{width:412,height:915,locale:'ru'},{width:844,height:390,locale:'en'}];
const snapshot=page=>page.evaluate(()=>{
 const selectors=['.oc-workspace','.conversation-stage','.stage-header','.pinned-message-strip','.pinned-strip-scroll','.stage-scroll','.composer-zone','.context-panel','.context-scroll','.oc-modal-backdrop','.oc-dialog','.oc-dialog__body'];
 const rect=e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,right:r.right,bottom:r.bottom,scrollLeft:e.scrollLeft,scrollTop:e.scrollTop,clientWidth:e.clientWidth,scrollWidth:e.scrollWidth,clientHeight:e.clientHeight,scrollHeight:e.scrollHeight}};
 return {innerWidth,innerHeight,documentWidth:document.documentElement.scrollWidth,windowX:scrollX,windowY:scrollY,...Object.fromEntries(selectors.map(s=>[s,document.querySelector(s)?rect(document.querySelector(s)):null]))};
});
async function stable(page){await page.waitForTimeout(300);await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));}
const bounds=(v,t)=>v&&v.x>=-1&&v.y>=-1&&v.right<=t.innerWidth+1&&v.bottom<=t.innerHeight+1;
function assertSurface(label,s){
 check(label+' document/workspace unchanged',s.windowX===0&&s.windowY===0&&s.documentWidth===s.innerWidth&&bounds(s['.oc-workspace'],s)&&s['.oc-workspace'].scrollLeft===0&&s['.oc-workspace'].scrollTop===0&&s['.conversation-stage'].scrollLeft===0&&s['.conversation-stage'].scrollTop===0,s);
 check(label+' header, pins, composer visible',bounds(s['.stage-header'],s)&&bounds(s['.pinned-message-strip'],s)&&bounds(s['.composer-zone'],s),s);
}
try {
 for(const {width,height,locale} of cases){
  const tag=width+'x'+height+'-'+locale;
  const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:2.75,isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/145.0.0.0 Mobile Safari/537.36'});
  await page.addInitScript(mockTauri,locale);await page.goto(url);
  await page.locator('.conversation-card').first().tap();await page.locator('.pinned-strip-item').last().waitFor();
  await page.waitForFunction(()=>window.calls.filter(v=>v.cmd==='message_get').length>=19);
  await stable(page);
  assertSurface(tag+' initial',await snapshot(page));
  await page.locator('.stage-scroll').evaluate(e=>e.scrollTop=e.scrollHeight);await stable(page);
  const beforeJump=(await snapshot(page))['.stage-scroll'].scrollTop;
  await page.locator('.pinned-strip-item').first().tap();
  await page.waitForFunction(()=>{const target=document.querySelector('#message-m0'),h=target?.closest('.stage-scroll');if(!h)return false;const r=target.getBoundingClientRect(),hr=h.getBoundingClientRect();return r.bottom>hr.top&&r.top<hr.bottom;},{},{timeout:2500});await stable(page);
  assertSurface(tag+' jump to loaded old message',await snapshot(page));
  check(tag+' pin jumps inside history and reaches the target',await page.locator('#message-m0').evaluate((target,oldTop)=>{const h=target.closest('.stage-scroll'),r=target.getBoundingClientRect(),hr=h.getBoundingClientRect();return h.scrollTop<oldTop&&r.bottom>hr.top&&r.top<hr.bottom;},beforeJump),await snapshot(page));
  await page.locator('.pinned-strip-item').last().tap();await page.locator('.pinned-preview-text').waitFor();await stable(page);
  let s=await snapshot(page);assertSurface(tag+' long historical pin modal',s);
  check(tag+' modal bounds and internal body scroll',bounds(s['.oc-dialog'],s)&&s['.oc-dialog__body'].scrollWidth<=s['.oc-dialog__body'].clientWidth+1&&s['.oc-dialog__body'].scrollHeight>s['.oc-dialog__body'].clientHeight,s);
  check(tag+' long pin preview preserves full content',(await page.locator('.pinned-preview-text').innerText()).length>1000);if(output)await page.screenshot({path:output+'/'+tag+'-pinned-modal.png'});
  await page.keyboard.press('Escape');await page.locator('.pinned-preview-text').waitFor({state:'hidden'});await stable(page);
  assertSurface(tag+' after modal close',await snapshot(page));
  await page.locator('.stage-actions button').last().tap();await page.locator('.context-panel--open').waitFor();await stable(page);s=await snapshot(page);
  check(tag+' details bounds and internal scroll',bounds(s['.context-panel'],s)&&s['.context-scroll'].scrollWidth<=s['.context-scroll'].clientWidth+1&&s['.context-scroll'].scrollHeight>s['.context-scroll'].clientHeight,s);
  if(output)await page.screenshot({path:output+'/'+tag+'-details-pins.png'});
  await page.keyboard.press('Escape');await page.locator('.context-panel--open').waitFor({state:'hidden'});
  await page.setViewportSize({width,height:Math.round(height*.57)});await stable(page);
  assertSurface(tag+' keyboard height',await snapshot(page));
  await page.locator('.pinned-strip-item').first().tap();await stable(page);assertSurface(tag+' loaded jump at keyboard height',await snapshot(page));if(output)await page.screenshot({path:output+'/'+tag+'-keyboard-jump.png'});
  await page.locator('.pinned-strip-item').last().tap();await page.locator('.pinned-preview-text').waitFor();await stable(page);
  s=await snapshot(page);check(tag+' keyboard modal bounds',bounds(s['.oc-dialog'],s)&&bounds(s['.oc-workspace'],s),s);
  await page.keyboard.press('Escape');await page.locator('.pinned-preview-text').waitFor({state:'hidden'});await page.close();
 }
 console.log('PIN GEOMETRY',passed,'passed, failures',failures.length);assert.equal(failures.length,0);
} finally {await browser.close();}
