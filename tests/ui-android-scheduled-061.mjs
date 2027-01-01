// Real Android touch/IME schedule UI; synthetic native deadline/ledger fixture.
// Shared actual Ed25519/WebRTC host admission is separately tested by p2p-scheduled-061.
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
const url=process.env.OPENCORD_URL??'http://127.0.0.1:1420/';
const exe=process.env.CHROME_PATH??'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
function fixture(locale){
  localStorage.setItem('opencord.locale',locale);window.__OPEN_CORD_TEST_P2P__=true;window.OpenCordNavigation={setCanGoBack(){}};
  const self={id:'11111111-1111-4111-8111-111111111111',username:'schedule_test',displayName:'QA Local',status:'online'};
  const peer={id:'22222222-2222-4222-8222-222222222222',username:'peer',displayName:'QA Receiver',status:'online'};
  const conversationId='33333333-3333-4333-8333-333333333333';
  const history=[{id:'m1',senderId:peer.id,content:'Existing message',createdAt:new Date(Date.now()-10000).toISOString()}];
  const rows=[];const ledger=new Map();const calls=[];const callbacks=new Map(),events=new Map();let seq=1;
  window.qa={rows,calls,history,failNext:false,emit:(name,payload)=>{for(const handler of events.get(name)||[])callbacks.get(handler)?.({event:name,id:handler,payload});},due(id){const item=rows.find(row=>row.id===id);item.nextDueAt=Date.now()-100;}};
  const clone=v=>structuredClone(v);const row=id=>{const value=rows.find(item=>item.id===id);if(!value)throw Error('Missing fixture row');return value};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(name,id){events.set(name,(events.get(name)||[]).filter(v=>v!==id));}};
  window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback(cb){const id=seq++;callbacks.set(id,cb);return id;},unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},invoke:async(cmd,args={})=>{
    calls.push({cmd,args:clone(args)});
    switch(cmd){
      case 'auth_restore':return self;
      case 'server_config_get':return {current:'https://example.invalid'};
      case 'conversations_list':return [{conversationId,peer,lastMessage:history.at(-1),updatedAt:history.at(-1).createdAt,pinned:false,clearedAt:null,pinnedMessageIds:[]}];
      case 'messages_direct':return {conversationId,peer,messages:clone(history)};
      case 'messages_history':return [];
      case 'conversation_preferences_get':return {clearedAt:null,pinned:false,pinnedMessageIds:[]};
      case 'presence_list':case 'local_outbox_load':case 'attachments_list':case 'messages_reactions':case 'messages_receipts':case 'p2p_controls_load':return [];
      case 'friends_overview':return {friends:[],incoming:[],outgoing:[],blocked:[]};
      case 'check_updates':return {available:false};
      case 'scheduled_list':assertOwner(args);return clone(rows);
      case 'p2p_scheduled_load':assertOwner(args);return [...ledger.values()].filter(item=>item.roomId===args.roomId).map(item=>clone(item.entry));
      case 'p2p_scheduled_accept':{
        assertOwner(args);const r=args.request;
        if(r.senderAccountId!==self.id)throw Error('wrong room sender');
        const key=r.roomId+':'+r.clientId,existing=ledger.get(key);
        if(existing)return {entry:clone(existing.entry),fresh:false};
        const entry={id:'scheduled:'+r.clientId,from:r.senderPub,name:args.senderName,ts:Date.now(),text:r.text};
        ledger.set(key,{roomId:r.roomId,entry});return {entry:clone(entry),fresh:true};
      }
      case 'scheduled_create':{assertOwner(args);const d=args.draft;const item={id:crypto.randomUUID(),revision:1,target:d.target,targetLabel:d.targetLabel,text:d.text,intervalMinutes:d.intervalMinutes,nextDueAt:d.dueAt,state:'active',occurrence:null,lastSentAt:null,lastError:null,createdAt:Date.now(),updatedAt:Date.now()};rows.push(item);return clone(item);}
      case 'scheduled_update':{assertOwner(args);const r=row(args.id);if(r.revision!==args.expectedRevision)throw Error('stale');Object.assign(r,{target:args.draft.target,targetLabel:args.draft.targetLabel,text:args.draft.text,intervalMinutes:args.draft.intervalMinutes,nextDueAt:args.draft.dueAt,revision:r.revision+1});return clone(r);}
      case 'scheduled_set_state':{assertOwner(args);const r=row(args.id);if(r.revision!==args.expectedRevision)throw Error('stale');r.state=args.state;r.revision+=1;if(r.state==='cancelled')r.nextDueAt=null;return clone(r);}
      case 'scheduled_delete':{assertOwner(args);const index=rows.findIndex(r=>r.id===args.id);rows.splice(index,1);return null;}
      case 'scheduled_claim_due':{assertOwner(args);const r=rows.find(r=>r.state==='active'&&(r.target.kind==='direct'?args.directOnline:r.target.roomId===args.communityRoomId)&&r.nextDueAt<=Date.now()&&(!r.occurrence||r.occurrence.retryAt<=Date.now()&&(!r.occurrence.leaseUntil||r.occurrence.leaseUntil<=Date.now())));if(!r)return null;r.revision+=1;r.occurrence={clientId:r.occurrence?.clientId??crypto.randomUUID(),dueAt:r.nextDueAt,attempt:(r.occurrence?.attempt??0)+1,retryAt:Date.now(),leaseUntil:Date.now()+120000,claimId:crypto.randomUUID()};return clone(r);}
      case 'messages_send':{if(args.ownerId!==self.id)throw Error('wrong owner');if(window.qa.failNext){window.qa.failNext=false;throw Error('simulated network error');}const existing=history.find(m=>m.clientId===args.clientId);if(existing)return existing;const msg={id:'sent-'+args.clientId,clientId:args.clientId,senderId:self.id,content:args.content,createdAt:new Date().toISOString(),reactions:[],receipts:[]};history.push(msg);return clone(msg);}
      case 'scheduled_mark_failed':{assertOwner(args);const r=row(args.id);if(r.revision!==args.expectedRevision||r.occurrence.clientId!==args.clientId||r.occurrence.claimId!==args.claimId)throw Error('bad ack');r.revision+=1;r.lastError='Delivery was not confirmed';r.occurrence.leaseUntil=null;r.occurrence.claimId=null;r.occurrence.retryAt=Date.now()+1000;return clone(r);}
      case 'scheduled_mark_sent':{assertOwner(args);const r=row(args.id);if(r.revision!==args.expectedRevision||r.occurrence.clientId!==args.clientId||r.occurrence.claimId!==args.claimId)throw Error('bad ack');const due=r.occurrence.dueAt;r.revision+=1;r.lastSentAt=Date.now();r.lastError=null;r.occurrence=null;if(r.intervalMinutes===null){r.state='completed';r.nextDueAt=null;}else{const interval=r.intervalMinutes*60000;r.nextDueAt=due+(Math.floor((Date.now()-due)/interval)+1)*interval;}return clone(r);}
      case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
      default:return null;
    }
  }};
  function assertOwner(args){if(args.accountId!==self.id)throw Error('wrong schedule account');}
}

