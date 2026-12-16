// How much room a chart's own writing takes, and which labels along an axis there is room for. The sizes
// come from the page (see useRuler in charts.tsx), so larger text and another typeface are both counted.
// Nothing of the page in here, so that it can be tested alone.

/** The size of a chart's small text as it is now, in px: how tall a line is and how wide a figure is. */
export interface Ruler { width: number; em: number; digit: number }

/** About how wide some words are. Figures are as wide as each other, most letters a little less and an M or a W much more, so this is seldom under. */
export const wordsWidth = (words: string, ruler: Pick<Ruler, "digit">) => (words.length + (words.match(/[MW]/g)?.length ?? 0) * 0.7) * ruler.digit * 1.06;

/** Where the middle of something `size` wide goes so that it is whole between `from` and `to`, as near to `at` as that allows. */
export function keepBetween(at: number, size: number, from: number, to: number): number {
  if (size >= to - from) return (from + to) / 2;
  return Math.min(Math.max(at, from + size / 2), to - size / 2);
}

export interface Span { from: number; to: number }
/**
 * How many steps apart labels have to be for none to touch another: 1 is every one of them, 2 every other,
 * counted back from the last, which always has its label. The spacing is even, so that a gap means a step
 * and not a missing month.
 */
export function labelEvery(spans: readonly Span[], gap = 6): number {
  const last = spans.length - 1;
  for (let step = 1; step <= last; step++) {
    let clear = true;
    for (let i = last; i - step >= 0 && clear; i -= step) clear = spans[i - step]!.to + gap <= spans[i]!.from;
    if (clear) return step;
  }
  return Math.max(last + 1, 1);
}
