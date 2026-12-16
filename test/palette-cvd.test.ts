// Whether the slices of a chart can be told apart, by someone who is colour-blind as well as by
// someone who is not. The colours are read from web/src/styles.css (light, and dark both ways it
// is written) and the order each kind of chart takes them in from web/src/slices.ts; so this fails
// if either is edited badly.
//
// The rule, for every set in both themes:
//  - any two slices that can be side by side are at least ΔE 8 apart under simulated protanopia,
//    deuteranopia and tritanopia (each at full severity), and at least ΔE 15 apart to full colour
//    vision. "Side by side" is neighbours in the set's order and the last against the first, for
//    a chart of any length from two slices up to the whole set (a month with three categories
//    closes its ring third against first);
//  - the neutral slice ("Everything else") can land beside any of them, so it is held to the same
//    against every colour of a set that has one;
//  - every slice is at least 3:1 against the tile it is drawn on.
// A set marked `hatch: true` in slices.ts is let off the colour-blind part only: its chart draws
// every other slice with lines across it instead. 6 to 8 is not accepted without that.
//
// ΔE here is the distance in OKLab × 100 and the simulation is Machado et al. (2009): see
// test/helpers/cvd.ts. They are the ones the design mockup's validator uses, so figures agree with
// its report; the mockup's validator does not hold tritanopia to the rule, and this does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { themes } from "./helpers/css.ts";
import { contrast, DEFICIENCIES, deltaE, linear, oklab, ringPairs, simulate, worstDeltaE } from "./helpers/cvd.ts";
import { chartSlices, OTHER_SLICE, SLICE_SETS, sliceColor, type SliceSet } from "../web/src/slices.ts";

const CVD_FLOOR = 8, NORMAL_FLOOR = 15, CONTRAST_FLOOR = 3;

/** Everything wrong with a ramp and the sets drawn from it, in words. Nothing wrong is an empty list. */
function failures(ramp: ReadonlyMap<string, string>, sets: Record<string, SliceSet>): string[] {
  const wrong: string[] = [];
  const surface = ramp.get("--surface")!;
  const hex = (token: string) => {
    const value = ramp.get(token);
    if (!value) throw new Error(`${token} is not a colour in this theme`);
    return value;
  };
  for (const [name, set] of Object.entries(sets)) {
    const pairs = new Map<string, [string, string]>();
    for (let length = 2; length <= set.colors.length; length++) {
      for (const [a, b] of ringPairs(length)) pairs.set([a, b].sort().join("-"), [set.colors[a]!, set.colors[b]!]);
    }
    if (set.other) for (const token of set.colors) pairs.set(`${token}-other`, [token, set.other]);
    for (const [a, b] of pairs.values()) {
      const [seen, worst] = [deltaE(hex(a), hex(b)), worstDeltaE(hex(a), hex(b))];
      if (seen < NORMAL_FLOOR) wrong.push(`${name}: ${a} and ${b} are ΔE ${seen.toFixed(1)} apart to full colour vision, under ${NORMAL_FLOOR}`);
      if (worst.deltaE < CVD_FLOOR && !set.hatch) wrong.push(`${name}: ${a} and ${b} are ΔE ${worst.deltaE.toFixed(1)} apart under ${worst.kind}opia, under ${CVD_FLOOR}`);
    }
    for (const token of [...set.colors, ...(set.other ? [set.other] : [])]) {
      const ratio = contrast(hex(token), surface);
      if (ratio < CONTRAST_FLOOR) wrong.push(`${name}: ${token} is ${ratio.toFixed(2)}:1 on a tile, under ${CONTRAST_FLOOR}:1`);
    }
  }
  return wrong;
}

test("the measure agrees with the design's palette validator", () => {
  // Figures from the mockup's own report (NOTES.md): its blue and orchid are 7.6 apart to a protanope, its amber and orchid 4.6 to a tritanope.
  assert.equal(deltaE("#3b8ef3", "#cc68c5", "protan").toFixed(1), "7.6");
  assert.equal(deltaE("#bc8219", "#cc68c5", "tritan").toFixed(1), "4.6");
  assert.equal(deltaE("#bc8219", "#cc68c5").toFixed(1), "24.1");
  assert.deepEqual(worstDeltaE("#3b8ef3", "#cc68c5").kind, "protan");
  // What does not change: a colour is no distance from itself, white and black look the same to everyone, and the scale of contrast is the usual one.
  assert.equal(deltaE("#2594fb", "#2594FB"), 0);
  for (const kind of DEFICIENCIES) {
    assert.ok(deltaE("#ffffff", "#000000", kind) > 99.9);
    assert.ok(simulate(linear("#ffffff"), kind).every((channel) => Math.abs(channel - 1) < 1e-4));
    assert.ok(Math.hypot(...oklab(simulate(linear("#808080"), kind)).slice(1)) < 0.001, "grey stays grey");
  }
  assert.ok(Math.abs(contrast("#000000", "#ffffff") - 21) < 1e-9);
  assert.throws(() => linear("#fff"), RangeError);
  assert.throws(() => linear("rebeccapurple"), RangeError);
  assert.deepEqual(ringPairs(1), []);
  assert.deepEqual(ringPairs(2), [[0, 1]]);
  assert.deepEqual(ringPairs(4), [[0, 1], [1, 2], [2, 3], [3, 0]]);
});

for (const [name, tokens] of Object.entries(themes)) {
  test(`${name}: every set of slices keeps its neighbours apart, colour-blind or not, and stands out from the tile`, () => {
    assert.deepEqual(failures(tokens, SLICE_SETS), []);
  });
}

