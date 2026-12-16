import { useId, useLayoutEffect, useRef, useState } from "react";
import { RULER, useRuler } from "./charts.tsx";
import { keepLabels, pointAt, sliceGeometry } from "./donut.ts";
import type { ChartSlice } from "./slices.ts";

/** Only a slice this large (in percent) is named beside the chart; the legend names them all. */
const LABEL_FROM = 8;

/**
 * Parts of a whole as a ring, clockwise from 12 o'clock in the order given, with up to two lines
 * of text in the middle. It is drawn in real pixels at the width it has, so the gap between
 * slices and the least width of a slice are what they say (see sliceGeometry).
 *
 * Colour is never the only thing that tells the slices apart: the chart's name lists every slice
 * with its amount and share, each slice says the same when pointed at, the same figures are in a
 * table for a screen reader, and a <Legend> belongs beside it. `labels` also names the larger
 * slices next to the ring, largest first, where there is room: a label that would run into
 * another, into the ring or off the edge is left out, never drawn over anything.
 *
 * There is nothing here to operate, so it does not take the keyboard.
 */
export function Donut({ name, slices, size = 200, centre, labels = false, empty = "Nothing to show yet." }: {
  name: string; slices: ChartSlice[]; size?: number; centre?: [string, string?]; labels?: boolean; empty?: string;
}) {
  const [ref, { width, em, digit }] = useRuler<HTMLDivElement>();
  // Patterns are looked up by id across the whole page, so each chart's are its own.
  const uid = useId().replace(/[^\w-]/g, "");
  const texts = useRef<(SVGTextElement | null)[]>([]);
  const [kept, setKept] = useState<boolean[]>([]);

  const shown = slices.filter((s) => s.value > 0);
  // Room for the names: beside the ring if the tile is wide enough to have any, and a line above and below.
  const ring = Math.max(Math.min(size, width), 96);
  const named = labels && shown.length > 1;
  const [wide, tall] = [named ? Math.max(width, ring) : ring, ring + (named ? Math.max(44, Math.ceil(em * 3.7)) : 0)];
  const thick = Math.max(Math.round(ring * 0.17), 16);
  const g = sliceGeometry(shown.map((s) => s.value), { size: ring, thick });
  const [dx, dy] = [(wide - ring) / 2, (tall - ring) / 2];
  const centred = { cx: g.cx + dx, cy: g.cy + dy };
  const callouts = named ? shown.map((s, i) => ({ s, i, shape: g.slices[i]! })).filter(({ s }) => s.percent >= LABEL_FROM) : [];
  // The words in the middle are never wider than the hole: as large as the type scale says, unless that would not fit.
  const fit = (text: string, token: string, em: number, room: number) => `min(var(${token}), ${(room / Math.max(text.length * em, 1)).toFixed(1)}px)`;
  const hole = 2 * g.inner - 14;
  const layout = `${width}|${size}|${em}|${digit}|${shown.map((s) => `${s.label}:${s.share}`).join("|")}`;

  useLayoutEffect(() => {
    if (!callouts.length || width === 0) { setKept([]); return; }
    // The largest slices get first call on the room, and a slice is named only if every larger one is.
    const order = callouts.map((_, k) => k).sort((a, b) => callouts[b]!.s.value - callouts[a]!.s.value);
    const boxes = order.map((k) => texts.current[k]?.getBBox() ?? { x: 0, y: 0, width: 0, height: 0 });
    const fits = keepLabels(boxes, { x: 0, y: 0, width: wide, height: tall }, { ring: { ...centred, radius: g.outer }, ranked: true });
    const next: boolean[] = [];
    order.forEach((k, at) => { next[k] = fits[at]!; });
    setKept(next);
    // `layout` stands for everything the positions are worked out from: the width, the size, how large the writing is and the slices.
  }, [layout]);

  const said = shown.length ? `${name}. ${shown.map((s) => `${s.label} ${s.amount}, ${s.share}`).join("; ")}.` : `${name}. ${empty}`;
  return (
    <div ref={ref} className="donut" style={{ flexBasis: named ? size + 208 : size }}>
      {RULER}
      {width > 0 && (
        <svg width={wide} height={tall} role="img" aria-label={said}>
          {shown.some((s) => s.hatch) && (
            <defs>
              {shown.map((s, i) => s.hatch ? (
                // Lines of the tile's colour, 2px wide, across the slice's own colour.
                <pattern key={i} id={`${uid}-${i}`} width={6} height={6} patternUnits="userSpaceOnUse" patternTransform={`rotate(${s.hatch === 1 ? 45 : -45})`}>
                  <rect width={6} height={6} style={{ fill: s.color }} />
                  <rect width={2} height={6} className="donut-hatch" />
                </pattern>
              ) : null)}
            </defs>
          )}
          <g transform={`translate(${dx},${dy})`}>
            {shown.length === 0 && <path className="donut-none" d={sliceGeometry([1], { size: ring, thick }).slices[0]!.path} fillRule="evenodd" />}
            {shown.map((s, i) => (
              <path key={i} d={g.slices[i]!.path} fillRule="evenodd" {...(s.hatch ? { fill: `url(#${uid}-${i})` } : { style: { fill: s.color } })}>
                <title>{`${s.label}: ${s.amount} (${s.share})`}</title>
              </path>
            ))}
          </g>
          {callouts.map(({ s, shape }, k) => {
            const side = Math.sin(shape.mid);
            // Above and below the ring a name is centred on its line; to either side it reads away from the ring.
            const anchor = side > 0.25 ? "start" : side < -0.25 ? "end" : "middle";
            const [from, elbow] = [pointAt(centred, shape.mid, g.outer + 4), pointAt(centred, shape.mid, g.outer + 11)];
            const [x, y] = pointAt(centred, shape.mid, g.outer + (anchor === "middle" ? 13 + em * 0.65 : 15));
            return (
              <g key={k} className="donut-label" style={{ visibility: kept[k] ? "visible" : "hidden" }}>
                <line x1={from[0]} y1={from[1]} x2={elbow[0]} y2={elbow[1]} />
                <text ref={(el) => { texts.current[k] = el; }} x={x} y={y} textAnchor={anchor} dominantBaseline="central">
                  {s.label} <tspan>{s.share}</tspan>
                </text>
              </g>
            );
          })}
          {centre && <text className="donut-figure" x={centred.cx} y={centred.cy} dy={centre[1] ? "-0.1em" : "0.35em"} textAnchor="middle" style={{ fontSize: fit(centre[0], "--fs-5", 0.62, hole) }}>{centre[0]}</text>}
          {centre?.[1] && <text className="donut-caption" x={centred.cx} y={centred.cy} dy="1.5em" textAnchor="middle" style={{ fontSize: fit(centre[1], "--fs-1", 0.56, hole * 0.88) }}>{centre[1]}</text>}
        </svg>
      )}
      {/* The same figures for a screen reader. A table ignores a width narrower than its content, so the clipping box is a wrapper. */}
      {shown.length > 0 && (
        <div className="sr"><table>
          <caption>{name}</caption>
          <thead><tr><th scope="col">Part</th><th scope="col">Amount</th><th scope="col">Share</th></tr></thead>
          <tbody>{shown.map((s, i) => <tr key={i}><th scope="row">{s.label}{s.note && ` (${s.note})`}</th><td>{s.amount}</td><td>{s.share}</td></tr>)}</tbody>
        </table></div>
      )}
    </div>
  );
}
