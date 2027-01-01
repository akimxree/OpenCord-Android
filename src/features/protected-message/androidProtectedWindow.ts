import { useLayoutEffect, useState } from 'react';
type SecureBridge={acquire:(lease:string)=>boolean;release:(lease:string)=>boolean};
type ProtectedWindow=Window & {OpenCordProtectedWindow?:SecureBridge};
const bridge=()=>(window as ProtectedWindow).OpenCordProtectedWindow;
export const isAndroidProtectedRuntime=()=>document.documentElement.dataset.ocPlatform==='android'||/Android/i.test(navigator.userAgent);
/** Claim callers acquire before consuming one-view; hold until viewer is hidden. */
export function acquireAndroidProtectedWindow():null|(()=>void) {
 if(!isAndroidProtectedRuntime())return ()=>{};
 const b=bridge();if(!b)return null;
 const id=crypto.randomUUID();
 let confirmed=false;
 try{confirmed=b.acquire(id)===true;}catch{/* Fail closed. */}
 let released=false;
 const release=()=>{if(released)return;released=true;queueMicrotask(()=>{try{b.release(id);}catch{/* Native destruction clears the lease. */}});};
 if(!confirmed){release();return null;}
 return release;
}
/** Secure flag precedes React reveal; cleanup is after the DOM commit. */
export function useAndroidProtectedWindow(required:boolean):boolean {
 const [confirmed,setConfirmed]=useState(false);
 useLayoutEffect(()=>{
   setConfirmed(false);
   if(!required)return;
   const release=acquireAndroidProtectedWindow();
   setConfirmed(release!==null);
   return release??undefined;
 },[required]);
 return required&&confirmed;
}