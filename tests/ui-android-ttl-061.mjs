// Real Android touch/IME schedule UI; synthetic native deadline/ledger fixture.
// Shared actual Ed25519/WebRTC host admission is separately tested by p2p-scheduled-061.
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
const url=process.env.OPENCORD_URL??'http://127.0.0.1:1420/';
const exe=process.env.CHROME_PATH??'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
function fixture(locale){
  localStorage.setItem('opencord.locale',locale);window.secureLeases=new Set();window.OpenCordProtectedWindow={acquire(id){window.secureLeases.add(id);return true;},release(id){window.secureLeases.delete(id);return true;}};window.__OPEN_CORD_TEST_P2P__=true;window.OpenCordNavigation={setCanGoBack(){}};
  const self={id:'11111111-1111-4111-8111-111111111111',username:'schedule_test',displayName:'QA Local',status:'online'};
  const peer={id:'22222222-2222-4222-8222-222222222222',username:'peer',displayName:'QA Receiver',status:'online'};
  const conversationId='33333333-3333-4333-8333-333333333333';
  const history=[{id:'m1',senderId:peer.id,content:'Existing message',createdAt:new Date(Date.now()-10000).toISOString()}];
  const rows=[];const ledger=new Map();const ttlLedger=new Map();const calls=[];const callbacks=new Map(),events=new Map();let seq=1;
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
      case 'p2p_ttl_load':assertOwner(args);return [...ttlLedger.values()].filter(item=>item.roomId===args.roomId&&item.entry.expiresAt>Date.now()).map(item=>clone(item.entry));
      case 'p2p_ttl_accept':{
        assertOwner(args);const r=args.request;
        if(r.senderAccountId!==self.id)throw Error('wrong room sender');
        const {loadIdentity}=await import('/src/features/p2p/crypto.ts');
        const {ttlEntryPayload,validTtlRequest,ttlRequestPayload}=await import('/src/features/p2p/protocol.ts');
        const identity=await loadIdentity(self.id);
        if(!validTtlRequest(r)||!(await identity.verify(r.senderPub,ttlRequestPayload(r),r.signature)))throw Error('invalid request');
        if(window.qa.failNext){window.qa.failNext=false;throw Error('fixture storage unavailable');}
        const key=r.roomId+':'+r.clientId,existing=ttlLedger.get(key);
        if(existing)return {entry:clone(existing.entry),fresh:false};
        const now=Date.now(),entry={id:'ttl:'+r.clientId,from:r.senderPub,name:args.senderName,ts:now,text:r.text,expiresAt:now+r.ttlSeconds*1000,ttlSeconds:r.ttlSeconds,senderAccountId:r.senderAccountId,ttlHostProof:''};
        entry.ttlHostProof=await identity.sign(ttlEntryPayload(r.roomId,entry));ttlLedger.set(key,{roomId:r.roomId,entry});
        return {entry:clone(entry),fresh:true};
      }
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

const browser=await chromium.launch({executablePath:exe,headless:true});
let passed=0;const check=(label,ok,detail)=>{assert.ok(ok,label+' '+JSON.stringify(detail??{}));console.log('PASS '+label);passed++;};
try{
 for(const cfg of [{width:360,height:800,locale:'en'},{width:363,height:792,locale:'ru'},{width:390,height:844,locale:'en'},{width:412,height:915,locale:'ru'}]){
  const page=await browser.newPage({viewport:{width:cfg.width,height:cfg.height},isMobile:true,hasTouch:true,deviceScaleFactor:3.5,userAgent:'Mozilla/5.0 (Linux; Android 17) AppleWebKit/537.36 Chrome/159.0.0.0 Mobile Safari/537.36'}),errors=[];
  page.on('pageerror',err=>errors.push(String(err)));await page.addInitScript(fixture,cfg.locale);await page.goto(url+'?platform=android');
  await page.locator('.android-appbar-button').first().tap();await page.locator('.rail-item').filter({has:page.locator('svg.lucide-radio')}).tap();
  await page.locator('.p2p-home input').first().fill('TTL synthetic room');await page.getByTestId('p2p-create').tap();await page.getByTestId('p2p-tab-members').waitFor();
  const compose=page.locator('.p2p-compose'),input=compose.locator('input:not([type=file])'),timer=compose.locator('.p2p-ttl-tool'),panel=page.locator('.oc-dialog').filter({has:page.locator('.oc-ttl-presets')}),schedule=compose.locator('.p2p-schedule-tool'),send=compose.locator('button[type=submit]');
  const checkGeometry=async(label)=>{let rect=await compose.evaluate(el=>{const box=e=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,right:r.right,bottom:r.bottom,w:r.width,h:r.height};};return{form:box(el),input:box(el.querySelector('input:not([type=file])')),timer:box(el.querySelector('.p2p-ttl-tool')),schedule:box(el.querySelector('.p2p-schedule-tool')),w:innerWidth,h:innerHeight,scrollWidth:document.documentElement.scrollWidth};});
    check(cfg.width+' '+label,rect.form.x>=-.5&&rect.form.right<=rect.w+.5&&rect.form.bottom<=rect.h+.5&&rect.scrollWidth<=rect.w&&rect.input.w>=80&&rect.timer.w>=44&&rect.timer.h>=44&&rect.schedule.w>=44&&rect.schedule.h>=44,rect);};
  await checkGeometry('full width composer and accessible timer');await input.fill('TTL synthetic text');
  await page.setViewportSize({width:cfg.width,height:420});await timer.tap();await panel.waitFor();await page.waitForTimeout(250);
  const panelRect=await panel.boundingBox();check(cfg.width+' small IME viewport panel fits',panelRect.x>=0&&panelRect.y>=0&&panelRect.x+panelRect.width<=cfg.width+.5&&panelRect.y+panelRect.height<=420+.5,panelRect);await checkGeometry('IME timer does not displace composer');
  await panel.locator('.oc-ttl-presets button').last().tap();await panel.locator('input[type=number]').fill('4');await panel.locator('select').selectOption('seconds');await panel.locator('.oc-dialog__footer .oc-button--primary').tap();await panel.locator('[role=alert]').waitFor();check(cfg.width+' reject out-of-range timer',await panel.isVisible());await panel.locator('input[type=number]').fill('5');await panel.locator('.oc-dialog__footer .oc-button--primary').tap();await panel.waitFor({state:'hidden'});
  check(cfg.width+' protected text never gets scheduled or file attachment',await schedule.isDisabled()&&await compose.locator('input[type=file]').isDisabled()&&await timer.getAttribute('aria-pressed')==='true');
  await input.focus();await page.evaluate(()=>{window.qa.failNext=true;window.qa.focusEvents=[];document.querySelector('.p2p-compose input:not([type=file])').addEventListener('blur',()=>window.qa.focusEvents.push('blur'));});
  await send.tap();await page.waitForFunction(()=>window.qa.calls.filter(c=>c.cmd==='p2p_ttl_accept').length===1);await send.waitFor();await page.waitForFunction(()=>!document.querySelector('.p2p-compose button[type=submit]').disabled);
  check(cfg.width+' failed durable acceptance never echoes or drops draft',await page.getByTestId('p2p-message').count()===0&&await input.inputValue()==='TTL synthetic text'&&await input.evaluate(e=>document.activeElement===e)&&await page.evaluate(()=>window.qa.focusEvents.length===0));
  await send.tap();const msg=page.getByTestId('p2p-message').filter({hasText:'TTL synthetic text'});await msg.waitFor();check(cfg.width+' confirmed retry same signed occurrence and timer visible',await msg.locator('.p2p-ttl-badge').count()===1&&await page.evaluate(()=>{const a=window.qa.calls.filter(c=>c.cmd==='p2p_ttl_accept');return a.length===2&&a[0].args.request.clientId===a[1].args.request.clientId&&a[1].args.request.ttlSeconds===5;}));
  check(cfg.width+' screen secure before protected content reveal',await page.evaluate(()=>window.secureLeases.size===1));check(cfg.width+' no ordinary copy affordance',await msg.getAttribute('tabindex')===null);await msg.click({button:'right'});check(cfg.width+' no protected copy menu',await page.locator('.p2p-copy-action').count()===0);
  await msg.waitFor({state:'hidden',timeout:8000});check(cfg.width+' expired message gone',await msg.count()===0);await page.waitForFunction(()=>window.secureLeases.size===0);check(cfg.width+' screen protection lease released after expiry',true);
  await page.setViewportSize({width:cfg.height,height:330});await checkGeometry('landscape IME composer');await timer.tap();await panel.waitFor();await page.waitForTimeout(260);const r=await panel.boundingBox();check(cfg.width+' landscape timer panel remains visible',r.x>=0&&r.y>=0&&r.x+r.width<=cfg.height+.5&&r.y+r.height<=330+.5,r);
  await panel.locator('.oc-dialog__footer .oc-button--secondary').tap();check(cfg.width+' timer can be removed and schedule returns',await timer.getAttribute('aria-pressed')==='false'&&!(await schedule.isDisabled()));check(cfg.width+' clean page',errors.length===0,errors);await page.close();
 }
 console.log('Android P2P TTL UI:',passed,'checks');
}finally{await browser.close();}