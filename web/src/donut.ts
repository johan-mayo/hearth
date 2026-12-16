// The arithmetic of a donut chart, with nothing of the page in it (no React, no document), so
// that it can be tested on its own: whole percentages that add up, which slices are shown under
// their own names and which are folded together, where each slice is drawn, and which of the
// labels round it there is room for.

/** Values a chart is drawn from are amounts: none of them less than nothing, all of them numbers. */
function check(values: readonly number[]): void {
  for (const value of values) if (!Number.isFinite(value) || value < 0) throw new RangeError("A slice of a chart cannot be negative or not a number.");
}

/**
 * Whole percentages that add up to exactly 100 (the largest-remainder method: every share is
 * rounded down, and the points left over go to the shares that lost most by it). Rounding each
 * share on its own can give 99 or 101. If there is nothing to share out, every share is 0.
 * `points` is for sharing out less than the whole: the parts of a slice that is 7% add up to 7.
 */
export function largestRemainder(values: readonly number[], points = 100): number[] {
  check(values);
  const total = values.reduce((sum, value) => sum + value, 0);
  if (total === 0) return values.map(() => 0);
  const exact = values.map((value) => (value / total) * points);
  // A share that is a whole number can come out a hair under it (0.29 × 100 is 28.999…); it is not rounded down a point for that.
  const whole = exact.map((share) => Math.floor(share + 1e-9));
  const left = points - whole.reduce((sum, share) => sum + share, 0);
  exact.map((share, i) => ({ i, lost: share - whole[i]! }))
    .sort((a, b) => b.lost - a.lost || a.i - b.i)
    .slice(0, Math.max(left, 0))
    .forEach(({ i }) => { whole[i]!++; });
  return whole;
}

/** A share as it is written: "<1%" for something that is there but rounds to nothing, so that nothing present reads as absent. */
export const shareText = (percent: number, value: number) => (percent === 0 && value > 0 ? "<1%" : `${percent}%`);

export interface SliceInput { label: string; value: number }
/** One slice as shown. `other` marks the one that stands for everything folded together, and `holds` is what was folded into it. */
export interface Slice<T extends SliceInput> { label: string; value: number; other: boolean; holds: T[] }
export interface GroupOptions { maxNamed?: number; minPct?: number; otherLabel?: string }

/**
 * Which slices a chart shows. Largest first; anything under `minPct` percent of the whole, and
 * anything past the first `maxNamed`, is folded into one last slice that says what it holds.
 * Whatever its size that slice is last, and it is drawn in the neutral colour. If only one thing
 * is folded it keeps its own name: "Everything else" would say less. Things worth nothing are
 * left out: there is no slice to draw for them.
 */
export function groupSlices<T extends SliceInput>(items: readonly T[], { maxNamed = 6, minPct = 2, otherLabel = "Everything else" }: GroupOptions = {}): Slice<T>[] {
  check(items.map((item) => item.value));
  const sorted = items.filter((item) => item.value > 0).sort((a, b) => b.value - a.value); // a stable sort: equal amounts stay in the order given
  const total = sorted.reduce((sum, item) => sum + item.value, 0);
  const named = sorted.filter((item, i) => i < maxNamed && (item.value / total) * 100 >= minPct);
  const folded = sorted.slice(named.length);
  const slices: Slice<T>[] = named.map((item) => ({ label: item.label, value: item.value, other: false, holds: [] }));
  if (folded.length) slices.push({ label: folded.length === 1 ? folded[0]!.label : otherLabel, value: folded.reduce((sum, item) => sum + item.value, 0), other: true, holds: folded });
  return slices;
}

export interface GeometryOptions { size: number; thick: number; gap?: number; minArc?: number }
/**
 * Where one slice is drawn. Angles are in radians, clockwise from 12 o'clock. `start` to `end` is
 * the slice's share of the circle; the four `outer…`/`inner…` angles are where its drawn edges
 * meet the outer and inner circles, pulled in from `start` and `end` to leave the gap. `arc` is
 * the length in px of its inner edge, the narrowest part of it. `path` is empty for a slice of nothing.
 */
