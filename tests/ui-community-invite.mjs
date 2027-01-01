import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const url=process.env.OPENCORD_URL||'http://127.0.0.1:1420/';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--disable-features=WebRtcHideLocalIpsWithMdns']});
const hostUser={id:'host-community',username:'host',displayName:'Host',status:'online'},guestUser={id:'guest-community',username:'guest',displayName:'Guest',status:'online'};
const receipts=[],messages=[],sent=[],wire=[];
const pages=new Map();
const conv='direct-host-guest';
function fixture({self,peer}){
 window.__OPEN_CORD_TEST_P2P__=true;
 // Actual RTCPeerConnection with one intentionally closed answer generation
 // to reproduce the user-facing failed reconnect without relying on NAT.
 const NativePC=window.RTCPeerConnection;
 window.RTCPeerConnection=class extends NativePC{
   async setRemoteDescription(description){
     // Initial failure before any roster/data-channel admission is possible.
     if(description.type==="answer"&&window.__testFailInitialAnswer){
       window.__testFailInitialAnswer=false;Object.defineProperty(this,"iceConnectionState",{get:()=> "failed",configurable:true});
       this.dispatchEvent(new Event("iceconnectionstatechange"));this.close();return;
     }
     const result=await super.setRemoteDescription(description);
     if(description.type==='answer'&&window.__testFailNextAnswer){
       window.__testFailNextAnswer=false;this.close();
       this.dispatchEvent(new Event('connectionstatechange'));
     }
     return result;
   }
 };
 localStorage.setItem('opencord.locale','en');localStorage.setItem('opencord.notifyPromptDismissed','1');
 const callbacks=new Map(),events=new Map();let next=1;
 window.__testEmit=(event,payload)=>{const id=events.get(event);callbacks.get(id)?.({event,id,payload});};
 window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
 window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback(cb){const id=next++;callbacks.set(id,cb);return id;},unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},invoke:async(cmd,args)=>{
   switch(cmd){
    case 'auth_restore':return self;
    case 'friends_overview':return {friends:[peer],incoming:[],outgoing:[],blocked:[]};
    case 'messages_direct':case 'messages_conversation':return {conversationId:'direct-host-guest',peer,messages:await window.mockMessages()};
    case 'messages_history':return await window.mockMessages();
    case 'conversations_list':{const msgs=await window.mockMessages();return [{conversationId:'direct-host-guest',peer,lastMessage:msgs.at(-1),updatedAt:msgs.at(-1)?.createdAt}];}
    case 'p2p_controls_load':return await window.mockReceipts(args.accountId);
    case 'p2p_control_send':return await window.mockSend(args);
    case 'server_config_get':return {current:'https://test.invalid',defaultUrl:'https://test.invalid',source:'default'};
    case 'local_outbox_load':case 'presence_list':return [];
    case 'plugin:event|listen':events.set(args.event,args.handler);return args.handler;
    default:return null;
   }
 }};
}
async function account(self,peer){
 const ctx=await browser.newContext({viewport:{width:1280,height:900}}),page=await ctx.newPage();
 await page.exposeFunction('mockReceipts',id=>receipts.filter(r=>r.control.senderId===id||r.control.targetId===id));
 await page.exposeFunction('mockMessages',()=>messages);
 await page.exposeFunction('mockSend',async({accountId,control})=>{
   assert.equal(accountId,self.id);assert.equal(control.senderId,self.id);assert.equal(control.targetId,peer.id);
   sent.push(control.kind);wire.push(control);
   const id='receipt-'+sent.length,createdAt=new Date().toISOString();
   const receipt={conversationId:conv,messageId:id,senderId:self.id,createdAt,control};
   const message={id,senderId:self.id,content:control.kind==='invite'?'[Community invitation]':'[Community connection control]',createdAt,communityControl:control,reactions:[],receipts:[]};
   receipts.push(receipt);messages.push(message);
   for(const p of pages.values())if(!p.isClosed())await p.evaluate(({message,conv})=>window.__testEmit('message-created',{event:'message.created',conversationId:conv,message}),{message,conv}).catch(()=>{});
   return message;
 });
 pages.set(self.id,page);
 await page.addInitScript(fixture,{self,peer});await page.goto(url);await page.locator('.conversation-card').first().waitFor();
 return page;
}
const openCommunity=async p=>{await p.locator('#oc-primary-rail button').filter({has:p.locator('svg.lucide-radio')}).click();await p.getByTestId('p2p-overlay').waitFor();};
try{
 const host=await account(hostUser,guestUser),guest=await account(guestUser,hostUser);
 const forged={id:'unverified-plain',senderId:hostUser.id,createdAt:new Date().toISOString(),content:'OCP2P-CTRL1: arbitrary unverified text',reactions:[],receipts:[]};
 messages.push(forged);await guest.evaluate(({message,conv})=>window.__testEmit('message-created',{event:'message.created',conversationId:conv,message}),{message:forged,conv});
 await guest.locator('.stream-bubble').filter({hasText:'OCP2P-CTRL1: arbitrary unverified text'}).waitFor();assert.equal(await guest.locator('.community-message-card').count(),0);
 console.log('PASS arbitrary text never becomes an actionable invitation');
 await openCommunity(host);
 assert.match(await host.getByTestId('p2p-network-warning').innerText(),/VPNs, filtered UDP and NAT/);await host.evaluate(async()=>{(await import('/src/localization/index.ts')).setLocale('ru');});await host.getByTestId('p2p-network-warning').filter({hasText:'фильтрация UDP'}).waitFor();await host.evaluate(async()=>{(await import('/src/localization/index.ts')).setLocale('en');});console.log('PASS English and Russian P2P network warning');
 await host.locator('.p2p-home input').first().fill('Private persistent room');
 await host.getByTestId('p2p-create').click();await host.getByTestId('p2p-tab-members').waitFor();
 await host.getByTestId('p2p-tab-connect').click();
 await host.getByTestId('p2p-friend-select').selectOption(guestUser.id);
 await host.getByTestId('p2p-send-invite').click();
 await guest.locator('.community-message-card[data-community-control="invite"]').waitFor({timeout:15000});
 assert.deepEqual(sent,['invite']);assert.equal(await guest.getByTestId('p2p-tab-members').count(),0);
 assert.equal(await guest.locator('body').innerText().then(s=>s.includes('ocp2p1:')),false);
 console.log('PASS single-button invite creates verified card; no automatic join or raw code');
 await guest.evaluate(()=>{window.__testFailInitialAnswer=true;});
 await guest.getByRole('button',{name:'Accept invitation',exact:true}).click();
 await guest.getByTestId('p2p-retry-connection').waitFor({timeout:30000});
 await guest.getByTestId('p2p-ice-diagnostics').waitFor();{const text=await guest.getByTestId('p2p-ice-diagnostics').innerText();assert.match(text,/host \d+.*srflx \d+.*prflx \d+.*relay \d+/);assert.doesNotMatch(text,/\b(?:\d{1,3}\.){3}\d{1,3}\b|candidate:|a=ice-/);}assert.ok(await guest.getByTestId('p2p-network-warning').isVisible());console.log('PASS disconnected community shows network warning and sanitized candidate counts');
 const firstInitial=wire.filter(c=>c.kind==='offer').at(-1);
 assert.ok(wire.some(c=>c.kind==='answer'&&c.exchangeId===firstInitial.exchangeId));
 assert.equal(await guest.evaluate(()=>JSON.parse(localStorage.getItem('opencord-p2p-test-rooms:guest-community')||'[]').some(room=>room.hostAccountVerified===true)),false);
 await guest.getByTestId('p2p-retry-connection').click();
 await guest.getByTestId('p2p-tab-members').click({timeout:30000});
 await guest.getByTestId('p2p-participant').filter({hasText:'Host'}).waitFor({timeout:30000});
 const secondInitial=wire.filter(c=>c.kind==='offer').at(-1);
 assert.notEqual(secondInitial.exchangeId,firstInitial.exchangeId);
 assert.ok(wire.some(c=>c.kind==='answer'&&c.exchangeId===secondInitial.exchangeId));
 const parseOffer=c=>JSON.parse(Buffer.from(c.code.slice(7),'base64url').toString('utf8'));
 const firstProof=parseOffer(firstInitial),secondProof=parseOffer(secondInitial);
 assert.equal(firstProof.from,secondProof.from);
 assert.equal(firstProof.inviteAuth.sig,secondProof.inviteAuth.sig);
 assert.equal(firstProof.reconnect,false);assert.equal(secondProof.reconnect,false);
 assert.ok(secondProof.createdAt>firstProof.createdAt);
 assert.equal(await guest.evaluate(()=>JSON.parse(localStorage.getItem('opencord-p2p-test-rooms:guest-community')||'[]').some(room=>room.hostAccountVerified===true)),true);
 console.log('PASS failed initial admission retries a fresh signed ICE generation on same valid invitation/device and verifies only after roster');
 await host.getByTestId('p2p-tab-members').click();
 await host.getByTestId('p2p-participant').filter({hasText:'Guest'}).waitFor({timeout:20000});
 assert.deepEqual(sent,['invite','offer','answer','offer','answer']);
 // A fresh outer correlation ID alone cannot replay an older signed offer.
 const replay={...firstInitial,exchangeId:'a'.repeat(24),expiresAt:Date.now()+300000};
 const createdAt=new Date().toISOString();
 const replayId='stale-initial-replay';
 receipts.push({conversationId:conv,messageId:replayId,senderId:guestUser.id,createdAt,control:replay});
 await host.evaluate(({replay,createdAt,replayId,conv})=>window.__testEmit('message-created',{event:'message.created',conversationId:conv,message:{id:replayId,senderId:replay.senderId,createdAt,content:'[Community connection control]',communityControl:replay}}),{replay,createdAt,replayId,conv});
 await host.waitForTimeout(1000);
 assert.equal(wire.some(c=>c.kind==='answer'&&c.exchangeId===replay.exchangeId),false);
 assert.equal(await host.getByTestId('p2p-participant').filter({hasText:'Guest'}).count(),1);
 console.log('PASS stale signed initial offer cannot displace admitted same-device generation');
 // Isolate this adversarial receipt from the later full-reload fixture.
 receipts.splice(receipts.findIndex(r=>r.messageId===replayId),1);

 await guest.locator('.p2p-compose input:not([type=file])').fill('Before tab hide');
 await guest.locator('.p2p-compose button[type=submit]').click();
 await host.getByTestId('p2p-message').filter({hasText:'Before tab hide'}).waitFor();
 await host.getByTestId('p2p-back-chat').click();
 assert.equal(await host.getByTestId('p2p-overlay').isVisible(),false);
 await guest.locator('.p2p-compose input:not([type=file])').fill('While hidden');
 await guest.locator('.p2p-compose button[type=submit]').click();
 await openCommunity(host);await host.getByTestId('p2p-message').filter({hasText:'While hidden'}).waitFor();
 console.log('PASS back to chat retains active room and receives messages');
 await host.reload();await host.locator('.conversation-card').first().waitFor();await openCommunity(host);
 await host.getByTestId('p2p-saved-room').filter({hasText:'Private persistent room'}).waitFor({timeout:8000}).catch(async e=>{console.log('HOST UI',await host.getByTestId('p2p-overlay').innerText());throw e;});
 await host.getByTestId('p2p-open-saved').click();
 await host.getByTestId('p2p-message').filter({hasText:'Before tab hide'}).waitFor();
 console.log('PASS owner registry and history survive full reload');
 await guest.reload();await guest.locator('.conversation-card').first().waitFor();await openCommunity(guest);
 await guest.getByTestId('p2p-saved-room').filter({hasText:'Private persistent room'}).waitFor();
 // The real phone QA reported a consumed answer followed by failed ICE.
 // Close exactly the first new answer PC, then use the visible Retry button.
 await guest.evaluate(()=>{window.__testFailNextAnswer=true;});
 await guest.getByTestId('p2p-open-saved').click();
 await guest.getByTestId('p2p-retry-connection').waitFor({timeout:30000});
 const firstReconnect=wire.filter(c=>c.kind==='offer').at(-1);
 assert.ok(wire.some(c=>c.kind==='answer'&&c.exchangeId===firstReconnect.exchangeId));
 await guest.getByTestId('p2p-retry-connection').click();
 await guest.getByTestId('p2p-tab-members').waitFor({timeout:30000});
 await guest.getByTestId('p2p-tab-members').click();
 await guest.getByTestId('p2p-participant').filter({hasText:'Host'}).waitFor({timeout:30000});
 const retried=wire.filter(c=>c.kind==='offer').at(-1);
 assert.notEqual(retried.exchangeId,firstReconnect.exchangeId);
 assert.ok(wire.some(c=>c.kind==='answer'&&c.exchangeId===retried.exchangeId));
 assert.equal(await host.locator('.p2p-status').first().innerText().then(s=>s.includes('Передайте ему код ответа.')),false);
 console.log('PASS failed consumed answer retry creates fresh signed ICE generation and reconnects real DataChannel');
 await host.getByTestId('p2p-participant').filter({hasText:'Guest'}).waitFor({timeout:30000});
 assert.equal(await guest.evaluate(()=>JSON.parse(localStorage.getItem('opencord-p2p-test-rooms:guest-community'))[0].hostAccountVerified),true);
 console.log('PASS guest reconnects automatically with stored verified membership');
 // An authenticated DM control alone is insufficient: this one has no
 // signature by the saved owner key. It must not delete the live room.
 const room=wire.find(c=>c.kind==='invite').roomId;
 const forgedDeletion={v:1,kind:'delete',roomId:room,senderId:hostUser.id,targetId:guestUser.id,exchangeId:'a'.repeat(24),expiresAt:Date.now()+300000,code:'ocp2p1:'+'A'.repeat(86)};
 const forgedReceipt={conversationId:conv,messageId:'bad-delete',senderId:hostUser.id,createdAt:new Date().toISOString(),control:forgedDeletion};
 receipts.push(forgedReceipt);
 await guest.evaluate(({message,conv})=>window.__testEmit('message-created',{event:'message.created',conversationId:conv,message}),{message:{id:forgedReceipt.messageId,senderId:hostUser.id,createdAt:forgedReceipt.createdAt,content:'[Community deletion notice]',communityControl:forgedDeletion},conv});
 await guest.waitForTimeout(600);
 assert.equal(await guest.getByTestId('p2p-tab-members').isVisible(),true);
 assert.equal(await guest.evaluate(()=>JSON.parse(localStorage.getItem('opencord-p2p-test-rooms:guest-community')).length),1);
 console.log('PASS invalid owner deletion signature cannot remove a saved community');
 // Simulate an offline installation: same browser storage, no app code or
 // WebRTC channel. The native fixture delivers the persisted DM receipt
 // only when the guest page returns.
 await guest.goto('about:blank');
 await host.getByTestId('p2p-delete-active').click();
 await host.getByTestId('p2p-confirm-delete').click();
 await host.locator('.p2p-home').waitFor({timeout:15000});
 assert.equal(await host.getByTestId('p2p-saved-room').count(),0);
 assert.equal(sent.at(-1),'delete');assert.equal(wire.at(-1).targetId,guestUser.id);
 assert.equal(wire.at(-1).roomId,room);assert.match(wire.at(-1).code,/^ocp2p1:[A-Za-z0-9_-]{86}$/);
 await guest.goto(url);await guest.locator('.conversation-card').first().waitFor();await openCommunity(guest);
 await guest.getByText('The owner deleted the community.',{exact:true}).waitFor({timeout:20000});
 assert.equal(await guest.getByTestId('p2p-saved-room').count(),0);
 assert.equal(await guest.evaluate(()=>JSON.parse(localStorage.getItem('opencord-p2p-test-rooms:guest-community')).length),0);
 console.log('PASS explicit signed owner deletion removes offline guest registry after authenticated receipt delivery');
}finally{await browser.close();}
