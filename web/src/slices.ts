// Which colours a chart's slices are drawn in. The colours themselves are the ramp --s1 to --s7
// in styles.css (light and dark); here is the order each kind of chart takes them in.
//
// The rule, which test/palette-cvd.test.ts holds every set to in both themes: any two slices that
// can end up side by side are told apart by someone who is colour-blind (ΔE of 8 or more under
// simulated protanopia, deuteranopia and tritanopia) as well as by someone who is not, and every
// slice stands out from the tile it is drawn on (3:1). "Side by side" means neighbours in the
// order below, and the last against the first, for a chart of any length from two slices up to
// the whole set: a month with three categories closes its ring third against first. The neutral
// slice ("Everything else") can land beside any of them, so it is checked against them all.
//
// The ramp does not keep every pair apart, only the ones a set puts together: amber, coral and
// green look much alike to a red-green colour-blind eye, so no set may put two of them side by
// side. Reordering a set, or adding one, is safe only if the test still passes. A set that cannot
// pass says `hatch: true` instead, and the chart then draws every other slice with diagonal lines
// over its colour, so that neighbours differ by more than colour. No set needs that today.

import { hatchOf, largestRemainder, shareText, type Slice, type SliceInput } from "./donut.ts";

export type SliceToken = "--s1" | "--s2" | "--s3" | "--s4" | "--s5" | "--s6" | "--s7";
/** The neutral slice: whatever has been folded together. Always last. */
export const OTHER_SLICE: SliceToken = "--s7";
export interface SliceSet { colors: readonly SliceToken[]; other?: SliceToken; hatch: boolean }

// --s1 blue, --s2 amber, --s3 violet, --s4 coral, --s5 orchid, --s6 green, --s7 grey.
export const SLICE_SETS = {
  /** Where the money went, by category: up to six and "Everything else". */
  category: { colors: ["--s1", "--s2", "--s3", "--s4", "--s5", "--s6"], other: OTHER_SLICE, hatch: false },
  /** What is held, by value: up to five, or four and "Other". */
  holdings: { colors: ["--s1", "--s2", "--s3", "--s4", "--s5"], other: OTHER_SLICE, hatch: false },
  /** Who paid: joint, and each of two people. */
  who: { colors: ["--s1", "--s2", "--s3"], hatch: false },
  /** Money in against money spent: spent, then what is left. */
  inOut: { colors: ["--s4", "--s1"], hatch: false },
  /** What kind of spending: bills, subscriptions, one-off. */
  kind: { colors: ["--s1", "--s4", "--s3"], hatch: false },
} as const satisfies Record<string, SliceSet>;
export type SliceSetName = keyof typeof SLICE_SETS;

/** The colour of the slice at a place in a set, as CSS. A slice that stands for what was folded together takes the neutral colour. */
export function sliceColor(set: SliceSetName, index: number, other = false): string {
  const { colors } = SLICE_SETS[set];
  return `var(${other ? OTHER_SLICE : colors[index % colors.length]!})`;
}

/** One slice ready to draw and to list: what it is called, its amount and share as written, its colour and its texture. */
export interface ChartSlice { label: string; value: number; amount: string; percent: number; share: string; color: string; hatch: 0 | 1 | 2; note?: string }

/**
 * Slices as a chart and its legend show them, in the colours of a set. The shares are whole
 * percentages that add up to 100. A slice that holds several things folded together says which.
 */
export function chartSlices<T extends SliceInput>(set: SliceSetName, slices: readonly Slice<T>[], amount: (value: number) => string): ChartSlice[] {
  const shares = largestRemainder(slices.map((slice) => slice.value));
  const hatched = SLICE_SETS[set].hatch;
  return slices.map((slice, i) => ({
    label: slice.label, value: slice.value, amount: amount(slice.value), percent: shares[i]!, share: shareText(shares[i]!, slice.value),
    color: sliceColor(set, i, slice.other), hatch: hatched ? hatchOf(i, slices.length) : 0,
    ...(slice.other && slice.holds.length > 1 ? { note: slice.holds.map((held) => held.label).join(", ") } : {}),
  }));
}