export interface SliceShape { start: number; end: number; mid: number; outerFrom: number; outerTo: number; innerFrom: number; innerTo: number; arc: number; path: string }
export interface Geometry { size: number; cx: number; cy: number; outer: number; inner: number; gap: number; cramped: boolean; slices: SliceShape[] }

const TURN = 2 * Math.PI;
/** The point at an angle (clockwise from 12 o'clock) and a distance from the centre. */
export const pointAt = (g: { cx: number; cy: number }, angle: number, radius: number): [number, number] => [g.cx + radius * Math.sin(angle), g.cy - radius * Math.cos(angle)];
const xy = (g: { cx: number; cy: number }, angle: number, radius: number) => pointAt(g, angle, radius).map((n) => n.toFixed(2)).join(",");

/**
 * The shapes of a donut's slices, clockwise from 12 o'clock in the order given.
 *
 * Between two neighbours is a gap of `gap` px that is the same width all the way across the ring:
 * each side of a slice is drawn parallel to the line between it and its neighbour, half the gap
 * away. So the gap is not a wedge that closes towards the middle, and it needs no stroke in the
 * colour of whatever is behind the chart.
 *
 * No slice is too thin to see: the inner edge of each, after the gap, is at least `minArc` px.
 * A slice that would be thinner is widened to that, and the others give up the room in proportion
 * to their size. (So a tiny slice is drawn a little larger than its share. The figures beside the
 * chart are the truth; the drawing only has to show that the slice is there.) With more slices
 * than fit at that width the circle is shared equally and `cramped` is set: group them first.
 *
 * One slice alone is a whole ring, with no gap. Nothing at all is no slices.
 */
export function sliceGeometry(values: readonly number[], { size, thick, gap = 2, minArc = 3 }: GeometryOptions): Geometry {
  check(values);
  const outer = size / 2, inner = outer - thick;
  if (!(outer > 0 && inner > gap / 2 && thick > 0)) throw new RangeError("A donut needs a ring: a size, and a thickness less than half of it.");
  const g = { size, cx: outer, cy: outer, outer, inner, gap };
  const none: SliceShape = { start: 0, end: 0, mid: 0, outerFrom: 0, outerTo: 0, innerFrom: 0, innerTo: 0, arc: 0, path: "" };
  const drawn = values.map((value, i) => ({ value, i })).filter((slice) => slice.value > 0);
  const total = drawn.reduce((sum, slice) => sum + slice.value, 0);
  const slices: SliceShape[] = values.map(() => none);
  if (drawn.length === 0) return { ...g, cramped: false, slices };
  if (drawn.length === 1) {
    // Two half-circles each way round: an arc from a point to itself draws nothing.
    const ring = (radius: number, sweep: 0 | 1) => `M${xy(g, 0, radius)}A${radius},${radius} 0 1 ${sweep} ${xy(g, Math.PI, radius)}A${radius},${radius} 0 1 ${sweep} ${xy(g, 0, radius)}Z`;
    slices[drawn[0]!.i] = { start: 0, end: TURN, mid: Math.PI, outerFrom: 0, outerTo: TURN, innerFrom: 0, innerTo: TURN, arc: TURN * inner, path: ring(outer, 1) + ring(inner, 0) };
    return { ...g, cramped: false, slices };
  }
  // Half the gap, seen from the centre, at each circle: the angle a slice's edge is pulled in by.
  const insetOuter = Math.asin(gap / 2 / outer), insetInner = Math.asin(gap / 2 / inner);
  const least = minArc / inner + 2 * insetInner;
  const cramped = drawn.length * least > TURN;
  let angles = drawn.map((slice) => (slice.value / total) * TURN);
  if (cramped) angles = drawn.map(() => TURN / drawn.length);
  else {
    // Widen what is too thin and share what is left among the rest by size. Doing so can make another too thin, so go round until none is.
    const widened = new Set<number>();
    for (;;) {
      const room = TURN - widened.size * least;
      const rest = drawn.reduce((sum, slice, k) => (widened.has(k) ? sum : sum + slice.value), 0);
      angles = drawn.map((slice, k) => (widened.has(k) ? least : (slice.value / rest) * room));
      const thin = angles.findIndex((angle, k) => !widened.has(k) && angle < least);
      if (thin < 0) break;
      widened.add(thin);
    }
  }
  let start = 0;
  drawn.forEach((slice, k) => {
    // The last slice ends where the first began, exactly, whatever the sums have lost on the way round.
    const end = k === drawn.length - 1 ? TURN : start + angles[k]!;
    const outerFrom = start + insetOuter, outerTo = end - insetOuter, innerFrom = start + insetInner, innerTo = Math.max(end - insetInner, innerFrom);
    const path = `M${xy(g, outerFrom, outer)}A${outer},${outer} 0 ${outerTo - outerFrom > Math.PI ? 1 : 0} 1 ${xy(g, outerTo, outer)}L${xy(g, innerTo, inner)}A${inner},${inner} 0 ${innerTo - innerFrom > Math.PI ? 1 : 0} 0 ${xy(g, innerFrom, inner)}Z`;
    slices[slice.i] = { start, end, mid: (start + end) / 2, outerFrom, outerTo, innerFrom, innerTo, arc: (innerTo - innerFrom) * inner, path };
    start = end;
  });
  return { ...g, cramped, slices };
}

