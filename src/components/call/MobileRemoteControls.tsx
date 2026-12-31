import { useRef, useState } from 'react';
import { Keyboard, MousePointer2 } from 'lucide-react';
import { t } from '../../localization';
import type { RemotePermissions } from './RemoteAssist';

const rows = ['1234567890', 'QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'];

/** Mobile UI for an already-approved signed remote-assistance session only. */
export function MobileRemoteControls({ granted, onInput }: {
  granted: RemotePermissions;
  onInput: (action: Record<string, unknown>) => void;
}) {
  const [keyboard, setKeyboard] = useState(false);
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
  return <section className="mobile-remote-controls" aria-label={t('remote.mobileControls')}>
    {granted.mouse && <><div className="mobile-trackpad" role="application" aria-label={t('remote.trackpad')}
      onPointerDown={event => { if (drag.current) return; event.currentTarget.setPointerCapture(event.pointerId); drag.current = { id:event.pointerId, x:event.clientX, y:event.clientY }; }}
      onPointerMove={event => { const prior = drag.current; if (!prior || prior.id !== event.pointerId) return; const rect = event.currentTarget.getBoundingClientRect(); position.current = { x: clamp(position.current.x + (event.clientX - prior.x) * 65535 / Math.max(100, rect.width)), y: clamp(position.current.y + (event.clientY - prior.y) * 65535 / Math.max(100, rect.width)) }; drag.current = {id:event.pointerId, x:event.clientX, y:event.clientY}; onInput({kind:'mouseMove', ...position.current}); }}
      onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
      <MousePointer2 size={16}/> {t('remote.trackpad')}
    </div><div className="mobile-trackpad-buttons"><button className="oc-btn" onClick={() => click(true)}>{t('remote.leftClick')}</button><button className="oc-btn" onClick={() => click(false)}>{t('remote.rightClick')}</button><button className="oc-btn" onClick={() => onInput({kind:'mouseWheel',delta:120})}>↑</button><button className="oc-btn" onClick={() => onInput({kind:'mouseWheel',delta:-120})}>↓</button></div></>}
    {granted.keyboard && <><button className="oc-btn" aria-expanded={keyboard} onClick={() => setKeyboard(value => !value)}><Keyboard size={16}/>{t('remote.virtualKeyboard')}</button>
      {keyboard && <div className="mobile-remote-keyboard">{rows.map(row => <div key={row}>{Array.from(row, value => <button key={value} onClick={() => key(value.charCodeAt(0))}>{value}</button>)}</div>)}<div><button onClick={() => key(0x08)}>⌫</button><button onClick={() => key(0x09)}>Tab</button><button onClick={() => key(0x20)}>Space</button><button onClick={() => key(0x0d)}>Enter</button><button onClick={() => key(0x1b)}>Esc</button></div></div>}</>}
  </section>;
}
