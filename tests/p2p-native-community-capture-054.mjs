// Actual P2P media tracks and RTP with mocked Android MediaProjection JNI
// bridge; no real phone, screen, account, permission, or production service.
import {chromium} from 'playwright-core';import assert from 'node:assert/strict';
const url=process.env.OPENCORD_URL||'http://127.0.0.1:1420/';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true,args:['--disable-features=WebRtcHideLocalIpsWithMdns','--autoplay-policy=no-user-gesture-required','--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']});
const page=await browser.newPage({permissions:['microphone']});let n=0;
function check(name,ok){assert.ok(ok,name);console.log('PASS '+name);n++;}
try{
 await page.route('**/p2p-native-fixture',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html><body></body></html>'}));
 await page.goto(new URL('/p2p-native-fixture',url).href);
 await page.evaluate(async()=>{
  const {P2PMedia}=await import('/src/features/p2p/media.ts');
  const {captureAndroidScreen}=await import('/src/features/call-chat/androidScreen.ts');
  window.qa={P2PMedia,captureAndroidScreen,requests:[],stops:[],captureId:null,state:'idle',mode:'active',frame:0,ends:0};
  const q=window.qa;
  Object.defineProperty(navigator.mediaDevices,'getDisplayMedia',{value:undefined,configurable:true});
  q.wake=()=>window.dispatchEvent(new Event('opencord-screen-frame'));
  q.jpeg=()=>{const c=document.createElement('canvas');c.width=320;c.height=180;const x=c.getContext('2d');x.fillStyle='#22aa55';x.fillRect(0,0,c.width,c.height);x.fillStyle='#ffffff';x.fillRect(q.frame++%300,20,20,20);return c.toDataURL('image/jpeg',.9).split(',')[1];};
  window.OpenCordScreen={
   request(id){q.requests.push(id);if(q.captureId!==null)return false;q.captureId=id;q.state=q.mode;q.wake();return true;},
   status(id){return q.captureId===id?q.state:'idle';},
   takeFrame(id){return q.captureId===id&&q.state==='active'?q.jpeg():'';},
   stop(id){q.stops.push(id);if(q.captureId===id){q.captureId=null;q.state='idle';}}
  };
  q.timer=setInterval(q.wake,50);
  q.member=(pub,sharing=false)=>({pub,inVoice:false,sharing,canSpeak:true,canScreen:true,muted:false});
  q.make=(pub,send=()=>{},onChange=()=>{},onScreenEnded=()=>{})=>{const m=new P2PMedia({identity:{pub,backend:'webcrypto',sign:async()=>'',verify:async()=>true},send,onChange,onError:()=>{},onScreenEnded});m.syncMembers([q.member(pub)]);return m;};
 });
 check('Android getDisplayMedia absent, native bridge fixture available',await page.evaluate(()=>typeof navigator.mediaDevices.getDisplayMedia==='undefined'&&!!window.OpenCordScreen));
 check('native permission denial does not activate or leak screen session',await page.evaluate(async()=>{const q=window.qa;q.mode='denied';const m=q.make('a');try{await m.startScreen();return false;}catch{return !m.isSharing()&&!m.isScreenPending()&&q.captureId===null;}}));
 check('late native permission cancelled by stop/room disposal',await page.evaluate(async()=>{const q=window.qa;q.mode='pending';const m=q.make('a');const start=m.startScreen();await new Promise(r=>setTimeout(r,40));const id=q.captureId;m.dispose();await start;return !!id&&q.stops.includes(id)&&q.captureId===null&&!m.isSharing();}));
 check('direct-call projection owns capture; community request denied without stopping it',await page.evaluate(async()=>{const q=window.qa;q.mode='active';q.call=await q.captureAndroidScreen(new AbortController().signal);const owner=q.captureId;const m=q.make('a');try{await m.startScreen();return false;}catch{return q.captureId===owner&&q.call.stream.getVideoTracks()[0].readyState==='live'&&!m.isSharing();}finally{q.call.stop();}}));
 // Actual P2PMedia RTC peers; native bridge feeds canvas video through media
 // negotiation and local RTP. Only the bridge frames are synthetic.
 await page.evaluate(async()=>{const q=window.qa;q.mode='active';const video=document.createElement('video');video.muted=true;video.autoplay=true;video.playsInline=true;document.body.append(video);q.video=video;
  q.a=q.make('a',message=>queueMicrotask(()=>void q.b.handleSignal(message)),()=>{},()=>q.ends++);
  q.b=q.make('b',message=>queueMicrotask(()=>void q.a.handleSignal(message)),snapshot=>{const stream=snapshot.peers.flatMap(p=>p.streams).find(s=>s.getVideoTracks().some(t=>t.readyState==='live'));if(stream&&video.srcObject!==stream){video.srcObject=stream;video.play().catch(()=>{});}});
  q.a.syncMembers([q.member('a'),q.member('b')]);q.b.syncMembers([q.member('a',true),q.member('b')]);await q.a.startScreen();q.track=q.a.getScreenStream().getVideoTracks()[0];q.owner=q.captureId;
 });
 await page.waitForFunction(()=>window.qa.video.readyState>=2&&window.qa.video.videoWidth===320&&window.qa.video.videoHeight===180,null,{timeout:25000});
 check('native community capture creates live track and actual remote 320x180 decoded frames',true);
 check('community projection blocks a second direct call without replacing capture',await page.evaluate(async()=>{const q=window.qa;try{await q.captureAndroidScreen(new AbortController().signal);return false;}catch{return q.captureId===q.owner&&q.track.readyState==='live';}}));
 check('native OS revocation ends track, stops owned capture and emits single notification',await page.evaluate(async()=>{const q=window.qa;q.state='idle';q.wake();await new Promise(r=>setTimeout(r,180));return !q.a.isSharing()&&q.track.readyState==='ended'&&q.captureId===null&&q.ends===1;}));
 check('explicit community stop releases only its capture ID, no extra revocation event',await page.evaluate(async()=>{const q=window.qa;q.mode='active';await q.a.startScreen();const id=q.captureId,track=q.a.getScreenStream().getVideoTracks()[0];q.a.stopScreen();return q.stops.includes(id)&&q.captureId===null&&track.readyState==='ended'&&q.ends===1;}));
 check('signed role revocation cancels pending native permission without taking capture',await page.evaluate(async()=>{const q=window.qa;q.mode='pending';const start=q.a.startScreen();await new Promise(r=>setTimeout(r,40));const id=q.captureId;q.a.syncMembers([{...q.member('a'),canScreen:false},q.member('b')]);await start;return !!id&&q.stops.includes(id)&&q.captureId===null&&!q.a.isSharing()&&!q.a.isScreenPending();}));
 check('signed role revocation stops active native capture and actual track',await page.evaluate(async()=>{const q=window.qa;q.mode='active';q.a.syncMembers([q.member('a'),q.member('b')]);await q.a.startScreen();const id=q.captureId,track=q.a.getScreenStream().getVideoTracks()[0];q.a.syncMembers([{...q.member('a'),canScreen:false},q.member('b')]);const stopped=q.captureId===null&&q.stops.includes(id)&&track.readyState==='ended'&&!q.a.isSharing();q.a.syncMembers([q.member('a'),q.member('b')]);return stopped;}));
 check('room disposal releases native screen track and capture',await page.evaluate(async()=>{const q=window.qa;q.mode='active';await q.a.startScreen();const id=q.captureId,track=q.a.getScreenStream().getVideoTracks()[0];q.a.dispose();q.b.dispose();return q.captureId===null&&q.stops.includes(id)&&track.readyState==='ended';}));
 check('voice permission resolving after room teardown stops actual microphone track',await page.evaluate(async()=>{const q=window.qa;const devices=navigator.mediaDevices;const original=devices.getUserMedia.bind(devices);const real=await original({audio:true});let resolve;devices.getUserMedia=()=>new Promise(r=>resolve=r);const m=q.make('audio');const start=m.joinVoice();m.dispose();resolve(real);await start;devices.getUserMedia=original;return !m.isInVoice()&&real.getAudioTracks().every(t=>t.readyState==='ended');}));
 check('voice capture starts and stops real microphone tracks without touching global route',await page.evaluate(async()=>{const q=window.qa;const m=q.make('audio');await m.joinVoice();const tracks=m.micStream.getAudioTracks();const live=tracks.every(t=>t.readyState==='live');m.leaveVoice();return live&&!m.isInVoice()&&tracks.every(t=>t.readyState==='ended');}));
 console.log('P2P native capture checks passed:',n);
}finally{await browser.close();}