/** A rectangle: where a label would be drawn, or the edges of the drawing. */
export interface Box { x: number; y: number; width: number; height: number }
/**
 * Which labels there is room for. Taken in the order given (most important first), a label is kept
 * if it is wholly inside `bounds`, clear of everything in `avoid`, clear of the `ring` (the circle
 * the chart is drawn in) and clear of every label kept before it, by `margin` px. One with no
 * room is dropped; none is ever drawn over another. With `ranked`, nothing after a dropped label
 * is kept either: a chart then never names a small slice while leaving a larger one unnamed.
 */
export function keepLabels(labels: readonly Box[], bounds: Box, { margin = 2, avoid = [], ring, ranked = false }: { margin?: number; avoid?: readonly Box[]; ring?: { cx: number; cy: number; radius: number }; ranked?: boolean } = {}): boolean[] {
  const apart = (a: Box, b: Box) => a.x + a.width + margin <= b.x || b.x + b.width + margin <= a.x || a.y + a.height + margin <= b.y || b.y + b.height + margin <= a.y;
  const inside = (a: Box) => a.x >= bounds.x && a.y >= bounds.y && a.x + a.width <= bounds.x + bounds.width && a.y + a.height <= bounds.y + bounds.height;
  // Clear of the chart itself: the nearest point of the label to the centre is outside the circle.
  const offRing = (a: Box) => !ring || Math.hypot(Math.max(a.x - ring.cx, 0, ring.cx - a.x - a.width), Math.max(a.y - ring.cy, 0, ring.cy - a.y - a.height)) >= ring.radius + margin;
  const taken: Box[] = [...avoid];
  let stopped = false;
  return labels.map((label) => {
    const kept = !stopped && label.width > 0 && label.height > 0 && inside(label) && offRing(label) && taken.every((other) => apart(label, other));
    if (kept) taken.push(label);
    else if (ranked) stopped = true;
    return kept;
  });
}

/**
 * The texture of each slice when colour is not enough to tell neighbours apart: 0 is plain, 1 is
 * lines one way and 2 is lines the other way. Every other slice has lines; with an odd number of
 * slices the last would then be plain beside the plain first, so it takes the lines the other way.
 * No two neighbours round the ring, the last and the first included, are the same.
 */
export function hatchOf(index: number, count: number): 0 | 1 | 2 {
  if (index % 2 === 1) return 1;
  return count > 2 && count % 2 === 1 && index === count - 1 ? 2 : 0;
}
