/**
 * Shared Apple-style class recipes.
 * The visual definitions live in `src/index.css` (@layer components) so
 * call sites can still override with plain Tailwind utilities.
 *
 * buttons.md › Style: keep prominent buttons to one or two per view —
 * use BTN_PRIMARY / BTN_ACCENT for the single most likely action and
 * BTN_SECONDARY / BTN_TINTED / BTN_GHOST for everything else.
 */

const FOCUS_RING = 'focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/35';

/** Prominent (accent-filled) push button — the view's primary action. */
export const BTN_PRIMARY = `apple-btn-prominent ${FOCUS_RING}`;

/** Alias of the prominent style (kept for backwards compatibility). */
export const BTN_ACCENT = `apple-btn-prominent ${FOCUS_RING}`;

/** Bordered macOS push button — default for secondary actions. */
export const BTN_SECONDARY = `apple-btn-secondary ${FOCUS_RING}`;

/** Tinted (accent-soft) button — emphasised but not prominent. */
export const BTN_TINTED = `apple-btn-tinted ${FOCUS_RING}`;

/** Destructive filled button — reserve for confirmations (alerts.md › Buttons). */
export const BTN_DESTRUCTIVE = `apple-btn-destructive ${FOCUS_RING}`;

/** Quiet destructive text button for inline remove/disconnect actions. */
export const BTN_DESTRUCTIVE_QUIET = `apple-btn-destructive-quiet ${FOCUS_RING}`;

/** Borderless toolbar-style button. */
export const BTN_GHOST =
  'text-ink-secondary hover:text-ink hover:bg-fill-3 rounded-[9px] transition-colors duration-150 active:scale-[0.97] focus:outline-none focus-visible:ring-[3px] focus-visible:ring-brand/30 disabled:opacity-50 disabled:cursor-not-allowed';

export const INPUT_CLS = 'apple-field w-full h-9 px-3 text-ink';

export const SELECT_CLS = 'apple-field w-full h-9 px-3 text-ink';

export const TEXTAREA_CLS = 'apple-field w-full px-3 py-2 text-ink';

/** Opaque content-layer card (no blur). */
export const CARD_CLS = 'apple-card';

/** Inset grouped list container. */
export const INSET_GROUP_CLS = 'apple-inset-group';
