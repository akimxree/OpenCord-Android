/** Start on a painted, visible surface, not on a hidden/mounting container.
 * A two-frame handoff prevents the CSS animation clock from elapsing while
 * React and WebView are still committing a new section or dialog. */
export function playSurfaceEntrance(target: HTMLElement | null, kind: 'fade' | 'surface' | 'dialog') {
  if (!target || document.documentElement.dataset.ocPlatform !== 'android') return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  if (reduced.matches || !target.getClientRects().length) return;
  let first = 0, second = 0;
  let stopped = false;
  const attribute = 'data-oc-entrance';
  const clear = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(first); cancelAnimationFrame(second);
    target.removeAttribute(attribute);
    target.removeEventListener('animationend', onEnd);
    reduced.removeEventListener('change', clear);
  };
  const onEnd = (event: AnimationEvent) => {
    if (event.target === target && event.animationName.startsWith('oc-midnight-')) clear();
  };
  target.setAttribute(attribute, kind + '-pending');
  target.addEventListener('animationend', onEnd);
  reduced.addEventListener('change', clear);
  first = requestAnimationFrame(() => {
    second = requestAnimationFrame(() => {
      if (stopped || !target.isConnected || reduced.matches) { clear(); return; }
      target.setAttribute(attribute, kind);
    });
  });
  return clear;
}