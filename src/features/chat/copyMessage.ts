import { isE2eeReplyPlaceholderText, isE2eeUndecryptableText } from '../../localization';

const CONTROL_CAPTIONS = new Set([
  '[Community invitation]', '[Community connection request]', '[Community connection response]',
  '[Protected message]', '[OpenCord 0.6.1 protected message]', 'Message 0.6.1', 'Сообщение 0.6.1', '[Community deletion notice]', '[Community control message]', '[Community control unavailable]',
]);

/** Return the exact displayed plaintext, never a transport/control/attachment marker. */
export function copyableUserText(text: string): string | null {
  const clean = text.trim();
  if (!clean || isE2eeUndecryptableText(text) || isE2eeReplyPlaceholderText(text)
      || /(?:OCE2E1:|OCMDE[12]:|OCATT1:|OCP2P-CTRL1:|ocp2p1:|OCFWD(?:ATT)?1:|OCPL1:)/i.test(clean)
      || clean.startsWith('📎 ') || CONTROL_CAPTIONS.has(clean)) return null;
  return text;
}

/** Write only validated user text; no clipboard read or broader native privilege. */
export async function copyUserMessage(text: string): Promise<void> {
  const value = copyableUserText(text);
  if (value === null) throw new Error('No copyable message');
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return;
    }
  } catch { /* Older WebViews may reject the Clipboard API despite activation. */ }
  const previous = document.activeElement as HTMLElement | null;
  const selection = document.getSelection();
  const ranges = selection ? Array.from({length:selection.rangeCount}, (_,i) => selection.getRangeAt(i).cloneRange()) : [];
  const previousInput = previous instanceof HTMLInputElement || previous instanceof HTMLTextAreaElement ? previous : null;
  const start = previousInput?.selectionStart, end = previousInput?.selectionEnd, direction = previousInput?.selectionDirection;
  const field = document.createElement('textarea');
  field.value = value;
  field.readOnly = true;
  field.setAttribute('aria-hidden', 'true');
  Object.assign(field.style, {position:'fixed',top:'0',left:'0',width:'1px',height:'1px',opacity:'0',pointerEvents:'none',fontSize:'16px'});
  document.body.append(field);
  try {
    field.focus({preventScroll:true});
    field.select();
    field.setSelectionRange(0, value.length);
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
  } finally {
    field.remove();
    previous?.focus({preventScroll:true});
    if (previousInput && start != null && end != null) { try { previousInput.setSelectionRange(start,end,direction??undefined); } catch { /* input type changed */ } }
    if (selection && ranges.length) { selection.removeAllRanges(); ranges.forEach(range=>selection.addRange(range)); }
  }
}