import { useRef, useState, type ButtonHTMLAttributes } from 'react';
import { Keyboard, MousePointer2 } from 'lucide-react';
import { t } from '../../localization';
import type { RemotePermissions } from './RemoteAssist';

const enRows = ['1234567890', 'QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'];
const ruRows = ['1234567890', 'ЙЦУКЕНГШЩЗХ', 'ФЫВАПРОЛДЖЭ', 'ЯЧСМИТЬБЮЪЁ'];

/** A WebView can suppress the click following an earlier trackpad scroll.
 * A stationary touch release is a single explicit action; dragging/canceling
 * never triggers input, and keyboard/mouse activation remains native. */
function RemoteTapButton({onAction,...props}:ButtonHTMLAttributes<HTMLButtonElement>&{onAction:()=>void}){
 const start=useRef<{id:number;x:number;y:number}|null>(null);const handledAt=useRef(0);
 return <button {...props} type="button" onPointerDown={event=>{if(event.pointerType==='touch')start.current={id:event.pointerId,x:event.clientX,y:event.clientY};}} onPointerCancel={()=>{start.current=null;}} onPointerUp={event=>{const origin=start.current;start.current=null;if(event.pointerType==='touch'&&origin?.id===event.pointerId&&Math.hypot(event.clientX-origin.x,event.clientY-origin.y)<12){handledAt.current=performance.now();event.preventDefault();onAction();}}} onClick={event=>{if(event.detail!==0&&handledAt.current>0&&performance.now()-handledAt.current<700)return;onAction();}}/>;
}


/** Mobile UI for an already-approved signed remote-assistance session only. */
export function MobileRemoteControls({ granted, onInput }: {
  granted: RemotePermissions;
  onInput: (action: Record<string, unknown>) => void;
}) {
  const [keyboard, setKeyboard] = useState(false);
  const [language,setLanguage]=useState<'EN'|'RU'>('EN');
  const [shift,setShift]=useState(false);
  const supportsLetters=granted.keyboard && granted.unicodeKeyboard===true;
  const currentLanguage=supportsLetters?language:'EN';
  const rows=currentLanguage==='RU'?ruRows:enRows;
  const position = useRef({ x: 32767, y: 32767 });
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const clamp = (value: number) => Math.round(Math.max(0, Math.min(65535, value)));
  const click = (left: boolean) => {
    if (!granted.mouse) return;
    onInput({kind:'mouseButton', left, down:true, ...position.current});
    onInput({kind:'mouseButton', left, down:false, ...position.current});
  };
  const key = (vk: number) => {
    if (!granted.keyboard) return;
    onInput({kind:'key', vk, up:false});
    onInput({kind:'key', vk, up:true});
  };
  const typeLetter=(value:string)=>{
    if (!granted.keyboard) return;
    if (supportsLetters && /^[A-ZА-ЯЁ]$/.test(value)) {
      onInput({kind:'unicodeKey',text:shift?value:value.toLowerCase()});
      if(shift)setShift(false);
    } else if (/^[A-Z0-9]$/.test(value)) key(value.charCodeAt(0));
  };
  return <section className="mobile-remote-controls" aria-label={t('remote.mobileControls')}>
    {granted.mouse && <><div className="mobile-trackpad" role="application" aria-label={t('remote.trackpad')}
      onPointerDown={event => { if (drag.current) return;event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); drag.current = { id:event.pointerId, x:event.clientX, y:event.clientY }; }}
      onPointerMove={event => { const prior = drag.current; if (!prior || prior.id !== event.pointerId) return; const rect = event.currentTarget.getBoundingClientRect(); position.current = { x: clamp(position.current.x + (event.clientX - prior.x) * 65535 / Math.max(100, rect.width)), y: clamp(position.current.y + (event.clientY - prior.y) * 65535 / Math.max(100, rect.width)) }; drag.current = {id:event.pointerId, x:event.clientX, y:event.clientY}; onInput({kind:'mouseMove', ...position.current}); }}
      onPointerUp={event=>{if(drag.current?.id===event.pointerId){drag.current=null;if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);}}} onPointerCancel={event=>{if(drag.current?.id===event.pointerId){drag.current=null;if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);}}} onLostPointerCapture={event=>{if(drag.current?.id===event.pointerId)drag.current=null;}}>
      <MousePointer2 size={16}/> {t('remote.trackpad')}
    </div><div className="mobile-trackpad-buttons"><RemoteTapButton className="oc-btn" onAction={() => click(true)}>{t('remote.leftClick')}</RemoteTapButton><RemoteTapButton className="oc-btn" onAction={() => click(false)}>{t('remote.rightClick')}</RemoteTapButton><RemoteTapButton className="oc-btn" onAction={() => onInput({kind:'mouseWheel',delta:120})}>↑</RemoteTapButton><RemoteTapButton className="oc-btn" onAction={() => onInput({kind:'mouseWheel',delta:-120})}>↓</RemoteTapButton></div></>}
    {granted.keyboard && <><RemoteTapButton className="oc-btn" aria-expanded={keyboard} onAction={() => setKeyboard(value => !value)}><Keyboard size={16}/>{t('remote.virtualKeyboard')}</RemoteTapButton>
      {keyboard && <div className="mobile-remote-keyboard"><div className="mobile-remote-keyboard-layout"><RemoteTapButton aria-pressed={currentLanguage==='EN'} onAction={()=>{setLanguage('EN');setShift(false);}}>EN</RemoteTapButton><RemoteTapButton aria-pressed={currentLanguage==='RU'} disabled={!supportsLetters} onAction={()=>{setLanguage('RU');setShift(false);}}>RU</RemoteTapButton><RemoteTapButton aria-label={t('remote.keyboardShift')} aria-pressed={shift} disabled={!supportsLetters} onAction={()=>setShift(v=>!v)}>⇧</RemoteTapButton></div>{!supportsLetters&&<p className="mobile-remote-keyboard-hint">{t('remote.keyboardLegacy')}</p>}{rows.map(row => <div key={row}>{Array.from(row, value => <RemoteTapButton key={value} onAction={() => typeLetter(value)}>{supportsLetters&&!shift?value.toLowerCase():value}</RemoteTapButton>)}</div>)}<div><RemoteTapButton onAction={() => key(0x08)}>⌫</RemoteTapButton><RemoteTapButton onAction={() => key(0x09)}>Tab</RemoteTapButton><RemoteTapButton onAction={() => key(0x20)}>Space</RemoteTapButton><RemoteTapButton onAction={() => key(0x0d)}>Enter</RemoteTapButton><RemoteTapButton onAction={() => key(0x1b)}>Esc</RemoteTapButton></div></div>}</>}
  </section>;
}
