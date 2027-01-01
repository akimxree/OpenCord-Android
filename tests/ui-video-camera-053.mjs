import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const url = (process.env.OPENCORD_URL || 'http://127.0.0.1:1420/') + '?platform=android';
// Chromium's default synthetic camera is capped at 20 FPS on some runners.
// A generated Y4M source exercises an actual 1080p 30 FPS camera track and
// real encoder without relying on or accessing the host's physical camera.
const fakeDir=fs.mkdtempSync(path.join(os.tmpdir(),'opencord-camera-switch-'));
const cameraFile=path.join(fakeDir,'camera-1080p30.y4m');
const fd=fs.openSync(cameraFile,'w');
try {
  fs.writeSync(fd,'YUV4MPEG2 W1920 H1080 F30:1 Ip A1:1 C420jpeg\n');
  const frame=Buffer.alloc(1920*1080*3/2,128), luminance=frame.subarray(0,1920*1080);
  for(let i=0;i<15;i++){
    for(let y=0;y<1080;y++)for(let x=0;x<1920;x++){luminance[y*1920+x]=36+(((x+i*13)^(y*5))%180);}
    for(let y=230;y<650;y++)luminance.fill(210,y*1920+i*37,y*1920+i*37+230);
    fs.writeSync(fd,'FRAME\n');fs.writeSync(fd,frame);
  }
} finally {fs.closeSync(fd);}
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream','--use-file-for-fake-video-capture='+cameraFile] });
let passed = 0;
const check = (name, value) => { assert.ok(value, name); console.log('PASS '+ name); passed++; };
function mockTauri() {
  localStorage.setItem('opencord.locale','en');
  const self = {id:'self',username:'alex',displayName:'Alex',status:'online'};
  const peer = {id:'peer',username:'sam',displayName:'Sam',status:'online'};
  const createdAt='2026-01-03T11:00:00Z';
  const conversation = {conversationId:'c-sam',peer,messages:[]};
  const prefs = {pinned:false,clearedAt:null,pinnedMessageIds:[],hiddenAt:null};
  const callbacks=new Map(),events=new Map();let next=1;
  window.calls=[];
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(name,id){events.set(name,(events.get(name)||[]).filter(value=>value!==id));}};
  window.__TAURI_INTERNALS__={
    metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
    transformCallback(callback){const id=next++;callbacks.set(id,callback);return id;},
    unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},
    invoke:async(cmd,args={})=>{
      if(cmd!=='android_attachment_upload_chunk')window.calls.push({cmd,args});
      switch(cmd){
        case 'auth_restore':return self;
        case 'conversations_list':return [{conversationId:'c-sam',peer,lastMessage:null,updatedAt:createdAt,...prefs}];
        case 'messages_direct':return conversation;
        case 'conversation_preferences_get':return prefs;
        case 'messages_history':case 'presence_list':case 'local_outbox_load':return [];
        case 'check_updates':return {available:false};
        case 'android_attachment_upload_begin': return 'media-upload';
        case 'android_attachment_upload_finish':{
          return {message:{id:'m'+next,senderId:'self',content:'media',createdAt},attachment:{id:'a'+next++,messageId:'m'+(next-1),originalFilename:args.filename,mimeType:args.mimeType,sizeBytes:args.expectedSize,createdAt}};
        }
        case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
        case 'plugin:event|unlisten':return null;
        default:return null;
      }
    }
  };
}
function instrumentCamera() {
  const nativeGet=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  const NativeRecorder=window.MediaRecorder;
  const supportedConstraints=navigator.mediaDevices.getSupportedConstraints.bind(navigator.mediaDevices);
  const audit=window.cameraAudit={requests:[],streams:[],recorders:[],failNext:null,wrongFacingNext:null,unsupportedFacing:false,delayNext:null,releasePending:null};
  navigator.mediaDevices.getSupportedConstraints=()=>({...supportedConstraints(),...(audit.unsupportedFacing?{facingMode:false}:{})});
  navigator.mediaDevices.getUserMedia=async constraints=>{
    const cloned=structuredClone(constraints),video=constraints.video;
    const facing=typeof video==='object'?(typeof video.facingMode==='string'?video.facingMode:video.facingMode?.exact??video.facingMode?.ideal??null):null;
    const request={constraints:cloned,facing,liveVideoAtStart:audit.streams.flatMap(s=>s.getVideoTracks()).filter(t=>t.readyState==='live').length,state:'requested'};
    audit.requests.push(request);
    if(audit.failNext&&facing===audit.failNext){
      audit.failNext=null;request.state='failed';throw new DOMException('Simulated camera unavailable','NotFoundError');
    }
    const matchDelay=audit.delayNext&&(audit.delayNext===facing||(audit.delayNext==='audio'&&Boolean(constraints.audio)&&!constraints.video));
    if(matchDelay){
      audit.delayNext=null;request.state='pending';await new Promise(resolve=>{audit.releasePending=resolve;});audit.releasePending=null;
    }
    // Chromium supplies one fake device. Remove the physical-facing constraint
    // only at the fake-device boundary; the original requested constraints
    // above are still asserted. Orientation in getSettings is simulated.
    const nativeConstraints=structuredClone(constraints);
    if(typeof nativeConstraints.video==='object')delete nativeConstraints.video.facingMode;
    try{
      const stream=await nativeGet(nativeConstraints);
      const wrong=audit.wrongFacingNext===facing&&Boolean(facing);
      if(wrong)audit.wrongFacingNext=null;
      const reportedFacing=wrong?(facing==='user'?'environment':'user'):(facing??'user');
      request.reportedFacing=reportedFacing;
      for(const track of stream.getVideoTracks()){
        const nativeSettings=track.getSettings.bind(track);
        let zoom=1;const capabilities=track.getCapabilities.bind(track), apply=track.applyConstraints.bind(track);
        track.getCapabilities=()=>({...capabilities(),zoom:reportedFacing==='environment'?{min:1,max:4,step:.5}:undefined});
        track.getSettings=()=>({...nativeSettings(),facingMode:reportedFacing,...(reportedFacing==='environment'?{zoom}:{})});
        track.applyConstraints=async constraints=>{if(constraints.zoom){audit.zoomRequests??=[];audit.zoomRequests.push({value:constraints.zoom.exact,track,settings:track.getSettings(),constraints});zoom=constraints.zoom.exact;let actual={...constraints};delete actual.zoom;await apply(actual);return;}return apply(constraints);};
      }
      request.streamIndex=audit.streams.length;
      audit.streams.push(stream);request.state='granted';return stream;
    }catch(error){request.state='failed';throw error;}
  };
  window.MediaRecorder=class extends NativeRecorder {
    constructor(stream,options){
      super(stream,options);
      audit.recorders.push({native:this,stream,videoTrack:stream.getVideoTracks()[0]||null,audioTracks:stream.getAudioTracks(),options:structuredClone(options??{})});
    }
  };
}
const labels={user:'Switch to rear camera',environment:'Switch to front camera'};
const allReleased=()=>window.cameraAudit.streams.every(s=>s.getTracks().every(t=>t.readyState==='ended'));
try{
  const page=await browser.newPage({viewport:{width:393,height:873},isMobile:true,hasTouch:true,permissions:['camera','microphone']});
  const errors=[];page.on('pageerror',err=>errors.push(err.message));
  await page.addInitScript(mockTauri);await page.addInitScript(instrumentCamera);
  await page.goto(url);await page.locator('.conversation-card').filter({hasText:'Sam'}).tap();
  async function open(){
    await page.locator('.composer-media-toggle').tap();
    await page.getByRole('button',{name:'Video message',exact:true}).tap();
    const modal=page.getByRole('dialog',{name:'Video message'});
    await modal.getByRole('button',{name:labels.user,exact:true}).waitFor();
    await modal.locator('.media-recorder-camera[data-facing="user"][data-live="false"]').waitFor({state:'attached'});
    assert.ok(!await modal.locator('.media-recorder-camera[data-live="false"]').isVisible(),'Idle video placeholder stays hidden until camera is actually live');
    return modal;
  }
  async function liveFacing(modal,facing){
    await modal.locator('.media-recorder-camera[data-facing="'+facing+'"] video').waitFor();
    await page.waitForFunction(facing=>{
      const el=document.querySelector('.media-recorder-camera[data-facing="'+facing+'"] video');
      const track=el?.srcObject?.getVideoTracks?.()[0];return track?.readyState==='live'&&track.getSettings().facingMode===facing&&el.videoWidth>0;
    },facing);
    return modal.locator('.media-recorder-camera[data-facing="'+facing+'"] video');
  }
  async function toggle(modal,from,to){
    const button=modal.getByRole('button',{name:labels[from],exact:true});
    const rect=await button.boundingBox();
    assert.ok(rect&&rect.width>=40&&rect.height>=40, 'Camera switch has usable touch target');
    assert.ok(await button.evaluate(el=>{const r=el.getBoundingClientRect();const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return Boolean(hit&&el.contains(hit));}), 'Camera switch center is not covered');
    await button.tap();await liveFacing(modal,to);
    await modal.getByRole('button',{name:labels[to],exact:true}).waitFor();
    await page.waitForFunction(()=>document.querySelector('.media-message-recorder')?.dataset.state==='ready');
    check('switch '+from+' → '+to+' uses exact facing video-only request; no two live cameras',await page.evaluate(to=>{
      const r=window.cameraAudit.requests.at(-1),v=r.constraints.video;
      return r.facing===to&&v.facingMode?.exact===to&&!r.constraints.audio&&r.liveVideoAtStart===0&&r.state==='granted';
    },to));
  }
  async function mirrored(video){return video.evaluate(el=>{const t=getComputedStyle(el).transform;return t!=='none'&&new DOMMatrixReadOnly(t).a<0;});}
  async function recordAndSend(modal,facing){
    const selected=await liveFacing(modal,facing);
    check(facing+' selected ready preview mirror is correct',(await mirrored(selected))===(facing==='user'));
    // Keep an object-reference snapshot, not merely a facing hint: recorder
    // must use the exact video track the user has just previewed.
    await selected.evaluate(el=>{window.selectedPreviewTrack=el.srcObject.getVideoTracks()[0];window.recordRequestOffset=window.cameraAudit.requests.length;});
    await modal.getByRole('button',{name:'Start recording'}).tap();
    const stop=modal.getByRole('button',{name:'Stop recording'});await stop.waitFor();
    check(facing+' starts with one microphone-only acquisition and same preview camera',await page.evaluate(facing=>{
      const r=window.cameraAudit.requests.slice(window.recordRequestOffset),rec=window.cameraAudit.recorders.at(-1);
      return r.length===1&&Boolean(r[0].constraints.audio)&&!r[0].constraints.video&&rec.videoTrack===window.selectedPreviewTrack&&rec.videoTrack.getSettings().facingMode===facing&&rec.audioTracks.length===1;
    },facing));
    const switcher=modal.getByRole('button',{name:labels[facing],exact:true});
    check(facing+' switch unavailable while recording',!await switcher.isVisible()||await switcher.isDisabled());
    await page.waitForTimeout(3000);await stop.tap();await modal.getByRole('button',{name:'Send',exact:true}).waitFor();
    const review=modal.locator('.oc-media-player video');await review.waitFor();
    check(facing+' review is unmirrored and native controls hidden',!await mirrored(review)&&await review.getAttribute('controls')===null);
    await review.evaluate(async v=>{if(!v.readyState)await new Promise((resolve,reject)=>{v.addEventListener('loadedmetadata',resolve,{once:true});v.addEventListener('error',()=>reject(new Error('Recorded preview metadata failed')),{once:true});});v.muted=true;v.playbackRate=.5;});
    await modal.locator('.oc-media-player').getByRole('button',{name:'Play',exact:true}).tap();
    await page.waitForFunction(()=>{const v=document.querySelector('.oc-media-player video');return v?.currentTime>.18&&v.videoWidth>0&&v.getVideoPlaybackQuality().totalVideoFrames>0;});
    const encoded=await review.evaluate(async v=>({width:v.videoWidth,height:v.videoHeight,frames:v.getVideoPlaybackQuality().totalVideoFrames,bytes:(await(await fetch(v.src)).arrayBuffer()).byteLength}));
    check(facing+' actual recording decodes video and has a nonempty encoded payload',encoded.width===1920&&encoded.height===1080&&encoded.frames>0&&encoded.bytes>0);
    check(facing+' review releases all camera/mic tracks',await page.evaluate(allReleased));
    await modal.getByRole('button',{name:'Send',exact:true}).tap();await modal.waitFor({state:'detached'});
    const upload=await page.evaluate(()=>window.calls.filter(x=>x.cmd==='android_attachment_upload_finish').at(-1).args);
    check(facing+' sends exact conversation with matching real container and bytes',upload.conversationId==='c-sam'&&upload.expectedSize===encoded.bytes&&((upload.mimeType==='video/mp4'&&upload.filename.endsWith('.mp4'))||(upload.mimeType==='video/webm'&&upload.filename.endsWith('.webm'))));
  }
  check('Chromium reports native facingMode constraint support',await page.evaluate(()=>navigator.mediaDevices.getSupportedConstraints().facingMode===true));
  let modal=await open();
  await page.evaluate(()=>{window.cameraAudit.delayNext='environment';});
  await modal.getByRole('button',{name:labels.user,exact:true}).tap();
  await page.waitForFunction(()=>window.cameraAudit.releasePending!==null);
  check('rapid switch and record controls cannot overlap pending acquisition',await modal.getByRole('button',{name:labels.user,exact:true}).isDisabled()&&await modal.getByRole('button',{name:'Start recording'}).count()===0);
  await page.evaluate(()=>{const b=document.querySelector('.media-recorder-switch-camera');for(let i=0;i<5;i++)b?.click();window.cameraAudit.releasePending();});
  await liveFacing(modal,'environment');await page.waitForFunction(()=>document.querySelector('.media-message-recorder')?.dataset.state==='ready');
  check('only one camera request survives rapid attempts',await page.evaluate(()=>window.cameraAudit.requests.length===1));
  const zoom=modal.getByRole('slider',{name:'Zoom'});
  await zoom.waitFor();await zoom.fill('4');await page.waitForFunction(()=>window.cameraAudit.zoomRequests?.at(-1)?.value===4&&!document.querySelector('.camera-zoom-control input').disabled);
  check('supported rear camera zoom applies exact bounded hardware constraint preserving resolution',await page.evaluate(()=>{const r=window.cameraAudit.zoomRequests.at(-1),v=document.querySelector('.media-recorder-camera video');return r.value===4&&r.track===v.srcObject.getVideoTracks()[0]&&r.settings.width===1920&&r.settings.height===1080&&r.track.getSettings().width===1920&&r.track.getSettings().height===1080&&r.track.getSettings().frameRate>=29;}));
  check('rear preview is not mirrored',!await mirrored(await liveFacing(modal,'environment')));
  await toggle(modal,'environment','user');
  check('unsupported front camera does not display fake zoom',await zoom.count()===0);
  check('front preview is mirrored',await mirrored(await liveFacing(modal,'user')));
  check('opening and switching camera never acquired microphone',await page.evaluate(()=>window.cameraAudit.requests.every(r=>!r.constraints.audio)));
  await page.evaluate(()=>{window.cameraAudit.failNext='environment';window.rollbackOffset=window.cameraAudit.requests.length;});
  await modal.getByRole('button',{name:labels.user,exact:true}).tap();
  await page.waitForFunction(()=>window.cameraAudit.requests.slice(window.rollbackOffset).some(r=>r.facing==='user'&&r.state==='granted'));
  await liveFacing(modal,'user');
  await modal.getByRole('alert').waitFor();
  check('failed rear selection restores previous front camera and exact constraint, with no overlapping tracks',await page.evaluate(()=>{
    const r=window.cameraAudit.requests.slice(window.rollbackOffset);
    return r.length===2&&r[0].facing==='environment'&&r[0].state==='failed'&&r[1].facing==='user'&&r[1].constraints.video.facingMode.exact==='user'&&r[1].liveVideoAtStart===0&&!r[1].constraints.audio;
  }));
  // Some providers resolve getUserMedia but ignore the exact request. Reject
  // the acquired wrong lens, release it, then restore the previous exact lens.
  await page.evaluate(()=>{window.cameraAudit.wrongFacingNext='environment';window.wrongFacingOffset=window.cameraAudit.requests.length;});
  await modal.getByRole('button',{name:labels.user,exact:true}).tap();
  await page.waitForFunction(()=>window.cameraAudit.requests.slice(window.wrongFacingOffset).length===2&&window.cameraAudit.requests.at(-1).state==='granted');
  await liveFacing(modal,'user');
  await modal.getByRole('alert').waitFor();
  check('provider resolves wrong-facing rear request: mismatched stream stopped, exact front restored without microphone',await page.evaluate(()=>{
    const r=window.cameraAudit.requests.slice(window.wrongFacingOffset),wrong=r[0],rollback=r[1],a=window.cameraAudit;
    return wrong.facing==='environment'&&wrong.state==='granted'&&wrong.reportedFacing==='user'&&wrong.constraints.video.facingMode.exact==='environment'
      &&a.streams[wrong.streamIndex].getTracks().every(t=>t.readyState==='ended')
      &&rollback.facing==='user'&&rollback.constraints.video.facingMode.exact==='user'&&rollback.liveVideoAtStart===0
      &&a.streams[rollback.streamIndex].getVideoTracks().some(t=>t.readyState==='live')&&r.every(x=>!x.constraints.audio);
  }));
  await page.evaluate(()=>{window.cameraAudit.unsupportedFacing=true;window.unsupportedLiveOffset=window.cameraAudit.requests.length;window.previousLiveCamera=document.querySelector('.media-recorder-camera video').srcObject.getVideoTracks()[0];});
  await modal.getByRole('button',{name:labels.user,exact:true}).tap();
  check('unsupported switch preserves already working preview without acquiring another camera',await page.evaluate(()=>window.cameraAudit.requests.length===window.unsupportedLiveOffset&&window.previousLiveCamera.readyState==='live'&&document.querySelector('.media-recorder-camera video').srcObject.getVideoTracks()[0]===window.previousLiveCamera));
  await page.evaluate(()=>window.cameraAudit.unsupportedFacing=false);
  await recordAndSend(modal,'user');

  modal=await open();await toggle(modal,'user','environment');check('new rear camera resets to reported zoom',await modal.getByRole('slider',{name:'Zoom'}).inputValue()==='1');await recordAndSend(modal,'environment');

  modal=await open();await toggle(modal,'user','environment');
  await modal.getByRole('button',{name:'Close',exact:true}).tap();await modal.waitFor({state:'detached'});
  check('closing an active ready-state camera releases preview',await page.evaluate(allReleased));

  modal=await open();await page.evaluate(()=>{window.cameraAudit.delayNext='environment';});
  await modal.getByRole('button',{name:labels.user,exact:true}).tap();
  await page.waitForFunction(()=>window.cameraAudit.releasePending!==null);
  await modal.getByRole('button',{name:'Close',exact:true}).tap();await modal.waitFor({state:'detached'});
  await page.evaluate(()=>window.cameraAudit.releasePending());
  await page.waitForFunction(()=>window.cameraAudit.requests.at(-1).state==='granted'&&window.cameraAudit.streams.every(s=>s.getTracks().every(t=>t.readyState==='ended')));
  check('closing during pending camera switch stops late permission stream',true);

  modal=await open();await toggle(modal,'user','environment');
  await page.evaluate(()=>{window.cameraAudit.delayNext='audio';});
  await modal.getByRole('button',{name:'Start recording'}).tap();
  await page.waitForFunction(()=>window.cameraAudit.releasePending!==null);
  await modal.getByRole('button',{name:'Close',exact:true}).tap();await modal.waitFor({state:'detached'});
  await page.evaluate(()=>window.cameraAudit.releasePending());
  await page.waitForFunction(()=>window.cameraAudit.requests.at(-1).state==='granted'&&window.cameraAudit.streams.every(s=>s.getTracks().every(t=>t.readyState==='ended')));
  check('closing during pending microphone permission releases existing camera and late microphone',true);
  modal=await open();
  await page.evaluate(()=>{window.cameraAudit.unsupportedFacing=true;window.unsupportedOffset=window.cameraAudit.requests.length;});
  await modal.getByRole('button',{name:labels.user,exact:true}).tap();
  await modal.getByRole('alert').waitFor();
  check('unsupported facing constraints fail closed without acquiring or mislabeling a camera',await page.evaluate(()=>window.cameraAudit.requests.length===window.unsupportedOffset)&&await modal.locator('.media-recorder-camera[data-facing="user"][data-live="false"]').count()===1&&!await modal.locator('.media-recorder-camera[data-live="false"]').isVisible()&&await modal.getByRole('button',{name:labels.user,exact:true}).isVisible());
  await page.evaluate(()=>{window.cameraAudit.unsupportedFacing=false;});
  await modal.getByRole('button',{name:'Close',exact:true}).tap();await modal.waitFor({state:'detached'});
  check('no page errors',errors.length===0);
  console.log('Android video message camera switching checks passed: '+passed);
}finally{await browser.close();fs.unlinkSync(cameraFile);fs.rmdirSync(fakeDir);}