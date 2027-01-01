import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const url = (process.env.OPENCORD_URL || 'http://127.0.0.1:1420/') + '?platform=android';
// Chromium's default synthetic camera is capped at 20 FPS on some runners.
// A generated Y4M source exercises an actual 1080p 30 FPS camera track and
// real encoder without relying on or accessing the host's physical camera.
const fakeDir=fs.mkdtempSync(path.join(os.tmpdir(),'opencord-recording-'));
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
          if(args.recorded!==true)throw Error('Missing explicit recorded upload cap path');
          return {message:{id:'m'+next,senderId:'self',content:'media',createdAt},attachment:{id:'a'+next++,messageId:'m'+(next-1),originalFilename:args.filename,mimeType:args.mimeType,sizeBytes:args.expectedSize,createdAt}};
        }
        case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
        case 'plugin:event|unlisten':return null;
        default:return null;
      }
    }
  };
}
function instrumentMedia() {
  const nativeGet = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  const Native = window.MediaRecorder;
  const realNow=performance.now.bind(performance);
  window.recordingClockOffset=0;
  performance.now=()=>realNow()+window.recordingClockOffset;
  window.mediaLog={constraints:[],streams:[],attempts:[],actual:[],chunks:[],recorders:[],mp4:Native.isTypeSupported('video/mp4'),mode:'normal'};
  navigator.mediaDevices.getUserMedia=async constraints=>{
    window.mediaLog.constraints.push(structuredClone(constraints));
    if(window.mediaLog.mode==='delayed')await new Promise(r=>setTimeout(r,700));
    const stream=await nativeGet(constraints);window.mediaLog.streams.push(stream);return stream;
  };
  window.MediaRecorder=class extends Native{
    static isTypeSupported(mime){return window.mediaLog.mode!=='default'&&Native.isTypeSupported(mime);}
    constructor(stream,opts){
      window.mediaLog.attempts.push(structuredClone(opts));
      // Exercise actual constructor fallback when a device advertises support
      // but fails to initialize the platform MP4 encoder.
      if(window.mediaLog.mode==='webm' && opts.mimeType?.startsWith('video/mp4'))throw new DOMException('encoder unavailable','NotSupportedError');
      super(stream,opts);window.mediaLog.recorders.push(this);
      window.mediaLog.actual.push({mimeType:this.mimeType,videoBitsPerSecond:this.videoBitsPerSecond,audioBitsPerSecond:this.audioBitsPerSecond});
      this.addEventListener('dataavailable',e=>{window.mediaLog.chunks.push({size:e.data.size,type:e.data.type});});
    }
  };
}

