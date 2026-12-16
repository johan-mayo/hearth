// The colours the page is drawn in (web/src/styles.css), checked as numbers: the dark theme is
// written twice (for a dark system with nothing chosen, and for Dark chosen in Settings) and the
// two must not drift; and what is read or found by eye has the contrast to be read or found.
import { test } from "node:test";
import assert from "node:assert/strict";
import { css, darkAuto, darkChosen, light, themes } from "./helpers/css.ts";
import { linear, oklab } from "./helpers/cvd.ts";

function luminance(hex: string): number {
  assert.match(hex, /^#[0-9a-f]{6}$/i, `${hex} is not a six-digit colour`);
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
/** WCAG 2 contrast ratio of two opaque colours. */
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

test("the contrast sum is the standard one", () => {
  assert.equal(contrast("#000000", "#ffffff"), 21);
  assert.equal(contrast("#ffffff", "#ffffff"), 1);
  assert.ok(Math.abs(contrast("#767676", "#ffffff") - 4.54) < 0.01);
  assert.ok(Math.abs(contrast("#0B5FC0", "#FFFFFF") - 6.15) < 0.01); // the figure the design was given
});

test("light and dark are told apart by the three blocks the page relies on", () => {
  assert.equal(light.get("color-scheme"), "light");
  assert.equal(darkAuto.get("color-scheme"), "dark");
  assert.equal(darkChosen.get("color-scheme"), "dark");
  // The only dark media query is the one that sets the tokens: no rule elsewhere follows the system behind the switch's back.
  assert.equal(css.split("prefers-color-scheme").length - 1, 1);
  assert.doesNotMatch(css, /light-dark\(/);
});

test("both dark blocks set every themed token, and set it the same", () => {
  const names = [...light.keys()].sort();
  assert.ok(names.length >= 25, "the light block is where every themed token is");
  for (const needed of ["--page", "--surface", "--ink", "--ink-2", "--rule", "--soft", "--field-edge", "--accent", "--on-accent", "--link", "--focus", "--hero", "--good", "--warning", "--critical", "--warning-surface", "--chip-good", "--chip-bad", "--s1", "--s2", "--s3", "--s4", "--s5", "--s6", "--s7"]) {
    assert.ok(light.has(needed), `${needed} is missing from the light block`);
  }
  assert.deepEqual([...darkAuto.keys()].sort(), names, "dark (system) sets other names than light");
  assert.deepEqual([...darkChosen.keys()].sort(), names, "dark (chosen) sets other names than light");
  assert.deepEqual([...darkChosen], [...darkAuto], "the two dark blocks differ");
  // A dark theme that is the light one would pass everything above.
  assert.notEqual(darkAuto.get("--page"), light.get("--page"));
  assert.ok(luminance(darkAuto.get("--page")!) < 0.05 && luminance(light.get("--page")!) > 0.7);
});

test("what does not change with the theme is set once, outside the themed blocks", () => {
  const fixed = [...css.matchAll(/(?:^|\})\s*:root\s*\{([^{}]*)\}/g)].map((m) => m[1]!);
  assert.equal(fixed.length, 2, "one :root block for the light theme, one for what is the same in both");
  for (const name of ["--series-1", "--bar-neutral", "--radius", "--tile-radius", "--fs-1", "--fs-7"]) {
    assert.ok(fixed[1]!.includes(`${name}:`), `${name} is not in the shared block`);
    assert.ok(!light.has(name) && !darkAuto.has(name), `${name} is in a themed block`);
  }
  // Existing charts follow the theme through the slices.
  assert.match(fixed[1]!, /--series-1:\s*var\(--s1\);\s*--bar-neutral:\s*var\(--s7\)/);
  assert.match(fixed[1]!, /--tile-radius:\s*16px/);
  assert.match(fixed[1]!, /font-family:\s*system-ui/); // system fonts only
  assert.doesNotMatch(css, /@font-face|@import|url\(\s*["']?(?:https?:)?\/\//i);
});

for (const [name, t] of Object.entries(themes)) {
  const on = (token: string, surface: string) => contrast(t.get(token)!, t.get(surface)!);
  test(`contrast, ${name}`, () => {
    // Text, in every colour text is written in, on a tile and on the page.
    for (const text of ["--ink", "--ink-2", "--link", "--good", "--critical"]) {
      for (const surface of ["--surface", "--page"]) assert.ok(on(text, surface) >= 4.5, `${text} on ${surface}: ${on(text, surface).toFixed(2)}`);
    }
    assert.ok(on("--on-accent", "--accent") >= 4.5, `--on-accent on --accent: ${on("--on-accent", "--accent").toFixed(2)}`);
    // The pressed half of a toggle and the tab you are on: the tile's colour written on ink.
    assert.ok(on("--surface", "--ink") >= 4.5);
    // Text on the tints it can sit on: a warning, and the softer fill inside a tile.
    for (const text of ["--ink", "--ink-2"]) assert.ok(on(text, "--soft") >= 4.5, `${text} on --soft: ${on(text, "--soft").toFixed(2)}`);
    assert.ok(on("--ink", "--warning-surface") >= 4.5);
    assert.ok(on("--ink", "--hero") >= 4.5 && on("--ink-2", "--hero") >= 4.5);
    assert.ok(on("--good", "--chip-good") >= 4.5 && on("--critical", "--chip-bad") >= 4.5);
    // What has to be seen to be found: the edge of a field, the focus ring, a warning sign, an accent edge.
    assert.ok(on("--field-edge", "--surface") >= 3, `--field-edge on a tile: ${on("--field-edge", "--surface").toFixed(2)}`);
    assert.ok(on("--field-edge", "--page") >= 3, `--field-edge on the page: ${on("--field-edge", "--page").toFixed(2)}`);
    for (const surface of ["--surface", "--page"]) {
      assert.ok(on("--focus", surface) >= 3, `--focus on ${surface}: ${on("--focus", surface).toFixed(2)}`);
      assert.ok(on("--warning", surface) >= 3, `--warning on ${surface}: ${on("--warning", surface).toFixed(2)}`);
      assert.ok(on("--accent", surface) >= 3);
    }
    // Each slice of a chart against the tile it is drawn on.
    for (let n = 1; n <= 7; n++) assert.ok(on(`--s${n}`, "--surface") >= 3, `--s${n} on a tile: ${on(`--s${n}`, "--surface").toFixed(2)}`);
    // The large tile is a shade off the others, and has a chart, links and figures of its own.
    for (let n = 1; n <= 7; n++) assert.ok(on(`--s${n}`, "--hero") >= 3, `--s${n} on the large tile: ${on(`--s${n}`, "--hero").toFixed(2)}`);
    for (const text of ["--link", "--good", "--critical"]) assert.ok(on(text, "--hero") >= 4.5, `${text} on --hero: ${on(text, "--hero").toFixed(2)}`);
    for (const edge of ["--focus", "--field-edge"]) assert.ok(on(edge, "--hero") >= 3, `${edge} on --hero: ${on(edge, "--hero").toFixed(2)}`);
    // A bar against its own track: how full a budget is, and how far a category moved.
    for (const bar of ["--good", "--critical", "--warning", "--ink-2"]) assert.ok(on(bar, "--soft") >= 3, `${bar} on --soft: ${on(bar, "--soft").toFixed(2)}`);
    for (const text of ["--ink-2", "--link"]) assert.ok(on(text, "--warning-surface") >= 4.5, `${text} on --warning-surface: ${on(text, "--warning-surface").toFixed(2)}`);
    // Six of them are colours and the seventh is a grey; none is so light or so dark that it stops reading as a slice.
    // (The bands and the floor are the ones the design's palette validator uses. Which slices may sit side by side is test/palette-cvd.test.ts.)
    const [lo, hi] = name === "light" ? [0.43, 0.78] : [0.48, 0.7];
    const ramp = [1, 2, 3, 4, 5, 6, 7].map((n) => t.get(`--s${n}`)!);
    assert.equal(new Set(ramp.map((hex) => hex.toLowerCase())).size, 7, "two slices are the same colour");
    ramp.forEach((hex, i) => {
      const [lightness, a, b] = oklab(linear(hex));
      const chroma = Math.hypot(a, b);
      assert.ok(lightness >= lo && lightness <= hi, `--s${i + 1} lightness ${lightness.toFixed(3)} is outside ${lo} to ${hi}`);
      if (i < 6) assert.ok(chroma >= 0.1, `--s${i + 1} is too grey to be a colour: chroma ${chroma.toFixed(3)}`);
      else assert.ok(chroma <= 0.05, `--s7 is the neutral slice and should be grey: chroma ${chroma.toFixed(3)}`);
    });
  });
}
