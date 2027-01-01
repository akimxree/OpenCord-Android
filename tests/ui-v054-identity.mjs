import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
const url=(process.env.OPENCORD_URL||'http://127.0.0.1:1420/')+'?platform=android';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,args:['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream']});
const output=process.env.OPENCORD_054_SCREENSHOTS; if(output)await mkdir(output,{recursive:true});
function mockTauri({locale,officialOrigin=false}) {
  localStorage.setItem('opencord.locale',locale);
  const self={id:'self-052',username:'tester',displayName:'Тестовый аккаунт',status:'online'};
  const peer={id:'peer-052',username:'renelwerfer',displayName:'Anna',status:'offline',lastSeenAt:'2025-09-30T10:00:00Z'};
  const other={id:'other-052',username:'akimxree',displayName:'Boris',status:'online'};
  const ordinary={id:'ordinary',username:'regular',displayName:'Very Long Ordinary Name Without Official Tag',status:'dnd'};
  const now='2026-01-02T10:00:00Z';
  const msg={id:'m-new',senderId:peer.id,content:'Закреплённое сообщение для проверки',createdAt:now};
  const old={id:'m-old',senderId:peer.id,content:'Старое закреплённое сообщение из архива',createdAt:'2025-12-01T10:00:00Z'};
  const messages=Array.from({length:28},(_,i)=>({id:'m'+i,senderId:i%2?self.id:peer.id,content:'Тестовое сообщение '+i+' — длительное описание для прокручиваемой переписки',createdAt:new Date(Date.parse(now)+i*1000).toISOString()}));messages.push(msg);
  const pinIds=[];
  const callbacks=new Map(),events=new Map();let next=1;
  window.calls=[];
  window.emit=(name,payload)=>{for(const id of events.get(name)||[])callbacks.get(id)?.({event:name,id,payload});};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(name,id){events.set(name,(events.get(name)||[]).filter(v=>v!==id));}};
  window.__TAURI_INTERNALS__={metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},transformCallback(cb){const id=next++;callbacks.set(id,cb);return id;},unregisterCallback(id){callbacks.delete(id);},convertFileSrc(p){return p;},
    invoke:async(cmd,args={})=>{window.calls.push({cmd,args});
      const p=args.userId===other.id?other:args.userId===ordinary.id?ordinary:peer; const id=p===other?'c-other':p===ordinary?'c-ordinary':'c-052';
      switch(cmd){
        case 'auth_restore':return self;
        case 'official_role_origin':return officialOrigin;
        case 'conversations_list':return [{conversationId:'c-052',peer,lastMessage:msg,updatedAt:now,pinned:false,clearedAt:null,pinnedMessageIds:pinIds},{conversationId:'c-other',peer:other,lastMessage:null,updatedAt:now,pinned:false,clearedAt:null,pinnedMessageIds:[]},{conversationId:'c-ordinary',peer:ordinary,lastMessage:null,updatedAt:now,pinned:false,clearedAt:null,pinnedMessageIds:[]}];
        case 'messages_direct':return {conversationId:id,peer:p,messages:p===other?[]:messages};
        case 'messages_history':return [];
        case 'conversation_preferences_get':return {pinned:false,clearedAt:null,pinnedMessageIds:args.conversationId==='c-052'?pinIds:[]};
        case 'message_get':return old;
        case 'presence_list':case 'local_outbox_load':return [];
        case 'check_updates':return {available:false};
        case 'plugin:event|listen':events.set(args.event,[...(events.get(args.event)||[]),args.handler]);return args.handler;
        case 'plugin:event|unlisten':return null;
        default:return null;
      }}};
}
let passed=0;const failures=[];const check=(name,value,detail)=>{if(!value){failures.push({name,detail});console.log('FAIL',name,JSON.stringify(detail));}else{passed++;console.log('PASS',name);}};
const cases=[{width:320,height:640,locale:'en'},{width:360,height:800,locale:'ru'},{width:363,height:792,locale:'ru',dpr:3.5},{width:390,height:844,locale:'en'},{width:412,height:915,locale:'ru'},{width:844,height:390,locale:'en'}];
async function settled(page){await page.waitForTimeout(300);await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));}
const badgeGap=locator=>locator.evaluate(el=>{const name=el.querySelector('strong,.stage-peer-name'),badge=el.querySelector('.oc-dev-badge'),r=name.getBoundingClientRect(),b=badge.getBoundingClientRect(),parent=el.getBoundingClientRect();return {gap:b.left-r.right,name:r.toJSON(),badge:b.toJSON(),parent:parent.toJSON(),text:name.textContent,role:badge.textContent};});
const measurePresence=page=>page.locator('.stage-presence').evaluate(el=>{
 const parent=el.getBoundingClientRect(),header=el.closest('.stage-header').getBoundingClientRect();
 const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);const texts=[];
 while(walker.nextNode()){
  const node=walker.currentNode;if(!node.textContent.trim()||!node.parentElement.getClientRects().length)continue;
  const r=document.createRange();r.selectNodeContents(node);for(const box of r.getClientRects())if(box.width&&box.height)texts.push({text:node.textContent.trim(),left:box.left,right:box.right,top:box.top,bottom:box.bottom});
 }
 return {parent:parent.toJSON(),header:header.toJSON(),texts,scrollWidth:el.scrollWidth,clientWidth:el.clientWidth};
});
const presenceGeometry=page=>page.locator('.stage-presence').evaluate(el=>{
 const icon=el.querySelector('.oc-status'),glyph=icon.firstElementChild,label=el.querySelector('.stage-presence-label');
 const rect=e=>e.getBoundingClientRect().toJSON();const range=document.createRange();range.selectNodeContents(label);
 const letter=[...range.getClientRects()].find(r=>r.width>0);const name=el.closest('.stage-id-text').querySelector('.stage-peer-name');
 const info=el.closest('.stage-header').querySelector('.stage-actions');const avatar=el.closest('.stage-identity').querySelector('.stage-avatar');
 const i=rect(icon),g=rect(glyph),n=rect(name),l=rect(label),p=rect(el),a=rect(avatar),b=rect(info);
 const shape=getComputedStyle(glyph);const circle=glyph.querySelector('circle');const inner=glyph.querySelector('circle+circle');const path=glyph.querySelector('path');
 return {i,g,n,l,p,a,b,first:letter?.toJSON(),status:icon.dataset.status,aria:icon.getAttribute('aria-label'),color:shape.color,svg:glyph.tagName==='svg',stroke:glyph.getAttribute('stroke-width'),strokeCap:glyph.getAttribute('stroke-linecap'),viewBox:glyph.getAttribute('viewBox'),ring:circle?.getAttribute('r'),dot:inner?.getAttribute('r'),path:path?.getAttribute('d'),shadow:shape.boxShadow,filter:shape.filter,icons:el.closest('.stage-identity').querySelectorAll('.oc-status').length};
});
function checkPresence(tag,m,status){
 check(tag+' one labelled status glyph', m.icons===1&&m.status===status&&!!m.aria,m);
 check(tag+' crisp 12px line glyph, no glow',m.svg&&m.g.width===12&&m.g.height===12&&m.stroke==='1.7'&&m.strokeCap==='round'&&m.viewBox==='0 0 16 16'&&m.shadow==='none'&&m.filter==='none',m);
 check(tag+' aligned with first status line',m.first&&Math.abs((m.i.top+m.i.height/2)-(m.first.top+m.first.height/2))<=2&&m.first.left-m.i.right>=2&&m.first.left-m.i.right<=6,m);
 check(tag+' tightly adjacent under name and clear of profile/avatar',m.l.top-m.n.bottom>=-1&&m.l.top-m.n.bottom<=6&&m.p.left>=m.a.right+1&&m.p.right<=m.b.left+1,m);
 check(tag+' distinct vector shape for '+status,m.ring==='6.25'&&(status==='online'?m.dot==='2.15'&&!m.path:status==='offline'?!m.dot&&!m.path:status==='do-not-disturb'?m.path==='M5.2 8h5.6'&&!m.dot:m.path==='m6.8 5.3 4.1 2.7-4.1 2.7z'&&!m.dot),m);
}
const noOverflow=(m)=>m.texts.length>0&&m.texts.every(r=>r.left>=m.parent.left-1&&r.right<=m.parent.right+1&&r.top>=m.header.top-1&&r.bottom<=m.header.bottom+1)&&m.parent.right<=m.header.right+1&&m.parent.left>=m.header.left-1;
try{
 for(const {width,height,locale,dpr=2.75} of cases){
  const tag=width+'x'+height+'-'+locale;
  const page=await browser.newPage({viewport:{width,height},deviceScaleFactor:dpr,isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 15; CPH2645) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/145.0.0.0 Mobile Safari/537.36'});
  await page.addInitScript(mockTauri,{locale,officialOrigin:true});await page.goto(url);await page.locator('.conversation-card').first().waitFor();await settled(page);
  for(const name of ['Anna','Boris']){
   const card=page.locator('.conversation-card').filter({hasText:name}).first();
   const g=await badgeGap(card.locator('.conversation-card-title'));
   check(tag+' list badge next to '+name,g.gap>=-1&&g.gap<=7&&g.badge.right<=g.parent.right+1,g);
  }
    if(output)await page.screenshot({path:output+'/'+tag+'-list.png'});
  await page.locator('.android-appbar-button').first().tap();await settled(page);
  const menu=await page.locator('.rail-statuses .rail-status').evaluateAll(buttons=>buttons.map(b=>{const icon=b.querySelector('.oc-status'),svg=icon.querySelector('svg'),r=svg.getBoundingClientRect();return {status:icon.dataset.status,width:r.width,height:r.height,stroke:svg.getAttribute('stroke-width'),circles:svg.querySelectorAll('circle').length,path:svg.querySelector('path')?.getAttribute('d'),label:b.getAttribute('aria-label')};}));
  check(tag+' self status controls share optical weight and labels',menu.length===3&&menu.every(m=>m.width===16&&m.height===16&&m.stroke==='1.7'&&m.label),menu);
  check(tag+' invisible only self eye-off, not remote offline',menu.map(m=>m.status).join(',')==='online,do-not-disturb,invisible'&&menu[2].circles===0&&menu[2].path?.startsWith('M2 2l12 12')&&(await page.locator('.conversation-card .oc-status--invisible').count())===0,menu);
  if(output)await page.screenshot({path:output+'/'+tag+'-self-status.png'});
  await page.locator('.rail-status--offline').tap();await page.locator('#oc-primary-rail').waitFor({state:'hidden'});
  check(tag+' invisible correctly sends server offline',await page.evaluate(()=>window.calls.some(c=>c.cmd==='presence_set'&&c.args.status==='offline')));
  for(const name of ['Anna','Boris']){
   await page.locator('.conversation-card').filter({hasText:name}).first().tap();await page.locator('.stage-name').waitFor();await page.locator('.verified-mark').waitFor();await settled(page);
   const g=await badgeGap(page.locator('.stage-name'));check(tag+' header badge next to '+name,g.gap>=-1&&g.gap<=7&&g.badge.right<=g.parent.right+1&&g.name.width>=25,g);
   const m=await measurePresence(page);check(tag+' all visible status text bounded '+name,noOverflow(m),m);
   checkPresence(tag+' '+name,await presenceGeometry(page),name==='Anna'?'offline':'online');
   const primary=await page.locator('.stage-presence-label').innerText();check(tag+' correct visible online/last-seen wording '+name,name==='Anna'?/last seen|был\(а\)/i.test(primary):/online|в сети/i.test(primary),primary);
   await page.locator('.verified-mark').waitFor();const checkMark=await page.locator('.verified-mark').evaluate(e=>{const r=e.getBoundingClientRect(),info=e.closest('.stage-header').querySelector('.stage-actions').getBoundingClientRect();return {plain:getComputedStyle(e).boxShadow==='none'&&getComputedStyle(e).filter==='none',gap:info.left-r.right};});check(tag+' official role check unlit and separated from info '+name,checkMark.plain&&checkMark.gap>=2,checkMark);
   if(output)await page.screenshot({path:output+'/'+tag+'-'+name+'-header.png'});
   await page.locator('.android-back').tap();await page.locator('.conversation-card').first().waitFor();
  }
  await page.locator('.conversation-card').filter({hasText:'Very Long Ordinary Name'}).tap();await settled(page);
  check(tag+' ordinary account has no verification mark',(await page.locator('.stage-name .verified-mark').count())===0);
  const ordinaryStatus=await measurePresence(page);check(tag+' long ordinary name and status bounded',noOverflow(ordinaryStatus),ordinaryStatus);
  if(output)await page.screenshot({path:output+'/'+tag+'-ordinary-header.png'});
  checkPresence(tag+' ordinary DND',await presenceGeometry(page),'do-not-disturb');
  for(const [wire,tone] of [['playing','playing'],['offline','offline'],['online','online']]){
   await page.evaluate(status=>window.emit('presence-updated',{userId:'ordinary',status,lastSeenAt:null}),wire);
   await page.locator('.stage-presence .oc-status[data-status='+tone+']').waitFor();await settled(page);
   checkPresence(tag+' ordinary '+tone,await presenceGeometry(page),tone);
   const current=await measurePresence(page);check(tag+' '+tone+' status text bounded',noOverflow(current),current);
   if(output)await page.screenshot({path:output+'/'+tag+'-'+tone+'-header.png'});
  }
  await page.close();
 }
 const hosted=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
 await hosted.addInitScript(mockTauri,{locale:'en',officialOrigin:false});await hosted.goto(url);await hosted.locator('.conversation-card').filter({hasText:'Anna'}).first().tap();await settled(hosted);
 check('same FND username on nonofficial origin has no authenticity check',(await hosted.locator('.stage-name .verified-mark').count())===0);
 await hosted.close();
 console.log('IDENTITY GEOMETRY',passed,'passed, failures',failures.length);assert.equal(failures.length,0);
}finally{await browser.close();}