const browser=await chromium.launch({executablePath:exe,headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']});
let pass=0;const check=(label,condition,data)=>{assert.ok(condition,label+' '+JSON.stringify(data??{}));console.log('PASS '+label);pass++;};
async function bounds(page,locator,label){
 await locator.waitFor();await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));const r=await locator.boundingBox(),v=page.viewportSize();
 check(label,r.x>=-.5&&r.y>=-.5&&r.x+r.width<=v.width+.5&&r.y+r.height<=v.height+.5,{r,v});
}
async function openRail(page,icon){
 await page.locator('.android-appbar-button').first().tap();
 await page.locator('.rail-item').filter({has:page.locator('svg.lucide-'+icon)}).tap();
}
async function openChat(page){await page.locator('.conversation-card').filter({hasText:'QA Receiver'}).tap();await page.locator('.conversation-stage > .composer-zone textarea').waitFor();}
async function backList(page){await page.locator('.android-back').tap();await page.locator('.android-appbar').waitFor();}
async function composerGeometry(page,label){
 const d=await page.locator('.conversation-stage > .composer-zone .composer-shell').evaluate(el=>{const r=e=>{const b=e.getBoundingClientRect();return{x:b.x,y:b.y,w:b.width,h:b.height,right:b.right,bottom:b.bottom,cy:b.y+b.height/2};};return{shell:r(el),input:r(el.querySelector('textarea')),buttons:[...el.querySelectorAll('.composer-tool,.composer-send')].map(r),windowWidth:innerWidth,windowHeight:innerHeight,scrollY:window.scrollY,docWidth:document.documentElement.scrollWidth};});
 check(label+' equal accessible 44px tools and input stays usable',d.buttons.every(b=>b.w===44&&b.h===44&&Math.abs(b.cy-d.buttons[0].cy)<.5)&&d.input.w>=80&&d.shell.right<=d.windowWidth+.5&&d.shell.bottom<=d.windowHeight+.5&&d.scrollY===0&&d.docWidth<=d.windowWidth,d);
}
try{
 for(const c of [{width:360,height:800,locale:'en'},{width:363,height:792,locale:'ru'},{width:390,height:844,locale:'en'},{width:412,height:915,locale:'ru'}]){
  const tag=c.width+'-'+c.locale,page=await browser.newPage({viewport:{width:c.width,height:c.height},isMobile:true,hasTouch:true,deviceScaleFactor:3.5,userAgent:'Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 Chrome/145.0.0.0 Mobile Safari/537.36'});const errors=[];page.on('pageerror',e=>errors.push(String(e)));
  await page.addInitScript(fixture,c.locale);await page.goto(url+'?platform=android');await openChat(page);await page.waitForFunction(()=>window.qa.calls.some(x=>x.cmd==='scheduled_list'));
  const composer=page.locator('.conversation-stage > .composer-zone textarea'),schedule=page.locator('.conversation-stage > .composer-zone .composer-tool--schedule'),modal=page.locator('.oc-dialog--schedule');
  await composerGeometry(page,tag+' empty');await composer.fill('Once only - QA');await composerGeometry(page,tag+' draft');
  await composer.focus();await page.setViewportSize({width:c.width,height:420});await page.waitForTimeout(100);
  await schedule.tap();await modal.waitFor();check(tag+' prefilled text and time input',await modal.locator('textarea').inputValue()==='Once only - QA'&&await modal.locator('input[type=datetime-local]').count()===1);
  check(tag+' schedule open releases chat composer focus',await page.evaluate(()=>!document.activeElement?.closest('.composer-zone')));
  await bounds(page,modal,tag+' compact keyboard-height dialog within viewport');
  await modal.locator('textarea').focus();await page.setViewportSize({width:c.width,height:330});await bounds(page,modal,tag+' active edit fits IME viewport');
  await page.setViewportSize({width:c.width,height:c.height});
  await modal.locator('.oc-dialog__footer .oc-button--primary').tap();await modal.waitFor({state:'hidden'});check(tag+' save schedules without immediate send',await page.evaluate(()=>window.qa.rows.length===1&&!window.qa.calls.some(c=>c.cmd==='messages_send')));check(tag+' clears only saved composer draft',await composer.inputValue()==='');
  await composer.fill('Recurring - QA');await schedule.tap();await modal.waitFor();await modal.locator('.oc-schedule-mode button').nth(1).tap();await modal.locator('input[type=number]').fill('0');await modal.locator('.oc-dialog__footer .oc-button--primary').tap();await modal.locator('[role=alert]').waitFor();check(tag+' invalid recurrence rejected',await page.evaluate(()=>window.qa.rows.length===1));await modal.locator('input[type=number]').fill('2');await modal.locator('select').selectOption('hours');await modal.locator('.oc-dialog__footer .oc-button--primary').tap();await modal.waitFor({state:'hidden'});check(tag+' recurring interval stored as 120min',await page.evaluate(()=>window.qa.rows[1].intervalMinutes===120));
  await backList(page);await openRail(page,'calendar-clock');const view=page.locator('.oc-scheduled-page');await view.waitFor();check(tag+' one-time tab shows exact recipient/text',await view.locator('.oc-scheduled-card').count()===1&&(await view.innerText()).includes('Once only - QA')&&(await view.innerText()).includes('QA Receiver'));
  await bounds(page,view,tag+' scheduled page stays in shell');
  await page.setViewportSize({width:844,height:390});await bounds(page,view,tag+' scheduled landscape shell stable');await page.setViewportSize({width:c.width,height:c.height});
  await view.locator('.oc-schedule-mode button').nth(1).tap();check(tag+' recurring tab separates messages',await view.locator('.oc-scheduled-card').count()===1&&(await view.innerText()).includes('Recurring - QA'));
  await view.locator('.oc-scheduled-actions button').nth(0).tap();await modal.waitFor();await modal.locator('input[type=number]').fill('3');await modal.locator('.oc-dialog__footer .oc-button--primary').tap();await modal.waitFor({state:'hidden'});check(tag+' edit preserves target and updates interval',await page.evaluate(()=>window.qa.rows[1].intervalMinutes===180&&window.qa.rows[1].targetLabel==='QA Receiver'));
  await view.locator('.oc-scheduled-actions button').nth(1).tap();await page.waitForFunction(()=>window.qa.rows[1].state==='paused');check(tag+' pause works',await page.evaluate(()=>window.qa.rows[1].state==='paused'));await view.locator('.oc-scheduled-actions button').nth(1).tap();await page.waitForFunction(()=>window.qa.rows[1].state==='active');await view.locator('.oc-scheduled-actions button').last().tap();const confirm=page.locator('.oc-dialog--sm').last();await confirm.waitFor();await confirm.locator('.oc-dialog__footer .oc-button--danger').tap();await page.waitForFunction(()=>window.qa.rows[1].state==='cancelled');check(tag+' cancel confirmation works',await page.evaluate(()=>window.qa.rows[1].state==='cancelled'));
  await view.locator('.oc-schedule-mode button').nth(0).tap();await page.evaluate(()=>{window.qa.due(window.qa.rows[0].id);window.dispatchEvent(new Event('focus'));});await page.waitForTimeout(1700);check(tag+' due while offline remains queued',await page.evaluate(()=>!window.qa.calls.some(c=>c.cmd==='messages_send')));
  await page.evaluate(()=>{window.qa.failNext=true;window.qa.emit('ws-status','connected');});await page.waitForFunction(()=>window.qa.calls.some(c=>c.cmd==='scheduled_mark_failed'));await page.waitForFunction(()=>window.qa.rows[0].state==='completed',{timeout:15000});check(tag+' confirmed retry completes',await page.evaluate(()=>window.qa.history.filter(m=>m.content==='Once only - QA').length===1));const sent=await page.evaluate(()=>window.qa.calls.filter(c=>c.cmd==='messages_send').map(c=>c.args));check(tag+' retry uses same stable id and exact conversation',sent.length===2&&sent[0].clientId===sent[1].clientId&&sent.every(a=>a.conversationId==='33333333-3333-4333-8333-333333333333'));
  // System Back closes the feature to list, not the underlying app.
  await page.evaluate(()=>window.dispatchEvent(new Event('opencord-native-back',{cancelable:true})));await page.locator('.android-appbar').waitFor();
  await openRail(page,'radio');await page.locator('.p2p-home input').first().fill('Schedule room Alpha');await page.getByTestId('p2p-create').tap();await page.getByTestId('p2p-tab-members').waitFor();
  const roomInput=page.locator('.p2p-compose input:not([type=file])');
  await roomInput.fill('Alpha room message');await page.locator('.p2p-schedule-tool').tap();await modal.waitFor();check(tag+' community editor fixes target and prefills draft',await modal.locator('textarea').inputValue()==='Alpha room message'&&(await modal.innerText()).includes('Schedule room Alpha'));
  await modal.locator('.oc-dialog__footer .oc-button--primary').tap();await modal.waitFor({state:'hidden'});check(tag+' community schedule queued without immediate receipt',await page.evaluate(()=>window.qa.rows[2].target.kind==='community'&&!window.qa.calls.some(c=>c.cmd==='p2p_scheduled_accept')));
  await page.getByTestId('p2p-room-list').tap();await page.locator('.p2p-home input').first().fill('Schedule room Beta');await page.getByTestId('p2p-create').tap();await page.getByTestId('p2p-tab-members').waitFor();
  await page.evaluate(()=>{window.qa.due(window.qa.rows[2].id);window.dispatchEvent(new Event('focus'));});await page.waitForTimeout(1700);check(tag+' due Alpha cannot dispatch in active Beta room',await page.evaluate(()=>!window.qa.calls.some(c=>c.cmd==='p2p_scheduled_accept')));
  await page.getByTestId('p2p-room-list').tap();await page.getByTestId('p2p-saved-room').filter({hasText:'Schedule room Alpha'}).getByTestId('p2p-open-saved').tap();await page.getByTestId('p2p-tab-members').waitFor();
  await page.getByTestId('p2p-message').filter({hasText:'Alpha room message'}).waitFor({timeout:15000});await page.waitForFunction(()=>window.qa.rows[2].state==='completed');
  check(tag+' exact active room receives confirmed message once',await page.getByTestId('p2p-message').filter({hasText:'Alpha room message'}).count()===1&&await page.evaluate(()=>window.qa.calls.filter(c=>c.cmd==='p2p_scheduled_accept').length===1));
  check(tag+' no page errors',errors.length===0,errors);await page.close();
 }
 console.log('Android scheduled-message UI:',pass,'passes');
}finally{await browser.close();}