test("no set leans on texture today, and the sets are the ones the charts use", () => {
  // If a set is ever marked `hatch`, that is a decision to look at: its chart changes how it is drawn.
  assert.deepEqual(Object.entries(SLICE_SETS).filter(([, set]) => set.hatch).map(([name]) => name), []);
  assert.deepEqual(Object.keys(SLICE_SETS).sort(), ["category", "holdings", "inOut", "kind", "who"]);
  assert.deepEqual(Object.values(SLICE_SETS).map((set) => set.colors.length), [6, 5, 3, 2, 3]);
  assert.equal(OTHER_SLICE, "--s7");
  for (const [name, set] of Object.entries(SLICE_SETS)) {
    assert.equal(new Set(set.colors).size, set.colors.length, `${name} uses a colour twice`);
    assert.ok(!(set.colors as readonly string[]).includes(OTHER_SLICE), `${name} uses the neutral slice as a colour`);
    for (const token of set.colors) assert.match(token, /^--s[1-6]$/);
  }
});

test("a chart's slices take the set's colours in order, the folded slice is neutral, and the shares add up", () => {
  const slices = [
    { label: "Housing", value: 285000, other: false, holds: [] },
    { label: "Car loan", value: 50000, other: false, holds: [] },
    { label: "Groceries", value: 37100, other: false, holds: [] },
    { label: "Everything else", value: 1400, other: true, holds: [{ label: "Phone", value: 900 }, { label: "Gas", value: 500 }] },
  ];
  const drawn = chartSlices("category", slices, (cents) => `$${cents / 100}`);
  assert.deepEqual(drawn.map((s) => s.color), ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s7)"]);
  assert.equal(drawn.reduce((sum, s) => sum + s.percent, 0), 100);
  // 76.3, 13.4, 9.9 and 0.4: something there is never written as "0%".
  assert.deepEqual(drawn.map((s) => s.share), ["76%", "14%", "10%", "<1%"]);
  assert.deepEqual(drawn.map((s) => s.amount), ["$2850", "$500", "$371", "$14"]);
  assert.deepEqual(drawn.map((s) => s.note), [undefined, undefined, undefined, "Phone, Gas"]);
  assert.ok(drawn.every((s) => s.hatch === 0), "no texture unless the set asks for it");
  // One thing folded alone keeps its name and needs no note.
  assert.equal(chartSlices("holdings", [{ label: "CASH", value: 5, other: true, holds: [{ label: "CASH", value: 5 }] }], String)[0]!.note, undefined);
  assert.equal(sliceColor("kind", 1), "var(--s4)");
  assert.equal(sliceColor("who", 2, true), "var(--s7)");
  assert.deepEqual(chartSlices("who", [], String), []);
});

test("a bad palette fails: the check is not one that anything passes", () => {
  const light = themes.light;
  const withRamp = (...ramp: string[]) => new Map([...light, ...ramp.map((value, i) => [`--s${i + 1}`, value] as [string, string])]);

  // The mockup's own colours in the mockup's own order for "Who paid" (blue, amber, orchid): the 7.6 this batch is here to fix.
  const mockup = withRamp("#3B8EF3", "#E76444", "#937BF1", "#BC8219", "#CC68C5", "#47A031", "#6B7785");
  const mockupWho = failures(mockup, { who: { colors: ["--s1", "--s4", "--s5"], hatch: false } });
  assert.equal(mockupWho.length, 2, mockupWho.join("\n"));
  assert.match(mockupWho[0]!, /^who: --s4 and --s5 are ΔE 4\.6 apart under tritanopia, under 8$/);
  assert.match(mockupWho[1]!, /^who: --s5 and --s1 are ΔE 7\.6 apart under protanopia, under 8$/);
  // The same set marked for texture is let off that, and only that.
  assert.deepEqual(failures(mockup, { who: { colors: ["--s1", "--s4", "--s5"], hatch: true } }), []);

  // Today's ramp in a careless order: amber beside green, which a red-green colour-blind eye cannot tell apart.
  const careless = failures(light, { bad: { colors: ["--s1", "--s2", "--s6"], hatch: false } });
  assert.ok(careless.some((line) => /--s2 and --s6 are ΔE [12]\.\d apart under protanopia/.test(line)), careless.join("\n"));

  // A red and a green of the kind that are picked by eye.
  const byEye = failures(withRamp("#D94A3A", "#5E9B2E"), { bad: { colors: ["--s1", "--s2"], hatch: false } });
  assert.ok(byEye.some((line) => /deutanopia/.test(line)), byEye.join("\n"));

  // Two blues nobody could tell apart: no texture excuses that.
  const twins = failures(withRamp("#2594FB", "#2B90F0"), { bad: { colors: ["--s1", "--s2"], hatch: true } });
  assert.ok(twins.some((line) => /full colour vision/.test(line)), twins.join("\n"));

  // A slice too pale for the tile.
  const pale = failures(withRamp("#BBD9F7", "#C38823"), { bad: { colors: ["--s1", "--s2"], hatch: false } });
  assert.ok(pale.some((line) => /--s1 is 1\.\d\d:1 on a tile/.test(line)), pale.join("\n"));

  // A grey that is lost beside one of the colours it can land next to.
  const grey = failures(withRamp("#2594FB", "#C38823", "#6E56DA", "#E56445", "#D066C9", "#359B37", "#B08A4A"), { bad: { colors: ["--s1", "--s2"], other: "--s7", hatch: false } });
  assert.ok(grey.some((line) => /--s2 and --s7/.test(line)), grey.join("\n"));

  // A colour that is not a colour is an error, not a pass.
  assert.throws(() => failures(withRamp("blue", "#C38823"), { bad: { colors: ["--s1", "--s2"], hatch: false } }), RangeError);
  assert.throws(() => failures(light, { bad: { colors: ["--s1", "--s9" as "--s1"], hatch: false } }), /--s9 is not a colour/);
});
