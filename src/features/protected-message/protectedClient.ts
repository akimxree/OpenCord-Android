import { invoke } from '@tauri-apps/api/core';
import type { LifecycleAvailability, ProtectedMediaKind } from './types';
import { validOneViewBlob, MIN_TTL_SECONDS, MAX_TTL_SECONDS } from './types';

/** Native protocol remains the authority. Frontend never constructs encryption envelopes. */
export type ProtectedMessageContext={conversationId:string;ownerId:string;messageId:string};
export type ProtectedTextResult={content:string;expiresAt:string};
export type ProtectedMetadata=LifecycleAvailability & {readyToOpen:boolean;reason?:string};
export type ProtectedMediaResult={kind:ProtectedMediaKind;mime:string;durationMs?:number;blob:Blob};
const MAX_FRAME_HEADER=16*1024;
const MAX_FRAME=52*1024*1024+MAX_FRAME_HEADER+4;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idValid=(id:string)=>uuid.test(id)&&id!=='00000000-0000-0000-0000-000000000000';
function validateContext(value:ProtectedMessageContext){if(![value.conversationId,value.ownerId,value.messageId].every(idValid))throw Error('Invalid protected message context');}
const mediaDurationValid=(kind:ProtectedMediaKind,duration:unknown)=>kind==='photo'?(duration===undefined||duration===null||duration===0):typeof duration==='number'&&Number.isFinite(duration)&&duration>0&&duration<=(kind==='voice'?600_000:90_000)+2000;

