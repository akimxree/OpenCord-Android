import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const url = process.env.OPENCORD_URL || 'http://127.0.0.1:1420/';
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
// Real mobile browser context, same CSS-pixel size/DPR as a contemporary
// high-density Android phone; native Android detection via user-agent.
const userAgent='Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/145.0.0.0 Mobile Safari/537.36';
const output=process.env.OPENCORD_LAYOUT_SCREENSHOTS;
if(output)await mkdir(output,{recursive:true});
function mockTauri() {
  localStorage.setItem('opencord.locale','ru'); window.OpenCordPush={getToken:()=> 'layout-fixture-token',requestNotificationPermission:()=>{}};
  const self = {id:'self', username:'alex', displayName:'Alex', status:'online'};
  const sam = {id:'sam', username:'sam', displayName:'Sam', status:'online'};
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
// Install before navigation so staged entrances cannot start/end before the assertion.
function observeMotion() {
  const targets=['.inbox-panel','.conversation-stage','.composer-media-picker'];
  window.layoutMotion=[];
  for(const type of ['animationstart','animationend'])document.addEventListener(type,event=>{
    const el=event.target,selector=targets.find(value=>el.matches?.(value));if(!selector)return;
    const style=getComputedStyle(el),rect=el.getBoundingClientRect();
    window.layoutMotion.push({selector,type,name:event.animationName,elapsed:event.elapsedTime,opacity:Number(style.opacity),visible:rect.width>0&&rect.height>0&&style.display!=='none'&&style.visibility!=='hidden'});
  },true);
  // Capture the real staged, visible initial frame even if the CI runner misses an animation paint.
  new MutationObserver(records=>{for(const {target:el} of records){
    const selector=targets.find(value=>el.matches?.(value));if(!selector||el.dataset.ocEntrance!=='fade-pending')continue;
    const style=getComputedStyle(el),rect=el.getBoundingClientRect();
    window.layoutMotion.push({selector,type:'pending',opacity:Number(style.opacity),visible:rect.width>0&&rect.height>0&&style.display!=='none'&&style.visibility!=='hidden'});
  }}).observe(document,{subtree:true,attributes:true,attributeFilter:['data-oc-entrance']});
}
async function expectEntrance(page,selector,name,duration,label,staged=false){
  await page.waitForFunction(({selector,name})=>window.layoutMotion.some(e=>e.selector===selector&&e.name===name&&e.type==='animationend'),{selector,name});
  const records=await page.evaluate(selector=>window.layoutMotion.filter(e=>e.selector===selector),selector);
  const starts=records.filter(e=>e.type==='animationstart'&&e.name===name),ends=records.filter(e=>e.type==='animationend'&&e.name===name);
  assert.equal(starts.length,1,label+': one actual animation start');
  assert.equal(ends.length,1,label+': one actual animation end');
  assert.ok(starts[0].visible&&ends[0].visible&&Math.abs(ends[0].elapsed-duration)<.03,label+': visible animation completes at expected duration');
  if(staged)assert.ok(records.some(e=>e.type==='pending'&&e.visible&&e.opacity>0&&e.opacity<.7),label+': visible faded stage before entrance');
  await page.waitForFunction(selector=>{const el=document.querySelector(selector);return el&&Number(getComputedStyle(el).opacity)===1&&el.getAnimations().every(animation=>animation.playState==='finished');},selector);
  console.log('PASS '+label,JSON.stringify(records));
}
try {
  for(const [width,height] of [[412,915],[360,800]]) {
    const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:2.75,userAgent,isMobile:true,hasTouch:true,reducedMotion:'no-preference'});
    await page.addInitScript(mockTauri);
    await page.addInitScript(observeMotion);
    await page.goto(url);
    await page.locator('.oc-runtime--android[data-android-screen="list"]').waitFor();
    await page.locator('.conversation-card').filter({hasText:'Sam'}).waitFor();
    const snapshot=async(label)=>{const metrics=await page.evaluate(()=>{
      const pick=sel=>{const el=document.querySelector(sel); if(!el)return null;const rect=el.getBoundingClientRect(),s=getComputedStyle(el);return {x:Math.round(rect.x),y:Math.round(rect.y),width:Math.round(rect.width),height:Math.round(rect.height),bottom:Math.round(rect.bottom),right:Math.round(rect.right),display:s.display,animation:s.animationName,touch:s.touchAction,scrollHeight:el.scrollHeight}};
      return {viewport:innerWidth,height:innerHeight,documentWidth:document.documentElement.scrollWidth,visualWidth:visualViewport.width,workspace:pick('.oc-workspace'),list:pick('.inbox-panel'),stage:pick('.conversation-stage'),header:pick('.stage-header'),scroll:pick('.stage-scroll'),composer:pick('.composer-zone'),shell:pick('.composer-shell'),tools:pick('.composer-tools'),input:pick('.composer-shell textarea'),media:pick('.composer-media-wrap'),lastMessage:pick('.stream-message:last-child'),button:pick('.composer-tool'),picker:pick('.composer-media-picker')};
    });console.log(label,JSON.stringify(metrics)); if(output)await page.screenshot({path:output+'/'+width+'-'+label+'.png',animations:'disabled'});return metrics;};
    await expectEntrance(page,'.inbox-panel','oc-midnight-surface-fade',.22,'list entry motion',true);
    const list=await snapshot('list');
    await page.locator('.conversation-card').filter({hasText:'Sam'}).tap();
    await page.locator('.stream-message').first().waitFor();
    await expectEntrance(page,'.conversation-stage','oc-midnight-surface-fade',.22,'chat entry motion',true);
    const chat=await snapshot('chat');
    {
      assert.ok(Math.abs(list.workspace.width-width)<=1&&list.documentWidth<=width+1);
      assert.ok(Math.abs(chat.stage.width-width)<=1&&chat.documentWidth<=width+1);
      assert.ok(chat.composer.x===0&&Math.abs(chat.composer.right-width)<=1&&chat.composer.bottom<=height+1,'full width, no dead strip or overflow');
      assert.ok(chat.scroll.height>height*.5,'message viewport should hold majority of screen'); assert.ok(chat.lastMessage.bottom<=chat.composer.y+1,'latest message visible on chat entry');
      assert.ok(chat.input.width>=width*.38,'input must retain at least 38% of viewport width');
      assert.ok(chat.button.width>=40&&chat.button.height>=40,'touch target near recommended 44 CSS pixels');
    }
    await page.locator('.composer-media-toggle').tap();
    await page.locator('.composer-media-picker').waitFor();
    await expectEntrance(page,'.composer-media-picker','oc-android-picker-in-051',.15,'media picker motion');
    const picker=await snapshot('media-picker');
    assert.ok(picker.picker.x>=0&&picker.picker.right<=width+1&&picker.picker.bottom<=picker.composer.y+1,'media popover fits above the composer');
    assert.ok(Math.abs(picker.input.width-chat.input.width)<=1,'opening media chooser does not shrink input');
    assert.equal(await page.locator('.composer-media-choice').count(),2);
    const targets=await page.locator('.composer-media-choice').evaluateAll(elements=>elements.map(e=>e.getBoundingClientRect().height));
    assert.ok(targets.every(x=>x>=44),'media choices have 44px touch targets');
    await page.locator('.composer-media-toggle').tap();
    await page.locator('.composer-media-picker').waitFor({state:'hidden'});
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await page.locator('.conversation-stage').evaluate(el=>getComputedStyle(el).animationName),'none');
    await page.locator('.composer-media-toggle').tap();
    assert.equal(await page.locator('.composer-media-picker').evaluate(el=>getComputedStyle(el).animationName),'none');
    await page.locator('.composer-media-toggle').tap();
    const session=await page.context().newCDPSession(page);
    const scroll=page.locator('.stage-scroll');await scroll.evaluate(el=>el.scrollTop=0);
    const box=await scroll.boundingBox();const startX=Math.round(box.x+box.width*.76),startY=Math.round(box.y+box.height*.7);
    await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:startX,y:startY}]});
    for(let i=1;i<=8;i++){await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:startX,y:startY-i*24}]});await page.waitForTimeout(14);}
    await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    await page.waitForTimeout(350);
    const offset=await scroll.evaluate(el=>el.scrollTop); console.log('native vertical scroll',width,offset); assert.equal(await page.locator('.composer-reply-banner').count(),0,'vertical scroll does not trigger reply');
    assert.ok(offset>20,'genuine touch must vertically scroll timeline');
    await page.setViewportSize({width,height:Math.round(height*.57)});
    await page.waitForTimeout(250);const resized=await snapshot('keyboard-viewport');
    assert.ok(resized.composer.bottom<=Math.round(height*.57)+1,'composer above keyboard-resized viewport');
    console.log('PASS mobile layout, touch scroll, picker, viewport resize, reduced motion',width); await page.close();
  }
  const desktop=await browser.newPage({viewport:{width:1280,height:800},reducedMotion:'no-preference'});
  await desktop.addInitScript(mockTauri);
  await desktop.goto(url+'?platform=desktop');
  await desktop.locator('.oc-runtime--desktop').waitFor();
  await desktop.locator('.conversation-card').filter({hasText:'Sam'}).click();
  await desktop.locator('.stream-message').first().waitFor();
  assert.equal(await desktop.locator('.composer-media-wrap').count(),0,'mobile popover does not alter desktop tools');
  assert.equal(await desktop.locator('.composer-tools .composer-tool').count(),4,'desktop voice/video controls remain separate');
  console.log('PASS desktop composer remains unchanged');
  await desktop.close();
}finally{await browser.close();}