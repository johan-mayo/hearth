// The arithmetic of the donut charts (web/src/donut.ts): shares that add up, what is folded into
// "Everything else", and where each slice is drawn. What must hold for the eye (no slice too thin
// to see, the same gap between every pair of neighbours) is measured here, not judged by looking.
import { test } from "node:test";
import assert from "node:assert/strict";
import { groupSlices, hatchOf, keepLabels, largestRemainder, pointAt, shareText, sliceGeometry, type Geometry } from "../web/src/donut.ts";
import { ringPairs } from "./helpers/cvd.ts";

const TURN = 2 * Math.PI;
const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
/** The same "random" numbers every run (mulberry32), so that a failure can be had again. */
function seeded(seed: number): () => number {
  return () => {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const near = (a: number, b: number, by = 1e-9) => Math.abs(a - b) <= by;

test("whole percentages add up to exactly 100", () => {
  assert.deepEqual(largestRemainder([33.33, 33.33, 33.34]), [33, 33, 34]);
  assert.deepEqual(largestRemainder([0.4, 0.3, 0.3]), [40, 30, 30]);
  assert.deepEqual(largestRemainder([1, 1, 1]), [34, 33, 33], "equal shares: the spare point goes to the first");
  assert.deepEqual(largestRemainder([29, 71]), [29, 71], "a share that is a whole number is not rounded down a point");
  assert.deepEqual(largestRemainder([285000, 50000, 37100, 29800, 14200, 12200, 30900]), [62, 11, 8, 6, 3, 3, 7]);
  assert.deepEqual(largestRemainder([5]), [100]);
  assert.deepEqual(largestRemainder([0, 7, 0]), [0, 100, 0]);
  assert.deepEqual(largestRemainder([0, 0, 0]), [0, 0, 0], "nothing to share out");
  assert.deepEqual(largestRemainder([]), []);

  const random = seeded(20261214);
  for (let run = 0; run < 2000; run++) {
    const values = Array.from({ length: 1 + Math.floor(random() * 12) }, () => (random() < 0.15 ? 0 : Math.floor(random() ** 3 * 1_000_000)));
    const shares = largestRemainder(values);
    const total = sum(values);
    if (total === 0) { assert.ok(shares.every((share) => share === 0)); continue; }
    assert.equal(sum(shares), 100, `${values} gave ${shares}`);
    shares.forEach((share, i) => {
      assert.ok(Number.isInteger(share) && Math.abs(share - (values[i]! / total) * 100) < 1, `${values} gave ${shares}`);
      if (values[i] === 0) assert.equal(share, 0, "nothing is given a share of something");
    });
  }
});

test("a share that rounds to nothing is written as less than one percent, not as none", () => {
  assert.equal(shareText(0, 1400), "<1%");
  assert.equal(shareText(0, 0), "0%");
  assert.equal(shareText(62, 285000), "62%");
});

test("the smallest slices and everything past the sixth are folded into one last slice that says what it holds", () => {
  const named = (labels: string, values: number[]) => values.map((value, i) => ({ label: labels[i]!, value }));
  // Eight of a size: six under their own names, two folded.
  const eight = groupSlices(named("ABCDEFGH", [80, 70, 60, 50, 40, 30, 20, 10]));
  assert.deepEqual(eight.map((s) => s.label), ["A", "B", "C", "D", "E", "F", "Everything else"]);
  assert.deepEqual(eight.map((s) => s.other), [false, false, false, false, false, false, true]);
  assert.equal(eight.at(-1)!.value, 30);
  assert.deepEqual(eight.at(-1)!.holds.map((h) => h.label), ["G", "H"], "the names are kept");
  assert.equal(sum(eight.map((s) => s.value)), 360, "nothing is lost");

  // Given in any order, it is drawn largest first.
  assert.deepEqual(groupSlices(named("ABC", [10, 30, 20])).map((s) => s.label), ["B", "C", "A"]);

  // Under 2% is folded whatever its rank, and the folded slice is last even when it is not the smallest.
  const small = groupSlices(named("ABCDE", [600, 372, 10, 9, 9]));
  assert.deepEqual(small.map((s) => s.label), ["A", "B", "Everything else"]);
  assert.deepEqual(small[2]!.holds.map((h) => h.label), ["C", "D", "E"]);
  const big = groupSlices(named("ABCDEFGHIJ", [30, 10, 10, 10, 10, 10, 9, 9, 9, 9]));
  assert.equal(big.at(-1)!.label, "Everything else");
  assert.ok(big.at(-1)!.value > big[1]!.value, "larger than a named slice");
  assert.equal(big.findIndex((s) => s.other), big.length - 1, "and still last");

  // A share of 0.3% lands in the fold; exactly 2% does not.
  const tiny = groupSlices(named("ABC", [9670, 300, 30]));
  assert.deepEqual(tiny.map((s) => [s.label, s.other]), [["A", false], ["B", false], ["C", true]]);
  assert.deepEqual(groupSlices(named("AB", [98, 2])).map((s) => s.other), [false, false]);

  // Seven: six and the seventh. Folded alone, it keeps its own name ("Everything else" would say less) but is still the neutral, last slice.
  const seven = groupSlices(named("ABCDEFG", [70, 60, 50, 40, 30, 20, 10]));
  assert.equal(seven.length, 7);
  assert.deepEqual([seven[6]!.label, seven[6]!.other, seven[6]!.holds.length], ["G", true, 1]);

  // The limits can be set: four named and "Other".
  const four = groupSlices(named("ABCDEF", [50, 40, 30, 20, 10, 5]), { maxNamed: 4, otherLabel: "Other" });
  assert.deepEqual(four.map((s) => s.label), ["A", "B", "C", "D", "Other"]);

  // Things worth nothing are not slices; nothing at all is no slices.
  assert.deepEqual(groupSlices(named("ABC", [5, 0, 3])).map((s) => s.label), ["A", "C"]);
  assert.deepEqual(groupSlices(named("AB", [0, 0])), []);
  assert.deepEqual(groupSlices([]), []);
  // Six or fewer, none small: no fold.
  assert.ok(groupSlices(named("ABCDEF", [6, 5, 4, 3, 2, 1])).every((s) => !s.other));
  // The list given is not reordered in place.
  const given = named("AB", [1, 2]);
  groupSlices(given);
  assert.deepEqual(given.map((g) => g.label), ["A", "B"]);
});

/** What must be true of any donut with two or more slices drawn. */
function sound(values: number[], g: Geometry, { minArc = 3, gap = 2 } = {}): void {
  const drawn = g.slices.filter((s) => s.path !== "");
  assert.equal(drawn.length, values.filter((v) => v > 0).length);
  assert.equal(drawn[0]!.start, 0, "it starts at 12 o'clock");
  assert.equal(drawn.at(-1)!.end, TURN, "and closes exactly");
  drawn.forEach((s, k) => {
    assert.ok(s.end > s.start, "clockwise");
    if (k) assert.equal(s.start, drawn[k - 1]!.end, "each begins where the last ended");
    assert.ok(near(s.mid, (s.start + s.end) / 2));
    assert.ok(!/NaN|Infinity/.test(s.path), s.path);
    assert.ok(s.arc >= minArc - 1e-9, `a slice's inner edge is ${s.arc.toFixed(3)}px, under ${minArc}px (values ${values})`);
    assert.ok(near(s.arc, (s.innerTo - s.innerFrom) * g.inner));
    // The path is drawn from the same four corners: outer edge clockwise, inner edge back.
    const corners = [...s.path.matchAll(/(-?[\d.]+),(-?[\d.]+)(?=[ALZ])/g)].filter((_, i, all) => all.length === 6 ? [0, 2, 3, 5].includes(i) : true);
    const expected = [pointAt(g, s.outerFrom, g.outer), pointAt(g, s.outerTo, g.outer), pointAt(g, s.innerTo, g.inner), pointAt(g, s.innerFrom, g.inner)];
    assert.equal(corners.length, 4, s.path);
    corners.forEach((corner, i) => assert.ok(near(Number(corner[1]), expected[i]![0], 0.006) && near(Number(corner[2]), expected[i]![1], 0.006), `corner ${i} of ${s.path}`));
  });
  assert.ok(near(sum(drawn.map((s) => s.end - s.start)), TURN), "the angles add up to the whole circle");
  // The gap: between every pair of neighbours, the last and the first included, at the inner circle and at the outer.
  for (const [a, b] of ringPairs(drawn.length).flatMap(([a, b]) => (drawn.length === 2 ? [[a, b], [b, a]] : [[a, b]]))) {
    const [before, after] = [drawn[a!]!, drawn[b!]!];
    for (const [radius, to, from] of [[g.inner, before.innerTo, after.innerFrom], [g.outer, before.outerTo, after.outerFrom]] as const) {
      const [p, q] = [pointAt(g, to, radius), pointAt(g, from, radius)];
      const across = Math.hypot(p[0] - q[0], p[1] - q[1]);
      assert.ok(across >= gap - 1e-9, `the gap is ${across.toFixed(3)}px at radius ${radius}, under ${gap}px (values ${values})`);
      assert.ok(across <= gap + 1e-9, "and no wider: it is the same width across the ring");
    }
  }
}

test("slices run clockwise from 12 o'clock, and every one is wide enough to see with the same gap all round", () => {
  const opts = { size: 200, thick: 34 };
  // A 0.1% slice: widened to three pixels at the inner circle; the rest give up the room.
  const sliver = [999, 1];
  const g = sliceGeometry(sliver, opts);
  sound(sliver, g);
  assert.equal(g.inner, 66);
  assert.ok(near(g.slices[1]!.arc, 3), `the 0.1% slice's inner edge is ${g.slices[1]!.arc}px`);
  assert.ok(g.slices[1]!.end - g.slices[1]!.start > (1 / 1000) * TURN, "it is drawn wider than its share");
  assert.ok(!g.cramped);

  // The first slice is at the top right: clockwise from 12 o'clock.
  const quarters = sliceGeometry([1, 1, 1, 1], opts);
  sound([1, 1, 1, 1], quarters);
  const [x, y] = pointAt(quarters, quarters.slices[0]!.mid, quarters.outer);
  assert.ok(x > quarters.cx && y < quarters.cy);
  assert.ok(near(quarters.slices[1]!.start, TURN / 4));

  // Two slices have two gaps, both measured.
  sound([1, 1], sliceGeometry([1, 1], opts));
  sound([3, 1], sliceGeometry([3, 1], opts));
  // Many tiny slices beside one large one.
  const many = [100000, 1, 1, 1, 1, 1, 1];
  sound(many, sliceGeometry(many, opts));
  // Widening one slice can leave another too thin; it is widened in its turn.
  const cascade = [1000, 16, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
  sound(cascade, sliceGeometry(cascade, { size: 120, thick: 30 }), {});
  // Sizes the page uses, and other gaps and widths.
  for (const size of [96, 132, 160, 200, 240]) sound([62, 11, 8, 6, 3, 3, 7], sliceGeometry([62, 11, 8, 6, 3, 3, 7], { size, thick: Math.round(size * 0.17) }));
  sound([5, 4, 0.01], sliceGeometry([5, 4, 0.01], { size: 200, thick: 34, gap: 3, minArc: 5 }), { gap: 3, minArc: 5 });
  // Slices of nothing are skipped, and keep their place in the list.
  const holes = sliceGeometry([0, 2, 0, 1], opts);
  sound([0, 2, 0, 1], holes);
  assert.deepEqual(holes.slices.map((s) => s.path === ""), [true, false, true, false]);

  const random = seeded(7);
  for (let run = 0; run < 500; run++) {
    const values = Array.from({ length: 2 + Math.floor(random() * 6) }, () => Math.floor(random() ** 4 * 100000) + 1);
    const size = 96 + Math.floor(random() * 200);
    sound(values, sliceGeometry(values, { size, thick: Math.round(size * 0.17) }));
  }
});

test("one slice alone is a whole ring, and nothing at all draws nothing", () => {
  const one = sliceGeometry([4592], { size: 200, thick: 34 });
  const ring = one.slices[0]!;
  assert.deepEqual([ring.start, ring.end], [0, TURN]);
  assert.ok(near(ring.arc, TURN * 66));
  // Two closed circles (outer one way, inner the other, so the middle is a hole), each of two half-turns: no arc from a point to itself.
  const arcs = [...ring.path.matchAll(/([\d.]+),([\d.]+)A[\d.]+,[\d.]+ 0 1 [01] ([\d.]+),([\d.]+)/g)];
  assert.equal(ring.path.match(/M/g)!.length, 2);
  assert.equal(ring.path.match(/Z/g)!.length, 2);
  assert.equal(ring.path.match(/A/g)!.length, 4);
  assert.ok(arcs.length >= 2 && arcs.every((arc) => arc[1] !== arc[3] || arc[2] !== arc[4]), ring.path);
  assert.deepEqual(ring.path.match(/ 0 1 ([01]) /g)!.map((s) => s.trim().at(-1)), ["1", "1", "0", "0"]);

  // The only thing with a value among things with none is still the whole ring.
  const among = sliceGeometry([0, 12, 0], { size: 200, thick: 34 });
  assert.deepEqual(among.slices.map((s) => s.path === ""), [true, false, true]);
  assert.equal(among.slices[1]!.end, TURN);

  for (const values of [[0, 0, 0], []]) {
    const none = sliceGeometry(values, { size: 200, thick: 34 });
    assert.ok(none.slices.every((s) => s.path === "" && s.arc === 0));
    assert.equal(none.slices.length, values.length);
    assert.ok(!none.cramped);
  }
});

test("more slices than fit at a visible width are shared out equally and flagged", () => {
  const g = sliceGeometry(Array.from({ length: 200 }, () => 1), { size: 96, thick: 16 });
  assert.ok(g.cramped);
  assert.equal(g.slices.at(-1)!.end, TURN);
  assert.ok(g.slices.every((s) => !/NaN/.test(s.path) && s.innerTo >= s.innerFrom));
  // What the page draws (seven at most, at its smallest size) is nowhere near that.
  assert.ok(!sliceGeometry([1, 1, 1, 1, 1, 1, 1], { size: 96, thick: 16 }).cramped);
});

test("amounts that are negative or not numbers are refused, not drawn", () => {
  for (const bad of [-1, NaN, Infinity, -Infinity]) {
    assert.throws(() => largestRemainder([1, bad]), RangeError);
    assert.throws(() => groupSlices([{ label: "A", value: 1 }, { label: "B", value: bad }]), RangeError);
    assert.throws(() => sliceGeometry([1, bad], { size: 200, thick: 34 }), RangeError);
  }
  // The refusal does not repeat what it was given.
  assert.throws(() => largestRemainder([-123456]), (e: Error) => !e.message.includes("123456"));
  // A ring needs a hole and a width.
  assert.throws(() => sliceGeometry([1], { size: 200, thick: 100 }), RangeError);
  assert.throws(() => sliceGeometry([1], { size: 0, thick: 0 }), RangeError);
});

test("a label with no room is dropped, never drawn over another or off the edge", () => {
  const bounds = { x: 0, y: 0, width: 300, height: 200 };
  const box = (x: number, y: number, width = 60, height = 14) => ({ x, y, width, height });
  // In order of importance: the second overlaps the first and goes; the third is clear of both.
  assert.deepEqual(keepLabels([box(10, 10), box(40, 16), box(10, 40)], bounds), [true, false, true]);
  // Touching is too close: two pixels are kept between them.
  assert.deepEqual(keepLabels([box(10, 10), box(71, 10)], bounds), [true, false]);
  assert.deepEqual(keepLabels([box(10, 10), box(72, 10)], bounds), [true, true]);
  // One that was dropped takes up no room: the next is judged against what was kept.
  assert.deepEqual(keepLabels([box(10, 10), box(71, 10), box(74, 10)], bounds), [true, false, true]);
  // Off any edge, or not yet measured.
  assert.deepEqual(keepLabels([box(-1, 10), box(250, 10), box(10, 190), box(10, 10, 0, 0)], bounds), [false, false, false, false]);
  // Ranked: once one has no room, nothing less important is kept, though it would fit.
  assert.deepEqual(keepLabels([box(10, 10), box(40, 16), box(10, 40)], bounds, { ranked: true }), [true, false, false]);
  assert.deepEqual(keepLabels([box(-5, 10), box(10, 40)], bounds, { ranked: true }), [false, false]);
  assert.deepEqual(keepLabels([box(10, 10), box(10, 40)], bounds, { ranked: true }), [true, true]);
  // Clear of what is already there, and of the chart itself: a corner inside the circle is not clear.
  assert.deepEqual(keepLabels([box(10, 10)], bounds, { avoid: [box(20, 20)] }), [false]);
  const ring = { cx: 150, cy: 100, radius: 60 };
  assert.deepEqual(keepLabels([box(100, 30), box(215, 93), box(120, 93), box(196, 40)], bounds, { ring }), [false, true, false, true]);
});

test("with textures on, no two neighbours round the ring look the same", () => {
  for (let count = 2; count <= 9; count++) {
    for (const [a, b] of ringPairs(count)) assert.notEqual(hatchOf(a, count), hatchOf(b, count), `slices ${a} and ${b} of ${count}`);
  }
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => hatchOf(i, 5)), [0, 1, 0, 1, 2]);
  assert.equal(hatchOf(0, 1), 0);
});