try {
  const page=await browser.newPage({viewport:{width:393,height:873},isMobile:true,hasTouch:true,permissions:['camera','microphone']});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(mockTauri);await page.addInitScript(instrumentMedia);await page.goto(url);
  await page.locator('.conversation-card').filter({hasText:'Sam'}).tap();
  async function open(kind) {
    await page.locator('.composer-media-toggle').tap();
    await page.getByRole('button',{name:kind,exact:true}).tap();
    const modal=page.getByRole('dialog',{name:kind});
    const body=modal.locator('.media-message-recorder');
    await body.waitFor();
    check(kind+' ready hint has no decorative microphone/camera icon',await body.locator('.media-recorder-voice,.media-recorder-camera>svg').count()===0);
    check(kind+' idle preview is not an empty camera box',await body.locator('.media-recorder-camera:visible').count()===0);
    check(kind+' hint typography stays centered',await body.locator('.media-recorder-limit').evaluate(el=>getComputedStyle(el).textAlign==='center'&&el.querySelector('svg')===null));
    await modal.getByRole('button',{name:'Start recording'}).tap();
    await modal.getByRole('button',{name:'Stop recording'}).waitFor();
    check(kind+' recording hint has no decorative microphone/camera icon',await body.locator('.media-recorder-voice,.media-recorder-camera>svg').count()===0);
    if(kind==='Video message')check('live video preview remains visible without decorative icon',await body.locator('.media-recorder-camera[data-live="true"] video').isVisible());
    return modal;
  }
  async function stopAndSend(modal) {
    await modal.getByRole('button',{name:'Stop recording'}).tap();
    await modal.getByRole('button',{name:'Send',exact:true}).waitFor();
    check('capture tracks released on review',await page.evaluate(()=>window.mediaLog.streams.at(-1).getTracks().every(t=>t.readyState==='ended')));
    await modal.getByRole('button',{name:'Send',exact:true}).tap();
    await modal.waitFor({state:'detached'});
    return page.evaluate(()=>window.calls.filter(x=>x.cmd==='android_attachment_upload_begin').at(-1).args);
  }
  const video=await open('Video message');
  await video.locator('video').evaluate(v=>new Promise(resolve=>{if(v.videoWidth)resolve();else v.addEventListener('loadedmetadata',resolve,{once:true});}));
  const facts=await page.evaluate(()=>{
    const c=window.mediaLog.constraints.at(-1),s=window.mediaLog.streams.at(-1).getVideoTracks()[0].getSettings(),r=window.mediaLog.actual.at(-1);
    return {c,s,r};
  });
  check('1080p / 30fps requested without strict minimums',facts.c.video.width.ideal===1920&&facts.c.video.height.ideal===1080&&facts.c.video.frameRate.ideal===30&&!facts.c.video.width.min);
  console.log('Negotiated media facts',JSON.stringify({width:facts.s.width,height:facts.s.height,frameRate:facts.s.frameRate,videoBitsPerSecond:facts.r.videoBitsPerSecond,audioBitsPerSecond:facts.r.audioBitsPerSecond}));
  check('actual negotiated fake camera is 1920x1080 at 30fps',facts.s.width===1920&&facts.s.height===1080&&facts.s.frameRate>=29);
  check('video bitrate target at least 3.6Mbps and audio target 96kbps',facts.r.videoBitsPerSecond>=3600000&&facts.r.audioBitsPerSecond===96000);
  await page.waitForTimeout(3400);
  await video.getByRole('button',{name:'Stop recording'}).tap();
  await video.getByRole('button',{name:'Send',exact:true}).waitFor();
  const player=video.locator('.oc-media-player');
  await player.waitFor();
  const el=player.locator('video');
  check('native WebView video controls absent',await el.getAttribute('controls')===null);
  const bytes=await el.evaluate(async v=>Array.from(new Uint8Array(await (await fetch(v.src)).arrayBuffer())));
  if(process.env.OPENCORD_MEDIA_OUTPUT_DIR){
    fs.mkdirSync(process.env.OPENCORD_MEDIA_OUTPUT_DIR,{recursive:true});
    const ext=facts.r.mimeType.startsWith('video/mp4')?'mp4':'webm';
    fs.writeFileSync(path.join(process.env.OPENCORD_MEDIA_OUTPUT_DIR,'synthetic-1080p30.'+ext),Buffer.from(bytes));
  }
  await el.evaluate(v=>{v.muted=true;v.playbackRate=0.25;});
  await player.getByRole('button',{name:'Play',exact:true}).tap();
  await page.waitForFunction(()=>document.querySelector('.oc-media-player video')?.currentTime>0.4);
  await player.getByRole('button',{name:'Pause',exact:true}).tap();
  const recorded=await el.evaluate(v=>{
    const quality=v.getVideoPlaybackQuality();
    return{width:v.videoWidth,height:v.videoHeight,frames:quality.totalVideoFrames,dropped:quality.droppedVideoFrames,time:v.currentTime,duration:v.duration};
  });
  console.log('Recorded playback facts',JSON.stringify(recorded),'file bytes',bytes.length);
  check('recorded 1080p preview plays actual decoded video frames',recorded.width===1920&&recorded.height===1080&&recorded.frames-recorded.dropped>=3);
  const slider=player.getByRole('slider',{name:'Playback position'});
  check('seek control removes native WebView range appearance',await slider.evaluate(e=>getComputedStyle(e).appearance==='none'));
  await slider.fill('0.7');await page.waitForFunction(()=>Math.abs(document.querySelector('.oc-media-player video').currentTime-0.7)<0.2);
  await slider.focus();await slider.press('ArrowRight');
  check('custom seek and keyboard operation changes actual media currentTime',await el.evaluate(v=>v.currentTime>0.7));
  await page.evaluate(()=>{Element.prototype.requestFullscreen=()=>Promise.reject(new Error('WebView fullscreen unavailable'));});
  await player.getByRole('button',{name:'Fullscreen'}).tap();
  const expanded=page.locator('.oc-media-player__fullscreen-backdrop');
  await expanded.waitFor();
  check('fullscreen API fallback opens themed portal',await expanded.locator('video').getAttribute('controls')===null);
  await expanded.getByRole('button',{name:'Exit fullscreen'}).tap();await expanded.waitFor({state:'detached'});
  await player.waitFor();
  check('return from fullscreen restores themed preview position',await player.locator('video').evaluate(async v=>{if(!v.readyState)await new Promise(r=>v.addEventListener('loadedmetadata',r,{once:true}));return v.currentTime>=0.5;}));
  const original=await player.locator('video').evaluate(v=>{const src=v.src;v.src='data:video/mp4;base64,AAAA';return src;});
  await player.getByRole('alert').waitFor();
  check('invalid media shows themed accessible error',await player.getByRole('alert').innerText().then(x=>x.includes('Unable to play')));
  await player.getByRole('button',{name:'Retry'}).tap();
  await player.getByRole('alert').waitFor();
  await player.locator('video').evaluate((v,src)=>v.src=src,original);
  await player.getByRole('alert').waitFor({state:'detached'});
  check('capture tracks released at stop',await page.evaluate(()=>window.mediaLog.streams.at(-1).getTracks().every(t=>t.readyState==='ended')));
  await video.getByRole('button',{name:'Send',exact:true}).tap();await video.waitFor({state:'detached'});
  const uploaded=await page.evaluate(()=>window.calls.filter(x=>x.cmd==='android_attachment_upload_begin').at(-1).args);
  check('ordinary recorded upload staging is bound to the exact account and conversation',uploaded.accountId==='self'&&uploaded.conversationId==='c-sam');
  check('real recording uploaded with matching extension/MIME and bounded size',((uploaded.mimeType==='video/mp4'&&uploaded.filename.endsWith('.mp4'))||(uploaded.mimeType==='video/webm'&&uploaded.filename.endsWith('.webm')))&&uploaded.size>0&&uploaded.size<=50*1024*1024);
  const voice=await open('Voice message');await page.waitForTimeout(650);
  const voiceUpload=await stopAndSend(voice);
  check('voice uses audio-only capture and matching encoder MIME',await page.evaluate(()=>window.mediaLog.constraints.at(-1).video===false) && voiceUpload.mimeType==='audio/webm'&&voiceUpload.filename.endsWith('.webm'));
  if(await page.evaluate(()=>window.mediaLog.mp4)){
    await page.evaluate(()=>window.mediaLog.mode='webm');
    const fallback=await open('Video message');await page.waitForTimeout(1000);
    const fallbackUpload=await stopAndSend(fallback);
    check('advertised but failing platform MP4 encoder falls back to actual WebM and correct extension',fallbackUpload.mimeType==='video/webm'&&fallbackUpload.filename.endsWith('.webm')&&await page.evaluate(()=>window.mediaLog.attempts.some(x=>x.mimeType.startsWith('video/mp4'))));
  } else console.log('SKIP forced MP4 encoder failure: this Chromium does not advertise an MP4 encoder');
  await page.evaluate(()=>window.mediaLog.mode='default');
  const defaultCodec=await open('Voice message');await page.waitForTimeout(700);
  const defaultUpload=await stopAndSend(defaultCodec);
  check('unreliable codec advertising uses default platform encoder and truthful audio metadata',await page.evaluate(()=>window.mediaLog.attempts.at(-1).mimeType===undefined) && ((defaultUpload.mimeType==='audio/webm'&&defaultUpload.filename.endsWith('.webm'))||(defaultUpload.mimeType==='audio/mp4'&&defaultUpload.filename.endsWith('.m4a'))));
  await page.evaluate(()=>window.mediaLog.mode='normal');
  const oversize=await open('Video message');
  const previousUploadCount=await page.evaluate(()=>window.calls.filter(x=>x.cmd==='android_attachment_upload_begin').length);
  await page.evaluate(()=>window.mediaLog.recorders.at(-1).dispatchEvent(new BlobEvent('dataavailable',{data:new Blob([new Uint8Array(50*1024*1024+1)],{type:'video/webm'})})));
  await oversize.getByRole('alert').filter({hasText:'Recording exceeds the size limit.'}).waitFor();
  check('oversize chunk aborts safely, releases capture and cannot upload',await page.evaluate(count=>window.mediaLog.streams.at(-1).getTracks().every(t=>t.readyState==='ended')&&window.calls.filter(x=>x.cmd==='android_attachment_upload_begin').length===count,previousUploadCount));
  await oversize.getByRole('button',{name:'Close',exact:true}).tap();await oversize.waitFor({state:'detached'});
  // Fast deadline simulation: the actual MediaRecorder, capture stream and
  // component interval remain live, only monotonic elapsed time is advanced.
  for(const [kind,seconds,maxMiB] of [['Voice message',600,8],['Video message',90,50]]){
    const modal=await open(kind);
    check(kind+' localized duration and byte budget',await modal.locator('.media-recorder-limit').innerText()===`Up to ${seconds}s, maximum ${maxMiB} MiB.`);
    await page.waitForTimeout(650);
    await page.evaluate(sec=>window.recordingClockOffset=(sec-3)*1000,seconds);
    await page.waitForTimeout(350);
    check(kind+' not prematurely stopped before deadline',await modal.getByRole('button',{name:'Stop recording'}).isVisible());
    await page.evaluate(sec=>window.recordingClockOffset=sec*1000,seconds);
    await modal.getByRole('button',{name:'Send',exact:true}).waitFor();
    check(kind+' auto-stops at deadline, releases tracks and retains review',await page.evaluate(()=>window.mediaLog.streams.at(-1).getTracks().every(t=>t.readyState==='ended')));
    check(kind+' time display is capped at configured duration',(await modal.locator('.media-recorder-duration').innerText()).includes(`${seconds} / ${seconds}s`));
    await modal.getByRole('button',{name:'Close',exact:true}).tap();await modal.waitFor({state:'detached'});
    await page.evaluate(()=>window.recordingClockOffset=0);
    // Variable rate encoder can exhaust byte budget early. Use actual recorder's
    // current event stream with controlled-size synthetic test chunks; do not
    // upload fake media. Existing real encodes above validate media output.
    const early=await open(kind);
    await page.evaluate(mib=>{
      const r=window.mediaLog.recorders.at(-1);
      r.dispatchEvent(new BlobEvent('dataavailable',{data:new Blob([new Uint8Array((mib-1)*1024*1024)],{type:r.mimeType})}));
    },maxMiB);
    await early.getByRole('button',{name:'Send',exact:true}).waitFor();
    check(kind+' early size-stop retains review and releases tracks',await early.getByRole('status').filter({hasText:'Recording stopped early'}).isVisible() && await page.evaluate(()=>window.mediaLog.streams.at(-1).getTracks().every(t=>t.readyState==='ended')));
    await early.getByRole('button',{name:'Close',exact:true}).tap();await early.waitFor({state:'detached'});
    const tooBig=await open(kind);
    const uploads=await page.evaluate(()=>window.calls.filter(x=>x.cmd==='android_attachment_upload_begin').length);
    await page.evaluate(mib=>{
      const r=window.mediaLog.recorders.at(-1);
      // A final encoder event can still cross the hard cap after soft stop.
      r.dispatchEvent(new BlobEvent('dataavailable',{data:new Blob([new Uint8Array((mib-1)*1024*1024)],{type:r.mimeType})}));
      r.dispatchEvent(new BlobEvent('dataavailable',{data:new Blob([new Uint8Array(1024*1024+1)],{type:r.mimeType})}));
    },maxMiB);
    await tooBig.getByRole('alert').filter({hasText:'Recording exceeds the size limit.'}).waitFor();
    check(kind+' oversized terminal chunk is rejected, cannot send or leak tracks',await tooBig.getByRole('button',{name:'Send',exact:true}).count()===0&&await page.evaluate(count=>window.mediaLog.streams.at(-1).getTracks().every(t=>t.readyState==='ended')&&window.calls.filter(x=>x.cmd==='android_attachment_upload_begin').length===count,uploads));
    await tooBig.getByRole('button',{name:'Close',exact:true}).tap();await tooBig.waitFor({state:'detached'});
  }
  await page.evaluate(()=>window.mediaLog.mode='delayed');
  await page.locator('.composer-media-toggle').tap();
  await page.getByRole('button',{name:'Video message',exact:true}).tap();
  const closing=page.getByRole('dialog',{name:'Video message'});
  await closing.getByRole('button',{name:'Start recording'}).tap();await page.waitForTimeout(100);
  await closing.getByRole('button',{name:'Close',exact:true}).tap();await closing.waitFor({state:'detached'});
  await page.waitForFunction(()=>window.mediaLog.streams.at(-1)?.getTracks().every(track=>track.readyState==='ended')&&window.mediaLog.constraints.length===window.mediaLog.streams.length);
  check('closing during pending permission releases the newly granted camera and microphone',true);
  check('no page errors',errors.length===0);
  console.log('OpenCord Android media recording checks passed: '+passed);
} finally { await browser.close(); fs.unlinkSync(cameraFile); fs.rmdirSync(fakeDir); }