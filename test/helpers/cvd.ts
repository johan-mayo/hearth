// Colour as a colour-blind eye sees it, and how far apart two colours are. No dependencies.
//
// The simulation is Machado, Oliveira & Fernandes (2009), "A Physiologically-based Model for
// Simulation of Color Vision Deficiency", at severity 1.0 (full protanopia, deuteranopia and
// tritanopia): one 3×3 matrix for each, applied to linear RGB and clamped to the screen's range.
// The distance is the straight-line distance in OKLab, times 100 (so "ΔE 8" is 0.08 in OKLab).
// Both are the same as in the palette validator the design mockup was checked with, so the numbers
// agree with its report.
// It is not CIE76 or CIEDE2000: figures from those are on another scale and cannot be compared.

export type Deficiency = "protan" | "deutan" | "tritan";
export const DEFICIENCIES: readonly Deficiency[] = ["protan", "deutan", "tritan"];
type Triple = [number, number, number];

const MACHADO: Record<Deficiency, [Triple, Triple, Triple]> = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
  tritan: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.3039]],
};

/** "#3b8ef3" to linear RGB, each channel 0 to 1. Anything but six hex digits is refused: a bad colour must fail a check, not slip through it as NaN. */
export function linear(hex: string): Triple {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new RangeError(`Not a six-digit colour: ${hex}`);
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as Triple;
}

/** Linear RGB as someone with the deficiency would see it. */
export function simulate(rgb: Triple, kind: Deficiency): Triple {
  return MACHADO[kind].map((row) => Math.max(0, Math.min(1, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2]))) as Triple;
}

/** Linear RGB to OKLab (Björn Ottosson, 2020). */
export function oklab([r, g, b]: Triple): Triple {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

/** How far apart two colours look: OKLab distance × 100, to full colour vision or with one deficiency. */
export function deltaE(a: string, b: string, kind?: Deficiency): number {
  const [x, y] = [a, b].map((hex) => oklab(kind ? simulate(linear(hex), kind) : linear(hex))) as [Triple, Triple];
  return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

/** The least of the three colour-blind distances between two colours, and which deficiency it is under. */
export function worstDeltaE(a: string, b: string): { deltaE: number; kind: Deficiency } {
  return DEFICIENCIES.map((kind) => ({ deltaE: deltaE(a, b, kind), kind })).reduce((worst, next) => (next.deltaE < worst.deltaE ? next : worst));
}

/** WCAG 2 contrast ratio of two opaque colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [a, b].map((hex) => { const [r, g, bl] = linear(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; }).sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Every pair of neighbours round a ring of this many slices, the last and the first included. Two slices touch twice but are one pair. */
export function ringPairs(n: number): [number, number][] {
  if (n < 2) return [];
  if (n === 2) return [[0, 1]];
  return Array.from({ length: n }, (_, i) => [i, (i + 1) % n] as [number, number]);
}
