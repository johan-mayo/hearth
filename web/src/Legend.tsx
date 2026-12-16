import type { CSSProperties } from "react";
import type { ChartSlice } from "./slices.ts";

/** A slice's colour as a square; with a texture, the same lines the slice is drawn with. */
function swatch(s: ChartSlice): CSSProperties {
  if (!s.hatch) return { background: s.color };
  return { background: `repeating-linear-gradient(${s.hatch === 1 ? 135 : 45}deg, var(--surface) 0 2px, ${s.color} 2px 6px)` };
}

/**
 * What each slice of a chart is: its colour, its name, its amount and its share, in the same
 * clockwise order as the slices. A slice that stands for several things says which underneath.
 *
 * It is kept from a screen reader, because the table of the <Donut> it goes beside has just said the same thing.
 */
export function Legend({ slices }: { slices: ChartSlice[] }) {
  const shown = slices.filter((s) => s.value > 0);
  if (!shown.length) return null;
  return (
    <ol className="slices" aria-hidden="true">
      {shown.map((s, i) => (
        <li key={i}>
          <i className="slice-swatch" style={swatch(s)} />
          <span className="slice-name">{s.label}{s.note && <small>{s.note}</small>}</span>
          <b className="num">{s.amount}</b>
          <span className="slice-share num">{s.share}</span>
        </li>
      ))}
    </ol>
  );
}
