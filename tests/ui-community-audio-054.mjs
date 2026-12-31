// Native audio output in Android community voice: actual UI and microphones with isolated synthetic native route state and encrypted-DM fixture.
// Native encryption, receipt provenance and durable vault are tested separately in Rust.
import { chromium } from 'playwright-core';import assert from 'node:assert/strict';
const url=process.env.OPENCORD_URL||'http://127.0.0.1:1420/';const androidUrl=process.env.OPENCORD_ANDROID_URL||url;
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true,args:['--disable-features=WebRtcHideLocalIpsWithMdns','--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--autoplay-policy=no-user-gesture-required']});
const hostUser={id:'host-test',username:'host',displayName:'Host Test',status:'online'},guestUser={id:'guest-test',username:'guest',displayName:'Guest Test',status:'online'};
const receipts=new Map([[hostUser.id,[]],[guestUser.id,[]]]);const pages=new Map();let seq=0,passed=0;
function check(label,value){assert.ok(value,label);passed++;console.log('PASS '+label);}
function mock({user,peer,nativeCapture}){window.__OPEN_CORD_TEST_P2P__=true;window.__qaMicTracks=[]; const originalGum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);navigator.mediaDevices.getUserMedia=async constraints=>{if(window.__qaPauseMic){await new Promise(resolve=>window.__qaResumeMic=resolve);window.__qaPauseMic=false;}const stream=await originalGum(constraints);window.__qaMicTracks.push(...stream.getAudioTracks());return stream;};// Real canvas RTP on desktop, scoped synthetic Android bridge on mobile.
 navigator.mediaDevices.getDisplayMedia=async()=>{const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;const ctx=canvas.getContext('2d');const paint=()=>{ctx.fillStyle='#22aa55';ctx.fillRect(0,0,320,180);};paint();const stream=canvas.captureStream(15),track=stream.getVideoTracks()[0];const timer=setInterval(()=>{if(track.readyState!=='live')clearInterval(timer);else paint();},68);return stream;};if(nativeCapture){
 const audio={prepared:false,connected:false,audioOnly:false,selected:'auto',actual:'unknown',pending:false,error:false,proximity:false,available:['auto','speaker','earpiece'],calls:[]};window.__qaAudio=audio;
 const publish=()=>{audio.proximity=audio.prepared&&audio.connected&&audio.audioOnly&&!audio.pending&&audio.actual==='earpiece'&&['auto','earpiece'].includes(audio.selected);window.dispatchEvent(new Event('opencord-audio-route'));};
 window.OpenCordAudio={prepare(){audio.calls.push(['prepare']);if(!audio.prepared){audio.prepared=true;audio.actual='earpiece';}publish();return true;},configure(connected,audioOnly){audio.calls.push(['configure',connected,audioOnly]);audio.connected=connected;audio.audioOnly=audioOnly;publish();},select(route){audio.calls.push(['select',route]);if(!audio.prepared||!audio.available.includes(route))return false;audio.selected=route;audio.actual=route==='auto'?'earpiece':route;audio.pending=false;publish();return true;},state(){return JSON.stringify(audio);},release(){audio.calls.push(['release']);audio.prepared=false;audio.connected=false;audio.audioOnly=false;audio.selected='auto';audio.actual='unknown';audio.proximity=false;publish();}};
 const capture={id:null,status:'idle'};window.__qaScreen=capture;
 const frame=document.createElement('canvas');frame.width=320;frame.height=180;const ctx=frame.getContext('2d');ctx.fillStyle='#22aa55';ctx.fillRect(0,0,320,180);const jpeg=frame.toDataURL('image/jpeg',.9).split(',')[1];
 const wake=()=>window.dispatchEvent(new Event('opencord-screen-frame'));
 window.OpenCordScreen={request(id){capture.id=id;capture.status='pending';wake();return true;},status(id){return capture.id===id?capture.status:'idle';},takeFrame(id){return capture.id===id&&capture.status==='active'?jpeg:'';},stop(id){if(capture.id===id){capture.id=null;capture.status='idle';}}};setInterval(wake,50);
}localStorage.setItem('opencord.locale','en');localStorage.setItem('opencord.notifyPromptDismissed','1');const callbacks=new Map(),events=new Map();let seq=0;window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};window.__emit=(event,payload)=>{for(const id of events.get(event)||[])callbacks.get(id)?.({id,event,payload});};const conversation={conversationId:'dm-test',peer,messages:[]};window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback(cb){const id=++seq;callbacks.set(id,cb);return id;},unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},invoke:async(cmd,args={})=>{switch(cmd){case 'auth_restore':return user;case 'messages_direct':return conversation;case 'messages_history':return [];case 'conversations_list':return [{conversationId:'dm-test',peer,lastMessage:null,updatedAt:new Date().toISOString()}];case 'conversation_preferences':return {pinned:false,clearedAt:null,pinnedMessageIds:[]};case 'friends_overview':return {friends:[peer],incoming:[],outgoing:[],blocked:[]};case 'local_outbox_load':case 'presence_list':return [];case 'check_updates':return {available:false};case 'p2p_controls_load':return window.__getReceipts(user.id);case 'p2p_control_send':return window.__relayControl(args);case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;case 'plugin:event|unlisten':return null;default:return null;}}};}
async function open(user,peer){const android=Boolean(androidUrl&&user.id===guestUser.id);const context=await browser.newContext({viewport:android?{width:393,height:873}:{width:1280,height:840},isMobile:android,hasTouch:android,permissions:["microphone"],...(android?{userAgent:"Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/145.0.0.0 Mobile Safari/537.36"}:{})});const page=await context.newPage();pages.set(user.id,page);await page.exposeFunction('__getReceipts',id=>receipts.get(id)||[]);await page.exposeFunction('__relayControl',async({accountId,control})=>{assert.equal(accountId,user.id);assert.equal(control.senderId,user.id);assert.equal(control.targetId,peer.id);const r={conversationId:'dm-test',messageId:'control-'+(++seq),senderId:user.id,createdAt:new Date().toISOString(),control};for(const id of [user.id,peer.id])receipts.get(id).push(r);const msg={id:r.messageId,senderId:r.senderId,content:'[Community '+(control.kind==='invite'?'invitation':'connection')+']',createdAt:r.createdAt,communityControl:control};for(const id of [user.id,peer.id]){const p=pages.get(id);if(p)await p.evaluate(payload=>window.__emit?.('message-created',payload),{event:'message.created',conversationId:'dm-test',message:msg,notify:false}).catch(()=>{});}return msg;});await page.addInitScript(mock,{user,peer,nativeCapture:android});await page.goto((android?androidUrl:url)+'?platform='+(android?'android':'desktop'));await page.locator('.conversation-card').first().waitFor();if(android)await page.locator('.conversation-card').first().tap();return {context,page,user};}
const community=async page=>{
 const rail=page.locator('.rail-item').filter({has:page.locator('svg.lucide-radio')});
 if(!await rail.isVisible()){
  if(await page.locator('.android-back').isVisible())await page.locator('.android-back').tap();
  await page.locator('.android-appbar-button').first().tap();
 }
 await rail.click();
};
const roster=page=>page.getByTestId('p2p-tab-members').click();
async function hostCreate(h,title){
 if(await h.getByTestId('p2p-room-list').isVisible())await h.getByTestId('p2p-room-list').click();
 await h.locator('.p2p-home input').fill(title);await h.getByTestId('p2p-create').click();await h.getByTestId('p2p-tab-members').waitFor();
 await h.locator('.p2p-invite').click();await h.getByTestId('p2p-friend-select').selectOption(guestUser.id);await h.getByTestId('p2p-send-invite').click();
 await h.getByText('Invitation sent in your direct chat.',{exact:false}).first().waitFor();
 return receipts.get(guestUser.id).filter(r=>r.control.kind==='invite').at(-1);
}
async function accept(g,r){await g.locator('#message-'+r.messageId+' .community-message-accept').waitFor();await g.locator('#message-'+r.messageId+' .community-message-accept').click();}
async function joined(h,g){await g.getByTestId('p2p-tab-members').waitFor();await roster(h);await roster(g);await h.getByTestId('p2p-participant').filter({hasText:guestUser.displayName}).waitFor();await g.getByTestId('p2p-participant').filter({hasText:hostUser.displayName}).waitFor();}
try {
 const H=await open(hostUser,guestUser),G=await open(guestUser,hostUser),h=H.page,g=G.page;
 await community(h); const invite=await hostCreate(h,'Audio channel');await accept(g,invite);await joined(h,g);
 const selector=g.getByTestId('p2p-audio-output'),status=g.getByTestId('p2p-audio-output-status');
 const read=()=>g.evaluate(()=>({audio:window.__qaAudio,mics:window.__qaMicTracks.map(t=>({state:t.readyState,enabled:t.enabled}))}));
 check('route remains untouched while community is text-only',await selector.count()===0&&!(await read()).audio.prepared);
 await g.getByTestId('p2p-voice-toggle').click();await selector.waitFor();
 check('connected voice-only community enables native proximity on automatic actual earpiece',(await read()).audio.prepared&&(await read()).audio.calls.some(c=>c[0]==='configure'&&c[1]&&c[2])&&(await read()).audio.proximity);
 check('only available outputs shown',JSON.stringify(await selector.locator('option').evaluateAll(o=>o.map(x=>x.value)))===JSON.stringify(['auto','speaker','earpiece']));
 await selector.selectOption('speaker');await status.filter({hasText:'Active: speaker'}).waitFor();
 check('confirmed speaker releases proximity',!(await read()).audio.proximity);
 await selector.selectOption('earpiece');await status.filter({hasText:'Active: earpiece'}).waitFor();
 check('confirmed earpiece activates proximity',(await read()).audio.actual==='earpiece'&&(await read()).audio.proximity);
 await g.getByTestId('p2p-screen-toggle').click();await g.waitForFunction(()=>window.__qaScreen.status==='pending');
 check('pending Android screen permission releases proximity before capture',!(await read()).audio.proximity);
 await g.getByTestId('p2p-screen-toggle').click();await g.waitForFunction(()=>window.__qaAudio.proximity&&window.__qaScreen.status==='idle');
 check('canceling screen permission safely restores earpiece proximity',(await read()).audio.proximity);
 await g.getByTestId('p2p-screen-toggle').click();await g.waitForFunction(()=>window.__qaScreen.status==='pending');
 const pendingCalls=(await read()).audio.calls.length;
 await g.evaluate(()=>{window.__qaScreen.status='active';window.dispatchEvent(new Event('opencord-screen-frame'));});
 await h.getByTestId('p2p-remote-video').waitFor({timeout:20000});
 check('local screen pending-to-active never re-enables proximity',!(await read()).audio.proximity&&!(await read()).audio.calls.slice(pendingCalls).some(c=>c[0]==='configure'&&c[1]&&c[2]));
 await g.getByTestId('p2p-screen-toggle').click();await g.waitForFunction(()=>window.__qaAudio.proximity);
 check('stopping local presentation restores earpiece proximity',(await read()).audio.proximity);
 await h.getByTestId('p2p-screen-toggle').click();await g.getByTestId('p2p-remote-video').waitFor({timeout:20000});await g.waitForFunction(()=>!window.__qaAudio.proximity);
 check('signed remote presentation disables community proximity',!(await read()).audio.proximity);
 await g.evaluate(async()=>{const routes=await import('/src/features/call-chat/androidAudio.ts');routes.configureDirectAndroidAudio(true,false);routes.releaseDirectAndroidAudio();});
 check('direct handoff back to remote presentation remains visual',!(await read()).audio.proximity);
 await h.getByTestId('p2p-screen-toggle').click();await g.waitForFunction(()=>window.__qaAudio.proximity);
 check('remote presentation ends and proximity returns',(await read()).audio.proximity);
 await g.evaluate(()=>{window.__qaAudio.available.push('headset');window.dispatchEvent(new Event('opencord-audio-route'));});
 await selector.selectOption('headset');await status.filter({hasText:'Active: headset'}).waitFor();
 check('headset route never enables proximity',!(await read()).audio.proximity);
 await g.evaluate(()=>{const a=window.__qaAudio;a.available=a.available.filter(x=>x!=='headset');a.selected='auto';a.actual='earpiece';a.error=true;a.proximity=a.audioOnly&&a.connected;window.dispatchEvent(new Event('opencord-audio-route'));});
 await status.filter({hasText:'Selected output unavailable'}).waitFor();
 check('unplugged headset falls back and disappears',await selector.inputValue()==='auto'&&await selector.locator('option[value=headset]').count()===0);
 await g.evaluate(()=>{window.__qaAudio.error=false;window.dispatchEvent(new Event('opencord-audio-route'));});await selector.selectOption('speaker');
 await g.evaluate(async()=>{const routes=await import('/src/features/call-chat/androidAudio.ts');routes.configureDirectAndroidAudio(true,true);window.OpenCordAudio.select('earpiece');window.OpenCordAudio.configure(true,true);});
 await status.filter({hasText:'Community audio paused'}).waitFor();
 check('direct call gets route priority and community mic is paused',await selector.isDisabled()&&(await read()).audio.proximity&&(await read()).mics.every(t=>!t.enabled));
 await g.evaluate(async()=>{const routes=await import('/src/features/call-chat/androidAudio.ts');routes.releaseDirectAndroidAudio();});
 await status.filter({hasText:'Active: speaker'}).waitFor();
 check('direct call end restores community route and mic without proximity',!(await selector.isDisabled())&&(await read()).audio.actual==='speaker'&&!(await read()).audio.proximity&&(await read()).mics.some(t=>t.enabled));
 await g.getByTestId('p2p-mic-toggle').click();
 await g.evaluate(async()=>{const routes=await import('/src/features/call-chat/androidAudio.ts');routes.configureDirectAndroidAudio(true,false);routes.releaseDirectAndroidAudio();});
 check('user mic mute survives direct-call ownership cycle',(await read()).mics.every(t=>!t.enabled));
 await g.getByTestId('p2p-voice-toggle').click();await selector.waitFor({state:'detached'});
 check('disconnect releases native route and microphone',!(await read()).audio.prepared&&(await read()).mics.every(t=>t.state==='ended'));
 await g.getByTestId('p2p-voice-toggle').click();await selector.waitFor();
 await g.evaluate(async()=>{const routes=await import('/src/features/call-chat/androidAudio.ts');routes.configureDirectAndroidAudio(true,true);window.OpenCordAudio.select('earpiece');window.OpenCordAudio.configure(true,true);});
 const releasesBefore=(await read()).audio.calls.filter(c=>c[0]==='release').length;
 await g.getByTestId('p2p-voice-toggle').click();await selector.waitFor({state:'detached'});
 check('leaving community never releases direct-call route',(await read()).audio.calls.filter(c=>c[0]==='release').length===releasesBefore&&(await read()).audio.proximity);
 await g.evaluate(async()=>{const routes=await import('/src/features/call-chat/androidAudio.ts');routes.releaseDirectAndroidAudio();});
 check('final direct release does not resurrect closed community',!(await read()).audio.prepared);
 await g.evaluate(()=>{window.__qaPauseMic=true;});await g.getByTestId('p2p-voice-toggle').click();
 await g.waitForFunction(()=>typeof window.__qaResumeMic==='function');
 await g.evaluate(async()=>{const routes=await import('/src/features/call-chat/androidAudio.ts');routes.configureDirectAndroidAudio(true,false);window.__qaResumeMic();});
 await g.waitForFunction(()=>window.__qaMicTracks.length>=3&&window.__qaMicTracks.every(t=>t.readyState==='ended'));
 check('direct call cancels delayed community mic and blocks new join',await g.getByTestId('p2p-voice-toggle').isDisabled()&&await selector.count()===0);
 await g.evaluate(async()=>{const routes=await import('/src/features/call-chat/androidAudio.ts');routes.releaseDirectAndroidAudio();});
 check('canceled pending permission never resurrects community route',!(await read()).audio.prepared);
 console.log('Community native-output UI checks passed:',passed);
}finally{await browser.close();}