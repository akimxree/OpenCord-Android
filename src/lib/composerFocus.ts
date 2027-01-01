/** Android WebView transfers focus from an editable composer to a tapped
 * button before click. Suppress only the default primary-pointer focus
 * transfer when this exact composer is already focused; click, keyboard
 * activation, disabled state and all unrelated controls stay native. */
export function preserveAndroidComposerFocus(event: { button: number; isPrimary?: boolean; preventDefault(): void }, input: HTMLInputElement | HTMLTextAreaElement | null) {
  if (document.documentElement.dataset.ocPlatform === 'android' && input && document.activeElement === input && event.button === 0 && event.isPrimary !== false) event.preventDefault();
}

/** A native file chooser or recorder is a distinct interaction surface.
 * Dismiss the currently focused composer deliberately, not an unrelated input. */
export function dismissFocusedAndroidComposer(input: HTMLInputElement | HTMLTextAreaElement | null) {
  if (document.documentElement.dataset.ocPlatform === 'android' && input && document.activeElement === input) input.blur();
}