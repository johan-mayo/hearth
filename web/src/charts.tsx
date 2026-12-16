import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { keepBetween, labelEvery, wordsWidth, type Ruler } from "./axis.ts";
import { money, moneyCompact } from "./format.ts";

/** The width of an element, kept up to date, so that a chart can be drawn in real pixels. 0 until it has been measured. */
export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current!;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    setWidth(el.clientWidth);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Ten figures in a chart's small text, out of sight: useRuler measures them. Every chart that uses it has one inside. */
export const RULER = <span className="ruler" aria-hidden="true">0000000000</span>;
/**
 * The width of a chart and the size of its writing, both kept up to date. What is drawn in an SVG is placed by
 * hand, so it has to know when the text gets larger: that changes no width of its own, only what is measured here.
 */
export function useRuler<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [ruler, setRuler] = useState<Ruler>({ width: 0, em: 12, digit: 7 });
  useLayoutEffect(() => {
    const el = ref.current!, words = el.querySelector<HTMLElement>(".ruler")!;
    const measure = () => {
      const box = words.getBoundingClientRect();
      const next = { width: el.clientWidth, em: box.height, digit: box.width / 10 };
      setRuler((was) => (was.width === next.width && was.em === next.em && was.digit === next.digit ? was : next));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(words);
    measure();
    return () => observer.disconnect();
  }, []);
  return [ref, ruler] as const;
}
/** The room the axes need for what is written along them: amounts down the left, half a line of which stands above the top one, and one line of labels underneath. */
const axisRoom = (ticks: number[], ruler: Ruler) => ({
  top: Math.max(12, Math.ceil(ruler.em * 0.8)),
  left: Math.max(46, Math.ceil(Math.max(...ticks.map((t) => wordsWidth(moneyCompact(t), ruler)))) + 10),
  bottom: Math.max(22, Math.ceil(ruler.em * 1.3) + 6),
});

/** Round tick values that bracket the data: 340k, 380k, 420k rather than 338.2k, 375.5k. */
function niceTicks(min: number, max: number, target = 3): number[] {
  const span = max - min || Math.abs(max) || 1;
  const raw = span / target;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw)!;
  const ticks = [];
  for (let t = Math.floor(min / step) * step; t <= max + step * 0.999; t += step) ticks.push(t);
  return ticks;
}

export interface Point { label: string; title?: string; value: number }
/** When a point is, written out. */
const pointWhen = (p: Point) => p.title ?? p.label;
/** What a line of points shows, in a sentence: where it began, where it ended, and which way it went. */
export function trend(name: string, points: readonly Point[]): string {
  const [from, to] = [points[0]!, points.at(-1)!];
  return points.length === 1 ? `${name} was ${money(to.value)} in ${pointWhen(to)}.`
    : `${name} ${to.value > from.value ? "rose" : to.value < from.value ? "fell" : "was unchanged"} from ${money(from.value)} in ${pointWhen(from)} to ${money(to.value)} in ${pointWhen(to)}.`;
}
/** Where each of a row of values goes in a box: evenly across it, and up it from `lo` at the bottom to `hi` at the top. One point alone sits in the middle. */
export function plot(count: number, lo: number, hi: number, box: { left: number; top: number; width: number; height: number }) {
  return {
    x: (i: number) => box.left + (count === 1 ? box.width / 2 : (i * box.width) / (count - 1)),
    y: (value: number) => box.top + ((hi - value) / (hi - lo || 1)) * box.height,
  };
}

/**
 * One figure over time. `label` is what fits under the axis and `title` the same moment written
 * out, for the tooltip and for the table that says in words what the line shows. The chart takes
 * the keyboard: the arrow keys, Home and End move along it a point at a time.
 */
