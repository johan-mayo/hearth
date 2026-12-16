// When the phone's nav folds into its pill, and when it opens again. It folds on the way down a page and opens on the way
// up, and it is always open at either end. Only the reckoning is here: phone-nav.tsx hands it each scroll.

/** How far one way before anything happens, in px: a thumb resting on the glass wobbles by less. Opening takes less than folding. */
const FOLD = 24, OPEN = 12;
/** This near the top or the foot of the page it is open. */
const TOP = 40, FOOT = 24;
/** Opened by a tap, it was asked for, so it takes a longer scroll to put it away again. */
const HELD = 80;

export interface Fold {
  folded: boolean;
  /** Opened by a tap, and not scrolled away from since. */
  held: boolean;
  /** Where the page was last, and where it last changed direction. */
  last: number;
  turn: number;
}
export const openAt = (y: number): Fold => ({ folded: false, held: false, last: y, turn: y });

/**
 * The page has gone to `y`, of the `end` it can go to. A bounce past either end is no scroll. With `busy` the keyboard is in
 * the nav, and it stays open under it.
 */
export function scrolled(was: Fold, y: number, end: number, busy = false): Fold {
  const at = Math.min(Math.max(0, y), Math.max(0, end));
  if (at < TOP || at > end - FOOT) return openAt(at);
  const turn = (at - was.last) * (was.last - was.turn) < 0 ? was.last : was.turn;
  const now = { ...was, last: at, turn };
  if (at - turn > (was.held ? HELD : FOLD) && !busy) return { ...now, folded: true, held: false };
  if (turn - at > OPEN) return { ...now, folded: false, held: false };
  return now;
}

export const tapped = (was: Fold): Fold => ({ ...was, folded: false, held: true, turn: was.last });
/** Put away with Escape. At the top of the page there is nothing under it to see, so it stays. */
export const putAway = (was: Fold): Fold => (was.last < TOP ? was : { ...was, folded: true, held: false, turn: was.last });