/** Bounded raw IPC frame: big-endian metadata length, JSON metadata, raw media. */
export function parseProtectedMediaFrame(data:ArrayBuffer,expectedKind:ProtectedMediaKind):ProtectedMediaResult{
 if(!(data instanceof ArrayBuffer)||data.byteLength<5||data.byteLength>MAX_FRAME)throw Error('Invalid protected media frame');
 const headerLength=new DataView(data).getUint32(0,false);
 if(headerLength<2||headerLength>MAX_FRAME_HEADER||4+headerLength>=data.byteLength)throw Error('Invalid protected media header');
 const header=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(new Uint8Array(data,4,headerLength))) as {kind?:unknown;mime?:unknown;durationMs?:unknown};
 if(!header||header.kind!==expectedKind||typeof header.mime!=='string'||header.mime.length>80||!mediaDurationValid(expectedKind,header.durationMs))throw Error('Protected media metadata mismatch');
 const blob=new Blob([new Uint8Array(data,4+headerLength)],{type:header.mime});
 if(!validOneViewBlob(blob,expectedKind))throw Error('Unsupported or oversized protected media');
 return {kind:expectedKind,mime:blob.type,durationMs:typeof header.durationMs==='number'?header.durationMs:undefined,blob};
}
export async function protectedTextSend<T>(args:{conversationId:string;ownerId:string;clientId:string;content:string;ttlSeconds:number}):Promise<T>{
 if(![args.conversationId,args.ownerId,args.clientId].every(idValid)||!args.content.trim()||args.content.length>4000||!Number.isInteger(args.ttlSeconds)||args.ttlSeconds<MIN_TTL_SECONDS||args.ttlSeconds>MAX_TTL_SECONDS)throw Error('Invalid protected text');
 return invoke<T>('protected_text_send',args);
}
const PROTECTED_UPLOAD_CHUNK=256*1024;
function androidProtectedTransport():boolean{return document.documentElement.dataset.ocPlatform==='android'||/Android/i.test(navigator.userAgent);}
function encodeProtectedChunk(bytes:Uint8Array):string{
 let binary='';for(let i=0;i<bytes.length;i+=0x4000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x4000));return btoa(binary);
}
export async function protectedMediaSend<T>(args:{conversationId:string;ownerId:string;clientId:string;kind:ProtectedMediaKind;blob:Blob;durationMs?:number;isCurrent?:()=>boolean}):Promise<T>{
 if(![args.conversationId,args.ownerId,args.clientId].every(idValid)||!validOneViewBlob(args.blob,args.kind)||!mediaDurationValid(args.kind,args.durationMs))throw Error('Invalid protected media');
 const current=()=>args.isCurrent?.()!==false;if(!current())throw Error('Protected send scope changed');
 const bytes=new Uint8Array(await args.blob.arrayBuffer());
 let uploadId:string|null=null;
 try{
   if(!current())throw Error('Protected send scope changed');
   if(!androidProtectedTransport())return await invoke<T>('protected_media_send_bytes',bytes.buffer,{headers:{'x-opencord-conversation-id':args.conversationId,'x-opencord-owner-id':args.ownerId,'x-opencord-client-id':args.clientId,'x-opencord-media-kind':args.kind,'x-opencord-media-mime':args.blob.type.split(';')[0],'x-opencord-duration-ms':String(args.durationMs??0)}});
   // Android's native Tauri WebView uses JSON postMessage, not raw request bodies.
   // Keep one bounded volatile native upload; never route protected bytes through
   // the ordinary attachment uploader, local file storage or outbox.
   const hash=await crypto.subtle.digest('SHA-256',bytes);
   const sha256=[...new Uint8Array(hash)].map(n=>n.toString(16).padStart(2,'0')).join('');
   if(!current())throw Error('Protected send scope changed');
   const grant=await invoke<{uploadId:string;chunkBytes:number}>('protected_media_upload_begin',{ownerId:args.ownerId,conversationId:args.conversationId,clientId:args.clientId,kind:args.kind,mime:args.blob.type.toLowerCase().split(';')[0],durationMs:args.durationMs??0,sizeBytes:bytes.byteLength,sha256});
   if(typeof grant?.uploadId!=='string'||!idValid(grant.uploadId))throw Error('Invalid protected upload grant');
   uploadId=grant.uploadId;
   if(grant.chunkBytes!==PROTECTED_UPLOAD_CHUNK)throw Error('Invalid protected upload chunk size');
   for(let offset=0;offset<bytes.length;offset+=PROTECTED_UPLOAD_CHUNK){
     if(!current())throw Error('Protected send scope changed');
     const chunk=bytes.subarray(offset,Math.min(offset+PROTECTED_UPLOAD_CHUNK,bytes.length));
     const received=await invoke<number>('protected_media_upload_append',{ownerId:args.ownerId,uploadId,offset,chunk:encodeProtectedChunk(chunk)});
     if(received!==offset+chunk.length)throw Error('Protected upload acknowledgement mismatch');
   }
   if(!current())throw Error('Protected send scope changed');
   const result=await invoke<T>('protected_media_upload_finish',{ownerId:args.ownerId,uploadId});uploadId=null;return result;
 }finally{
   bytes.fill(0);
   if(uploadId)await invoke('protected_media_upload_abort',{ownerId:args.ownerId,uploadId}).catch(()=>undefined);
 }
}
export function protectedTextOpen(args:ProtectedMessageContext):Promise<ProtectedTextResult>{validateContext(args);return invoke('protected_text_open',args);}
export function protectedMetadata(args:ProtectedMessageContext):Promise<ProtectedMetadata>{validateContext(args);return invoke('protected_message_metadata',args);}
export async function protectedMediaClaim(args:ProtectedMessageContext,expectedKind:ProtectedMediaKind):Promise<ProtectedMediaResult>{validateContext(args);const raw=await invoke<ArrayBuffer>('protected_media_claim',args);return parseProtectedMediaFrame(raw,expectedKind);}
export function protectedState(messageIds:string[],ownerId:string):Promise<ProtectedMetadata[]>{if(!idValid(ownerId)||messageIds.length>200||messageIds.some(id=>!idValid(id)))throw Error('Invalid protected state request');return invoke('protected_message_state',{messageIds,ownerId});}