export function LineChart({ points, height = 200, name }: { points: Point[]; height?: number; name: string }) {
  const [ref, ruler] = useRuler<HTMLDivElement>();
  const { width, em } = ruler;
  const [hover, setHover] = useState<number | null>(null);
  // What the keyboard last landed on, said aloud. Pointing with a mouse says nothing.
  const [spoken, setSpoken] = useState("");
  const summaryId = useId();
  const values = points.map((p) => p.value);
  const ticks = niceTicks(Math.min(...values), Math.max(...values));
  const pad = { right: 12, ...axisRoom(ticks, ruler) };
  const [lo, hi] = [ticks[0]!, ticks.at(-1)!];
  const innerWidth = Math.max(width - pad.left - pad.right, 1);
  const { x, y } = plot(points.length, lo, hi, { left: pad.left, top: pad.top, width: innerWidth, height: height - pad.top - pad.bottom });
  const base = height - pad.bottom;
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join("");
  const last = points.length - 1;
  // The last label ends where the line does, the first starts where it starts, and the rest are centred.
  const everyNth = labelEvery(points.map((p, i) => {
    const size = wordsWidth(p.label, ruler);
    const from = i === last ? x(i) - size : i === 0 ? x(i) : x(i) - size / 2;
    return { from, to: from + size };
  }), em);
  const tipLeft = hover === null ? 0 : keepBetween(x(hover), wordsWidth(`${pointWhen(points[hover]!)} · ${money(points[hover]!.value)}`, ruler) + 18, 0, width);
  const when = (i: number) => pointWhen(points[i]!);
  const summary = trend(name, points);
  const move = (i: number) => {
    setHover(i);
    setSpoken(`${when(i)}: ${money(points[i]!.value)}`);
  };

  return (
    <div
      ref={ref}
      className="chart"
      style={{ height }}
      tabIndex={0}
      role="group"
      aria-label={`${name} over time. The arrow keys move through it.`}
      onKeyDown={(e) => {
        const at = hover ?? last;
        const next = e.key === "ArrowLeft" ? Math.max(at - 1, 0) : e.key === "ArrowRight" ? Math.min(at + 1, last) : e.key === "Home" ? 0 : e.key === "End" ? last : null;
        if (next === null) return;
        e.preventDefault();
        move(next);
      }}
      onBlur={() => { setHover(null); setSpoken(""); }}
      onPointerLeave={() => setHover(null)}
      onPointerMove={(e) => {
        const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
        setHover(Math.max(0, Math.min(last, Math.round(((px - pad.left) / innerWidth) * last))));
      }}
    >
      {RULER}
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={`${name} over time`} aria-describedby={summaryId}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} className="grid" />
              <text x={pad.left - 8} y={y(t)} dy=".35em" textAnchor="end">{moneyCompact(t)}</text>
            </g>
          ))}
          {points.map((p, i) =>
            (last - i) % everyNth === 0 ? (
              <text key={i} x={x(i)} y={height - 5} textAnchor={i === last ? "end" : i === 0 ? "start" : "middle"}>{p.label}</text>
            ) : null,
          )}
          {points.length > 1 && <path d={`${line}L${x(last)},${base}L${x(0)},${base}Z`} className="area" />}
          <path d={line} className="line" />
          <circle cx={x(last)} cy={y(points[last]!.value)} r={4} className="dot" />
          {hover !== null && (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={pad.top} y2={base} className="crosshair" />
              <circle cx={x(hover)} cy={y(points[hover]!.value)} r={4} className="dot" />
            </g>
          )}
        </svg>
      )}
      {hover !== null && (
        <div className="tip" style={{ left: tipLeft }}>
          {when(hover)} · <b>{money(points[hover]!.value)}</b>
        </div>
      )}
      <p className="sr" id={summaryId}>{summary}</p>
      <p className="sr" aria-live="polite">{spoken}</p>
      {/* A table ignores a width narrower than its content, so the clipping box is a wrapper. */}
      <div className="sr"><table>
        <caption>{name} over time</caption>
        <thead><tr><th scope="col">Month</th><th scope="col">{name}</th></tr></thead>
        <tbody>{points.map((p, i) => <tr key={i}><th scope="row">{when(i)}</th><td>{money(p.value)}</td></tr>)}</tbody>
      </table></div>
    </div>
  );
}

/** `swatch` is the colour the same thing has in a chart beside the list, so that the list is that chart's legend. */
export interface Bar { label: ReactNode; value: number; display: ReactNode; title?: string; swatch?: string; /** The bar's own colour, where the list's would not do. */ color?: string }

/** Horizontal bars sharing one scale, each with its label and value written out. */
export function BarList({ bars, color = "var(--series-1)" }: { bars: Bar[]; color?: string }) {
  const max = Math.max(...bars.map((b) => b.value), 1);
  return (
    <div className="fit">
      <ul className="bars">
        {bars.map((b, i) => (
          <li className="bar-row" key={i} title={b.title}>
            <span>{b.swatch && <i className="swatch" style={{ background: b.swatch }} />}{b.label}</span>
            <span className="bar-track"><i style={{ width: `${(b.value / max) * 100}%`, background: b.color ?? color }} /></span>
            <span className="num">{b.display}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
