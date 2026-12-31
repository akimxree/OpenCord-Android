import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
const url=(process.env.OPENCORD_URL||'http://127.0.0.1:1420/')+'?platform=android';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
function mockTauri(){
  localStorage.setItem('opencord.locale','en');
  const a={id:'account-a',username:'alice',displayName:'Alice',status:'online'}, b={id:'account-b',username:'bravo',displayName:'Bravo',status:'online'};
  const pa={id:'peer-a',username:'privatealice',displayName:'Private Alice Contact',status:'online'}, pb={id:'peer-b',username:'privatebravo',displayName:'Private Bravo Contact',status:'online'};
  let user=a;const callbacks=new Map(),events=new Map();let next=1;
  window.calls=[];window.delayA=false;window.releaseA=null;
  window.emit=(name,payload)=>{for(const id of events.get(name)||[])callbacks.get(id)?.({event:name,id,payload});};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(name,id){events.set(name,(events.get(name)||[]).filter(v=>v!==id));}};
  window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
    transformCallback(callback){const id=next++;callbacks.set(id,callback);return id;},unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},
    invoke:async(cmd,args={})=>{window.calls.push({cmd,args,account:user?.id});
      const current=user;const peer=current?.id===a.id?pa:pb;const cid=current?.id===a.id?'c-a':'c-b';
      switch(cmd){
        case 'auth_restore':return user;
        case 'auth_logout':user=null;return null;
        case 'auth_login':user=args.username==='alice'?a:b;return user;
        case 'conversations_list':{
          const data=[{conversationId:cid,peer,lastMessage:{id:'m-'+cid,senderId:peer.id,content:current.id===a.id?'ACCOUNT A PRIVATE MESSAGE':'ACCOUNT B MESSAGE',createdAt:'2026-01-01T10:00:00Z'},updatedAt:'2026-01-01T10:00:00Z'}];
          if(current.id===a.id&&window.delayA){window.delayA=false;await new Promise(resolve=>window.releaseA=resolve);}
          return data;
        }
        case 'messages_direct':if(current.id===b.id&&window.offlineB)throw Error('offline');return {conversationId:cid,peer,messages:[]};
        case 'messages_history':return [];
        case 'presence_list':return [];
        case 'local_history_load':if(args.accountId!==current.id)throw Error('wrong account');return null;
        case 'local_history_save':case 'local_outbox_save':if(args.accountId!==current.id)throw Error('wrong account');return null;
        case 'local_outbox_load':if(args.accountId!==current.id)throw Error('wrong account');return current.id===a.id?[{clientId:'private-a-queued',conversationId:'c-a',content:'ACCOUNT A PRIVATE QUEUE',createdAt:'2026-01-01T10:00:00Z'}]:[];
        case 'friends_overview':return {friends:[],incoming:[],outgoing:[],blocked:[]};
        case 'friends_search':{if(window.delaySearch){await new Promise(resolve=>window.releaseSearch=resolve);}return [{id:'qr-target',username:'target',displayName:'QR Target',status:'online'}];}
        case 'friends_request':case 'friends_accept':return null;
        case 'check_updates':return {available:false};
        case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
        case 'plugin:event|unlisten':events.set(args.event,(events.get(args.event)||[]).filter(id=>id!==args.eventId));return null;
        default:return null;
      }
    }};
}
try {
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  await page.addInitScript(mockTauri);await page.goto(url);
  await page.locator('.conversation-card').filter({hasText:'Private Alice Contact'}).waitFor();
  await page.evaluate(()=>{window.delayA=true;window.emit('ws-status','connected');});
  await page.waitForFunction(()=>typeof window.releaseA==='function');
  await page.locator('.android-appbar-button').first().tap();
  await page.locator('#oc-primary-rail .rail-profile').tap();
  await page.locator('.account-signout').tap();
  await page.locator('.auth-card').waitFor();
  await page.evaluate(()=>window.offlineB=true);const inputs=page.locator('.auth-field input');await inputs.nth(0).fill('bravo');await inputs.nth(1).fill('correct horse battery staple');await inputs.nth(1).press('Enter');
  await page.locator('.conversation-card').filter({hasText:'Private Bravo Contact'}).waitFor();
  await page.evaluate(()=>window.releaseA());await page.waitForTimeout(500);
  const text=await page.locator('.conversation-list').innerText();
  assert.ok(text.includes('Private Bravo Contact')&&!text.includes('Private Alice Contact')&&!text.includes('ACCOUNT A PRIVATE MESSAGE'),'Previous-account conversation leaked after relogin: '+text);
  console.log('PASS delayed prior-account inbox response remains invisible after account switch');
  await page.waitForFunction(()=>window.calls.some(c=>c.cmd==='local_history_load'&&c.args.accountId==='account-b'));
  assert.ok(await page.evaluate(()=>window.calls.some(c=>c.cmd==='local_outbox_load'&&c.args.accountId==='account-b')));
  assert.ok(await page.evaluate(()=>!window.calls.some(c=>c.cmd==='messages_send'&&c.account==='account-b'&&c.args.content?.includes('ACCOUNT A'))));
  console.log('PASS offline history fallback and outbox request are scoped to new owner, no old account resend');

  const signOut=async()=>{if(await page.locator('.android-back').isVisible())await page.locator('.android-back').tap();await page.locator('.android-appbar-button').first().tap();await page.locator('#oc-primary-rail .rail-profile').tap();await page.locator('.account-signout').tap();await page.locator('.auth-card').waitFor();};
  const signIn=async(name)=>{const i=page.locator('.auth-field input');await i.nth(0).fill(name);await i.nth(1).fill('correct horse battery staple');await i.nth(1).press('Enter');};
  await signOut();await signIn('alice');await page.locator('.conversation-card').filter({hasText:'Private Alice Contact'}).waitFor();
  await page.locator('.conversation-card').filter({hasText:'Private Alice Contact'}).tap();
  await page.locator('.stream-bubble').filter({hasText:'ACCOUNT A PRIVATE QUEUE'}).waitFor();
  console.log('PASS same-account reentry retains its scoped pending outbox');
  await page.locator('.android-back').tap();await page.locator('.android-appbar-button').first().tap();await page.getByRole('button',{name:'Friends',exact:true}).tap();await page.getByRole('button',{name:'Profile QR'}).tap();
  const data=await QRCode.toDataURL('opencord://friend/target',{width:400,margin:4});
  await page.evaluate(async data=>{window.delaySearch=true;const c=document.createElement('canvas');c.width=400;c.height=400;const i=new Image();i.src=data;await i.decode();c.getContext('2d').drawImage(i,0,0);setInterval(()=>c.getContext('2d').drawImage(i,0,0),100);const stream=c.captureStream(10);navigator.mediaDevices.getUserMedia=async()=>stream;},data);
  await page.locator('.profile-qr-tabs button').nth(1).tap();await page.waitForFunction(()=>typeof window.releaseSearch==='function');
  await page.locator('.feature-close').tap();
  await signOut();await signIn('bravo');await page.locator('.conversation-card').filter({hasText:'Private Bravo Contact'}).waitFor();
  await page.evaluate(()=>window.releaseSearch());await page.waitForTimeout(500);
  assert.ok(await page.evaluate(()=>!window.calls.some(c=>c.cmd==='friends_request'||c.cmd==='friends_accept')));
  console.log('PASS old-account delayed scanned QR never sends a friend mutation as new account');
} finally {await browser.close();}