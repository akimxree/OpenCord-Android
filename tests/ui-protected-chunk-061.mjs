import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
const url=process.env.OPENCORD_URL??'http://127.0.0.1:1420/';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH??'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
let passes=0;const check=(label,ok)=>{assert.ok(ok,label);console.log('PASS '+label);passes++;};
function fixture(){
 const qa=window.chunkQa={mode:'ok',calls:[],current:true,received:[],grant:null};
 const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 window.__TAURI_INTERNALS__={invoke:async(cmd,args,options)=>{
  qa.calls.push({cmd,offset:args?.offset,size:args?.sizeBytes,owner:args?.ownerId,conversation:args?.conversationId,client:args?.clientId});
  if(cmd==='protected_media_upload_begin'){qa.grant=args;qa.received=[];return{uploadId:id,chunkBytes:qa.mode==='badGrant'?8:262144};}
  if(cmd==='protected_media_upload_append'){if(args.uploadId!==id||args.ownerId!==qa.grant.ownerId||args.offset!==qa.received.length)throw Error('wrong scope/offset');const bytes=Uint8Array.from(atob(args.chunk),c=>c.charCodeAt(0));for(const byte of bytes)qa.received.push(byte);if(qa.mode==='cancel')qa.current=false;return qa.mode==='badAck'?args.offset:qa.received.length;}
  if(cmd==='protected_media_upload_finish'){if(qa.mode==='finishFail')throw Error('synthetic native failure');if(args.uploadId!==id||qa.received.length!==qa.grant.sizeBytes)throw Error('bad finish');const digest=await crypto.subtle.digest('SHA-256',new Uint8Array(qa.received));qa.digest=[...new Uint8Array(digest)].map(n=>n.toString(16).padStart(2,'0')).join('');return{messageLifecycle:{kind:'view_once'}};}
  if(cmd==='protected_media_upload_abort'){qa.received=[];return null;}
  if(cmd==='protected_media_send_bytes'){qa.raw={size:args.byteLength,headers:options.headers};return{messageLifecycle:{kind:'view_once'}};}
  throw Error('Forbidden fallback '+cmd);
 }};
}
try{
 for(const android of [true,false]){
  const p=await browser.newPage({userAgent:android?'Mozilla/5.0 (Linux; Android 17) AppleWebKit/537.36 Chrome/159.0.0.0 Mobile Safari/537.36':undefined});await p.addInitScript(fixture);await p.goto(new URL('/tests/fixtures/protected-chunk-061.html',url).href);
  const cases=android?['ok','cancel','badGrant','badAck','finishFail']:['ok'];
  for(const mode of cases){const result=await p.evaluate(async mode=>{const qa=window.chunkQa;Object.assign(qa,{mode,calls:[],current:true,received:[],grant:null,digest:null,raw:null});const mod=await import('/src/features/protected-message/protectedClient.ts');const bytes=new Uint8Array(262147);bytes.set([137,80,78,71,13,10,26,10]);for(let i=8;i<bytes.length;i++)bytes[i]=i%251;const ownerId='11111111-1111-4111-8111-111111111111',conversationId='22222222-2222-4222-8222-222222222222',clientId='33333333-3333-4333-8333-333333333333';let ok=false;try{await mod.protectedMediaSend({ownerId,conversationId,clientId,kind:'photo',blob:new Blob([bytes],{type:'image/png'}),isCurrent:()=>qa.current});ok=true;}catch{}return{ok,calls:qa.calls,digest:qa.digest,expected:qa.grant?.sha256,raw:qa.raw,received:qa.received.length};},mode);
   const names=result.calls.map(c=>c.cmd);if(!android){check('desktop exact raw transport preserved',result.ok&&names.join('|')==='protected_media_send_bytes'&&result.raw.size===262147&&result.raw.headers['x-opencord-media-kind']==='photo');continue;}
   check(mode+' Android never uses raw or ordinary attachment IPC',names.every(n=>n.startsWith('protected_media_upload_')));
   if(mode==='ok'){check('exact two sequential bounded chunks and matching SHA',result.ok&&names.join('|')==='protected_media_upload_begin|protected_media_upload_append|protected_media_upload_append|protected_media_upload_finish'&&result.calls[1].offset===0&&result.calls[2].offset===262144&&result.digest===result.expected&&result.received===262147);check('owner/conversation/client exact begin scope',result.calls[0].owner==='11111111-1111-4111-8111-111111111111'&&result.calls[0].conversation==='22222222-2222-4222-8222-222222222222'&&result.calls[0].client==='33333333-3333-4333-8333-333333333333');}
   else{check(mode+' fails closed + explicit abort, no fallback',!result.ok&&names.at(-1)==='protected_media_upload_abort'&&result.received===0);if(mode!=='finishFail')check(mode+' never finalizes incomplete transfer',!names.includes('protected_media_upload_finish'));}
  }
  await p.close();
 }
 console.log('Protected chunk transport:',passes,'checks');
}finally{await browser.close()}