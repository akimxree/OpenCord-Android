// Native screen bridge regression: real Chromium canvas tracks and RTP decoding,
// but a deterministic mocked MediaProjection service (no device privileges).
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';

const BASE = process.env.OPENCORD_URL || 'http://127.0.0.1:1420/';
const executablePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser = await chromium.launch({executablePath, headless: true, args:['--autoplay-policy=no-user-gesture-required','--disable-features=WebRtcHideLocalIpsWithMdns']});
let passed=0;
const check=(name,value)=>{assert.ok(value,name);passed++;console.log('PASS '+name);};
const page=await browser.newPage();
try {
  await page.route('**/native-screen-test',route=>route.fulfill({contentType:'text/html',body:'<html><body></body></html>'}));
  await page.goto(new URL('native-screen-test',BASE).href);
  await page.evaluate(async()=>{
    window.captureAndroidScreen=(await import('/src/features/call-chat/androidScreen.ts')).captureAndroidScreen;
    window.__nativeSetInterval=window.setInterval.bind(window);window.setInterval=(cb,ms,...args)=>ms<=1000?window.__nativeSetInterval(()=>{},ms,...args):window.__nativeSetInterval(cb,ms,...args);
    window.__captures=new Map();window.__requests=[];window.__stops=[];window.__mode='active';window.__mockId='';
    window.__wake=()=>window.dispatchEvent(new Event('opencord-screen-frame'));
    window.__jpeg=(width,height,color)=>{
      const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
      const ctx=canvas.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,width,height);
      ctx.fillStyle='#fff';ctx.fillRect(0,0,10,10);
      window.__frameTick=(window.__frameTick??0)+1;ctx.fillRect((window.__frameTick*7)%(width-12),12,12,12);
      return canvas.toDataURL('image/jpeg',.9).split(',')[1];
    };
    window.OpenCordScreen={
      request(id){
        const requested=id??'legacy';
        window.__mockId=requested;window.__requests.push(requested);
        window.__captures.set(requested,{state:window.__mode,frame:window.__mode==='active'?window.__jpeg(180,320,'#cf2010'):''});
        queueMicrotask(window.__wake);return true;
      },
      status(id){return window.__captures.get(id??window.__mockId)?.state??'idle';},
      takeFrame(id){const session=window.__captures.get(id??window.__mockId);if(!session)return '';const f=session.frame;session.frame=''; return f;},
      stop(id){const key=id??window.__mockId;window.__stops.push(key);const session=window.__captures.get(key);if(session)session.state='idle';},
    };
    window.__frame=(id,width,height,color)=>{
      const session=window.__captures.get(id);if(!session)return;
      session.frame=window.__jpeg(width,height,color);window.__wake();
    };
  });

  // Denial must return without leaving a capture; a second attempt receives a different ID.
  const denial=await page.evaluate(async()=>{
    window.__mode='denied';
    try{await window.captureAndroidScreen(new AbortController().signal);return false;}
    catch{return window.__stops.length===1 && window.__captures.get(window.__requests[0]).state==='idle';}
  });
  check('OS permission denial rejects and releases the session',denial);
  const retry=await page.evaluate(async()=>{
    window.__mode='active';
    window.__capture=await window.captureAndroidScreen(new AbortController().signal);
    return window.__requests.length===2 && window.__requests[0]!==window.__requests[1] && window.__capture.stream.getVideoTracks()[0].readyState==='live';
  });
  check('retry opens an independent capture ID and creates a real live track',retry);

  // Local RTP transmission is real (not a fake receiver). This validates decoding,
  // receiver dimensions and actual pixels after a native-frame/rotation event.
  await page.evaluate(async()=>{
    const [a,b]=window.__pcs=[new RTCPeerConnection(),new RTCPeerConnection()];
    a.onicecandidate=e=>{if(e.candidate)b.addIceCandidate(e.candidate);};
    b.onicecandidate=e=>{if(e.candidate)a.addIceCandidate(e.candidate);};
    const remote=document.createElement('video');remote.muted=true;remote.autoplay=true;remote.playsInline=true;document.body.append(remote);
    window.__remote=remote;
    b.ontrack=e=>{remote.srcObject=e.streams[0]??new MediaStream([e.track]);remote.play().catch(()=>{});};
    a.addTrack(window.__capture.stream.getVideoTracks()[0],window.__capture.stream);
    await a.setLocalDescription(await a.createOffer());await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription(await b.createAnswer());await a.setRemoteDescription(b.localDescription);
  });
  // Only heartbeat wakes, no additional JPEG: a static slide must appear
  // even when the sole initial frame arrived before the RTP sender attached.
  await page.evaluate(()=>{window.__heartbeat=window.__nativeSetInterval(window.__wake,1000);});
  await page.waitForFunction(()=>window.__remote.readyState>=2&&window.__remote.videoWidth===180&&window.__remote.videoHeight===320, null,{timeout:15000});
  check('one static portrait presentation frame decodes across real WebRTC with heartbeat only',true);
  const pixel=await page.evaluate(()=>{
    const c=document.createElement('canvas');c.width=1;c.height=1;const ctx=c.getContext('2d');
    ctx.drawImage(window.__remote,window.__remote.videoWidth/2,window.__remote.videoHeight/2,1,1,0,0,1,1);
    return [...ctx.getImageData(0,0,1,1).data];
  });
  check('received pixels match the presentation, not a black/empty frame',pixel[0]>130&&pixel[1]<80&&pixel[2]<80);

  // Simulate ordinary WebView page timers being throttled. Native event wakes
  // are separately tested; this does NOT prove Android background scheduling.
  await page.evaluate(()=>{
    clearInterval(window.__heartbeat);
    window.__pump=window.__nativeSetInterval(()=>window.__frame(window.__mockId,320,180,'#0aaf50'),130);
  });
  await page.waitForFunction(()=>window.__remote.videoWidth===320&&window.__remote.videoHeight===180,null,{timeout:10000});
  check('native frame wake propagates a landscape resize to the RTP viewer',true);
  // A 20 FPS native fixture with a changing marker. The JS fallback timer
  // remains disabled, so frames can only arrive through native wake events.
  const rate=await page.evaluate(async()=>{
    clearInterval(window.__pump);
    const count=async()=>{
      let frames=0;
      (await window.__pcs[1].getStats()).forEach(stat=>{
        if(stat.type==='inbound-rtp'&&(stat.kind==='video'||stat.mediaType==='video')) frames=stat.framesDecoded??0;
      });
      return frames;
    };
    window.__pump=window.__nativeSetInterval(()=>window.__frame(window.__mockId,320,180,'#0aaf50'),50);
    await new Promise(resolve=>setTimeout(resolve,300));
    const before=await count();const start=performance.now();
    await new Promise(resolve=>setTimeout(resolve,4000));
    const fps=(await count()-before)*1000/(performance.now()-start);
    return fps;
  });
  console.log('Synthetic 20 FPS capture: decoded '+rate.toFixed(1)+' FPS');
  check('moving native fixture exceeds former 10 FPS cap on local Chromium',rate>10);


  const revoke=await page.evaluate(async()=>{
    clearInterval(window.__pump);
    const track=window.__capture.stream.getVideoTracks()[0];let ended=0;track.addEventListener('ended',()=>ended++);
    window.__captures.get(window.__mockId).state='idle';window.__wake();
    await new Promise(resolve=>setTimeout(resolve,300));
    return track.readyState==='ended'&&ended===1;
  });
  check('system revocation ends the live track and emits exactly one ended event',revoke);

  // Abort before approval. An old permission result must never authorize the new attempt.
  const stale=await page.evaluate(async()=>{
    window.__mode='pending';
    const oldController=new AbortController();
    const old=window.captureAndroidScreen(oldController.signal).catch(()=>null);
    const oldId=window.__mockId;oldController.abort();await old;
    const nextController=new AbortController();
    const next=window.captureAndroidScreen(nextController.signal);
    const newId=window.__mockId;
    let settled=false;next.then(()=>settled=true,()=>settled=true);
    window.__captures.get(oldId).state='active';window.__frame(oldId,99,99,'#000000');
    await new Promise(resolve=>setTimeout(resolve,350));
    const wasPending=!settled;
    window.__captures.get(newId).state='active';window.__frame(newId,180,320,'#cf2010');
    const capture=await next;capture.stop();capture.stop();
    return oldId!==newId && wasPending && window.__stops.filter(x=>x===newId).length===1 && capture.stream.getVideoTracks()[0].readyState==='ended';
  });
  check('late old approval cannot settle a new attempt; explicit stop is idempotent',stale);

  // A damaged first JPEG should be skipped until a valid native frame exists.
  const damaged=await page.evaluate(async()=>{
    window.__mode='pending';const controller=new AbortController();
    const pending=window.captureAndroidScreen(controller.signal);
    const id=window.__mockId;window.__captures.get(id).state='active';window.__captures.get(id).frame='not-a-jpeg';window.__wake();
    await new Promise(resolve=>setTimeout(resolve,180));window.__frame(id,320,180,'#1240ff');
    const result=await pending;const track=result.stream.getVideoTracks()[0];result.stop();return track.readyState==='ended';
  });
  check('corrupt first frame is discarded; next valid JPEG establishes capture',damaged);
  console.log('Native screen checks passed: '+passed);
} finally {await browser.close();}
